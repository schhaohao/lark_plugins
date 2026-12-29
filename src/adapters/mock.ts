import type { AgentAdapter, AgentTurnEvent, AgentTurnParams, BotId } from '../types.js';

export type MockResponder = (
  botId: BotId,
  params: AgentTurnParams,
  turnIndex: number,
) => Promise<string> | string;

/**
 * Deterministic mock adapter for automated tests and zero-cost local simulation (`npm run dev:mock`).
 */
export class MockAdapter implements AgentAdapter {
  public readonly driver = 'mock' as const;
  private turnCount = 0;

  constructor(
    public readonly id: BotId,
    private readonly responder?: MockResponder,
    private readonly delayMs = 40,
  ) {}

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    this.turnCount += 1;
    const sessionId = params.sessionId || `mock-session-${this.id}`;
    yield { type: 'session', sessionId };

    const text = this.responder
      ? await this.responder(this.id, params, this.turnCount)
      : defaultMockReply(this.id, this.turnCount);

    // Stream in small chunks so streaming & abort behavior can be tested realistically
    const chunks = splitChunks(text, 24);
    for (const chunk of chunks) {
      if (params.signal.aborted) return;
      if (this.delayMs > 0) {
        await sleep(this.delayMs, params.signal);
      }
      if (params.signal.aborted) return;
      yield { type: 'delta', text: chunk };
    }

    if (!params.signal.aborted) {
      yield { type: 'final', text };
    }
  }
}

function defaultMockReply(botId: BotId, turnIndex: number): string {
  if (turnIndex > 1) return '[PASS]';
  if (botId === 'claude') {
    return '从架构层面看，建议把状态机和飞书传输层彻底解耦，用 SQLite 做本地消息总线。@Codex 你看并发打断和边界条件怎么处理更稳？';
  }
  if (botId === 'codex') {
    return '同意解耦，但老板中途插话时会有竞态：旧子进程结束必须校验 `epoch_id` 再决定是否落库或发卡，超时也要配 `AbortController` 强杀。@AGY 你看怎么把讨论收敛给老板？';
  }
  if (botId === 'agy') {
    return '总结两位方案：1) SQLite GroupBus + 游标增量同步；2) `epoch_id` 抢占打断 + `[PASS]` 静默收敛。@老板 方向已对齐，回复 `/mode work` 即可分工开写代码。';
  }
  if (botId === 'deepseek') {
    return '从推理与成本角度补充：多群并发时把增量消息窗口压在最近 20 条以内，同时支持按群绑定独立工作目录，避免上下文污染。';
  }
  if (botId === 'grok') {
    return '唱个反调：如果群里超过 5 个下属，别让所有人都默认发言，留 3 个主力默认聊、其余人按 `@` 随叫随到才不刷屏。';
  }
  return `[${botId}] 已查看当前项目上下文并同步大家意见，目前无额外异议，随时待命执行分工。`;
}

function splitChunks(str: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out.length > 0 ? out : [''];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
