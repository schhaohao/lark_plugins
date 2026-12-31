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
  queue: TurnRequest[];
  autoTurnCount: number;
  running: boolean;
  activeAbort: AbortController | null;
  activeBot: BotId | null;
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
  ) {}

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

  private getPrimaryBotId(): BotId {
    const preferred = this.config.feishu.primaryListener;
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
        queue: [],
        autoTurnCount: 0,
        running: false,
        activeAbort: null,
        activeBot: null,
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

  stopAll(): void {
    for (const rt of this.runtimes.values()) {
      rt.queue = [];
      rt.activeAbort?.abort();
    }
  }

  async handleBossMessage(input: BossMessageInput): Promise<void> {
    const { chatId } = input;
    const text = input.text.trim();
    const attachments = input.attachments ?? [];
    if (!text && attachments.length === 0) return;

    const state = this.ensureRoomState(chatId);
    const rt = this.getRuntime(chatId);

    // 1. Check built-in slash / natural commands first (when text is present)
    if (text) {
      const handledCommand = await this.tryHandleCommand(chatId, text, input.messageId);
      if (handledCommand) return;
    }

    rt.lastBossMessageId = input.messageId;
    // 2. Boss preemption: bump epoch, abort any active stale agent run, reset queue & turn counter
    const nextEpoch = this.store.bumpEpoch(chatId);
    this.store.updateRoomState(chatId, { paused: false });
    rt.queue = [];
    rt.autoTurnCount = 0;
    if (rt.activeAbort) {
      log.info('Boss interrupted active agent turn', {
        chatId,
        interruptedBot: rt.activeBot,
        nextEpoch,
      });
      rt.activeAbort.abort();
    }

    // 3. Parse mentions (combine Feishu structured @mentions and text @mentions)
    const textMentions = extractMentions(text, this.config.bots, this.config.room.bossName);
    const combinedMentions = dedupeBotIds([
      ...(input.explicitMentions ?? []),
      ...textMentions.bots,
    ]).filter((id) => this.config.bots[id]?.enabled && Boolean(this.adapters[id]));

    // 4. Append Boss message into shared GroupBus transcript
    const contentToStore =
      text || `（发送了 ${attachments.length} 个附件，请查看并分析）`;
    const user = this.store.transaction(() => {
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
      return message;
    });

    // 5. Enqueue speakers: explicit @mentions first (can wake bench agents too!), otherwise room defaultSpeakers
    const targets =
      combinedMentions.length > 0 ? combinedMentions : this.getDefaultSpeakersForRoom(chatId);
    const parentId = input.parentMessageId ? this.store.resolveParent(chatId, input.parentMessageId) : undefined;
    rt.queue = targets.map(botId => ({
      botId, userMessageId: user.id, parentId, missingParent: Boolean(input.parentMessageId && !parentId), peerIds: [],
    }));

    log.info('Queued agents for Boss message', {
      chatId,
      epochId: nextEpoch,
      targets,
      cwd: state.cwd,
      mode: state.mode,
    });

    this.scheduleDrain(chatId, nextEpoch);
  }

  private async tryHandleCommand(
    chatId: string,
    text: string,
    replyToMessageId?: string,
  ): Promise<boolean> {
    const lower = text.toLowerCase();
    const primaryBot = this.getPrimaryBotId();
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
          rt.activeAbort?.abort();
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
      rt.activeAbort?.abort();
      await this.transport.sendNotice(
        chatId,
        primaryBot,
        `收到，已暂停当前讨论并清空待发言队列（epoch #${nextEpoch}）。随时发新指令或发 \`继续\` 恢复。`,
        { replyToMessageId, title: '已暂停讨论' },
      );
      return true;
    }

    // Continue discussion after hitting round cap
    if (lower === '/continue' || text === '继续') {
      const nextEpoch = this.store.bumpEpoch(chatId);
      this.store.updateRoomState(chatId, { paused: false });
      rt.autoTurnCount = 0;
      rt.lastBossMessageId = replyToMessageId;
      const user = this.store.appendMessage({
        chatId,
        feishuMessageId: replyToMessageId,
        senderRole: 'boss',
        senderName: this.config.room.bossName,
        content: '请各位继续刚才的讨论并推动收敛。',
        mentions: [],
        epochId: nextEpoch,
      });
      rt.activeAbort?.abort();
      rt.queue = this.getDefaultSpeakersForRoom(chatId).map(botId => ({ botId, userMessageId: user.id, peerIds: [] }));
      this.scheduleDrain(chatId, nextEpoch);
      return true;
    }

    // Summary
    if (lower === '/summary' || text === '总结') {
      const nextEpoch = this.store.bumpEpoch(chatId);
      this.store.updateRoomState(chatId, { paused: false });
      rt.autoTurnCount = 0;
      rt.activeAbort?.abort();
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
        rt.activeAbort?.abort();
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
      rt.activeAbort?.abort();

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
      rt.activeAbort?.abort();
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

    const contextMatch = /^\/context(?:\s+(\S+))?$/i.exec(text);
    if (contextMatch) {
      const id = contextMatch[1] ? this.resolveBotByName(contextMatch[1]) : primaryBot;
      const d = id && this.store.latestDelivery(chatId, id);
      const body = id && d ? [
        `**${this.config.bots[id].displayName}** · ${d.outcome}`,
        ...(d.taskId ? [`任务 T${d.taskId} · 共享记录 v${d.boardRevision} · 条目 ${d.boardIds?.join(', ') || '无'}`] : []),
        `扫描范围 (#${d.after}, #${d.through}]，省略 ${d.omitted} 条背景消息`,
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
        `- **状态**：${state.paused ? '已暂停' : rt.activeBot ? `正在发言：${rt.activeBot}` : '空闲'}`,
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
        '- /board：查看任务共享记录，/board help 查看更新方法',
        '- /context [Agent]：查看最近一次输入的消息编号与省略数量',
        `- 直接发消息（无需 @）：本群主力下属依次有序讨论`,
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
    const next = prev
      .catch(() => {})
      .then(() => this.drainQueue(chatId, epochId));
    rt.drainPromise = next;
  }

  private async drainQueue(chatId: string, epochId: number): Promise<void> {
    const rt = this.getRuntime(chatId);
    if (rt.running) return;
    rt.running = true;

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

        if (rt.autoTurnCount >= state.maxAutoTurns) {
          rt.queue = [];
          await this.transport.sendNotice(
            chatId,
            this.getPrimaryBotId(),
            `已自主讨论 **${state.maxAutoTurns} 轮**，先暂停等 ${this.config.room.bossName} 定夺。回复 \`继续\` 可继续讨论，\`总结\` 可汇总结论，或直接下达下一步指令。`,
            { replyToMessageId: rt.lastBossMessageId, title: '讨论已自动收口' },
          );
          return;
        }

        const request = rt.queue.shift()!;
        if (!this.config.bots[request.botId]?.enabled || !this.adapters[request.botId]) continue;
        const id = this.store.getAgentSession(chatId, request.botId);
        const session = id && this.adapters[request.botId].hasSession?.(id) !== false ? id : undefined;
        const context = buildTurnContext(this.store, chatId, request, !session);
        await this.executeBotTurn(chatId, epochId, context, session);
      }
    } finally {
      rt.running = false;
      rt.activeBot = null;
      rt.activeAbort = null;
    }
  }

  private async executeBotTurn(
    chatId: string,
    epochId: number,
    context: TurnContext,
    existingSessionId?: string,
  ): Promise<void> {
    const { request, messages: unseenMessages, delivery } = context;
    const { botId, instruction: extraInstruction } = request;
    const rt = this.getRuntime(chatId);
    const bot = this.config.bots[botId];
    const adapter = this.adapters[botId];
    const state = this.ensureRoomState(chatId);

    // Resolve effective working directory (isolated Git worktree when enabled in `work` mode)
    let effectiveCwd = state.cwd;
    let worktreeBranch: string | undefined;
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

    const baseline = state.mode === 'work' && context.board ? await beginEvidence(effectiveCwd) : undefined;
    const isStale = () => {
      const current = this.ensureRoomState(chatId);
      return current.epochId !== epochId || current.paused || current.mode !== state.mode ||
        current.cwd !== state.cwd || current.worktreeEnabled !== state.worktreeEnabled;
    };
    if (isStale()) return;

    // Repeated task anchors carry text and attachment paths. Avoid resending the
    // same binary image on every resumed turn unless the user explicitly cites it.
    const unseenAttachments: Attachment[] = unseenMessages
      .filter(m => !existingSessionId || m.id > delivery.after || m.id === request.parentId)
      .flatMap(m => m.attachments ?? []);

    const prompt = buildIncrementalPrompt({
      bot,
      config: this.config,
      state,
      effectiveCwd,
      worktreeBranch,
      unseenMessages,
      context,
      hasExistingSession: Boolean(existingSessionId),
      extraInstruction,
    });
    const systemPrompt = buildSystemPrompt(bot, this.config, state.mode);

    const abortController = new AbortController();
    rt.activeAbort = abortController;
    rt.activeBot = botId;

    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      log.warn('Agent turn timed out', { chatId, botId, timeoutMs: bot.timeoutMs });
      abortController.abort();
    }, bot.timeoutMs);

    const streamRef: { current: TurnStreamHandle | null } = { current: null };
    let accumulated = '';
    let finalText: string | undefined;
    let pendingSessionId: string | undefined;
    let failed = false;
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

    try {
      for await (const event of adapter.runTurn({
        prompt,
        systemPrompt,
        sessionId: existingSessionId,
        cwd: effectiveCwd,
        mode: state.mode,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        attachments: unseenAttachments,
        signal: abortController.signal,
      })) {
        if (this.ensureRoomState(chatId).epochId !== epochId || abortController.signal.aborted) {
          break;
        }

        if (event.type === 'session' && event.sessionId) {
          pendingSessionId = event.sessionId;
        } else if (event.type === 'tool_start' && event.toolName) {
          const handle = await ensureStream(`正在调用工具：${event.toolName}`);
          const preview = accumulated || `_正在查看项目 \`${state.cwd}\` · 调用 \`${event.toolName}\`…_`;
          if (isStale() || abortController.signal.aborted) break;
          await handle.update(preview, `工具：${event.toolName}`);
        } else if (event.type === 'delta' && event.text) {
          accumulated += event.text;
          if (!mightStillBePassPrefix(accumulated)) {
            const handle = await ensureStream('正在回复…');
            if (isStale() || abortController.signal.aborted) break;
            await handle.update(accumulated, '正在输出…');
          }
        } else if (event.type === 'final' && event.text !== undefined) {
          finalText = event.text;
        } else if (event.type === 'error') {
          failed = true;
        }
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        failed = true;
        log.error('Agent adapter threw error', { chatId, botId, error: String(err) });
      }
    } finally {
      clearTimeout(timeoutHandle);
    }

    const cancelled = () => isStale() || (abortController.signal.aborted && !timedOut);
    if (cancelled()) {
      await streamRef.current?.cancel('（本轮已中止）');
      return;
    }

    // A delta is a preview only. Adapters must explicitly confirm successful completion.
    const resolvedText = finalText?.trim();
    if (timedOut || failed || !resolvedText) {
      const outcome = timedOut ? 'timeout' : failed ? 'error' : 'empty';
      this.store.recordDelivery(chatId, botId, { ...delivery, outcome });
      const reason = timedOut ? '执行超时' : failed ? '执行出错' : '未收到完整回复';
      try {
        const handle = await ensureStream(reason);
        if (cancelled()) return handle.cancel();
        await handle.finish(`${reason}，未确认本轮请求。请检查后重试。`, '未完成');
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
      if (!cancelled()) this.store.transaction(() => acknowledge('pass'));
      return;
    }

    const gitEvidence = baseline ? await finishEvidence(effectiveCwd, baseline, worktreeBranch) : undefined;
    if (cancelled()) return streamRef.current?.cancel('（本轮已中止）');
    let sentFeishuMessageId: string | undefined;
    try {
      const handle = await ensureStream('回复完成');
      if (cancelled()) return handle.cancel();
      sentFeishuMessageId = await handle.finish(resolvedText, '已回复');
    } catch (err) {
      if (!cancelled()) this.store.recordDelivery(chatId, botId, { ...delivery, outcome: 'publish_failed' });
      log.error('Reply publication failed', { chatId, botId, error: String(err) });
      return;
    }
    if (cancelled()) return;

    const extracted = extractMentions(resolvedText, this.config.bots, this.config.room.bossName);
    const savedMsg = this.store.transaction(() => {
      const saved = this.store.appendMessage({
        chatId, feishuMessageId: sentFeishuMessageId, senderRole: botId,
        senderName: bot.displayName, content: resolvedText, mentions: extracted.bots, epochId,
      });
      if (context.board) this.store.board.recordReply(context.board, saved, gitEvidence);
      acknowledge('completed');
      return saved;
    });
    rt.autoTurnCount += 1;

    // Peer handoff: if this bot explicitly @mentioned colleagues (including bench agents), prioritize them next
    const handedOffColleagues = extracted.bots.filter(
      (targetId) =>
        targetId !== botId &&
        this.config.bots[targetId]?.enabled &&
        Boolean(this.adapters[targetId]),
    );
    if (!extraInstruction && handedOffColleagues.length > 0 && rt.autoTurnCount < state.maxAutoTurns) {
      const remaining = rt.queue.filter(item => !handedOffColleagues.includes(item.botId));
      const handoffs = handedOffColleagues.map(target => {
        const pending = rt.queue.find(item => item.botId === target);
        return { ...request, botId: target, peerIds: [...(pending?.peerIds ?? []), savedMsg.id] };
      });
      rt.queue = [...handoffs, ...remaining];
      log.info('Peer handoff scheduled', {
        chatId,
        from: botId,
        to: handedOffColleagues,
        autoTurnCount: rt.autoTurnCount,
      });
    }
  }
}

function dedupeBotIds(ids: BotId[]): BotId[] {
  return Array.from(new Set(ids));
}
