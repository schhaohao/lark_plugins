import type {
  AgentAdapter,
  AgentTurnEvent,
  AgentTurnParams,
  BotConfig,
  ReasoningEffort,
} from '../types.js';
import { spawnJsonlProcess } from './runner.js';

export function mapAgyEffort(
  effort: ReasoningEffort,
): 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  if (effort === 'minimal') return 'low';
  return effort;
}

export interface AgyParseState {
  sessionId?: string;
  streamedText: string;
  emittedFinal: boolean;
}

export function parseAgyJsonEvent(
  obj: Record<string, unknown>,
  state: AgyParseState,
): AgentTurnEvent[] {
  const events: AgentTurnEvent[] = [];

  const stepObj = asRecord(obj.step_update) ?? asRecord(obj.step);
  const resultObj = asRecord(obj.result);
  const initObj = asRecord(obj.init);
  const metaObj = asRecord(obj.metadata);

  // Extract conversation/session ID from top-level or nested payloads
  const candidateSessionId =
    asString(obj.conversation_id) ||
    asString(obj.conversationId) ||
    asString(obj.session_id) ||
    asString(obj.sessionId) ||
    asString(stepObj?.conversation_id) ||
    asString(resultObj?.conversation_id) ||
    asString(initObj?.conversation_id) ||
    asString(metaObj?.conversation_id);

  if (candidateSessionId && candidateSessionId !== state.sessionId) {
    state.sessionId = candidateSessionId;
    events.push({ type: 'session', sessionId: candidateSessionId });
  }

  const type = asString(obj.event) || asString(obj.type) || '';

  // Antigravity 1.6+ nested step_update event:
  // {"event":"step_update","step_update":{"conversation_id":"...","step_type":"agent_response","text_delta":"..."}}
  if (type === 'step_update') {
    const payload = stepObj ?? obj;
    const stepType = asString(payload.step_type) || '';
    const stepState = (asString(payload.state) || '').toUpperCase();

    if (stepType === 'user_input') {
      return events;
    }

    if (stepType.includes('tool') || stepType === 'command_execution' || stepType === 'mcp_tool') {
      if (stepState !== 'DONE') {
        const toolName =
          asString(payload.tool_name) ||
          asString(payload.name) ||
          asString(asRecord(payload.tool)?.name) ||
          stepType;
        events.push({ type: 'tool_start', toolName });
      }
      return events;
    }

    const delta =
      asString(payload.text_delta) ||
      asString(payload.delta) ||
      asString(payload.text) ||
      asString(payload.content) ||
      extractNestedText(payload.step);

    if (delta) {
      // text_delta is strictly incremental (e.g., "AGY_OK" then "\n")
      if (typeof payload.text_delta === 'string') {
        state.streamedText += delta;
        events.push({ type: 'delta', text: delta });
      } else {
        pushNonDuplicateText(delta, state, events);
      }
    }
    return events;
  }

  // Tool call notification (flat format)
  if (type === 'tool_use' || type === 'tool_start') {
    const toolName =
      asString(obj.tool_name) ||
      asString(obj.name) ||
      asString(asRecord(obj.tool)?.name) ||
      'tool';
    events.push({ type: 'tool_start', toolName });
    return events;
  }

  // Streaming text delta (flat format)
  if (type === 'delta' || type === 'content_delta' || type === 'text' || type === 'message') {
    const text =
      asString(obj.text_delta) ||
      asString(obj.delta) ||
      asString(obj.text) ||
      asString(obj.content) ||
      extractNestedText(obj.message);
    if (text) {
      pushNonDuplicateText(text, state, events);
    }
    return events;
  }

  // Assistant event (Claude-compatible shape)
  if (type === 'assistant') {
    const msg = asRecord(obj.message);
    if (Array.isArray(msg?.content)) {
      for (const block of msg.content) {
        const b = asRecord(block);
        if (!b) continue;
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          events.push({ type: 'tool_start', toolName: b.name });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          pushNonDuplicateText(b.text, state, events);
        }
      }
    } else {
      const text = extractNestedText(msg) || asString(obj.text);
      if (text) pushNonDuplicateText(text, state, events);
    }
    return events;
  }

  // Terminal result event:
  // {"event":"result","result":{"conversation_id":"...","status":"SUCCESS","response":"AGY_OK\n",...}}
  if (type === 'result' || type === 'done' || type === 'complete') {
    const payload = resultObj ?? obj;
    const status = (asString(payload.status) || asString(obj.status) || '').toUpperCase();
    const isError =
      Boolean(payload.is_error) ||
      Boolean(obj.is_error) ||
      status === 'ERROR' ||
      status === 'FAILED';

    const text =
      asString(payload.response) ||
      asString(payload.result) ||
      asString(payload.text) ||
      asString(payload.content) ||
      extractNestedText(payload.message) ||
      state.streamedText;

    if (isError) {
      const errText =
        asString(payload.error) ||
        asString(asRecord(payload.error)?.message) ||
        asString(obj.error) ||
        text ||
        'AGY turn failed.';
      events.push({ type: 'error', text: errText });
    } else {
      state.emittedFinal = true;
      events.push({ type: 'final', text: text.trim() });
    }
    return events;
  }

  if (type === 'error') {
    const errText =
      asString(obj.error) ||
      asString(asRecord(obj.error)?.message) ||
      asString(obj.message) ||
      'AGY error';
    events.push({ type: 'error', text: errText });
  }

  return events;
}

function pushNonDuplicateText(
  text: string,
  state: AgyParseState,
  events: AgentTurnEvent[],
): void {
  if (!text) return;
  if (text.startsWith(state.streamedText)) {
    const delta = text.slice(state.streamedText.length);
    if (delta) {
      state.streamedText = text;
      events.push({ type: 'delta', text: delta });
    }
  } else if (!state.streamedText.endsWith(text)) {
    state.streamedText += text;
    events.push({ type: 'delta', text });
  }
}

function asString(val: unknown): string | undefined {
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function extractNestedText(obj: unknown): string | undefined {
  const rec = asRecord(obj);
  if (!rec) return undefined;
  if (typeof rec.text === 'string' && rec.text) return rec.text;
  if (typeof rec.content === 'string' && rec.content) return rec.content;
  if (Array.isArray(rec.content)) {
    const joined = rec.content
      .map((p) => (asRecord(p) ? asString(asRecord(p)?.text) : asString(p)))
      .filter(Boolean)
      .join('');
    return joined || undefined;
  }
  return undefined;
}

export class AgyAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'agy-cli' as const;

  constructor(private readonly botConfig: BotConfig) {
    this.id = botConfig.id;
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    const args: string[] = ['--output-format', 'stream-json'];

    if (params.sessionId) {
      args.push('--resume', params.sessionId);
    }

    if (params.mode === 'discuss') {
      args.push('--mode', 'plan', '--sandbox');
    } else {
      args.push('--mode', 'accept-edits');
    }

    const effectiveModel = params.model ?? this.botConfig.model;
    if (effectiveModel) {
      args.push('--model', effectiveModel);
    }

    const effectiveEffort = params.reasoningEffort ?? this.botConfig.reasoningEffort;
    if (effectiveEffort) {
      args.push('--effort', mapAgyEffort(effectiveEffort));
    }

    if (this.botConfig.extraArgs.length > 0) {
      args.push(...this.botConfig.extraArgs);
    }

    // In agy CLI, --print takes the prompt directly as its flag value (--print=<prompt>)
    args.push(`--print=${params.prompt}`);

    const state: AgyParseState = {
      sessionId: params.sessionId,
      streamedText: '',
      emittedFinal: false,
    };

    const rawLines: string[] = [];

    for await (const chunk of spawnJsonlProcess({
      command: this.botConfig.command || 'agy',
      args,
      cwd: params.cwd,
      signal: params.signal,
      env: this.botConfig.env,
    })) {
      if (chunk.type === 'json' && chunk.data) {
        const events = parseAgyJsonEvent(chunk.data, state);
        for (const ev of events) {
          yield ev;
        }
      } else if (chunk.type === 'raw' && chunk.line) {
        rawLines.push(chunk.line);
      } else if (chunk.type === 'stderr' && chunk.line) {
        yield { type: 'error', text: chunk.line };
      } else if (chunk.type === 'exit') {
        if (!state.emittedFinal && !params.signal.aborted) {
          const fallback = (state.streamedText || rawLines.join('\n')).trim();
          if (fallback) {
            yield { type: 'final', text: fallback };
          }
        }
      }
    }
  }
}
