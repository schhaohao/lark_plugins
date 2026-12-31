import { describeAgentFailure, type AgentFailure } from './adapters/failure.js';
import { historyTurn, lookupHint } from './context/history-turn.js';
import { fitContext } from './context/token-budget.js';
import { historyTools } from './context/query-service.js';
import { openBridge } from './mcp/server.js';
import { randomUUID } from 'node:crypto';
import { requests } from './collaboration/handoffs.js';
import fs from 'node:fs';
import { resolveProjectOrPath } from './config.js';
import { createLogger } from './logger.js';
import {
  buildIncrementalPrompt,
  buildSystemPrompt,
  extractMentions,
  isPassResponse,
  mightStillBePassPrefix,
} from './prompts.js';
import { buildTurnContext, type TurnContext, type TurnRequest } from './context/context-builder.js';
import { beginEvidence, finishEvidence } from './memory/git-evidence.js';
import { BoardInputError } from './memory/blackboard.js';
import type { HubStore } from './store.js';
import {
  VALID_REASONING_EFFORTS,
  type AgentAdapter,
  type Attachment,
  type BotId,
  type BossMessageInput,
  type HubConfig,
  type MessageTransport,
  type ReasoningEffort,
  type RoomMode,
  type TurnStreamHandle,
} from './types.js';
import { isGitRepository, WorktreeManager } from './worktree.js';

const log = createLogger('floor-controller');

interface ChatRuntime {
  downloads: Map<number, string>;
  received: number;
  supersededThrough: number;
  queue: TurnRequest[];
  autoTurnCount: number;
  running: boolean;
  activeTurns: Map<BotId, AbortController>;
  lastBossMessageId?: string;
  drainPromise: Promise<void> | null;
}

export class FloorController {
  private readonly runtimes = new Map<string, ChatRuntime>();

  constructor(
    private readonly config: HubConfig,
    private readonly store: HubStore,
    private readonly adapters: Record<BotId, AgentAdapter>,
    private readonly transport: MessageTransport,
    private readonly worktrees: WorktreeManager = new WorktreeManager(),
  ) {
    this.store.transaction(() => this.store.handoffs.recover());
  }

  private parseRequests(text: string, structured: string[] = []) {
    return requests(text, line => extractMentions(line, this.config.bots, this.config.room.bossName).bots, structured);
  }

  private getAllEnabledBotIds(): BotId[] {
    return Object.values(this.config.bots)
      .filter((b) => b.enabled && Boolean(this.adapters[b.id]))
      .map((b) => b.id);
  }

  private getDefaultSpeakersForRoom(chatId: string): BotId[] {
    const preset = this.config.rooms[chatId];
    const configured =
      preset?.defaultSpeakers && preset.defaultSpeakers.length > 0
        ? preset.defaultSpeakers
        : this.config.room.defaultSpeakers;
    const valid = configured.filter((id) => this.config.bots[id]?.enabled && Boolean(this.adapters[id]));
    return valid.length > 0 ? valid : this.getAllEnabledBotIds();
  }

  private getPrimaryBotId(chatId: string): BotId {
    const preferred = chatId.startsWith('tg:')
      ? this.config.telegram.primaryListener
      : this.config.feishu.primaryListener;
    if (this.config.bots[preferred]?.enabled) return preferred;
    return this.getAllEnabledBotIds()[0] ?? Object.keys(this.config.bots)[0];
  }

  private resolveBotByName(query: string): BotId | undefined {
    const needle = query.replace(/^@/, '').trim().toLowerCase();
    for (const id of this.getAllEnabledBotIds()) {
      const bot = this.config.bots[id];
      const names = [bot.id, bot.displayName, ...bot.aliases].map((s) => s.trim().toLowerCase());
      if (names.includes(needle)) return id;
    }
    return undefined;
  }

  private getEffectiveModelAndEffort(chatId: string, botId: BotId): {
    model?: string;
    reasoningEffort?: ReasoningEffort;
    overridden: boolean;
  } {
    const bot = this.config.bots[botId];
    const override = this.store.getAgentOverride(chatId, botId);
    return {
      model: override.model ?? bot?.model,
      reasoningEffort: override.reasoningEffort ?? bot?.reasoningEffort,
      overridden: Boolean(override.model || override.reasoningEffort),
    };
  }

  private getRuntime(chatId: string): ChatRuntime {
    let rt = this.runtimes.get(chatId);
    if (!rt) {
      rt = {
        downloads: new Map(),
        received: 0,
        supersededThrough: 0,
        queue: [],
        autoTurnCount: 0,
        running: false,
        activeTurns: new Map(),
        drainPromise: null,
      };
      this.runtimes.set(chatId, rt);
    }
    return rt;
  }

  private ensureRoomState(chatId: string) {
    const preset = this.config.rooms[chatId];
    return this.store.getOrCreateRoomState(chatId, {
      cwd: preset?.cwd || this.config.workspace.defaultCwd,
      mode: preset?.mode || this.config.workspace.defaultMode,
      maxAutoTurns: preset?.maxAutoTurns || this.config.room.maxAutoTurns,
    });
  }

  async waitForIdle(chatId: string): Promise<void> {
    const rt = this.runtimes.get(chatId);
    while (rt?.drainPromise) {
      const pending = rt.drainPromise;
      await pending;
      if (pending === rt.drainPromise) break;
    }
  }

  private abortActiveTurns(rt: ChatRuntime, through = rt.received): void {
    // A command invalidates all outstanding downloads. An ordinary message
    // only supersedes earlier arrivals, even if their downloads finish later.
    rt.supersededThrough = Math.max(rt.supersededThrough, through);
    for (const controller of rt.activeTurns.values()) controller.abort();
    // Sibling bot connections may receive a duplicate before the original
    // download returns. Retire its event key as soon as it is superseded.
    for (const [arrival, key] of rt.downloads) {
      if (arrival <= through) {
        this.store.markEventProcessed(key);
        rt.downloads.delete(arrival);
      }
    }
  }

  stopAll(): void {
    for (const rt of this.runtimes.values()) {
      rt.queue = [];
      this.abortActiveTurns(rt);
    }
  }

  async handleBossMessage(input: BossMessageInput): Promise<void> {
    const { chatId } = input;
    const text = input.text.trim();
    const rt = this.getRuntime(chatId);
    const arrival = ++rt.received;
    let attachments = input.attachments ?? [];
    if (input.downloadAttachments) {
      if (input.eventKey) rt.downloads.set(arrival, input.eventKey);
      try {
        attachments = await input.downloadAttachments();
      } finally {
        rt.downloads.delete(arrival);
      }
      if (arrival <= rt.supersededThrough) return;
    }
    if (!text && attachments.length === 0) return;

    const state = this.ensureRoomState(chatId);

    // Business event deduplication commits with the request and its handoffs.
    const control = /^(?:\/|继续$|总结$|暂停$|闭嘴$|停$)/.test(text);
    if (control && input.eventKey && !this.store.markEventProcessed(input.eventKey)) return;
    if (control) {
      const handledCommand = await this.tryHandleCommand(chatId, text, input.messageId);
      if (handledCommand || arrival <= rt.supersededThrough) return;
    }

    const addressed = this.parseRequests(text, input.explicitMentions)
      .filter(x => Object.hasOwn(this.config.bots, x.target));
    const combinedMentions = dedupeBotIds(addressed.map(x => x.target));
    const parentId = input.parentMessageId ? this.store.resolveParent(chatId, input.parentMessageId) : undefined;
    const contentToStore =
      text || `（发送了 ${attachments.length} 个附件，请查看并分析）`;
    const user = this.store.transaction(() => {
      if (!control && input.eventKey && !this.store.markEventProcessed(input.eventKey)) return;
      const nextEpoch = this.store.bumpEpoch(chatId);
      this.store.updateRoomState(chatId, { paused: false });
      const message = this.store.appendMessage({
        chatId,
        feishuMessageId: input.messageId,
        senderRole: 'boss',
        senderName: input.senderName || this.config.room.bossName,
        content: contentToStore,
        mentions: combinedMentions,
        attachments,
        epochId: nextEpoch,
      });
      this.store.rememberUserRequest(chatId, message.id);
      this.store.handoffs.add(message, state.mode, addressed, parentId);
      this.store.handoffs.blockDisabled(chatId, this.getAllEnabledBotIds());
      return message;
    });

    if (!user) return;
    const nextEpoch = user.epochId;
    rt.lastBossMessageId = input.messageId;
    rt.autoTurnCount = 0;
    this.abortActiveTurns(rt, arrival);

    // Explicit mentions include bench agents.
    const targets =
      combinedMentions.length > 0 ? combinedMentions : this.getDefaultSpeakersForRoom(chatId);
    rt.queue = targets.map(botId => ({
      botId, userMessageId: user.id, parentId, missingParent: Boolean(input.parentMessageId && !parentId), peerIds: [],
      parallel: combinedMentions.length > 1,
    }));

    log.info('Queued agents for Boss message', {
      chatId,
      epochId: nextEpoch,
      targets,
      cwd: state.cwd,
      mode: state.mode,
    });

    if (!targets.some(id => this.config.bots[id]?.enabled && this.adapters[id])) {
      await this.transport.sendNotice(chatId, this.getPrimaryBotId(chatId), '所选 Agent 不可用，请用 /pending 查看待办。');
      return;
    }
    this.scheduleDrain(chatId, nextEpoch);
  }

  private async tryHandleCommand(
    chatId: string,
    text: string,
    replyToMessageId?: string,
  ): Promise<boolean> {
    const lower = text.toLowerCase();
    const primaryBot = this.getPrimaryBotId(chatId);
    const rt = this.getRuntime(chatId);
    const state = this.ensureRoomState(chatId);

    const boardCommand = /^\/board(?:\s+([\s\S]*))?$/i.exec(text);
    if (boardCommand) {
      const arg = boardCommand[1]?.trim() ?? '';
      let body: string;
      if (/^(?:help|history|\d*)$/i.test(arg)) {
        body = this.store.board.describe(chatId, arg.toLowerCase());
      } else {
        try {
          body = this.store.transaction(() => {
            const result = this.store.board.edit(chatId, arg, replyToMessageId);
            this.store.bumpEpoch(chatId);
            return result;
          });
          rt.queue = [];
          this.abortActiveTurns(rt);
          body += '\n下一轮生效。发送“继续”可恢复讨论。';
        } catch (err) {
          if (!(err instanceof BoardInputError)) throw err;
          body = err.message;
        }
      }
      await this.transport.sendNotice(chatId, primaryBot, body, { replyToMessageId, title: '任务共享记录' });
      return true;
    }

    // Stop / Pause
    if (lower === '/stop' || text === '停' || text === '暂停' || text === '闭嘴') {
      const nextEpoch = this.store.bumpEpoch(chatId);
      this.store.updateRoomState(chatId, { paused: true });
      rt.queue = [];
      this.abortActiveTurns(rt);
      await this.transport.sendNotice(
        chatId,
        primaryBot,
        `收到，已暂停当前讨论并清空待发言队列（epoch #${nextEpoch}）。随时发新指令或发 \`继续\` 恢复。`,
        { replyToMessageId, title: '已暂停讨论' },
      );
      return true;
    }

    const manage = /^\/(pending|resume|cancel)(?:\s+H?(\d+))?$/i.exec(text);
    const action = manage?.[1].toLowerCase();
    const selected = manage?.[2] ? Number(manage[2]) : undefined;
    const notice = async (body: string) => {
      await this.transport.sendNotice(chatId, primaryBot, body, { replyToMessageId, title: '协作待办' });
      return true;
    };
    const jobs = this.store.handoffs;
    if (selected !== undefined && !Number.isSafeInteger(selected)) return notice('待办编号无效。');
    if (action === 'pending') {
      const items = jobs.list(chatId, selected);
      const lines = items.slice(0, 25).map(x =>
        `H${x.id} ${x.sender} → ${x.target} #${x.source} · ${x.status} ${x.reason}${x.result ? ' → #' + x.result : ''} ${x.instruction.slice(0, 120)}`);
      if (selected && items.length) {
        const source = this.store.getMessagesSince(chatId, items[0].source - 1, 1)[0];
        if (source?.id === items[0].source) lines.push('来源原文节选：' + source.content.slice(0, 500));
      }
      if (items.length > 25) lines.push(`另有 ${items.length - 25} 项，按编号查询详情。`);
      for (const row of jobs.unknown(chatId)) lines.push(`${row.bot_id} 发布状态未知，先核对渠道消息 ${row.external_id ?? ''}，不会自动重发。`);
      return notice(lines.join('\n') || '暂无匹配的待办。');
    }
    if (action && !selected) return notice('请指定编号，例如 /resume H1 或 /cancel H1。');
    if (action === 'cancel') {
      const item = jobs.list(chatId, selected)[0];
      if (!item || ['answered','cancelled'].includes(item.status)) return notice('该待办不存在或已经结束。');
      this.store.transaction(() => {
        jobs.change(item, 'cancelled');
        if (item.status === 'running') this.store.bumpEpoch(chatId);
      });
      if (item.status === 'running') {
        this.abortActiveTurns(rt);
        rt.queue = [];
      } else {
        rt.queue = rt.queue.filter(q => q.botId !== item.target ||
          jobs.list(chatId).some(x => x.status === 'pending' && x.target === item.target));
      }
      return notice(`已取消 H${item.id}。`);
    }
    const resume = action === 'resume' || lower === '/continue' || text === '继续';
    if ((resume || lower === '/summary' || text === '总结') && !this.store.getRequestAnchors(chatId).length) {
      return notice('当前没有任务，请先发一条业务消息。');
    }
    if (resume) {
      const open = jobs.list(chatId, selected);
      const eligible = open.filter(x => x.mode === state.mode && this.adapters[x.target] && this.config.bots[x.target]?.enabled &&
        (x.status === 'pending' || (x.status === 'suspended' && (!x.reason.includes('核对') || selected)) ||
        (selected && x.status === 'blocked' && x.reason !== '发布状态未知')));
      if ((selected || open.length) && !eligible.length) {
        return notice('没有可直接恢复的待办。请检查 /pending 中的执行状态、权限模式与接收者。发生中断时先核对执行结果。');
      }
      const user = this.store.transaction(() => {
        const epochId = this.store.bumpEpoch(chatId);
        this.store.updateRoomState(chatId, { paused: false });
        for (const x of eligible) jobs.change(jobs.list(chatId, x.id)[0], 'pending');
        return this.store.appendMessage({
          chatId, feishuMessageId: replyToMessageId, senderRole: 'boss', senderName: this.config.room.bossName,
          content: selected ? `请继续处理 H${selected}。` : '请各位继续刚才的讨论并推动收敛。', epochId,
        });
      });
      rt.autoTurnCount = 0;
      rt.lastBossMessageId = replyToMessageId;
      this.abortActiveTurns(rt);
      const targets = eligible.length ? dedupeBotIds(eligible.map(x => x.target)) : this.getDefaultSpeakersForRoom(chatId);
      rt.queue = targets.map(botId => ({ botId, userMessageId: user.id, peerIds: [] }));
      this.scheduleDrain(chatId, user.epochId);
      return true;
    }

    // Summary
    if (lower === '/summary' || text === '总结') {
      const nextEpoch = this.store.bumpEpoch(chatId);
      this.store.updateRoomState(chatId, { paused: false });
      rt.autoTurnCount = 0;
      this.abortActiveTurns(rt);
      rt.lastBossMessageId = replyToMessageId;
      const user = this.store.appendMessage({
        chatId,
        feishuMessageId: replyToMessageId,
        senderRole: 'boss',
        senderName: this.config.room.bossName,
        content: '请总结一下刚才大家的讨论结论和待拍板事项。',
        mentions: [primaryBot],
        epochId: nextEpoch,
      });
      rt.queue = [{
        botId: primaryBot, userMessageId: user.id, peerIds: [],
        instruction: '总结共识、分歧和待拍板的分工。不要再 @ 同事。',
      }];
      this.scheduleDrain(chatId, nextEpoch);
      return true;
    }

    // Mode switch: /mode discuss | work
    const modeMatch = /^\/mode\s+(discuss|work)$/i.exec(text);
    if (modeMatch) {
      const mode = modeMatch[1].toLowerCase() as RoomMode;
      if (mode !== state.mode) {
        this.store.bumpEpoch(chatId);
        this.abortActiveTurns(rt);
        rt.queue = [];
        this.store.clearRoomSessions(chatId);
      }
      this.store.updateRoomState(chatId, { mode });
      const desc =
        mode === 'discuss'
          ? '讨论模式（只读代码库，禁止修改文件）'
          : '执行模式（已授权下属在当前项目目录修改代码与运行命令）';
      await this.transport.sendNotice(chatId, primaryBot, `本群已切换为 **${desc}**。`, {
        replyToMessageId,
        title: '模式已切换',
      });
      return true;
    }

    // Change working directory: /cwd <project-alias | path>
    const cwdMatch = /^\/cwd\s+(.+)$/i.exec(text);
    if (cwdMatch) {
      const rawArg = cwdMatch[1].trim();
      const target = resolveProjectOrPath(rawArg, this.config.projects, state.cwd);
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `目录不存在或不是文件夹：\`${target}\`\n可用 \`/projects\` 查看已配置的项目别名。`,
          { replyToMessageId, title: '切换目录失败' },
        );
        return true;
      }

      // Changing project directory resets this room's agent sessions so CLI sessions bind to the new repo cleanly
      const nextEpoch = this.store.transaction(() => {
        const epoch = this.store.bumpEpoch(chatId);
        this.store.updateRoomState(chatId, { cwd: target, paused: false });
        this.store.clearRoomSessions(chatId);
        this.store.advanceAllCursorsToLatest(chatId, this.getAllEnabledBotIds());
        return epoch;
      });
      rt.queue = [];
      rt.autoTurnCount = 0;
      this.abortActiveTurns(rt);

      const aliasHint = Object.prototype.hasOwnProperty.call(this.config.projects, rawArg)
        ? `（项目别名 \`${rawArg}\`）`
        : '';
      await this.transport.sendNotice(
        chatId,
        primaryBot,
        `本群工作目录已绑定为：\`${target}\`${aliasHint}\n已自动重置本群下属会话（epoch #${nextEpoch}），不影响其他项目群。`,
        { replyToMessageId, title: '项目工作目录已更新' },
      );
      return true;
    }

    // List project aliases: /projects
    if (lower === '/projects') {
      const entries = Object.entries(this.config.projects);
      const body =
        entries.length === 0
          ? `尚未在 \`config.yaml\` 中配置 \`projects\` 别名。\n你可以直接发 \`/cwd /你的项目路径\` 为本群绑定目录。`
          : [
              `已配置的快捷项目别名（发 \`/cwd <别名>\` 即可切换本群目录）：`,
              ...entries.map(([alias, dir]) => `- **\`${alias}\`** → \`${dir}\``),
              `\n当前群目录：\`${state.cwd}\``,
            ].join('\n');
      await this.transport.sendNotice(chatId, primaryBot, body, {
        replyToMessageId,
        title: '项目目录列表',
      });
      return true;
    }

    // List enabled agents & drivers: /agents
    if (lower === '/agents') {
      const defaults = new Set(this.getDefaultSpeakersForRoom(chatId));
      const lines = this.getAllEnabledBotIds().map((id) => {
        const b = this.config.bots[id];
        const eff = this.getEffectiveModelAndEffort(chatId, id);
        const roleTag = defaults.has(id) ? '主力（免 @ 默认参与）' : '替补（@ 随叫随到）';
        const modelInfo = eff.model ? ` · 模型 \`${eff.model}\`` : ' · 模型 `默认`';
        const effortInfo = eff.reasoningEffort ? ` · 思考 \`${eff.reasoningEffort}\`` : '';
        const aliasInfo = b.aliases.length > 0 ? `，别名：${b.aliases.map((a) => `\`@${a}\``).join(' ')}` : '';
        return `- **${b.displayName}** (\`${b.id}\`) · 驱动 \`${b.driver}\`${modelInfo}${effortInfo} · ${roleTag}${aliasInfo}`;
      });
      await this.transport.sendNotice(chatId, primaryBot, lines.join('\n'), {
        replyToMessageId,
        title: `本群已接入 ${lines.length} 位 AI 下属`,
      });
      return true;
    }

    // Model & reasoning effort control:
    //   /model
    //   /model reset [bot]
    //   /model <bot> <modelName|default> [effort]
    const modelCmdMatch = /^\/model(?:\s+(.*))?$/i.exec(text);
    if (modelCmdMatch) {
      const rest = (modelCmdMatch[1] || '').trim();
      const parts = rest ? rest.split(/\s+/) : [];

      if (parts.length === 0) {
        const lines = this.getAllEnabledBotIds().map((id) => {
          const b = this.config.bots[id];
          const eff = this.getEffectiveModelAndEffort(chatId, id);
          const tag = eff.overridden ? '（本群已覆盖）' : '';
          return `- **${b.displayName}** (\`${b.id}\`)：模型=\`${eff.model || 'CLI 默认'}\`，思考强度=\`${eff.reasoningEffort || '默认'}\`${tag}`;
        });
        lines.push(
          `\n用法：\`/model <下属> <模型名> [思考等级]\` · \`/effort <下属|all> <low|medium|high|xhigh|max|default>\` · \`/model reset\``,
        );
        await this.transport.sendNotice(chatId, primaryBot, lines.join('\n'), {
          replyToMessageId,
          title: '本群模型与思考强度配置',
        });
        return true;
      }

      if (parts[0].toLowerCase() === 'reset') {
        if (parts[1]) {
          const targetId = this.resolveBotByName(parts[1]);
          if (!targetId) {
            await this.transport.sendNotice(chatId, primaryBot, `未找到已启用的下属：\`${parts[1]}\``, {
              replyToMessageId,
              title: '重置失败',
            });
            return true;
          }
          this.store.clearRoomAgentOverrides(chatId, targetId);
          await this.transport.sendNotice(
            chatId,
            primaryBot,
            `已恢复 **${this.config.bots[targetId].displayName}** 在本群的模型与思考强度为默认配置。`,
            { replyToMessageId, title: '已重置模型配置' },
          );
          return true;
        }
        this.store.clearRoomAgentOverrides(chatId);
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `已恢复本群所有下属的模型与思考强度为 \`config.yaml\` 默认配置。`,
          { replyToMessageId, title: '已重置模型配置' },
        );
        return true;
      }

      if (parts.length < 2) {
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `用法：\`/model <下属> <模型名|default> [思考等级]\`（例如 \`/model claude opus high\`）`,
          { replyToMessageId, title: '参数不足' },
        );
        return true;
      }

      const targetId = this.resolveBotByName(parts[0]);
      if (!targetId) {
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `未找到已启用的下属：\`${parts[0]}\`（发 \`/agents\` 查看可用下属）`,
          { replyToMessageId, title: '切换模型失败' },
        );
        return true;
      }

      const rawModel = parts[1];
      const nextModel = rawModel.toLowerCase() === 'default' ? null : rawModel;
      let nextEffort: ReasoningEffort | null | undefined = undefined;

      if (parts[2]) {
        const effLower = parts[2].toLowerCase();
        if (effLower === 'default') {
          nextEffort = null;
        } else if ((VALID_REASONING_EFFORTS as readonly string[]).includes(effLower)) {
          nextEffort = effLower as ReasoningEffort;
        } else {
          await this.transport.sendNotice(
            chatId,
            primaryBot,
            `无效的思考等级 \`${parts[2]}\`。可选值：\`${VALID_REASONING_EFFORTS.join(' | ')} | default\``,
            { replyToMessageId, title: '参数无效' },
          );
          return true;
        }
      }

      this.store.setAgentOverride(chatId, targetId, {
        model: nextModel,
        reasoningEffort: nextEffort,
      });
      const updated = this.getEffectiveModelAndEffort(chatId, targetId);
      await this.transport.sendNotice(
        chatId,
        primaryBot,
        `已更新 **${this.config.bots[targetId].displayName}** 本群配置：模型=\`${updated.model || 'CLI 默认'}\`，思考强度=\`${updated.reasoningEffort || '默认'}\`（不影响其他群）。`,
        { replyToMessageId, title: '模型已切换' },
      );
      return true;
    }

    // Reasoning effort shortcut:
    //   /effort
    //   /effort <bot|all> <none|minimal|low|medium|high|xhigh|max|default>
    const effortCmdMatch = /^\/effort(?:\s+(.*))?$/i.exec(text);
    if (effortCmdMatch) {
      const rest = (effortCmdMatch[1] || '').trim();
      const parts = rest ? rest.split(/\s+/) : [];
      if (parts.length === 0) {
        const lines = this.getAllEnabledBotIds().map((id) => {
          const b = this.config.bots[id];
          const eff = this.getEffectiveModelAndEffort(chatId, id);
          return `- **${b.displayName}** (\`${b.id}\`)：思考强度=\`${eff.reasoningEffort || '默认'}\``;
        });
        lines.push(`\n用法：\`/effort <下属|all> <${VALID_REASONING_EFFORTS.join('|')}|default>\``);
        await this.transport.sendNotice(chatId, primaryBot, lines.join('\n'), {
          replyToMessageId,
          title: '本群思考强度配置',
        });
        return true;
      }

      if (parts.length < 2) {
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `用法：\`/effort <下属|all> <${VALID_REASONING_EFFORTS.join('|')}|default>\`（如 \`/effort all high\` 或 \`/effort codex xhigh\`）`,
          { replyToMessageId, title: '参数不足' },
        );
        return true;
      }

      const rawLevel = parts[1].toLowerCase();
      if (rawLevel !== 'default' && !(VALID_REASONING_EFFORTS as readonly string[]).includes(rawLevel)) {
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `无效的思考等级 \`${parts[1]}\`。可选值：\`${VALID_REASONING_EFFORTS.join(' | ')} | default\``,
          { replyToMessageId, title: '参数无效' },
        );
        return true;
      }
      const nextEffort: ReasoningEffort | null =
        rawLevel === 'default' ? null : (rawLevel as ReasoningEffort);

      if (parts[0].toLowerCase() === 'all') {
        for (const id of this.getAllEnabledBotIds()) {
          this.store.setAgentOverride(chatId, id, { reasoningEffort: nextEffort });
        }
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `已将本群所有下属的思考强度统一调整为 **\`${nextEffort ?? '默认'}\`**（不影响其他群）。`,
          { replyToMessageId, title: '全员思考强度已更新' },
        );
        return true;
      }

      const targetId = this.resolveBotByName(parts[0]);
      if (!targetId) {
        await this.transport.sendNotice(chatId, primaryBot, `未找到已启用的下属：\`${parts[0]}\``, {
          replyToMessageId,
          title: '调整失败',
        });
        return true;
      }
      this.store.setAgentOverride(chatId, targetId, { reasoningEffort: nextEffort });
      const updated = this.getEffectiveModelAndEffort(chatId, targetId);
      await this.transport.sendNotice(
        chatId,
        primaryBot,
        `已将 **${this.config.bots[targetId].displayName}** 在本群的思考强度调整为 **\`${updated.reasoningEffort || '默认'}\`**。`,
        { replyToMessageId, title: '思考强度已更新' },
      );
      return true;
    }

    // Adjust max auto turns: /rounds <n>
    const roundsMatch = /^\/rounds\s+(\d+)$/i.exec(text);
    if (roundsMatch) {
      const n = Number(roundsMatch[1]);
      if (n < 1 || n > 30) {
        await this.transport.sendNotice(chatId, primaryBot, `自主讨论轮数上限需在 1 ~ 30 之间。`, {
          replyToMessageId,
          title: '参数无效',
        });
        return true;
      }
      this.store.updateRoomState(chatId, { maxAutoTurns: n });
      await this.transport.sendNotice(chatId, primaryBot, `本群自主讨论轮数上限已调整为 **${n} 轮**。`, {
        replyToMessageId,
        title: '参数已更新',
      });
      return true;
    }

    // Reset sessions: /new or /reset
    if (lower === '/new' || lower === '/reset') {
      const nextEpoch = this.store.transaction(() => {
        const epoch = this.store.bumpEpoch(chatId);
        this.store.clearRoomSessions(chatId);
        this.store.advanceAllCursorsToLatest(chatId, this.getAllEnabledBotIds());
        return epoch;
      });
      rt.queue = [];
      rt.autoTurnCount = 0;
      this.abortActiveTurns(rt);
      await this.transport.sendNotice(
        chatId,
        primaryBot,
        `已重置本群所有下属的会话上下文（epoch #${nextEpoch}），开启全新话题。`,
        { replyToMessageId, title: '会话已重置' },
      );
      return true;
    }

    // Git Worktree isolation: /worktree on | off | status | clean
    const wtMatch = /^\/worktree(?:\s+(on|off|status|clean(?:\s+--force)?))?$/i.exec(text);
    if (wtMatch) {
      const sub = (wtMatch[1] || 'status').toLowerCase();
      if (sub === 'on') {
        if (!(await isGitRepository(state.cwd))) {
          await this.transport.sendNotice(
            chatId,
            primaryBot,
            `当前工作目录不是 Git 仓库，无法开启 Worktree 隔离：\`${state.cwd}\``,
            { replyToMessageId, title: 'Worktree 开启失败' },
          );
          return true;
        }
        this.store.bumpEpoch(chatId);
        rt.queue = [];
        this.abortActiveTurns(rt);
        this.store.updateRoomState(chatId, { worktreeEnabled: true });
        this.store.clearRoomSessions(chatId);
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `已开启本群 **Git Worktree 隔离**。进入 \`/mode work\` 执行任务时，每位下属将在独立分支 \`lark/<群>/<botId>\` 下写代码，互不覆盖。\n已重置本群会话以确保绑定到各自 Worktree。`,
          { replyToMessageId, title: 'Worktree 隔离已开启' },
        );
        return true;
      }

      if (sub === 'off') {
        this.store.bumpEpoch(chatId);
        rt.queue = [];
        this.abortActiveTurns(rt);
        this.store.updateRoomState(chatId, { worktreeEnabled: false });
        this.store.clearRoomSessions(chatId);
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `已关闭本群 Git Worktree 隔离，下属将回到主目录 \`${state.cwd}\` 工作（已创建的分支与目录保留，如需清理请发 \`/worktree clean\`）。`,
          { replyToMessageId, title: 'Worktree 隔离已关闭' },
        );
        return true;
      }

      if (sub.startsWith('clean')) {
        const force = sub.includes('--force');
        const res = await this.worktrees.cleanRoomWorktrees(
          state.cwd,
          chatId,
          this.getAllEnabledBotIds(),
          { force },
        );
        const lines = [
          `- 已清理：${res.removed.length > 0 ? res.removed.join(', ') : '无'}`,
          `- 跳过（存在未提交修改）：${res.skippedDirty.length > 0 ? res.skippedDirty.join(', ') : '无'}`,
        ];
        if (res.skippedDirty.length > 0 && !force) {
          lines.push(`如需强制删除未提交目录，请发 \`/worktree clean --force\`。`);
        }
        await this.transport.sendNotice(chatId, primaryBot, lines.join('\n'), {
          replyToMessageId,
          title: 'Worktree 清理结果',
        });
        return true;
      }

      // status
      const statuses = await this.worktrees.getRoomWorktreeStatuses(
        state.cwd,
        chatId,
        this.getAllEnabledBotIds(),
      );
      const body =
        statuses.length === 0
          ? `当前目录 \`${state.cwd}\` 不是 Git 仓库（Worktree 状态：${state.worktreeEnabled ? '已开启' : '未开启'}）。`
          : [
              `本群 Worktree 隔离：**${state.worktreeEnabled ? '已开启' : '未开启'}**（仅在 \`/mode work\` 下激活隔离写）`,
              ...statuses.map((s) => {
                if (!s.exists) {
                  return `- **${s.botId}**：尚未创建（将在首次执行任务时自动建立分支 \`${s.branch}\`）`;
                }
                const dirty = s.dirtyFiles.length > 0 ? `${s.dirtyFiles.length} 个未提交变更` : '工作区干净';
                return `- **${s.botId}**：分支 \`${s.branch}\` · 领先 HEAD ${s.aheadCount} 次提交 · ${dirty}\n  路径：\`${s.path}\``;
              }),
            ].join('\n');
      await this.transport.sendNotice(chatId, primaryBot, body, {
        replyToMessageId,
        title: 'Git Worktree 状态',
      });
      return true;
    }

    const preview = /^\/context(?:\s+(?!--preview)(\S+))?\s+--preview$/i.exec(text);
    if (preview) {
      const botId = preview[1] ? this.resolveBotByName(preview[1]) : primaryBot;
      const userMessageId = this.store.getRequestAnchors(chatId).at(-1);
      if (!botId || !userMessageId || !this.adapters[botId]) return notice('当前没有可预览的任务或 Agent。');
      const handoffs = jobs.list(chatId).filter(x => x.status === 'pending' && x.target === botId && x.mode === state.mode).slice(0,3);
      const request = rt.queue.find(x => x.botId === botId) ?? { botId, userMessageId };
      const sid = this.store.getAgentSession(chatId, botId);
      const session = sid && this.adapters[botId].hasSession?.(sid) !== false ? sid : undefined;
      const context = buildTurnContext(this.store, chatId, {
        ...request, handoffs, peerIds: handoffs.filter(x => x.sender !== 'boss').map(x => x.source),
      }, !session);
      const ok = this.planTurn(chatId, context, session).fit(state.cwd);
      const d = context.delivery;
      await this.transport.sendNotice(chatId, primaryBot, [
        `${botId} · ${ok ? '可投递' : '必选内容超限'} · 估算 ${d.tokens}/${d.budget} tokens`,
        `必选消息：${d.triggerIds.join(', ')}`, `候选输入：${d.selectedIds.join(', ')}`,
        `省略 ${d.omitted} 条，按当前目录估算，不创建 Worktree。`,
      ].join('\n'), {replyToMessageId, title:'只读上下文预览'});
      return true;
    }
    const contextMatch = /^\/context(?:\s+(\S+))?$/i.exec(text);
    if (contextMatch) {
      const id = contextMatch[1] ? this.resolveBotByName(contextMatch[1]) : primaryBot;
      const d = id && this.store.latestDelivery(chatId, id);
      const body = id && d ? [
        `**${this.config.bots[id].displayName}** · ${d.outcome}`,
        ...(d.failure ? [d.failure.summary] : []),
        ...(d.taskId ? [`任务 T${d.taskId} · 共享记录 v${d.boardRevision} · 条目 ${d.boardIds?.join(', ') || '无'}`] : []),
        `扫描范围 (#${d.after}, #${d.through}]，省略 ${d.omitted} 条背景消息`,
        ...(d.tokens ? [`新增文本估算 ${d.tokens}/${d.budget} tokens，预算省略编号 ${d.droppedIds?.join(', ') || '无'}`] : []),
        ...(d.handoffIds?.length ? [`待办 H${d.handoffIds.join(', H')}`] : []),
        ...(d.queries ?? []),
        `必选消息：${d.triggerIds.join(', ')}`,
        ...(d.recoveryIds?.length ? [`会话恢复：${d.recoveryIds.join(', ')}`] : []),
        `输入消息：${d.selectedIds.join(', ')}`,
      ].join('\n') : id ? '暂无本轮会话的投递记录。' : '未找到该 Agent。';
      await this.transport.sendNotice(chatId, primaryBot, body, { replyToMessageId, title: '最近一次上下文投递' });
      return true;
    }

    // Status: /status
    if (lower === '/status') {
      const enabled = this.getAllEnabledBotIds();
      const defaultSpeakers = this.getDefaultSpeakersForRoom(chatId);
      const presetName = this.config.rooms[chatId]?.name;
      const sessionLines = enabled.map((id) => {
        const sid = this.store.getAgentSession(chatId, id);
        const cursor = this.store.getBotCursor(chatId, id);
        const eff = this.getEffectiveModelAndEffort(chatId, id);
        const bot = this.config.bots[id];
        const modelTag = eff.model || '默认';
        const effortTag = eff.reasoningEffort ? `/${eff.reasoningEffort}` : '';
        return `- **${bot.displayName}** (\`${bot.driver}\`, \`${modelTag}${effortTag}\`)：session=\`${sid ? sid.slice(0, 14) + '…' : '未建立'}\`，扫描游标=#${cursor}`;
      });
      const summary = [
        `- **群 ID**：\`${chatId}\`${presetName ? `（${presetName}）` : ''}`,
        `- **工作目录**：\`${state.cwd}\``,
        `- **模式**：\`${state.mode}\`（${state.mode === 'discuss' ? '只读讨论' : '授权执行'}）`,
        `- **Worktree 隔离**：${state.worktreeEnabled ? '开启（并发改代码自动分分支）' : '关闭'}`,
        `- **默认主力发言顺位**：${defaultSpeakers.map((id) => this.config.bots[id]?.displayName || id).join(' → ')}`,
        `- **自主轮数上限**：${state.maxAutoTurns} 轮（本轮已进行 ${rt.autoTurnCount} 轮）`,
        `- **状态**：${state.paused ? '已暂停' : rt.activeTurns.size ? `正在发言：${[...rt.activeTurns.keys()].join('、')}` : '空闲'}`,
        ...sessionLines,
      ].join('\n');
      await this.transport.sendNotice(chatId, primaryBot, summary, {
        replyToMessageId,
        title: '当前项目群状态',
      });
      return true;
    }

    // Help: /help
    if (lower === '/help') {
      const help = [
        `**多 Agent 项目群快捷指令**`,
        '- /pending [H编号] 查看待办，/resume H1 恢复，/cancel H1 取消',
        '- /board：查看任务共享记录，/board help 查看更新方法',
        '- /context [Agent]：查看投递编号与预算，加 --preview 可只读预览',
        `- 直接发消息（无需 @）：本群主力下属依次有序讨论；同时 @ 多位成员则并发回复（受轮数上限约束）`,
        `- \`@下属名\`：仅点名指定下属回复（可随时唤醒替补席下属）`,
        `- 直接发图片或文件：自动下载并透传给所有下属看图排障`,
        `- \`停\` 或 \`/stop\`：立刻中止当前思考并清空讨论队列`,
        `- \`继续\` 或 \`/continue\`：放行下一轮自由讨论`,
        `- \`总结\` 或 \`/summary\`：汇总讨论结论与待拍板事项`,
        `- \`/cwd <路径或项目别名>\`：为**当前群**绑定独立项目目录（自动重置本群会话）`,
        `- \`/projects\`：查看快捷项目别名列表`,
        `- \`/agents\`：查看所有已接入的 AI 下属、驱动、模型与思考等级`,
        `- \`/model [下属 模型 [思考等级] | reset]\`：查看或热切换本群某下属的模型与思考强度`,
        `- \`/effort [下属|all 等级|default]\`：快速调整单个或全员下属的思考强度（如 \`/effort all high\`）`,
        `- \`/mode discuss\` | \`/mode work\`：切换只读讨论 / 授权改代码模式`,
        `- \`/worktree on|off|status|clean\`：开关或查看多 Agent 并发写代码 Git Worktree 隔离`,
        `- \`/rounds <1-30>\`：调整自主讨论轮数上限`,
        `- \`/new\`：重置本群所有下属会话开启新话题`,
        `- \`/status\`：查看当前群 ID、工作目录、模式与会话状态`,
      ].join('\n');
      await this.transport.sendNotice(chatId, primaryBot, help, {
        replyToMessageId,
        title: '使用指南',
      });
      return true;
    }

    return false;
  }

  private scheduleDrain(chatId: string, epochId: number): void {
    const rt = this.getRuntime(chatId);
    const prev = rt.drainPromise ?? Promise.resolve();
    // Online gateways do not await waitForIdle. Observe this rejection now,
    // even when no later message ever arrives to chain another drain.
    rt.drainPromise = prev
      .then(() => this.drainQueue(chatId, epochId))
      .catch(error => log.error('Room queue failed', { chatId, epochId, error: String(error) }));
  }

  private async drainQueue(chatId: string, epochId: number): Promise<void> {
    const rt = this.getRuntime(chatId);
    if (rt.running) return;
    rt.running = true;
    let attempts = 0;

    try {
      while (rt.queue.length > 0) {
        const state = this.ensureRoomState(chatId);
        if (state.paused || state.epochId !== epochId) {
          log.debug('Stopping drain due to pause or epoch change', {
            chatId,
            expectedEpoch: epochId,
            currentEpoch: state.epochId,
            paused: state.paused,
          });
          return;
        }

        if (++attempts > Math.max(12, state.maxAutoTurns * 3)) {
          rt.queue = [];
          await this.transport.sendNotice(chatId, this.getPrimaryBotId(chatId), '已达到本轮调用上限，待办已保留。使用 /pending 查看。');
          return;
        }
        if (rt.autoTurnCount >= state.maxAutoTurns) {
          rt.queue = [];
          await this.transport.sendNotice(
            chatId,
            this.getPrimaryBotId(chatId),
            `已自主讨论 **${state.maxAutoTurns} 轮**，先暂停等 ${this.config.room.bossName} 定夺。回复 \`继续\` 可继续讨论，\`总结\` 可汇总结论，或直接下达下一步指令。`,
            { replyToMessageId: rt.lastBossMessageId, title: '讨论已自动收口' },
          );
          return;
        }

        // Only direct multi-mentions form a parallel wave. Claim and build all
        // contexts synchronously before starting any adapter, so peers receive
        // the same published-message snapshot. Respect the existing turn cap.
        const first = rt.queue.shift()!;
        const wave = [first];
        if (first.parallel) {
          const available = Math.max(1, Math.min(state.maxAutoTurns - rt.autoTurnCount,
            Math.max(12, state.maxAutoTurns * 3) - attempts + 1));
          while (wave.length < available && rt.queue[0]?.parallel &&
            rt.queue[0].userMessageId === first.userMessageId) {
            wave.push(rt.queue.shift()!);
          }
          attempts += wave.length - 1;
        }
        const enabled = wave.filter(request => this.config.bots[request.botId]?.enabled && this.adapters[request.botId]);
        const parallel = enabled.length > 1;
        const prepared: { context: TurnContext; session?: string; turnId: string; abort: AbortController }[] = [];
        for (const request of enabled) {
          request.parallel = parallel;
          const outstanding = this.store.handoffs.list(chatId).filter(x =>
            x.status === 'pending' && x.target === request.botId && x.mode === state.mode);
          request.handoffs = outstanding.slice(0, 3);
          request.peerIds = [...new Set(request.handoffs.filter(x => x.sender !== 'boss').map(x => x.source))];
          const requeue = () => {
            if (!rt.queue.some(x => x.botId === request.botId)) {
              rt.queue.unshift({ ...request, parallel: false, handoffs: [], peerIds: [] });
            }
          };
          if (outstanding.length > 3) requeue();
          const id = this.store.getAgentSession(chatId, request.botId);
          const session = id && this.adapters[request.botId].hasSession?.(id) !== false ? id : undefined;
          let context = buildTurnContext(this.store, chatId, request, !session);
          while (request.handoffs.length > 1 &&
            !this.planTurn(chatId, structuredClone(context), session).fit(state.cwd)) {
            requeue();
            request.handoffs.pop();
            request.peerIds = [...new Set(request.handoffs.filter(x => x.sender !== 'boss').map(x => x.source))];
            context = buildTurnContext(this.store, chatId, request, !session);
          }
          const turnId = randomUUID();
          context.delivery.turnId = turnId;
          context.delivery.handoffIds = request.handoffs.map(x => x.id);
          prepared.push({ context, session, turnId, abort: new AbortController() });
        }
        // Claim all jobs atomically. If preparation fails, no sibling job can
        // be left running without its adapter.
        this.store.transaction(() => {
          for (const { context, turnId } of prepared) {
            this.store.handoffs.start(turnId, chatId, context.request.botId, epochId, state.mode,
              context.delivery.through, context.board?.revision, context.request.handoffs!);
          }
        });
        for (const { context, abort } of prepared) rt.activeTurns.set(context.request.botId, abort);
        // Wait for every sibling before processing newly queued peer handoffs,
        // even when one adapter or transport throws unexpectedly.
        const results = await Promise.allSettled(prepared.map(async ({ context, session, turnId, abort }) => {
          try {
            await this.executeBotTurn(chatId, epochId, context, abort, session);
          } finally {
            rt.activeTurns.delete(context.request.botId);
            this.store.transaction(() => this.store.handoffs.finish(turnId, 'interrupted'));
          }
        }));
        for (const result of results) {
          if (result.status === 'rejected') log.error('Agent turn failed unexpectedly', { chatId, error: String(result.reason) });
        }
      }
    } finally {
      rt.running = false;
      rt.activeTurns.clear();
    }
  }

  private planTurn(chatId: string, context: TurnContext, sessionId?: string) {
    const { botId, instruction } = context.request;
    const bot = this.config.bots[botId];
    const { driver } = this.adapters[botId];
    const state = this.ensureRoomState(chatId);
    const systemPrompt = buildSystemPrompt(bot, this.config, state.mode);
    const tools = this.config.room.historyTools !== false && context.board;
    const native = tools && driver === 'openai-compatible' && bot.enableReadTools;
    const mcp = tools && ['claude-cli', 'codex-exec'].includes(driver);
    const fallback = tools && state.mode === 'discuss' && ['codex-cli', 'codex-app-server', 'agy-cli'].includes(driver);
    const budget = this.config.room.contextTokens ?? 8000;
    const overhead = (native || mcp ? JSON.stringify(historyTools) : '') +
      (driver === 'openai-compatible' || (driver === 'claude-cli' && !sessionId) ? systemPrompt : '');
    const fit = (effectiveCwd: string, worktreeBranch?: string) => fitContext(context, () =>
      buildIncrementalPrompt({
        bot, config: this.config, state, effectiveCwd, worktreeBranch, unseenMessages: context.messages,
        context, hasExistingSession: Boolean(sessionId), extraInstruction: instruction,
      }) + (context.request.parallel && state.mode === 'work' && !worktreeBranch
        ? '\n[并发执行提醒] 同批 Agent 可能访问同一工作目录。只修改自己明确负责的文件，避免覆盖其他成员的改动；先检查当前文件及 Git 状态。'
        : '') + (fallback ? '\n' + lookupHint : ''), budget, overhead);
    return { systemPrompt, tools, native, mcp, fallback, fit };
  }

  private async executeBotTurn(
    chatId: string,
    epochId: number,
    context: TurnContext,
    abortController: AbortController,
    existingSessionId?: string,
  ): Promise<void> {
    const { request, messages: unseenMessages, delivery } = context;
    const { botId, instruction: extraInstruction } = request;
    const turnId = delivery.turnId!;
    const rt = this.getRuntime(chatId);
    const bot = this.config.bots[botId];
    const adapter = this.adapters[botId];
    const state = this.ensureRoomState(chatId);

    const { systemPrompt, tools, native, mcp, fallback, fit } = this.planTurn(chatId, context, existingSessionId);
    const overflow = async () => {
      this.store.transaction(() => {
        this.store.handoffs.finish(turnId, 'context_overflow');
        this.store.recordDelivery(chatId, botId, { ...delivery, outcome: 'context_overflow' });
      });
      await this.transport.sendNotice(chatId, botId, '必选输入超出本轮预算，未调用模型。请缩短请求或拆分引用内容。');
    };

    if (abortController.signal.aborted) return;
    // Resolve effective working directory (isolated Git worktree when enabled in `work` mode)
    let effectiveCwd = state.cwd;
    let worktreeBranch: string | undefined;
    if (!fit(effectiveCwd, worktreeBranch)) return overflow();
    if (state.worktreeEnabled && state.mode === 'work') {
      try {
        const wt = await this.worktrees.ensureBotWorktree(state.cwd, chatId, botId);
        effectiveCwd = wt.path;
        worktreeBranch = wt.branch;
      } catch (err) {
        log.warn('Falling back to shared cwd because worktree creation failed', {
          chatId,
          botId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // A shared-directory diff from a concurrent wave cannot isolate an Agent's
    // contribution. Keep explicit public reports, skip automatic Git evidence.
    const baseline = state.mode === 'work' && context.board && (!request.parallel || worktreeBranch)
      ? await beginEvidence(effectiveCwd) : undefined;
    const isStale = () => {
      const current = this.ensureRoomState(chatId);
      return current.epochId !== epochId || current.paused || current.mode !== state.mode ||
        current.cwd !== state.cwd || current.worktreeEnabled !== state.worktreeEnabled;
    };
    if (isStale() || abortController.signal.aborted) return;

    const prompt = fit(effectiveCwd, worktreeBranch);
    if (!prompt) return overflow();
    // Repeated task anchors carry text and attachment paths. Avoid resending the
    // same binary image on every resumed turn unless the user explicitly cites it.
    const unseenAttachments: Attachment[] = unseenMessages
      .filter(m => !existingSessionId || m.id > delivery.after || m.id === request.parentId)
      .flatMap(m => m.attachments ?? []);

    const trace: string[] = [];
    delivery.queries = trace;
    const history = tools && (native || mcp || fallback) ? this.store.queries({
      chat: chatId, bot: botId, task: tools.taskId, epoch: epochId, through: delivery.through,
      revision: tools.revision, turn: turnId, trace,
    }) : undefined;

    // A model timeout still needs a failure notice. A room interruption
    // cancels both the model and any remaining publication work.
    const timeout = new AbortController();
    const modelSignal = AbortSignal.any([abortController.signal, timeout.signal]);
    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      log.warn('Agent turn timed out', { chatId, botId, timeoutMs: bot.timeoutMs });
      timeout.abort();
    }, bot.timeoutMs);

    const streamRef: { current: TurnStreamHandle | null } = { current: null };
    let accumulated = '';
    let finalText: string | undefined;
    let pendingSessionId: string | undefined;
    let failed = false;
    let failure: AgentFailure | undefined;
    const noteFailure = (message: string) => {
      failed = true;
      const detail = describeAgentFailure(message);
      if (!failure || failure.code === 'unknown') failure = detail;
      log.warn('Agent execution failed', { chatId, botId, driver: adapter.driver, ...detail });
      // Raw upstream errors may include private data; debug logs stay local.
      log.debug('Agent backend error detail', { chatId, botId, error: message.slice(0, 1000) });
    };
    const replyToMessageId = rt.lastBossMessageId;

    const ensureStream = async (status?: string) => {
      if (!streamRef.current) {
        streamRef.current = await this.transport.startTurnStream(chatId, botId, {
          replyToMessageId,
          status,
        });
      }
      return streamRef.current;
    };

    const { model: effectiveModel, reasoningEffort: effectiveEffort } =
      this.getEffectiveModelAndEffort(chatId, botId);

    let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
    try {
      if (mcp && history) {
        try { bridge = await openBridge(history); }
        catch { log.warn('History bridge unavailable, using selected messages only', { botId }); }
      }
      if (modelSignal.aborted || isStale()) return;
      for await (const event of historyTurn(adapter, {
        history: native ? history : undefined,
        historyMcp: bridge?.config,
        prompt,
        systemPrompt,
        sessionId: existingSessionId,
        cwd: effectiveCwd,
        mode: state.mode,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        attachments: unseenAttachments,
        signal: modelSignal,
      }, fallback ? history : undefined)) {
        if (this.ensureRoomState(chatId).epochId !== epochId || modelSignal.aborted) {
          break;
        }

        if (event.type === 'session' && event.sessionId) {
          pendingSessionId = event.sessionId;
        } else if (event.type === 'tool_start' && event.toolName) {
          const handle = await ensureStream(`正在调用工具：${event.toolName}`);
          const preview = accumulated || `_正在查看项目 \`${state.cwd}\` · 调用 \`${event.toolName}\`…_`;
          if (isStale() || modelSignal.aborted) break;
          await handle.update(preview, `工具：${event.toolName}`);
        } else if (event.type === 'delta' && event.text) {
          accumulated += event.text;
          if (!mightStillBePassPrefix(accumulated)) {
            const handle = await ensureStream('正在回复…');
            if (isStale() || modelSignal.aborted) break;
            await handle.update(accumulated, '正在输出…');
          }
        } else if (event.type === 'final' && event.text !== undefined) {
          finalText = event.text;
        } else if (event.type === 'error') {
          noteFailure(event.text ?? 'Unknown adapter error');
        }
      }
    } catch (err) {
      if (!modelSignal.aborted) {
        noteFailure(err instanceof Error ? err.message : String(err));
      }
    } finally {
      bridge?.close();
      clearTimeout(timeoutHandle);
    }

    const cancelled = () => isStale() || abortController.signal.aborted;
    if (cancelled()) {
      await streamRef.current?.cancel('（本轮已中止）');
      return;
    }

    // A delta is a preview only. Adapters must explicitly confirm successful completion.
    const resolvedText = finalText?.trim();
    if (timedOut || failed || !resolvedText || resolvedText.startsWith('[查询]')) {
      const outcome = timedOut ? 'timeout' : failed ? 'error' : 'empty';
      this.store.transaction(() => {
        this.store.handoffs.finish(turnId, outcome);
        this.store.recordDelivery(chatId, botId, { ...delivery, outcome, ...(outcome === 'error' && failure ? { failure } : {}) });
      });
      const reason = timedOut ? '执行超时' : failed ? '执行出错' : '未收到完整回复';
      try {
        const handle = await ensureStream(reason);
        if (cancelled()) return handle.cancel();
        const explanation = !timedOut && failure ? `\n\n${failure.summary}` : '';
        const pending = delivery.handoffIds?.length
          ? `\n\n待办已保留。请先核对执行结果，恢复后使用 ${delivery.handoffIds.map(id => '`/resume H' + id + '`').join('、')} 重试。`
          : '\n\n请先核对执行结果，排除问题后再发送请求。';
        await handle.finish(`${reason}，未确认本轮请求。${explanation}${pending}`, '未完成', abortController.signal);
      } catch (err) {
        log.error('Could not display failed turn', { chatId, botId, error: String(err) });
      }
      return;
    }

    const acknowledge = (outcome: 'pass' | 'completed') => {
      this.store.recordDelivery(chatId, botId, { ...delivery, outcome });
      this.store.setBotCursor(chatId, botId, delivery.through);
      if (pendingSessionId) this.store.setAgentSession(chatId, botId, pendingSessionId);
    };
    if (isPassResponse(resolvedText)) {
      await streamRef.current?.cancel();
      if (!cancelled()) this.store.transaction(() => {
        this.store.handoffs.finish(turnId, 'pass');
        acknowledge('pass');
      });
      return;
    }

    const gitEvidence = baseline ? await finishEvidence(effectiveCwd, baseline, worktreeBranch) : undefined;
    if (cancelled()) return streamRef.current?.cancel('（本轮已中止）');
    let sentFeishuMessageId: string | undefined;
    try {
      const handle = await ensureStream('回复完成');
      if (cancelled()) return handle.cancel();
      this.store.handoffs.publishing(turnId, resolvedText, handle.externalId);
      sentFeishuMessageId = await handle.finish(resolvedText, '已回复', abortController.signal);
    } catch (err) {
      if (cancelled()) return;
      this.store.transaction(() => {
        this.store.handoffs.finish(turnId, 'publish_failed');
        this.store.recordDelivery(chatId, botId, { ...delivery, outcome: 'publish_failed' });
      });
      log.error('Reply publication failed', { chatId, botId, error: String(err) });
      return;
    }
    if (cancelled()) return;

    const addressed = extraInstruction ? [] : this.parseRequests(resolvedText).filter(x => x.target !== botId);
    const targets = dedupeBotIds(addressed.map(x => x.target));
    this.store.transaction(() => {
      const saved = this.store.appendMessage({
        chatId, feishuMessageId: sentFeishuMessageId, senderRole: botId,
        senderName: bot.displayName, content: resolvedText, mentions: targets, epochId,
      });
      if (context.board) this.store.board.recordReply(context.board, saved, gitEvidence, request.parallel);
      this.store.handoffs.finish(turnId, 'completed', saved);
      this.store.handoffs.add(saved, state.mode, addressed, request.peerIds.at(-1) ?? request.userMessageId);
      this.store.handoffs.blockDisabled(chatId, this.getAllEnabledBotIds());
      acknowledge('completed');
    });
    rt.autoTurnCount += 1;

    // Persist first, even when the last allowed speaker delegates to a bench agent.
    const peers = targets.filter(id => this.config.bots[id]?.enabled && this.adapters[id]);
    const remaining = rt.queue.filter(x => !peers.includes(x.botId));
    rt.queue = [...peers.map(target => ({
      botId: target, userMessageId: request.userMessageId, parentId: request.parentId, peerIds: [],
    })), ...remaining];
  }
}

function dedupeBotIds(ids: BotId[]): BotId[] {
  return Array.from(new Set(ids));
}
