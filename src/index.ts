import readline from 'node:readline';
import { createAdapters, listRegisteredDrivers } from './adapters/index.js';
import { CompositeTransport, type ChannelRoute } from './channels/composite-transport.js';
import { loadConfig } from './config.js';
import { FeishuGateway } from './feishu/gateway.js';
import { FloorController } from './floor-controller.js';
import { LocalTerminalTransport } from './local-transport.js';
import { createLogger } from './logger.js';
import { HubStore } from './store.js';
import { TelegramGateway } from './telegram/gateway.js';

const log = createLogger('hub');

function parseCliArgs(argv: string[]) {
  let configPath: string | undefined;
  let localMode = false;
  let mockMode = false;
  let roomId = 'local-dev-room';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--local') {
      localMode = true;
    } else if (arg === '--mock') {
      mockMode = true;
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg === '--room' && argv[i + 1]) {
      roomId = argv[++i];
    }
  }

  return { configPath, localMode, mockMode, roomId };
}

async function runLocalSimulator(
  config: ReturnType<typeof loadConfig>,
  store: HubStore,
  controller: FloorController,
  mockMode: boolean,
  chatId: string,
): Promise<void> {
  const enabledBots = Object.values(config.bots).filter((b) => b.enabled);
  const memberList = [config.room.bossName, ...enabledBots.map((b) => `${b.displayName}(${b.driver})`)].join(' + ');

  console.log('\n====================================================================');
  console.log(`  Lark Multi-Agent Group Hub — 本地多 Agent 群模拟器 (${mockMode ? 'MOCK' : 'REAL'})`);
  console.log(`  群 ID: ${chatId}`);
  console.log(`  群成员 (${enabledBots.length + 1} 人): ${memberList}`);
  console.log(`  默认工作目录: ${config.workspace.defaultCwd}`);
  console.log(`  支持命令: /cwd <目录或别名>  /projects  /agents  /status  /help`);
  console.log('====================================================================\n');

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
    await runLocalSimulator(config, store, controller, cli.mockMode, cli.roomId);
    return;
  }

  const routes: ChannelRoute[] = [];
  let feishuGateway: FeishuGateway | null = null;
  let telegramGateway: TelegramGateway | null = null;

  if (config.telegram.enabled) {
    telegramGateway = new TelegramGateway(config, store);
    routes.push({
      name: 'telegram',
      matches: (chatId) => chatId.startsWith('tg:'),
      transport: telegramGateway,
    });
  }

  if (config.feishu.enabled) {
    feishuGateway = new FeishuGateway(config, store);
    routes.push({
      name: 'feishu',
      matches: (chatId) => !chatId.startsWith('tg:'),
      transport: feishuGateway,
    });
  }

  const transport = new CompositeTransport(routes);
  const controller = new FloorController(config, store, adapters, transport);

  feishuGateway?.setBossMessageHandler((input) => controller.handleBossMessage(input));
  telegramGateway?.setBossMessageHandler((input) => controller.handleBossMessage(input));

  const shutdown = async (signal: string) => {
    log.info(`Received ${signal}, shutting down...`);
    controller.stopAll();
    await Promise.all([feishuGateway?.stop(), telegramGateway?.stop()]);
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await Promise.all([feishuGateway?.start(), telegramGateway?.start()]);

  const activeChannels = [
    config.feishu.enabled ? 'feishu' : null,
    config.telegram.enabled ? 'telegram' : null,
  ].filter(Boolean);

  log.info('Multi-Agent Group Hub is online', {
    channels: activeChannels,
    mode: config.workspace.defaultMode,
    defaultCwd: config.workspace.defaultCwd,
    projectAliases: Object.keys(config.projects),
    presetRooms: Object.keys(config.rooms),
    maxAutoTurns: config.room.maxAutoTurns,
    registeredDrivers: listRegisteredDrivers(),
    enabledAgents: Object.values(config.bots)
      .filter((b) => b.enabled)
      .map((b) => `${b.id}(${b.driver})`),
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
