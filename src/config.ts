import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import YAML from 'yaml';
import { z } from 'zod';
import type { BotConfig, BotId, HubConfig } from './types.js';

const botIdSchema = z.enum(['claude', 'codex', 'agy']);

const botConfigSchema = z.object({
  enabled: z.boolean().default(true),
  displayName: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  openId: z.string().default(''),
  cardTemplate: z.string().default('blue'),
  command: z.string().min(1),
  extraArgs: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().default(300_000),
  persona: z.string().default(''),
});

const rawConfigSchema = z.object({
  workspace: z
    .object({
      defaultCwd: z.string().default('.'),
      defaultMode: z.enum(['discuss', 'work']).default('discuss'),
    })
    .default({}),
  storage: z
    .object({
      dbPath: z.string().default('./data/hub.db'),
    })
    .default({}),
  room: z
    .object({
      maxAutoTurns: z.number().int().min(1).max(30).default(5),
      defaultOrder: z.array(botIdSchema).default(['claude', 'codex', 'agy']),
      bossName: z.string().default('老板'),
      allowedChatIds: z.array(z.string()).default([]),
      bossOpenIds: z.array(z.string()).default([]),
    })
    .default({}),
  feishu: z
    .object({
      domain: z.enum(['feishu', 'lark']).default('feishu'),
      primaryListener: botIdSchema.default('agy'),
      streamThrottleMs: z.number().int().min(100).max(5000).default(350),
      maxCardBytes: z.number().int().min(4000).max(29000).default(24000),
    })
    .default({}),
  bots: z.object({
    claude: botConfigSchema,
    codex: botConfigSchema,
    agy: botConfigSchema,
  }),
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

function splitCsvIds(items: string[]): string[] {
  return items
    .flatMap((item) => item.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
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

  const bots: Record<BotId, BotConfig> = {
    claude: { id: 'claude', ...parsed.bots.claude },
    codex: { id: 'codex', ...parsed.bots.codex },
    agy: { id: 'agy', ...parsed.bots.agy },
  };

  const bossOpenIds = splitCsvIds(parsed.room.bossOpenIds);
  const allowedChatIds = splitCsvIds(parsed.room.allowedChatIds);

  const config: HubConfig = {
    workspace: {
      defaultCwd: path.resolve(process.cwd(), parsed.workspace.defaultCwd),
      defaultMode: parsed.workspace.defaultMode,
    },
    storage: {
      dbPath: path.resolve(process.cwd(), parsed.storage.dbPath),
    },
    room: {
      maxAutoTurns: parsed.room.maxAutoTurns,
      defaultOrder: parsed.room.defaultOrder,
      bossName: parsed.room.bossName,
      allowedChatIds,
      bossOpenIds,
    },
    feishu: parsed.feishu,
    bots,
  };

  if (!opts?.localMode) {
    const enabledBots = Object.values(config.bots).filter((b) => b.enabled);
    if (enabledBots.length === 0) {
      throw new Error('At least one bot must be enabled in config.yaml.');
    }
    for (const bot of enabledBots) {
      if (!bot.appId || !bot.appSecret || bot.appId.startsWith('cli_xxxx')) {
        throw new Error(
          `Bot "${bot.id}" is enabled but missing valid Feishu appId/appSecret. Configure .env or config.yaml, or run with --local.`,
        );
      }
    }
    if (config.room.bossOpenIds.length === 0) {
      throw new Error(
        'room.bossOpenIds (or BOSS_OPEN_IDS) must be configured for security before connecting to Feishu.',
      );
    }
  }

  return config;
}
