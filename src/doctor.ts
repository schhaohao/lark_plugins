import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as lark from '@larksuiteoapi/node-sdk';
import { Bot } from 'grammy';
import {
  isPlaceholderFeishuCred,
  isPlaceholderTelegramToken,
  loadConfig,
} from './config.js';
import { isGitRepository } from './worktree.js';

const execFileAsync = promisify(execFile);

export type CheckSeverity = 'ok' | 'warn' | 'fail';

export interface DoctorCheckResult {
  name: string;
  severity: CheckSeverity;
  detail: string;
}

export interface DoctorOptions {
  configPath?: string;
  checkFeishu?: boolean;
  checkTelegram?: boolean;
}

function checkNodeVersion(): DoctorCheckResult {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const supported = major > 22 || (major === 22 && minor >= 13);
  return {
    name: 'Node.js Runtime',
    severity: supported ? 'ok' : 'fail',
    detail: supported
      ? `v${process.versions.node} (native node:sqlite available)`
      : `v${process.versions.node} — requires >= 22.13.0 for native node:sqlite`,
  };
}

async function probeCliVersion(command: string): Promise<{ ok: boolean; version?: string; error?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, ['--version'], {
      timeout: 5000,
    });
    const firstLine = (stdout || stderr).trim().split('\n')[0] || 'installed';
    return { ok: true, version: firstLine };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorCheckResult[]> {
  const results: DoctorCheckResult[] = [];
  results.push(checkNodeVersion());

  const explicitConfig = opts.configPath || process.env.HUB_CONFIG_PATH;
  const hasUserConfig = explicitConfig
    ? fs.existsSync(explicitConfig)
    : fs.existsSync(path.resolve(process.cwd(), 'config.yaml'));

  if (!hasUserConfig) {
    results.push({
      name: 'Config File',
      severity: 'warn',
      detail:
        'config.yaml not found — falling back to config.example.yaml (run `cp config.example.yaml config.yaml` before IM run)',
    });
  } else {
    results.push({
      name: 'Config File',
      severity: 'ok',
      detail: explicitConfig || path.resolve(process.cwd(), 'config.yaml'),
    });
  }

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig({ configPath: opts.configPath, localMode: true });
    const activeChannels = [
      config.feishu.enabled ? 'feishu' : null,
      config.telegram.enabled ? 'telegram' : null,
    ].filter(Boolean);
    results.push({
      name: 'Config Schema',
      severity: 'ok',
      detail: `Loaded ${Object.keys(config.bots).length} agent definitions · enabled channels: ${activeChannels.join(', ') || 'none'}`,
    });
  } catch (err) {
    results.push({
      name: 'Config Schema',
      severity: 'fail',
      detail: err instanceof Error ? err.message : String(err),
    });
    return results;
  }

  // Workspace & project paths
  const cwdExists =
    fs.existsSync(config.workspace.defaultCwd) && fs.statSync(config.workspace.defaultCwd).isDirectory();
  const cwdIsGit = cwdExists ? await isGitRepository(config.workspace.defaultCwd) : false;
  results.push({
    name: 'Default Workspace',
    severity: cwdExists ? 'ok' : 'fail',
    detail: cwdExists
      ? `${config.workspace.defaultCwd} (${cwdIsGit ? 'git repo, /worktree supported' : 'non-git dir'})`
      : `Directory not found: ${config.workspace.defaultCwd}`,
  });

  for (const [alias, dir] of Object.entries(config.projects)) {
    const exists = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    results.push({
      name: `Project Alias "${alias}"`,
      severity: exists ? 'ok' : 'warn',
      detail: exists ? dir : `Path does not exist: ${dir}`,
    });
  }

  // Channel whitelists
  if (config.feishu.enabled) {
    const bossIds = config.room.bossOpenIds.filter((id) => id && !id.startsWith('ou_xxxx'));
    results.push({
      name: 'Feishu Boss Whitelist (BOSS_OPEN_IDS)',
      severity: bossIds.length > 0 ? 'ok' : 'warn',
      detail:
        bossIds.length > 0
          ? `${bossIds.length} authorized open_id(s)`
          : 'Not set yet (required before connecting to Feishu)',
    });
  }

  if (config.telegram.enabled || opts.checkTelegram) {
    results.push({
      name: 'Telegram Boss Whitelist (TELEGRAM_BOSS_USER_IDS)',
      severity: config.telegram.bossUserIds.length > 0 ? 'ok' : 'warn',
      detail:
        config.telegram.bossUserIds.length > 0
          ? `${config.telegram.bossUserIds.length} authorized user_id(s)`
          : 'Not set yet (required before connecting to Telegram)',
    });
  }

  // Agent driver & channel credentials check
  const domain = config.feishu.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
  const enabledBots = Object.values(config.bots).filter((b) => b.enabled);

  for (const bot of enabledBots) {
    // 1. Driver backend readiness
    if (
      bot.driver === 'claude-cli' ||
      bot.driver === 'codex-cli' ||
      bot.driver === 'codex-app-server' ||
      bot.driver === 'codex-exec' ||
      bot.driver === 'agy-cli' ||
      bot.driver === 'custom-cli'
    ) {
      const cmd = bot.command || '';
      const probe = cmd ? await probeCliVersion(cmd) : { ok: false, error: 'command not set' };
      results.push({
        name: `Agent "${bot.id}" Driver (${bot.driver})`,
        severity: probe.ok ? 'ok' : 'fail',
        detail: probe.ok ? `${cmd} -> ${probe.version}` : `CLI unavailable: ${probe.error}`,
      });
    } else if (bot.driver === 'openai-compatible') {
      const ready = Boolean(bot.baseUrl && bot.model);
      results.push({
        name: `Agent "${bot.id}" Driver (openai-compatible)`,
        severity: ready ? (bot.apiKey ? 'ok' : 'warn') : 'fail',
        detail: ready
          ? `${bot.baseUrl} · model=${bot.model} · apiKey=${bot.apiKey ? 'configured' : 'empty (ok for Ollama)'}`
          : 'Missing baseUrl or model',
      });
    }

    // 2. Feishu credentials check
    if (config.feishu.enabled || opts.checkFeishu) {
      const hasFeishuCreds = !isPlaceholderFeishuCred(bot.appId) && Boolean(bot.appSecret);
      if (!hasFeishuCreds) {
        results.push({
          name: `Agent "${bot.id}" Feishu App`,
          severity: 'warn',
          detail: 'Placeholder or empty appId/appSecret (configure .env before Feishu `npm run dev`)',
        });
      } else if (opts.checkFeishu) {
        try {
          const client = new lark.Client({
            appId: bot.appId,
            appSecret: bot.appSecret,
            domain,
            loggerLevel: lark.LoggerLevel.error,
          });
          const resp = (await client.request({
            method: 'GET',
            url: '/open-apis/bot/v3/info',
          })) as { bot?: { open_id?: string; app_name?: string } };
          const openId = resp?.bot?.open_id;
          results.push({
            name: `Agent "${bot.id}" Feishu Live Auth`,
            severity: openId ? 'ok' : 'warn',
            detail: openId
              ? `Connected! app_name="${resp?.bot?.app_name || bot.displayName}" open_id=${openId}`
              : 'Token succeeded but bot/v3/info returned no open_id (ensure Bot capability is enabled)',
          });
        } catch (err) {
          results.push({
            name: `Agent "${bot.id}" Feishu Live Auth`,
            severity: 'fail',
            detail: `Feishu API error: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } else {
        results.push({
          name: `Agent "${bot.id}" Feishu App`,
          severity: 'ok',
          detail: `appId=${bot.appId.slice(0, 10)}… (pass --check-feishu to live-test credentials)`,
        });
      }
    }

    // 3. Telegram credentials check
    if (config.telegram.enabled || opts.checkTelegram) {
      const hasTgToken = !isPlaceholderTelegramToken(bot.telegramBotToken);
      if (!hasTgToken) {
        results.push({
          name: `Agent "${bot.id}" Telegram Bot`,
          severity: 'warn',
          detail: 'Missing or invalid telegramBotToken (create via @BotFather and put in .env)',
        });
      } else if (opts.checkTelegram) {
        try {
          const tgBot = new Bot(bot.telegramBotToken);
          const me = await tgBot.api.getMe();
          const isPrimary = bot.id === config.telegram.primaryListener;
          const privacyOk = !isPrimary || Boolean(me.can_read_all_group_messages);
          results.push({
            name: `Agent "${bot.id}" Telegram Live Auth`,
            severity: privacyOk ? 'ok' : 'warn',
            detail: privacyOk
              ? `Connected! @${me.username} (id=${me.id}, privacy=${me.can_read_all_group_messages ? 'Disabled/AllGroupMsgs' : 'Enabled'})`
              : `Connected @${me.username}, BUT Group Privacy Mode is still ON for primaryListener! Disable it via @BotFather /setprivacy so Boss can speak without @.`,
          });
        } catch (err) {
          results.push({
            name: `Agent "${bot.id}" Telegram Live Auth`,
            severity: 'fail',
            detail: `Telegram API error: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } else {
        results.push({
          name: `Agent "${bot.id}" Telegram Bot`,
          severity: 'ok',
          detail: `token configured (pass --check-telegram to live-test getMe & privacy mode)`,
        });
      }
    }
  }

  return results;
}

async function main() {
  const argv = process.argv.slice(2);
  let configPath: string | undefined;
  let checkFeishu = false;
  let checkTelegram = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check-feishu') checkFeishu = true;
    else if (argv[i] === '--check-telegram') checkTelegram = true;
    else if (argv[i] === '--config' && argv[i + 1]) configPath = argv[++i];
  }

  console.log('\nMulti-Agent Group Hub — Preflight Doctor\n');
  const results = await runDoctor({ configPath, checkFeishu, checkTelegram });

  const icons: Record<CheckSeverity, string> = {
    ok: '✅',
    warn: '⚠️ ',
    fail: '❌',
  };

  for (const r of results) {
    console.log(`${icons[r.severity]} ${r.name}: ${r.detail}`);
  }

  const fails = results.filter((r) => r.severity === 'fail').length;
  const warns = results.filter((r) => r.severity === 'warn').length;
  console.log(`\nSummary: ${results.length - fails - warns} ok, ${warns} warn, ${fails} fail\n`);
  if (fails > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
