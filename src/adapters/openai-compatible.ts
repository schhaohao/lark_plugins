import { historyTools } from '../context/query-service.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  AgentAdapter,
  AgentTurnEvent,
  AgentTurnParams,
  Attachment,
  BotConfig,
  ReasoningEffort,
} from '../types.js';
import { executeReadonlyTool, READONLY_TOOL_DEFINITIONS } from './workspace-tools.js';

export function mapOpenAIEffort(effort: ReasoningEffort): 'low' | 'medium' | 'high' | undefined {
  if (effort === 'none') return undefined;
  if (effort === 'minimal' || effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  return 'high';
}

type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

function buildUserContent(prompt: string, attachments?: Attachment[]): string | ContentPart[] {
  const images = (attachments ?? []).filter((a) => a.kind === 'image' && fs.existsSync(a.localPath));
  if (images.length === 0) return prompt;

  const parts: ContentPart[] = [{ type: 'text', text: prompt }];
  for (const img of images.slice(0, 4)) {
    try {
      const stat = fs.statSync(img.localPath);
      if (stat.size > 4 * 1024 * 1024) continue; // skip huge images > 4MB
      const b64 = fs.readFileSync(img.localPath).toString('base64');
      const mime = img.mimeType || 'image/png';
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${b64}` },
      });
    } catch {
      // ignore unreadable image
    }
  }
  return parts.length > 1 ? parts : prompt;
}

interface ParsedSseResult {
  content: string;
  toolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

/**
 * Universal OpenAI-compatible HTTP streaming adapter.
 * Works out of the box with DeepSeek, Grok (xAI), Qwen, Kimi, OpenRouter, Ollama, vLLM, etc.
 * Optionally attaches sandboxed read-only workspace tools so API models can inspect the room's `cwd`.
 */
export class OpenAICompatibleAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'openai-compatible' as const;
  private readonly sessions = new Map<string, ChatMessage[]>();

  constructor(
    private readonly botConfig: BotConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.id = botConfig.id;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    const effectiveModel = params.model ?? this.botConfig.model;
    if (!this.botConfig.baseUrl || !effectiveModel) {
      yield {
        type: 'error',
        text: `Agent "${this.id}" (openai-compatible) requires baseUrl and model in config.yaml.`,
      };
      return;
    }

    const sessionId = params.sessionId || `oai-${this.id}-${crypto.randomUUID()}`;
    yield { type: 'session', sessionId };

    let history = this.sessions.get(sessionId)?.slice();
    if (!history) {
      history = [];
      if (params.systemPrompt) {
        history.push({ role: 'system', content: params.systemPrompt });
      }
    }

    // Keep history bounded so long sessions don't exceed context limits
    if (history.length > 40) {
      const systemMsg = history[0]?.role === 'system' ? [history[0]] : [];
      // Keep complete user turns so tool results never lose their calls.
      const recent = history.slice(-30);
      const firstUser = recent.findIndex(message => message.role === 'user');
      history = firstUser < 0 ? systemMsg : [...systemMsg, ...recent.slice(firstUser)];
    }

    history.push({ role: 'user', content: buildUserContent(params.prompt, params.attachments) });

    const endpoint = `${this.botConfig.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const maxSteps = this.botConfig.enableReadTools ? this.botConfig.maxToolSteps : 1;
    let toolsEnabled = this.botConfig.enableReadTools;
    const rawEffort = params.reasoningEffort ?? this.botConfig.reasoningEffort;
    let mappedEffort = rawEffort ? mapOpenAIEffort(rawEffort) : undefined;

    let finalAnswer = '';

    for (let step = 0; step < maxSteps; step++) {
      if (params.signal.aborted) return;

      const body: Record<string, unknown> = {
        model: effectiveModel,
        messages: history,
        stream: true,
      };
      if (mappedEffort) body.reasoning_effort = mappedEffort;
      if (this.botConfig.temperature !== undefined) body.temperature = this.botConfig.temperature;
      if (this.botConfig.maxTokens !== undefined) body.max_tokens = this.botConfig.maxTokens;
      if (toolsEnabled) {
        body.tools = params.history ? [
          ...READONLY_TOOL_DEFINITIONS,
          ...historyTools.map(({ name, description, inputSchema }) => ({
            type: 'function', function: { name, description, parameters: inputSchema },
          })),
        ] : READONLY_TOOL_DEFINITIONS;
        body.tool_choice = 'auto';
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.botConfig.apiKey) {
        headers.Authorization = `Bearer ${this.botConfig.apiKey}`;
      }

      let resp: Response;
      try {
        resp = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: params.signal,
        });
      } catch (err) {
        if (params.signal.aborted) return;
        yield {
          type: 'error',
          text: `HTTP request failed: ${err instanceof Error ? err.message : String(err)}`,
        };
        return;
      }

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        // Graceful fallback if provider rejects reasoning_effort (e.g. DeepSeek Chat / Ollama)
        if (mappedEffort && resp.status === 400 && /reasoning_effort/i.test(errBody)) {
          mappedEffort = undefined;
          step -= 1;
          continue;
        }
        // Graceful fallback if model/endpoint does not support function calling tools (e.g. deepseek-reasoner)
        if (toolsEnabled && resp.status === 400 && /tool|function/i.test(errBody)) {
          toolsEnabled = false;
          step -= 1;
          continue;
        }
        yield {
          type: 'error',
          text: `API HTTP ${resp.status}: ${errBody.slice(0, 300)}`,
        };
        return;
      }

      const parsed: ParsedSseResult = { content: '', toolCalls: [] };
      const contentType = resp.headers.get('content-type') || '';

      if (contentType.includes('text/event-stream') && resp.body) {
        for await (const ev of consumeOpenAISse(resp.body, parsed, params.signal)) {
          yield ev;
        }
      } else {
        // Non-streaming JSON fallback
        const json = (await resp.json()) as Record<string, unknown>;
        const choices = Array.isArray(json.choices) ? json.choices : [];
        const finish = (choices[0] as Record<string, unknown> | undefined)?.finish_reason;
        if (finish === 'length' || finish === 'content_filter') {
          yield { type: 'error', text: 'Incomplete response: ' + finish };
          return;
        }
        const msg = (choices[0] as Record<string, unknown> | undefined)?.message as
          | Record<string, unknown>
          | undefined;
        if (typeof msg?.content === 'string' && msg.content) {
          parsed.content = msg.content;
          yield { type: 'delta', text: msg.content };
        }
        if (Array.isArray(msg?.tool_calls)) {
          parsed.toolCalls = msg.tool_calls as ParsedSseResult['toolCalls'];
        }
      }

      if (params.signal.aborted) return;

      if (parsed.toolCalls.length > 0 && toolsEnabled) {
        history.push({
          role: 'assistant',
          content: parsed.content || null,
          tool_calls: parsed.toolCalls,
        });

        for (const call of parsed.toolCalls) {
          const toolName = call.function.name;
          yield { type: 'tool_start', toolName };
          const output = params.history && historyTools.some(t => t.name === toolName)
            ? params.history.call(toolName, JSON.parse(call.function.arguments || '{}'))
            : executeReadonlyTool(params.cwd, toolName, call.function.arguments);
          yield { type: 'tool_end', toolName };
          history.push({
            role: 'tool',
            tool_call_id: call.id,
            content: output,
          });
        }
        continue;
      }

      finalAnswer = parsed.content;
      history.push({ role: 'assistant', content: finalAnswer });
      break;
    }

    if (!params.signal.aborted) {
      if (finalAnswer.trim()) this.sessions.set(sessionId, history);
      yield { type: 'final', text: finalAnswer };
    }
  }
}

export async function* consumeOpenAISse(
  body: ReadableStream<Uint8Array>,
  acc: ParsedSseResult,
  signal: AbortSignal,
): AsyncIterable<AgentTurnEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;

  const toolMap = new Map<
    number,
    { id: string; type: 'function'; function: { name: string; arguments: string } }
  >();

  try {
    while (true) {
      if (signal.aborted) break;
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          finished = true;
          continue;
        }

        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (obj.error) throw new Error('Provider returned an error event');
        const choices = Array.isArray(obj.choices) ? obj.choices : [];
        const reason = (choices[0] as Record<string, unknown> | undefined)?.finish_reason;
        if (reason === 'length' || reason === 'content_filter') throw new Error('Incomplete response: ' + reason);
        if (reason === 'stop' || reason === 'tool_calls') finished = true;
        const delta = (choices[0] as Record<string, unknown> | undefined)?.delta as
          | Record<string, unknown>
          | undefined;
        if (!delta) continue;

        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          yield { type: 'thinking', text: delta.reasoning_content };
        }

        if (typeof delta.content === 'string' && delta.content) {
          acc.content += delta.content;
          yield { type: 'delta', text: delta.content };
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            if (!tc || typeof tc !== 'object') continue;
            const entry = tc as Record<string, unknown>;
            const idx = typeof entry.index === 'number' ? entry.index : 0;
            let current = toolMap.get(idx);
            if (!current) {
              current = {
                id: typeof entry.id === 'string' ? entry.id : `call_${idx}`,
                type: 'function',
                function: { name: '', arguments: '' },
              };
              toolMap.set(idx, current);
            }
            if (typeof entry.id === 'string' && entry.id) current.id = entry.id;
            const fn = entry.function as Record<string, unknown> | undefined;
            if (typeof fn?.name === 'string') current.function.name += fn.name;
            if (typeof fn?.arguments === 'string') current.function.arguments += fn.arguments;
          }
        }
      }
      if (done) break;
    }
    if (!finished && !signal.aborted) throw new Error('SSE closed without a completion marker');
  } finally {
    reader.releaseLock();
  }

  acc.toolCalls = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, val]) => val);
}
