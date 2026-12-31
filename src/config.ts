import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import YAML from 'yaml';
import { z } from 'zod';
import type { BotConfig, BotId, DriverType, HubConfig, RoomPresetConfig } from './types.js';

const botConfigSchema = z.object({
  driver: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  displayName: z.string().min(1),
  aliases: z.array(z.string()).default([]),

  // Feishu bot fields
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  openId: z.string().default(''),
  cardTemplate: z.string().default('blue'),

  // Telegram bot fields
  telegramBotToken: z.string().default(''),
  telegramUsername: z.string().default(''),

  timeoutMs: z.number().int().positive().default(300_000),
  persona: z.string().default(''),

  // CLI driver fields
  command: z.string().optional(),
  extraArgs: z.array(z.string()).default([]),
  promptMode: z.enum(['stdin', 'arg']).default('stdin'),
  env: z.record(z.string(), z.string()).default({}),

  // Model & reasoning effort (unified across all drivers)
  model: z.string().optional(),
  reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),

  // OpenAI-compatible HTTP driver fields
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  enableReadTools: z.boolean().default(true),
  maxToolSteps: z.number().int().min(1).max(20).default(6),
});

const roomPresetSchema = z.object({
  name: z.string().optional(),
  cwd: z.string().optional(),
  mode: z.enum(['discuss', 'work']).optional(),
  maxAutoTurns: z.number().int().min(1).max(30).optional(),
  defaultSpeakers: z.array(z.string().min(1)).optional(),
});

const rawConfigSchema = z.object({
  workspace: z
    .object({
      defaultCwd: z.string().default('.'),
      defaultMode: z.enum(['discuss', 'work']).default('discuss'),
    })
    .default({}),
  projects: z.record(z.string(), z.string()).default({}),
  rooms: z.record(z.string(), roomPresetSchema).default({}),
  storage: z
    .object({
      dbPath: z.string().default('./data/hub.db'),
    })
    .default({}),
  room: z
    .object({
      historyTools: z.boolean().default(true),
      contextTokens: z.number().int().min(512).max(100000).default(8000),
      maxAutoTurns: z.number().int().min(1).max(30).default(5),
      defaultSpeakers: z.array(z.string().min(1)).optional(),
      // Backwards-compatible alias for defaultSpeakers
      defaultOrder: z.array(z.string().min(1)).optional(),
      bossName: z.string().default('老板'),
      allowedChatIds: z.array(z.string()).default([]),
      bossOpenIds: z.array(z.string()).default([]),
    })
    .default({}),
  feishu: z
    .object({
      enabled: z.boolean().default(true),
      domain: z.enum(['feishu', 'lark']).default('feishu'),
      primaryListener: z.string().optional(),
      streamThrottleMs: z.number().int().min(100).max(5000).default(350),
      maxCardBytes: z.number().int().min(4000).max(29000).default(24000),
    })
    .default({}),
  telegram: z
    .object({
      enabled: z.boolean().default(false),
      primaryListener: z.string().optional(),
      bossUserIds: z.array(z.union([z.number(), z.string()])).default([]),
      allowedChatIds: z.array(z.union([z.number(), z.string()])).default([]),
      streamThrottleMs: z.number().int().min(400).max(5000).default(1000),
      maxMessageChars: z.number().int().min(1000).max(4050).default(3900),
      isolateForumTopics: z.boolean().default(true),
      proxyUrl: z.string().optional(),
    })
    .default({}),
  // Preferred key: `agents`; backwards-compatible fallback: `bots`
  agents: z.record(z.string().min(1), botConfigSchema).optional(),
  bots: z.record(z.string().min(1), botConfigSchema).optional(),
});

function expandEnvValue(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, varName: string) => {
    return process.env[varName] ?? '';
  });
}

function expandDeep(input: unknown): unknown {
  if (typeof input === 'string') {
    return expandEnvValue(input);
  }
  if (Array.isArray(input)) {
    return input.map(expandDeep);
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      out[k] = expandDeep(v);
    }
    return out;
  }
  return input;
}

function splitCsvIds(items: Array<string | number>): string[] {
  return items
    .flatMap((item) => String(item).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseNumericIds(items: Array<string | number>): number[] {
  return splitCsvIds(items)
    .map((s) => Number(s))
    .filter((n) => Number.isSafeInteger(n) && n !== 0);
}

export function resolvePathWithHome(inputPath: string, baseDir = process.cwd()): string {
  const trimmed = inputPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(baseDir, trimmed);
}

export function resolveProjectOrPath(
  input: string,
  projects: Record<string, string>,
  baseDir: string,
): string {
  const trimmed = input.trim();
  if (Object.prototype.hasOwnProperty.call(projects, trimmed)) {
    return projects[trimmed];
  }
  return resolvePathWithHome(trimmed, baseDir);
}

function inferDriver(id: string, raw: z.infer<typeof botConfigSchema>): DriverType {
  if (raw.driver) return raw.driver as DriverType;
  if (raw.baseUrl) return 'openai-compatible';
  const lower = id.toLowerCase();
  if (lower === 'claude' || raw.command === 'claude') return 'claude-cli';
  if (lower === 'codex' || raw.command === 'codex') return 'codex-cli';
  if (lower === 'agy' || raw.command === 'agy') return 'agy-cli';
  return 'custom-cli';
}

function defaultCommandForDriver(driver: DriverType): string | undefined {
  if (driver === 'claude-cli') return 'claude';
  if (driver === 'codex-cli' || driver === 'codex-app-server' || driver === 'codex-exec') {
    return 'codex';
  }
  if (driver === 'agy-cli') return 'agy';
  return undefined;
}

export function isPlaceholderFeishuCred(appId: string): boolean {
  return (
    !appId ||
    appId.startsWith('cli_xxxx') ||
    appId.startsWith('cli_yyyy') ||
    appId.startsWith('cli_zzzz')
  );
}

export function isPlaceholderTelegramToken(token: string): boolean {
  return !token || token.includes('YOUR_') || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token);
}

export function loadConfig(opts?: { configPath?: string; localMode?: boolean }): HubConfig {
  dotenv.config();

  const candidates = [
    opts?.configPath,
    process.env.HUB_CONFIG_PATH,
    path.resolve(process.cwd(), 'config.yaml'),
    path.resolve(process.cwd(), 'config.example.yaml'),
  ].filter((p): p is string => Boolean(p));

  const resolvedPath = candidates.find((p) => fs.existsSync(p));
  if (!resolvedPath) {
    throw new Error(
      `Config file not found. Copy config.example.yaml to config.yaml or pass --config <path>.`,
    );
  }

  const rawText = fs.readFileSync(resolvedPath, 'utf8');
  const parsedYaml = YAML.parse(rawText);
  const expanded = expandDeep(parsedYaml);
  const parsed = rawConfigSchema.parse(expanded);

  const rawAgentMap = parsed.agents ?? parsed.bots;
  if (!rawAgentMap || Object.keys(rawAgentMap).length === 0) {
    throw new Error('Config must define at least one entry under `agents:` (or `bots:`).');
  }

  const bots: Record<BotId, BotConfig> = {};
  for (const [id, rawBot] of Object.entries(rawAgentMap)) {
    const driver = inferDriver(id, rawBot);
    const command = rawBot.command || defaultCommandForDriver(driver);
    bots[id] = {
      id,
      driver,
      enabled: rawBot.enabled,
      displayName: rawBot.displayName,
      aliases: rawBot.aliases,
      appId: rawBot.appId,
      appSecret: rawBot.appSecret,
      openId: rawBot.openId,
      cardTemplate: rawBot.cardTemplate,
      telegramBotToken: rawBot.telegramBotToken,
      telegramUsername: rawBot.telegramUsername.replace(/^@/, ''),
      timeoutMs: rawBot.timeoutMs,
      persona: rawBot.persona,
      command,
      extraArgs: rawBot.extraArgs,
      promptMode: rawBot.promptMode,
      env: rawBot.env,
      baseUrl: rawBot.baseUrl,
      apiKey: rawBot.apiKey,
      model: rawBot.model,
      reasoningEffort: rawBot.reasoningEffort,
      temperature: rawBot.temperature,
      maxTokens: rawBot.maxTokens,
      enableReadTools: rawBot.enableReadTools,
      maxToolSteps: rawBot.maxToolSteps,
    };
  }

  const enabledIds = Object.values(bots)
    .filter((b) => b.enabled)
    .map((b) => b.id);

  if (enabledIds.length === 0) {
    throw new Error('At least one agent must be enabled in config.yaml.');
  }

  for (const id of enabledIds) {
    const bot = bots[id];
    if (bot.driver === 'custom-cli' && !bot.command) {
      throw new Error(`Agent "${id}" uses driver "custom-cli" and requires a \`command\` field.`);
    }
    if (bot.driver === 'openai-compatible' && !opts?.localMode) {
      if (!bot.baseUrl || !bot.model) {
        throw new Error(
          `Agent "${id}" uses driver "openai-compatible" and requires \`baseUrl\` and \`model\`.`,
        );
      }
    }
  }

  const defaultCwd = resolvePathWithHome(parsed.workspace.defaultCwd, process.cwd());

  const projects: Record<string, string> = {};
  for (const [alias, projPath] of Object.entries(parsed.projects)) {
    projects[alias] = resolvePathWithHome(projPath, process.cwd());
  }

  const rooms: Record<string, RoomPresetConfig> = {};
  for (const [chatId, preset] of Object.entries(parsed.rooms)) {
    rooms[chatId] = {
      ...preset,
      cwd: preset.cwd ? resolveProjectOrPath(preset.cwd, projects, defaultCwd) : undefined,
      defaultSpeakers: preset.defaultSpeakers?.filter((id) => Boolean(bots[id])),
    };
  }

  const configuredSpeakers = parsed.room.defaultSpeakers ?? parsed.room.defaultOrder;
  const defaultSpeakers =
    configuredSpeakers && configuredSpeakers.length > 0
      ? configuredSpeakers.filter((id) => bots[id]?.enabled)
      : enabledIds;

  const feishuPrimary =
    parsed.feishu.primaryListener && bots[parsed.feishu.primaryListener]?.enabled
      ? parsed.feishu.primaryListener
      : enabledIds[0];

  const telegramPrimary =
    parsed.telegram.primaryListener && bots[parsed.telegram.primaryListener]?.enabled
      ? parsed.telegram.primaryListener
      : enabledIds[0];

  const bossOpenIds = splitCsvIds(parsed.room.bossOpenIds);
  const allowedChatIds = splitCsvIds(parsed.room.allowedChatIds);
  const telegramBossUserIds = parseNumericIds(parsed.telegram.bossUserIds);
  const telegramAllowedChatIds = splitCsvIds(parsed.telegram.allowedChatIds);
  const proxyUrl =
    (parsed.telegram.proxyUrl || '').trim() ||
    process.env.TELEGRAM_PROXY_URL ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    undefined;

  const config: HubConfig = {
    workspace: {
      defaultCwd,
      defaultMode: parsed.workspace.defaultMode,
    },
    projects,
    rooms,
    storage: {
      dbPath: resolvePathWithHome(parsed.storage.dbPath, process.cwd()),
    },
    room: {
      historyTools: parsed.room.historyTools,
      contextTokens: parsed.room.contextTokens,
      maxAutoTurns: parsed.room.maxAutoTurns,
      defaultSpeakers: defaultSpeakers.length > 0 ? defaultSpeakers : enabledIds,
      bossName: parsed.room.bossName,
      allowedChatIds,
      bossOpenIds,
    },
    feishu: {
      enabled: parsed.feishu.enabled,
      domain: parsed.feishu.domain,
      primaryListener: feishuPrimary,
      streamThrottleMs: parsed.feishu.streamThrottleMs,
      maxCardBytes: parsed.feishu.maxCardBytes,
    },
    telegram: {
      enabled: parsed.telegram.enabled,
      primaryListener: telegramPrimary,
      bossUserIds: telegramBossUserIds,
      allowedChatIds: telegramAllowedChatIds,
      streamThrottleMs: parsed.telegram.streamThrottleMs,
      maxMessageChars: parsed.telegram.maxMessageChars,
      isolateForumTopics: parsed.telegram.isolateForumTopics,
      proxyUrl,
    },
    bots,
  };

  if (!opts?.localMode) {
    if (!config.feishu.enabled && !config.telegram.enabled) {
      throw new Error(
        'Neither Feishu nor Telegram channel is enabled. Enable `feishu.enabled` and/or `telegram.enabled` in config.yaml, or run with --local.',
      );
    }

    if (config.feishu.enabled) {
      for (const id of enabledIds) {
        const bot = config.bots[id];
        if (isPlaceholderFeishuCred(bot.appId) || !bot.appSecret) {
          throw new Error(
            `Agent "${bot.id}" is enabled while Feishu channel is active, but missing valid Feishu appId/appSecret. Configure .env or set feishu.enabled: false.`,
          );
        }
      }
      if (config.room.bossOpenIds.length === 0) {
        throw new Error(
          'room.bossOpenIds (or BOSS_OPEN_IDS) must be configured for security when Feishu channel is enabled.',
        );
      }
    }

    if (config.telegram.enabled) {
      for (const id of enabledIds) {
        const bot = config.bots[id];
        if (isPlaceholderTelegramToken(bot.telegramBotToken)) {
          throw new Error(
            `Agent "${bot.id}" is enabled while Telegram channel is active, but missing valid telegramBotToken. Configure .env or set telegram.enabled: false.`,
          );
        }
      }
      if (config.telegram.bossUserIds.length === 0) {
        throw new Error(
          'telegram.bossUserIds (or TELEGRAM_BOSS_USER_IDS) must be configured for security when Telegram channel is enabled.',
        );
      }
    }
  }

  return config;
}
