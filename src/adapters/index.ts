import type { AgentAdapter, BotId, HubConfig } from '../types.js';
import { AgyAdapter } from './agy.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { MockAdapter } from './mock.js';

export function createAdapters(
  config: HubConfig,
  opts?: { mock?: boolean },
): Record<BotId, AgentAdapter> {
  if (opts?.mock) {
    return {
      claude: new MockAdapter('claude'),
      codex: new MockAdapter('codex'),
      agy: new MockAdapter('agy'),
    };
  }
  return {
    claude: new ClaudeAdapter(config.bots.claude),
    codex: new CodexAdapter(config.bots.codex),
    agy: new AgyAdapter(config.bots.agy),
  };
}
