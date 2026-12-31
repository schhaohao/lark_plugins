import type {
  AgentAdapter,
  AgentTurnEvent,
  AgentTurnParams,
  BotConfig,
  ReasoningEffort,
} from '../types.js';
import { spawnJsonlProcess } from './runner.js';

export function mapClaudeEffort(effort: ReasoningEffort): 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  if (effort === 'none' || effort === 'minimal') return 'low';
  return effort;
}

export interface ClaudeParseState {
  sessionId?: string;
  streamedText: string;
  finalText?: string;
}

export function parseClaudeJsonEvent(
  obj: Record<string, unknown>,
  state: ClaudeParseState,
): AgentTurnEvent[] {
  const events: AgentTurnEvent[] = [];

  const sid = typeof obj.session_id === 'string' ? obj.session_id : undefined;
  if (sid && sid !== state.sessionId) {
    state.sessionId = sid;
    events.push({ type: 'session', sessionId: sid });
  }

  const type = String(obj.type ?? '');

  // Partial streaming token event (when --include-partial-messages is used)
  if (type === 'stream_event') {
    const inner = obj.event as Record<string, unknown> | undefined;
    const delta = inner?.delta as Record<string, unknown> | undefined;
    if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
      state.streamedText += delta.text;
      events.push({ type: 'delta', text: delta.text });
    }
    return events;
  }

  // Complete assistant message block
  if (type === 'assistant') {
    const message = obj.message as Record<string, unknown> | undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'tool_use' && typeof b.name === 'string') {
        events.push({ type: 'tool_start', toolName: b.name });
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
        // Avoid duplicating text already emitted via text_delta
        if (!state.streamedText.endsWith(b.text)) {
          const delta = b.text.startsWith(state.streamedText)
            ? b.text.slice(state.streamedText.length)
            : b.text;
          if (delta) {
            state.streamedText += delta;
            events.push({ type: 'delta', text: delta });
          }
        }
      }
    }
    return events;
  }

  if (type === 'result') {
    const isError = Boolean(obj.is_error);
    const resultText = typeof obj.result === 'string' ? obj.result : '';
    if (isError) {
      events.push({ type: 'error', text: resultText || 'Claude Code returned an error result.' });
    } else {
      state.finalText = resultText || state.streamedText;
      events.push({ type: 'final', text: state.finalText });
    }
    return events;
  }

  if (type === 'error') {
    const errObj = obj.error as Record<string, unknown> | string | undefined;
    const msg =
      typeof errObj === 'string'
        ? errObj
        : typeof errObj?.message === 'string'
          ? errObj.message
          : JSON.stringify(obj);
    events.push({ type: 'error', text: msg });
  }

  return events;
}

export class ClaudeAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'claude-cli' as const;

  constructor(private readonly botConfig: BotConfig) {
    this.id = botConfig.id;
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    const args: string[] = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
    ];

    if (params.sessionId) {
      args.push('--resume', params.sessionId);
    } else if (params.systemPrompt) {
      args.push('--append-system-prompt', params.systemPrompt);
    }

    if (params.mode === 'discuss') {
      args.push('--allowedTools', params.historyMcp ? 'Read,Grep,Glob,mcp__lark_history' : 'Read,Grep,Glob', '--permission-mode', 'plan');
    } else {
      args.push('--permission-mode', 'acceptEdits');
    }

    if (params.historyMcp) {
      args.push('--mcp-config', JSON.stringify({ mcpServers: { lark_history: params.historyMcp } }));
    }
    const effectiveModel = params.model ?? this.botConfig.model;
    if (effectiveModel) {
      args.push('--model', effectiveModel);
    }

    const effectiveEffort = params.reasoningEffort ?? this.botConfig.reasoningEffort;
    if (effectiveEffort) {
      args.push('--effort', mapClaudeEffort(effectiveEffort));
    }

    if (this.botConfig.extraArgs.length > 0) {
      args.push(...this.botConfig.extraArgs);
    }

    const state: ClaudeParseState = {
      sessionId: params.sessionId,
      streamedText: '',
    };

    let emittedFinal = false;

    for await (const chunk of spawnJsonlProcess({
      command: this.botConfig.command || 'claude',
      args,
      cwd: params.cwd,
      stdinText: params.prompt,
      signal: params.signal,
      env: this.botConfig.env,
    })) {
      if (chunk.type === 'json' && chunk.data) {
        const events = parseClaudeJsonEvent(chunk.data, state);
        for (const ev of events) {
          if (ev.type === 'final') emittedFinal = true;
          yield ev;
        }
      } else if (chunk.type === 'stderr' && chunk.line) {
        yield { type: 'error', text: chunk.line };
      } else if (chunk.type === 'exit') {
        if (!emittedFinal && !params.signal.aborted && state.streamedText) {
          yield { type: 'final', text: state.streamedText };
        }
      }
    }
  }
}
