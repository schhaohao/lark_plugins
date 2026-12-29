import readline from 'node:readline';
import { createAdapters } from './adapters/index.js';
import { loadConfig } from './config.js';
import { FeishuGateway } from './feishu/gateway.js';
import { FloorController } from './floor-controller.js';
import { LocalTerminalTransport } from './local-transport.js';
import { createLogger } from './logger.js';
import { HubStore } from './store.js';

const log = createLogger('hub');

function parseCliArgs(argv: string[]) {
  let configPath: string | undefined;
  let localMode = false;
  let mockMode = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--local') {
      localMode = true;
    } else if (arg === '--mock') {
      mockMode = true;
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i];
    }
  }

  return { configPath, localMode, mockMode };
}

async function runLocalSimulator(
  config: ReturnType<typeof loadConfig>,
  store: HubStore,
  controller: FloorController,
  mockMode: boolean,
): Promise<void> {
  const chatId = 'local-dev-room';
  console.log('\n==============================================================');
  console.log(`  Lark Multi-Agent Group Hub — 本地 4 人群模拟器 (${mockMode ? 'MOCK' : 'REAL CLI'})`);
  console.log(`  群成员: ${config.room.bossName}(你) + Claude + Codex + AGY`);
  console.log(`  工作目录: ${config.workspace.defaultCwd}`);
  console.log(`  输入 /help 查看快捷指令，Ctrl+C 退出`);
  console.log('==============================================================\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `\n[${config.room.bossName}] > `,
  });

  rl.prompt();

  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) {
      rl.prompt();
      return;
    }
    void controller
      .handleBossMessage({
        chatId,
        messageId: `local-boss-${Date.now()}`,
        senderName: config.room.bossName,
        text,
      })
      .then(() => controller.waitForIdle(chatId))
      .catch((err) => {
        console.error('Error:', err);
      })
      .finally(() => {
        rl.prompt();
      });
  });

  rl.on('close', () => {
    controller.stopAll();
    store.close();
    process.exit(0);
  });
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const config = loadConfig({ configPath: cli.configPath, localMode: cli.localMode });
  const store = new HubStore(cli.mockMode ? ':memory:' : config.storage.dbPath);
  const adapters = createAdapters(config, { mock: cli.mockMode });

  if (cli.localMode) {
    const transport = new LocalTerminalTransport(config);
    const controller = new FloorController(config, store, adapters, transport);
    await runLocalSimulator(config, store, controller, cli.mockMode);
    return;
  }

  const gateway = new FeishuGateway(config, store);
  const controller = new FloorController(config, store, adapters, gateway);
  gateway.setBossMessageHandler((input) => controller.handleBossMessage(input));

  const shutdown = async (signal: string) => {
    log.info(`Received ${signal}, shutting down...`);
    controller.stopAll();
    await gateway.stop();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await gateway.start();
  log.info('Lark Multi-Agent Group Hub is online', {
    mode: config.workspace.defaultMode,
    cwd: config.workspace.defaultCwd,
    maxAutoTurns: config.room.maxAutoTurns,
    enabledBots: Object.values(config.bots)
      .filter((b) => b.enabled)
      .map((b) => b.id),
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
