import type { AgentAdapter, AgentTurnEvent, AgentTurnParams, BotConfig } from '../types.js';
import { spawnJsonlProcess } from './runner.js';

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

  // Extract session / conversation identifier from various schema shapes
  const candidateSessionId =
    asString(obj.conversation_id) ||
    asString(obj.conversationId) ||
    asString(obj.session_id) ||
    asString(obj.sessionId) ||
    asString((obj.init as Record<string, unknown> | undefined)?.conversation_id) ||
    asString((obj.metadata as Record<string, unknown> | undefined)?.conversation_id);

  if (candidateSessionId && candidateSessionId !== state.sessionId) {
    state.sessionId = candidateSessionId;
    events.push({ type: 'session', sessionId: candidateSessionId });
  }

  const type = asString(obj.type) || asString(obj.event) || '';

  // Tool call notification
  if (type === 'tool_use' || type === 'tool_start' || obj.step_type === 'tool_call') {
    const toolName =
      asString(obj.tool_name) ||
      asString(obj.name) ||
      asString((obj.tool as Record<string, unknown> | undefined)?.name) ||
      'tool';
    events.push({ type: 'tool_start', toolName });
    return events;
  }

  // Streaming text delta
  if (type === 'delta' || type === 'content_delta' || type === 'text' || type === 'message') {
    const text =
      asString(obj.delta) ||
      asString(obj.text) ||
      asString(obj.content) ||
      extractNestedText(obj.message);
    if (text) {
      pushNonDuplicateText(text, state, events);
    }
    return events;
  }

  // Antigravity step_update event
  if (type === 'step_update') {
    const stepType = asString(obj.step_type) || '';
    if (stepType.includes('tool')) {
      const toolName =
        asString(obj.tool_name) ||
        asString((obj.step as Record<string, unknown> | undefined)?.tool_name) ||
        stepType;
      events.push({ type: 'tool_start', toolName });
      return events;
    }
    const text =
      asString(obj.text) ||
      asString(obj.content) ||
      asString(obj.delta) ||
      extractNestedText(obj.step);
    if (text) {
      pushNonDuplicateText(text, state, events);
    }
    return events;
  }

  // Assistant event (Claude-compatible shape)
  if (type === 'assistant') {
    const msg = obj.message as Record<string, unknown> | undefined;
    if (Array.isArray(msg?.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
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

  // Terminal result event
  if (type === 'result' || type === 'done' || type === 'complete') {
    const status = (asString(obj.status) || '').toUpperCase();
    const isError = Boolean(obj.is_error) || status === 'ERROR' || status === 'FAILED';
    const text =
      asString(obj.result) ||
      asString(obj.response) ||
      asString(obj.text) ||
      asString(obj.content) ||
      extractNestedText(obj.message) ||
      state.streamedText;

    if (isError) {
      events.push({ type: 'error', text: asString(obj.error) || text || 'AGY turn failed.' });
    } else {
      state.emittedFinal = true;
      events.push({ type: 'final', text });
    }
    return events;
  }

  if (type === 'error') {
    const errText =
      asString(obj.error) ||
      asString((obj.error as Record<string, unknown> | undefined)?.message) ||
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

function extractNestedText(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.text === 'string' && rec.text) return rec.text;
  if (typeof rec.content === 'string' && rec.content) return rec.content;
  if (Array.isArray(rec.content)) {
    const joined = rec.content
      .map((p) => (p && typeof p === 'object' ? asString((p as Record<string, unknown>).text) : asString(p)))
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
    const args: string[] = [
      '--print',
      '--output-format',
      'stream-json',
    ];

    if (params.sessionId) {
      args.push('--resume', params.sessionId);
    }

    if (params.mode === 'discuss') {
      args.push('--mode', 'plan', '--sandbox');
    } else {
      args.push('--mode', 'accept-edits');
    }

    if (this.botConfig.extraArgs.length > 0) {
      args.push(...this.botConfig.extraArgs);
    }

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
      stdinText: params.prompt,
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
          const fallback = state.streamedText || rawLines.join('\n').trim();
          if (fallback) {
            yield { type: 'final', text: fallback };
          }
        }
      }
    }
  }
}
