import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';
import {
  buildIncrementalPrompt,
  buildSystemPrompt,
  extractMentions,
  isPassResponse,
  mightStillBePassPrefix,
} from './prompts.js';
import type { HubStore } from './store.js';
import type {
  AgentAdapter,
  BotId,
  BossMessageInput,
  HubConfig,
  MessageTransport,
  RoomMode,
  TurnStreamHandle,
} from './types.js';

const log = createLogger('floor-controller');

interface ChatRuntime {
  queue: BotId[];
  autoTurnCount: number;
  running: boolean;
  activeAbort: AbortController | null;
  activeBot: BotId | null;
  lastBossMessageId?: string;
  extraInstructions: Map<BotId, string>;
  drainPromise: Promise<void> | null;
}

export class FloorController {
  private readonly runtimes = new Map<string, ChatRuntime>();

  constructor(
    private readonly config: HubConfig,
    private readonly store: HubStore,
    private readonly adapters: Record<BotId, AgentAdapter>,
    private readonly transport: MessageTransport,
  ) {}

  private getEnabledBotIds(): BotId[] {
    return this.config.room.defaultOrder.filter((id) => this.config.bots[id]?.enabled);
  }

  private getPrimaryBotId(): BotId {
    const preferred = this.config.feishu.primaryListener;
    if (this.config.bots[preferred]?.enabled) return preferred;
    return this.getEnabledBotIds()[0] ?? 'agy';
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
        extraInstructions: new Map(),
        drainPromise: null,
      };
      this.runtimes.set(chatId, rt);
    }
    return rt;
  }

  private ensureRoomState(chatId: string) {
    return this.store.getOrCreateRoomState(chatId, {
      cwd: this.config.workspace.defaultCwd,
      mode: this.config.workspace.defaultMode,
      maxAutoTurns: this.config.room.maxAutoTurns,
    });
  }

  async waitForIdle(chatId: string): Promise<void> {
    const rt = this.runtimes.get(chatId);
    if (rt?.drainPromise) {
      await rt.drainPromise;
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
    if (!text) return;

    const state = this.ensureRoomState(chatId);
    const rt = this.getRuntime(chatId);
    rt.lastBossMessageId = input.messageId;

    // 1. Check built-in slash / natural commands first
    const handledCommand = await this.tryHandleCommand(chatId, text, input.messageId);
    if (handledCommand) return;

    // 2. Boss preemption: bump epoch, abort any active stale agent run, reset queue & turn counter
    const nextEpoch = this.store.bumpEpoch(chatId);
    this.store.updateRoomState(chatId, { paused: false });
    rt.queue = [];
    rt.extraInstructions.clear();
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
    ]).filter((id) => this.config.bots[id]?.enabled);

    // 4. Append Boss message into shared GroupBus transcript
    this.store.appendMessage({
      chatId,
      feishuMessageId: input.messageId,
      senderRole: 'boss',
      senderName: input.senderName || this.config.room.bossName,
      content: text,
      mentions: combinedMentions,
      epochId: nextEpoch,
    });

    // 5. Enqueue speakers: explicit @mentions first, otherwise default sequential order
    const targets = combinedMentions.length > 0 ? combinedMentions : this.getEnabledBotIds();
    rt.queue.push(...targets);

    log.info('Queued agents for Boss message', {
      chatId,
      epochId: nextEpoch,
      targets,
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

    // Stop / Pause
    if (lower === '/stop' || text === '停' || text === '暂停' || text === '闭嘴') {
      const nextEpoch = this.store.bumpEpoch(chatId);
      this.store.updateRoomState(chatId, { paused: true });
      rt.queue = [];
      rt.extraInstructions.clear();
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
      rt.queue = [...this.getEnabledBotIds()];
      rt.autoTurnCount = 0;
      rt.extraInstructions.clear();
      this.store.appendMessage({
        chatId,
        feishuMessageId: replyToMessageId,
        senderRole: 'boss',
        senderName: this.config.room.bossName,
        content: '请各位继续刚才的讨论并推动收敛。',
        mentions: [],
        epochId: nextEpoch,
      });
      this.scheduleDrain(chatId, nextEpoch);
      return true;
    }

    // Summary
    if (lower === '/summary' || text === '总结') {
      const nextEpoch = this.store.bumpEpoch(chatId);
      this.store.updateRoomState(chatId, { paused: false });
      rt.queue = [primaryBot];
      rt.autoTurnCount = 0;
      rt.extraInstructions.set(
        primaryBot,
        '请用精炼的结构化要点总结群里刚才的讨论：1) 达成共识的结论；2) 尚未解决的分歧；3) 建议老板拍板的下一步分工。不要再 @ 同事。',
      );
      rt.activeAbort?.abort();
      this.store.appendMessage({
        chatId,
        feishuMessageId: replyToMessageId,
        senderRole: 'boss',
        senderName: this.config.room.bossName,
        content: '请总结一下刚才大家的讨论结论和待拍板事项。',
        mentions: [primaryBot],
        epochId: nextEpoch,
      });
      this.scheduleDrain(chatId, nextEpoch);
      return true;
    }

    // Mode switch: /mode discuss | work
    const modeMatch = /^\/mode\s+(discuss|work)$/i.exec(text);
    if (modeMatch) {
      const mode = modeMatch[1].toLowerCase() as RoomMode;
      this.store.updateRoomState(chatId, { mode });
      const desc =
        mode === 'discuss'
          ? '讨论模式（只读代码库，禁止修改文件）'
          : '执行模式（已授权下属在当前工作目录修改代码与运行命令）';
      await this.transport.sendNotice(chatId, primaryBot, `已切换为 **${desc}**。`, {
        replyToMessageId,
        title: '模式已切换',
      });
      return true;
    }

    // Change working directory: /cwd <dir>
    const cwdMatch = /^\/cwd\s+(.+)$/i.exec(text);
    if (cwdMatch) {
      const target = path.resolve(state.cwd, cwdMatch[1].trim());
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        await this.transport.sendNotice(
          chatId,
          primaryBot,
          `目录不存在或不是文件夹：\`${target}\``,
          { replyToMessageId, title: '切换目录失败' },
        );
        return true;
      }
      this.store.updateRoomState(chatId, { cwd: target });
      await this.transport.sendNotice(chatId, primaryBot, `当前群工作目录已切换为：\`${target}\``, {
        replyToMessageId,
        title: '工作目录已更新',
      });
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
      await this.transport.sendNotice(chatId, primaryBot, `自主讨论轮数上限已调整为 **${n} 轮**。`, {
        replyToMessageId,
        title: '参数已更新',
      });
      return true;
    }

    // Reset sessions: /new or /reset
    if (lower === '/new' || lower === '/reset') {
      const nextEpoch = this.store.bumpEpoch(chatId);
      rt.queue = [];
      rt.extraInstructions.clear();
      rt.autoTurnCount = 0;
      rt.activeAbort?.abort();
      this.store.clearRoomSessions(chatId);
      this.store.advanceAllCursorsToLatest(chatId, this.getEnabledBotIds());
      await this.transport.sendNotice(
        chatId,
        primaryBot,
        `已重置 3 位下属的会话上下文（epoch #${nextEpoch}），开启全新话题。`,
        { replyToMessageId, title: '会话已重置' },
      );
      return true;
    }

    // Status: /status
    if (lower === '/status') {
      const enabled = this.getEnabledBotIds();
      const sessionLines = enabled.map((id) => {
        const sid = this.store.getAgentSession(chatId, id);
        const cursor = this.store.getBotCursor(chatId, id);
        const bot = this.config.bots[id];
        return `- **${bot.displayName}**：session=\`${sid ? sid.slice(0, 12) + '…' : '未建立'}\`，已读游标=#${cursor}`;
      });
      const summary = [
        `- **模式**：\`${state.mode}\`（${state.mode === 'discuss' ? '只读讨论' : '授权执行'}）`,
        `- **工作目录**：\`${state.cwd}\``,
        `- **自主轮数上限**：${state.maxAutoTurns} 轮（本轮已进行 ${rt.autoTurnCount} 轮）`,
        `- **状态**：${state.paused ? '已暂停' : rt.activeBot ? `正在发言：${rt.activeBot}` : '空闲'}`,
        ...sessionLines,
      ].join('\n');
      await this.transport.sendNotice(chatId, primaryBot, summary, {
        replyToMessageId,
        title: '当前 4 人群状态',
      });
      return true;
    }

    // Help: /help
    if (lower === '/help') {
      const help = [
        `**4 人研发群快捷指令**`,
        `- 直接发消息（无需 @）：3 位下属依次有序讨论`,
        `- \`@Claude\` / \`@Codex\` / \`@AGY\`：只点名指定下属回复`,
        `- \`停\` 或 \`/stop\`：立刻中止当前思考并清空讨论队列`,
        `- \`继续\` 或 \`/continue\`：放行下一轮自由讨论`,
        `- \`总结\` 或 \`/summary\`：汇总讨论结论与待拍板事项`,
        `- \`/mode discuss\` | \`/mode work\`：切换只读讨论 / 授权改代码模式`,
        `- \`/cwd <路径>\`：切换工作目录`,
        `- \`/rounds <1-30>\`：调整自主讨论轮数上限`,
        `- \`/new\`：重置三方会话开启新话题`,
        `- \`/status\`：查看当前群状态与会话信息`,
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

        const botId = rt.queue.shift()!;
        const bot = this.config.bots[botId];
        if (!bot?.enabled) continue;

        const cursor = this.store.getBotCursor(chatId, botId);
        const unseen = this.store.getMessagesSince(chatId, cursor, 40);
        if (unseen.length === 0) {
          log.debug('Skipping bot with no unseen messages', { chatId, botId, cursor });
          continue;
        }

        const extraInstruction = rt.extraInstructions.get(botId);
        rt.extraInstructions.delete(botId);

        await this.executeBotTurn(chatId, epochId, botId, unseen, extraInstruction);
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
    botId: BotId,
    unseenMessages: ReturnType<HubStore['getMessagesSince']>,
    extraInstruction?: string,
  ): Promise<void> {
    const rt = this.getRuntime(chatId);
    const bot = this.config.bots[botId];
    const adapter = this.adapters[botId];
    const state = this.ensureRoomState(chatId);
    const existingSessionId = this.store.getAgentSession(chatId, botId);

    const prompt = buildIncrementalPrompt({
      bot,
      config: this.config,
      state,
      unseenMessages,
      hasExistingSession: Boolean(existingSessionId),
      extraInstruction,
    });
    const systemPrompt = buildSystemPrompt(bot, this.config, state.mode);

    const abortController = new AbortController();
    rt.activeAbort = abortController;
    rt.activeBot = botId;

    const timeoutHandle = setTimeout(() => {
      log.warn('Agent turn timed out', { chatId, botId, timeoutMs: bot.timeoutMs });
      abortController.abort();
    }, bot.timeoutMs);

    const streamRef: { current: TurnStreamHandle | null } = { current: null };
    let accumulated = '';
    let finalText = '';
    let errorMessage = '';
    const latestUnseenId = unseenMessages[unseenMessages.length - 1]?.id ?? 0;

    const ensureStream = async (status?: string) => {
      if (!streamRef.current) {
        streamRef.current = await this.transport.startTurnStream(chatId, botId, {
          replyToMessageId: rt.lastBossMessageId,
          status,
        });
      }
      return streamRef.current;
    };

    try {
      for await (const event of adapter.runTurn({
        prompt,
        systemPrompt,
        sessionId: existingSessionId,
        cwd: state.cwd,
        mode: state.mode,
        signal: abortController.signal,
      })) {
        if (this.ensureRoomState(chatId).epochId !== epochId || abortController.signal.aborted) {
          break;
        }

        if (event.type === 'session' && event.sessionId) {
          this.store.setAgentSession(chatId, botId, event.sessionId);
        } else if (event.type === 'tool_start' && event.toolName) {
          const handle = await ensureStream(`正在调用工具：${event.toolName}`);
          const preview = accumulated || `_正在查看仓库 / 调用 \`${event.toolName}\`…_`;
          await handle.update(preview, `工具：${event.toolName}`);
        } else if (event.type === 'delta' && event.text) {
          accumulated += event.text;
          if (!mightStillBePassPrefix(accumulated)) {
            const handle = await ensureStream('正在回复…');
            await handle.update(accumulated, '正在输出…');
          }
        } else if (event.type === 'final' && event.text !== undefined) {
          finalText = event.text;
        } else if (event.type === 'error' && event.text) {
          errorMessage = event.text;
        }
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        errorMessage = err instanceof Error ? err.message : String(err);
        log.error('Agent adapter threw error', { chatId, botId, error: errorMessage });
      }
    } finally {
      clearTimeout(timeoutHandle);
    }

    // Re-check epoch after async execution to prevent stale replies after Boss preemption
    const latestState = this.ensureRoomState(chatId);
    if (latestState.epochId !== epochId || latestState.paused) {
      if (streamRef.current) {
        await streamRef.current.cancel('（老板已插话，本条回复已中止）');
      }
      log.info('Discarded stale agent turn after Boss preemption', {
        chatId,
        botId,
        turnEpoch: epochId,
        currentEpoch: latestState.epochId,
      });
      return;
    }

    const resolvedText = (finalText || accumulated).trim();

    if (errorMessage && !resolvedText) {
      const handle = await ensureStream('执行出错');
      await handle.finish(`执行异常：\`${errorMessage}\``, '出错');
      this.store.setBotCursor(chatId, botId, latestUnseenId);
      return;
    }

    // Handle [PASS] silent convergence
    if (!resolvedText || isPassResponse(resolvedText)) {
      if (streamRef.current) {
        await streamRef.current.cancel();
      }
      this.store.setBotCursor(chatId, botId, latestUnseenId);
      log.info('Agent chose [PASS] (silent)', { chatId, botId, latestUnseenId });
      return;
    }

    // Publish real response
    const handle = await ensureStream('回复完成');
    const sentFeishuMessageId = await handle.finish(resolvedText, '已回复');

    const extracted = extractMentions(resolvedText, this.config.bots, this.config.room.bossName);
    const savedMsg = this.store.appendMessage({
      chatId,
      feishuMessageId: sentFeishuMessageId,
      senderRole: botId,
      senderName: bot.displayName,
      content: resolvedText,
      mentions: extracted.bots,
      epochId,
    });

    // Advance this bot's cursor past its own newly appended message
    this.store.setBotCursor(chatId, botId, savedMsg.id);
    rt.autoTurnCount += 1;

    // Peer handoff: if this bot explicitly @mentioned colleagues, prioritize them next
    const handedOffColleagues = extracted.bots.filter(
      (targetId) => targetId !== botId && this.config.bots[targetId]?.enabled,
    );
    if (handedOffColleagues.length > 0 && rt.autoTurnCount < latestState.maxAutoTurns) {
      const remaining = rt.queue.filter((id) => !handedOffColleagues.includes(id));
      rt.queue = [...handedOffColleagues, ...remaining];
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
