import assert from 'node:assert/strict';
import test from 'node:test';
import { MockAdapter, type MockResponder } from '../src/adapters/mock.js';
import { FloorController } from '../src/floor-controller.js';
import { HubStore } from '../src/store.js';
import type {
  AgentAdapter,
  BotConfig,
  BotId,
  HubConfig,
  MessageTransport,
  TurnStreamHandle,
} from '../src/types.js';

interface RecordedMessage {
  kind: 'turn' | 'notice';
  botId: BotId;
  text: string;
  cancelled?: boolean;
}

class MemoryTransport implements MessageTransport {
  public readonly messages: RecordedMessage[] = [];
  public streamStarts = 0;

  async startTurnStream(_chatId: string, botId: BotId): Promise<TurnStreamHandle> {
    this.streamStarts += 1;
    let finished = false;
    return {
      update: async () => {},
      finish: async (finalMarkdown: string) => {
        finished = true;
        this.messages.push({ kind: 'turn', botId, text: finalMarkdown });
        return `msg-${this.messages.length}`;
      },
      cancel: async (reason?: string) => {
        if (!finished && reason) {
          this.messages.push({ kind: 'turn', botId, text: reason, cancelled: true });
        }
      },
    };
  }

  async sendNotice(_chatId: string, botId: BotId, text: string): Promise<string | undefined> {
    this.messages.push({ kind: 'notice', botId, text });
    return `notice-${this.messages.length}`;
  }
}

function makeTestConfig(maxAutoTurns = 5): HubConfig {
  const mkBot = (id: BotId, displayName: string): BotConfig => ({
    id,
    enabled: true,
    displayName,
    aliases: [],
    appId: '',
    appSecret: '',
    openId: '',
    cardTemplate: 'blue',
    command: id,
    extraArgs: [],
    timeoutMs: 10_000,
    persona: `Role ${displayName}`,
  });

  return {
    workspace: { defaultCwd: process.cwd(), defaultMode: 'discuss' },
    storage: { dbPath: ':memory:' },
    room: {
      maxAutoTurns,
      defaultOrder: ['claude', 'codex', 'agy'],
      bossName: '老板',
      allowedChatIds: [],
      bossOpenIds: ['ou_boss'],
    },
    feishu: {
      domain: 'feishu',
      primaryListener: 'agy',
      streamThrottleMs: 100,
      maxCardBytes: 24000,
    },
    bots: {
      claude: mkBot('claude', 'Claude'),
      codex: mkBot('codex', 'Codex'),
      agy: mkBot('agy', 'AGY'),
    },
  };
}

function makeAdapters(responder: MockResponder, delayMs = 10): Record<BotId, AgentAdapter> {
  return {
    claude: new MockAdapter('claude', responder, delayMs),
    codex: new MockAdapter('codex', responder, delayMs),
    agy: new MockAdapter('agy', responder, delayMs),
  };
}

test('4-person discussion: bots see each other incrementally and hand off via @mentions', async () => {
  const seenPrompts: Record<BotId, string[]> = { claude: [], codex: [], agy: [] };

  const responder: MockResponder = (botId, params, turn) => {
    seenPrompts[botId].push(params.prompt);
    if (botId === 'claude' && turn === 1) return '先用 SQLite 总线。@Codex 并发怎么防？';
    if (botId === 'codex' && turn === 1) return '加 epoch_id 打断。@AGY 你来总结下';
    if (botId === 'agy' && turn === 1) return '总结完毕：SQLite + epoch_id。@老板 请拍板';
    return '[PASS]';
  };

  const config = makeTestConfig(5);
  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, makeAdapters(responder), transport);

  await controller.handleBossMessage({ chatId: 'room1', text: '你们讨论一下架构' });
  await controller.waitForIdle('room1');

  assert.equal(transport.messages.length, 3);
  assert.deepEqual(
    transport.messages.map((m) => m.botId),
    ['claude', 'codex', 'agy'],
  );

  // Codex saw both Boss and Claude
  assert.match(seenPrompts.codex[0], /\[老板\]: 你们讨论一下架构/);
  assert.match(seenPrompts.codex[0], /\[Claude\]: 先用 SQLite 总线/);

  // AGY saw Boss, Claude, and Codex
  assert.match(seenPrompts.agy[0], /\[Codex\]: 加 epoch_id 打断/);

  store.close();
});

test('[PASS] outputs produce zero Feishu cards/messages', async () => {
  const responder: MockResponder = (botId) => {
    if (botId === 'claude') return '这个改动很小，直接改配置就行。';
    return '[PASS]';
  };

  const config = makeTestConfig(5);
  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, makeAdapters(responder), transport);

  await controller.handleBossMessage({ chatId: 'room-pass', text: '改个超时配置要大动吗？' });
  await controller.waitForIdle('room-pass');

  assert.equal(transport.messages.length, 1);
  assert.equal(transport.messages[0].botId, 'claude');
  // Lazy card creation ensured neither Codex nor AGY ever opened a card
  assert.equal(transport.streamStarts, 1);

  store.close();
});

test('explicit @mention wakes only the targeted bot while preserving shared GroupBus history', async () => {
  const responder: MockResponder = (botId, params) => {
    if (botId === 'codex') return 'Codex 收到，已检查。';
    return `Seen: ${params.prompt.includes('Codex 收到')}`;
  };

  const config = makeTestConfig(5);
  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, makeAdapters(responder), transport);

  await controller.handleBossMessage({
    chatId: 'room-at',
    text: '@Codex 帮我查下脚本',
    explicitMentions: ['codex'],
  });
  await controller.waitForIdle('room-at');

  assert.equal(transport.messages.length, 1);
  assert.equal(transport.messages[0].botId, 'codex');

  // Later Boss asks AGY -> AGY automatically sees what Boss and Codex said earlier!
  await controller.handleBossMessage({
    chatId: 'room-at',
    text: '@AGY 你看到刚才 Codex 说的了吗？',
    explicitMentions: ['agy'],
  });
  await controller.waitForIdle('room-at');

  assert.equal(transport.messages.length, 2);
  assert.equal(transport.messages[1].botId, 'agy');
  assert.equal(transport.messages[1].text, 'Seen: true');

  store.close();
});

test('maxAutoTurns circuit breaker halts endless bot-to-bot ping-pong', async () => {
  const responder: MockResponder = (botId) => {
    if (botId === 'claude') return '我认为方案 A 更好，@Codex 你怎么看？';
    if (botId === 'codex') return '不对，方案 B 更好，@Claude 再想想！';
    return '[PASS]';
  };

  const config = makeTestConfig(3);
  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, makeAdapters(responder, 5), transport);

  await controller.handleBossMessage({ chatId: 'room-cap', text: '你们辩论一下 A 还是 B' });
  await controller.waitForIdle('room-cap');

  const turns = transport.messages.filter((m) => m.kind === 'turn');
  const notices = transport.messages.filter((m) => m.kind === 'notice');
  assert.equal(turns.length, 3);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /已自主讨论 \*\*3 轮\*\*/);

  store.close();
});

test('Boss preemption aborts in-flight turn via epoch_id and prevents stale reply from being stored', async () => {
  const responder: MockResponder = (botId, params) => {
    if (!params.prompt.includes('直接做新任务')) {
      return `旧回答来自 ${botId}，这段很长用来模拟耗时输出以便被打断。`;
    }
    return `${botId} 已切换到新任务！`;
  };

  const config = makeTestConfig(5);
  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  // Slow mock delay so Boss can interrupt mid-turn
  const controller = new FloorController(config, store, makeAdapters(responder, 80), transport);

  await controller.handleBossMessage({ chatId: 'room-preempt', text: '旧问题：随便聊聊' });
  await new Promise((r) => setTimeout(r, 100));

  // Boss interrupts mid-flight
  await controller.handleBossMessage({
    chatId: 'room-preempt',
    text: '@AGY 先别聊了，直接做新任务',
    explicitMentions: ['agy'],
  });
  await controller.waitForIdle('room-preempt');

  const stored = store.getRecentMessages('room-preempt', 20);
  const claudeSaved = stored.some((m) => m.senderRole === 'claude');
  assert.equal(claudeSaved, false);

  const agyNew = stored.find((m) => m.senderRole === 'agy');
  assert.ok(agyNew);
  assert.equal(agyNew.content, 'agy 已切换到新任务！');

  store.close();
});

test('slash commands update mode, rounds, and reset sessions cleanly', async () => {
  const config = makeTestConfig(5);
  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  const controller = new FloorController(
    config,
    store,
    makeAdapters(() => 'ok'),
    transport,
  );

  await controller.handleBossMessage({ chatId: 'room-cmd', text: '/mode work' });
  assert.equal(store.getRoomState('room-cmd')?.mode, 'work');

  await controller.handleBossMessage({ chatId: 'room-cmd', text: '/rounds 8' });
  assert.equal(store.getRoomState('room-cmd')?.maxAutoTurns, 8);

  store.setAgentSession('room-cmd', 'claude', 'old-sid');
  await controller.handleBossMessage({ chatId: 'room-cmd', text: '/new' });
  assert.equal(store.getAgentSession('room-cmd', 'claude'), undefined);

  store.close();
});
