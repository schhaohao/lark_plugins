import type { AgentAdapter, BotConfig, BotId, DriverType, HubConfig } from '../types.js';
import { AgyAdapter } from './agy.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter, CodexExecAdapter } from './codex.js';
import { CodexAppServerAdapter } from './codex-app-server.js';
import { CustomCliAdapter } from './custom-cli.js';
import { MockAdapter } from './mock.js';
import { OpenAICompatibleAdapter } from './openai-compatible.js';

export type AdapterFactory = (botConfig: BotConfig) => AgentAdapter;

const driverRegistry = new Map<string, AdapterFactory>([
  ['claude-cli', (cfg) => new ClaudeAdapter(cfg)],
  ['codex-cli', (cfg) => new CodexAdapter(cfg)],
  ['codex-app-server', (cfg) => new CodexAppServerAdapter(cfg)],
  ['codex-exec', (cfg) => new CodexExecAdapter(cfg)],
  ['agy-cli', (cfg) => new AgyAdapter(cfg)],
  ['openai-compatible', (cfg) => new OpenAICompatibleAdapter(cfg)],
  ['custom-cli', (cfg) => new CustomCliAdapter(cfg)],
  ['mock', (cfg) => new MockAdapter(cfg.id)],
]);

/**
 * Registers a custom driver so external plugins or user code can add new Agent backends
 * without modifying core Hub code.
 */
export function registerDriver(name: DriverType, factory: AdapterFactory): void {
  driverRegistry.set(name, factory);
}

export function listRegisteredDrivers(): string[] {
  return Array.from(driverRegistry.keys());
}

export function createAdapterForBot(
  botConfig: BotConfig,
  opts?: { mock?: boolean },
): AgentAdapter {
  if (opts?.mock) {
    return new MockAdapter(botConfig.id);
  }
  const factory = driverRegistry.get(botConfig.driver);
  if (!factory) {
    throw new Error(
      `Unknown driver "${botConfig.driver}" for agent "${botConfig.id}". Registered drivers: ${listRegisteredDrivers().join(', ')}`,
    );
  }
  return factory(botConfig);
}

export function createAdapters(
  config: HubConfig,
  opts?: { mock?: boolean },
): Record<BotId, AgentAdapter> {
  const adapters: Record<BotId, AgentAdapter> = {};
  for (const bot of Object.values(config.bots)) {
    if (!bot.enabled) continue;
    adapters[bot.id] = createAdapterForBot(bot, opts);
  }
  return adapters;
}
