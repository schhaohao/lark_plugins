import { createLogger } from '../logger.js';
import type {
  AgentAdapter,
  AgentTurnEvent,
  AgentTurnParams,
  BotConfig,
  ReasoningEffort,
} from '../types.js';
import { CodexAppServerAdapter } from './codex-app-server.js';
import { spawnJsonlProcess } from './runner.js';

const log = createLogger('codex-adapter');

export function mapCodexEffort(
  effort: ReasoningEffort,
): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' {
  if (effort === 'none') return 'minimal';
  if (effort === 'max') return 'xhigh';
  return effort;
}

export interface CodexParseState {
  sessionId?: string;
  lastMessageText: string;
  emittedFinal: boolean;
}

export function parseCodexJsonEvent(
  obj: Record<string, unknown>,
  state: CodexParseState,
): AgentTurnEvent[] {
  const events: AgentTurnEvent[] = [];
  const type = String(obj.type ?? '');

  if (type === 'thread.started' && typeof obj.thread_id === 'string') {
    state.sessionId = obj.thread_id;
    events.push({ type: 'session', sessionId: obj.thread_id });
    return events;
  }

  const item = obj.item as Record<string, unknown> | undefined;
  const itemType = typeof item?.type === 'string' ? item.type : '';

  if (type === 'item.started' && item) {
    if (
      itemType === 'command_execution' ||
      itemType === 'mcp_tool_call' ||
      itemType === 'file_change' ||
      itemType === 'web_search'
    ) {
      const label =
        typeof item.command === 'string'
          ? item.command.slice(0, 60)
          : typeof item.tool === 'string'
            ? item.tool
            : itemType;
      events.push({ type: 'tool_start', toolName: label });
    }
    return events;
  }

  if ((type === 'item.updated' || type === 'item.completed') && item && itemType === 'agent_message') {
    const text = extractCodexItemText(item);
    if (text) {
      if (text.startsWith(state.lastMessageText)) {
        const delta = text.slice(state.lastMessageText.length);
        state.lastMessageText = text;
        if (delta) events.push({ type: 'delta', text: delta });
      } else {
        const sep = state.lastMessageText ? '\n\n' : '';
        state.lastMessageText = state.lastMessageText + sep + text;
        events.push({ type: 'delta', text: sep + text });
      }
    }
    return events;
  }

  if (type === 'turn.completed') {
    if (state.lastMessageText) {
      state.emittedFinal = true;
      events.push({ type: 'final', text: state.lastMessageText });
    }
    return events;
  }

  if (type === 'turn.failed' || type === 'error') {
    const errObj = obj.error as Record<string, unknown> | string | undefined;
    const message =
      typeof errObj === 'string'
        ? errObj
        : typeof errObj?.message === 'string'
          ? errObj.message
          : typeof obj.message === 'string'
            ? obj.message
            : 'Codex execution failed';
    events.push({ type: 'error', text: message });
  }

  return events;
}

function extractCodexItemText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          return String((part as Record<string, unknown>).text);
        }
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  return '';
}

export class CodexExecAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'codex-exec' as const;

  constructor(private readonly botConfig: BotConfig) {
    this.id = botConfig.id;
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    const sandboxMode = params.mode === 'discuss' ? 'read-only' : 'workspace-write';
    const imageArgs: string[] = [];
    for (const att of params.attachments ?? []) {
      if (att.kind === 'image' && att.localPath) {
        imageArgs.push('-i', att.localPath);
      }
    }

    const effectiveModel = params.model ?? this.botConfig.model;
    const effectiveEffort = params.reasoningEffort ?? this.botConfig.reasoningEffort;
    const modelEffortArgs: string[] = [];
    if (effectiveModel) {
      modelEffortArgs.push('-m', effectiveModel);
    }
    if (effectiveEffort) {
      modelEffortArgs.push('-c', `model_reasoning_effort="${mapCodexEffort(effectiveEffort)}"`);
    }

    if (params.historyMcp) {
      modelEffortArgs.push('-c', 'mcp_servers.lark_history.command=' + JSON.stringify(params.historyMcp.command),
        '-c', 'mcp_servers.lark_history.args=' + JSON.stringify(params.historyMcp.args));
    }
    const args: string[] = [];

    if (params.sessionId) {
      args.push(
        'exec',
        'resume',
        '--json',
        '--skip-git-repo-check',
        '-c',
        `sandbox_mode="${sandboxMode}"`,
        ...modelEffortArgs,
        ...imageArgs,
        ...this.botConfig.extraArgs,
        params.sessionId,
        '-',
      );
    } else {
      args.push(
        'exec',
        '--json',
        '--skip-git-repo-check',
        '-s',
        sandboxMode,
        '-C',
        params.cwd,
        ...modelEffortArgs,
        ...imageArgs,
        ...this.botConfig.extraArgs,
        '-',
      );
    }

    const state: CodexParseState = {
      sessionId: params.sessionId,
      lastMessageText: '',
      emittedFinal: false,
    };

    for await (const chunk of spawnJsonlProcess({
      command: this.botConfig.command || 'codex',
      args,
      cwd: params.cwd,
      stdinText: params.prompt,
      signal: params.signal,
      env: this.botConfig.env,
    })) {
      if (chunk.type === 'json' && chunk.data) {
        const events = parseCodexJsonEvent(chunk.data, state);
        for (const ev of events) {
          yield ev;
        }
      } else if (chunk.type === 'stderr' && chunk.line) {
        yield { type: 'error', text: chunk.line };
      } else if (chunk.type === 'exit') {
        if (!state.emittedFinal && !params.signal.aborted && state.lastMessageText) {
          yield { type: 'final', text: state.lastMessageText };
        }
      }
    }
  }
}

/**
 * Default Codex adapter (`codex-cli`):
 * Prefers persistent `codex app-server --stdio` so threads appear live in Codex Desktop App
 * (`source = 'vscode'`) with zero cold-start latency and token streaming,
 * automatically falling back to `codex exec` if app-server fails to start.
 */
export class CodexAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'codex-cli' as const;
  private readonly appServer: CodexAppServerAdapter;
  private readonly execFallback: CodexExecAdapter;
  private appServerFailed = false;

  constructor(botConfig: BotConfig) {
    this.id = botConfig.id;
    this.appServer = new CodexAppServerAdapter(botConfig);
    this.execFallback = new CodexExecAdapter(botConfig);
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    if (!this.appServerFailed) {
      let yieldedAny = false;
      try {
        for await (const ev of this.appServer.runTurn(params)) {
          yieldedAny = true;
          yield ev;
        }
        return;
      } catch (err) {
        if (yieldedAny || params.signal.aborted) {
          throw err;
        }
        this.appServerFailed = true;
        log.warn('codex app-server unavailable; falling back to codex exec', {
          botId: this.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    yield* this.execFallback.runTurn(params);
  }
}
