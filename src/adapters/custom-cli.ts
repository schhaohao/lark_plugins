import type { AgentAdapter, AgentTurnEvent, AgentTurnParams, BotConfig } from '../types.js';
import { spawnJsonlProcess } from './runner.js';

/**
 * Generic CLI adapter for plugging in ANY external coding agent or harness
 * (e.g., Harness, Gemini CLI, Aider, Cursor CLI, or a custom local script).
 *
 * Supports:
 * - `promptMode: 'stdin'` (default) or `'arg'`
 * - Placeholder expansion in `extraArgs`: `{{prompt}}`, `{{cwd}}`, `{{mode}}`, `{{session_id}}`
 * - Both JSONL event streams (with `delta`/`text`/`result`/`session_id`) and plain-text stdout
 */
export class CustomCliAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'custom-cli' as const;

  constructor(private readonly botConfig: BotConfig) {
    this.id = botConfig.id;
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    if (!this.botConfig.command) {
      yield {
        type: 'error',
        text: `Agent "${this.id}" (custom-cli) is missing \`command\` in config.yaml.`,
      };
      return;
    }

    const effectiveModel = params.model ?? this.botConfig.model ?? '';
    const effectiveEffort = params.reasoningEffort ?? this.botConfig.reasoningEffort ?? '';

    let promptInserted = false;
    const args = this.botConfig.extraArgs.map((arg) => {
      let out = arg
        .replaceAll('{{cwd}}', params.cwd)
        .replaceAll('{{mode}}', params.mode)
        .replaceAll('{{model}}', effectiveModel)
        .replaceAll('{{effort}}', effectiveEffort)
        .replaceAll('{{session_id}}', params.sessionId ?? '');
      if (out.includes('{{prompt}}')) {
        promptInserted = true;
        out = out.replaceAll('{{prompt}}', params.prompt);
      }
      return out;
    });

    if (this.botConfig.promptMode === 'arg' && !promptInserted) {
      args.push(params.prompt);
      promptInserted = true;
    }

    const stdinText = promptInserted ? undefined : params.prompt;
    let accumulated = '';
    let finalText = '';

    for await (const chunk of spawnJsonlProcess({
      command: this.botConfig.command,
      args,
      cwd: params.cwd,
      stdinText,
      signal: params.signal,
      env: this.botConfig.env,
    })) {
      if (chunk.type === 'json' && chunk.data) {
        const d = chunk.data;
        const sid =
          typeof d.session_id === 'string'
            ? d.session_id
            : typeof d.conversation_id === 'string'
              ? d.conversation_id
              : typeof d.thread_id === 'string'
                ? d.thread_id
                : undefined;
        if (sid) {
          yield { type: 'session', sessionId: sid };
        }
        if (typeof d.tool_name === 'string' && d.tool_name) {
          yield { type: 'tool_start', toolName: d.tool_name };
        }
        const delta =
          typeof d.delta === 'string'
            ? d.delta
            : typeof d.text === 'string'
              ? d.text
              : undefined;
        if (delta) {
          accumulated += delta;
          yield { type: 'delta', text: delta };
        }
        if (typeof d.result === 'string' && d.result) {
          finalText = d.result;
        }
        if (typeof d.error === 'string' && d.error) {
          yield { type: 'error', text: d.error };
        }
      } else if (chunk.type === 'raw' && chunk.line !== undefined) {
        const piece = accumulated ? `\n${chunk.line}` : chunk.line;
        accumulated += piece;
        yield { type: 'delta', text: piece };
      } else if (chunk.type === 'stderr' && chunk.line) {
        yield { type: 'error', text: chunk.line };
      } else if (chunk.type === 'exit') {
        if (!params.signal.aborted) {
          const resolved = (finalText || accumulated).trim();
          if (resolved) {
            yield { type: 'final', text: resolved };
          }
        }
      }
    }
  }
}
