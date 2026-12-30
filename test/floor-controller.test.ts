import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

function makeTestConfig(
  maxAutoTurns = 5,
  extra?: Partial<Pick<HubConfig, 'projects' | 'rooms'>> & {
    extraBots?: BotConfig[];
    defaultSpeakers?: BotId[];
  },
): HubConfig {
  const mkBot = (id: BotId, displayName: string): BotConfig => ({
    id,
    driver: 'mock',
    enabled: true,
    displayName,
    aliases: [],
    appId: '',
    appSecret: '',
    openId: '',
    cardTemplate: 'blue',
    telegramBotToken: '',
    telegramUsername: '',
    command: id,
    extraArgs: [],
    promptMode: 'stdin',
    env: {},
    enableReadTools: false,
    maxToolSteps: 4,
    timeoutMs: 10_000,
    persona: `Role ${displayName}`,
  });

  const bots: Record<BotId, BotConfig> = {
    claude: mkBot('claude', 'Claude'),
    codex: mkBot('codex', 'Codex'),
    agy: mkBot('agy', 'AGY'),
  };
  for (const b of extra?.extraBots ?? []) {
    bots[b.id] = b;
  }

  return {
    workspace: { defaultCwd: process.cwd(), defaultMode: 'discuss' },
    projects: extra?.projects ?? {},
    rooms: extra?.rooms ?? {},
    storage: { dbPath: ':memory:' },
    room: {
      maxAutoTurns,
      defaultSpeakers: extra?.defaultSpeakers ?? ['claude', 'codex', 'agy'],
      bossName: '老板',
      allowedChatIds: [],
      bossOpenIds: ['ou_boss'],
    },
    feishu: {
      enabled: true,
      domain: 'feishu',
      primaryListener: 'agy',
      streamThrottleMs: 100,
      maxCardBytes: 24000,
    },
    telegram: {
      enabled: false,
      primaryListener: 'agy',
      bossUserIds: [],
      allowedChatIds: [],
      streamThrottleMs: 1000,
      maxMessageChars: 3900,
      isolateForumTopics: true,
    },
    bots,
  };
}

function makeAdapters(
  responder: MockResponder,
  delayMs = 10,
  botIds: BotId[] = ['claude', 'codex', 'agy'],
): Record<BotId, AgentAdapter> {
  const out: Record<BotId, AgentAdapter> = {};
  for (const id of botIds) {
    out[id] = new MockAdapter(id, responder, delayMs);
  }
  return out;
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

test('multi-project room isolation: Group A and Group B use independent cwds, sessions, and /cwd alias resets only that room', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-proj-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-proj-b-'));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-proj-c-'));

  const seenCwdByCall: Array<{ botId: BotId; cwd: string }> = [];
  const responder: MockResponder = (botId, params) => {
    seenCwdByCall.push({ botId, cwd: params.cwd });
    return `${botId}@${path.basename(params.cwd)}`;
  };

  try {
    const config = makeTestConfig(5, {
      projects: { projA: dirA, projB: dirB, projC: dirC },
      rooms: {
        groupA: { name: '项目A群', cwd: dirA, mode: 'discuss', defaultSpeakers: ['claude'] },
        groupB: { name: '项目B群', cwd: dirB, mode: 'work', defaultSpeakers: ['codex'] },
      },
    });
    const store = new HubStore(':memory:');
    const transport = new MemoryTransport();
    const controller = new FloorController(config, store, makeAdapters(responder, 5), transport);

    await Promise.all([
      controller.handleBossMessage({ chatId: 'groupA', text: '分析项目 A' }),
      controller.handleBossMessage({ chatId: 'groupB', text: '修改项目 B' }),
    ]);
    await Promise.all([controller.waitForIdle('groupA'), controller.waitForIdle('groupB')]);

    assert.equal(store.getRoomState('groupA')?.cwd, dirA);
    assert.equal(store.getRoomState('groupB')?.cwd, dirB);
    assert.equal(store.getRoomState('groupB')?.mode, 'work');
    assert.ok(seenCwdByCall.some((x) => x.botId === 'claude' && x.cwd === dirA));
    assert.ok(seenCwdByCall.some((x) => x.botId === 'codex' && x.cwd === dirB));

    // Switch groupA to projC via alias -> clears groupA sessions, leaves groupB untouched
    assert.ok(store.getAgentSession('groupA', 'claude'));
    assert.ok(store.getAgentSession('groupB', 'codex'));

    await controller.handleBossMessage({ chatId: 'groupA', text: '/cwd projC' });
    assert.equal(store.getRoomState('groupA')?.cwd, dirC);
    assert.equal(store.getAgentSession('groupA', 'claude'), undefined);
    // Group B remains completely isolated
    assert.equal(store.getRoomState('groupB')?.cwd, dirB);
    assert.ok(store.getAgentSession('groupB', 'codex'));

    store.close();
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test('N-Agent scalability: 5 bots (with DeepSeek & Grok on bench) wake up on @mention with full group history', async () => {
  const extraBots: BotConfig[] = [
    {
      id: 'deepseek',
      driver: 'openai-compatible',
      enabled: true,
      displayName: 'DeepSeek',
      aliases: ['ds'],
      appId: '',
      appSecret: '',
      openId: '',
      cardTemplate: 'indigo',
      telegramBotToken: '',
      telegramUsername: '',
      timeoutMs: 10_000,
      persona: 'DeepSeek',
      extraArgs: [],
      promptMode: 'stdin',
      env: {},
      enableReadTools: false,
      maxToolSteps: 4,
    },
    {
      id: 'grok',
      driver: 'openai-compatible',
      enabled: true,
      displayName: 'Grok',
      aliases: ['xai'],
      appId: '',
      appSecret: '',
      openId: '',
      cardTemplate: 'red',
      telegramBotToken: '',
      telegramUsername: '',
      timeoutMs: 10_000,
      persona: 'Grok',
      extraArgs: [],
      promptMode: 'stdin',
      env: {},
      enableReadTools: false,
      maxToolSteps: 4,
    },
  ];

  const grokPrompts: string[] = [];
  const responder: MockResponder = (botId, params) => {
    if (botId === 'claude') return 'Claude 先提出方案，@DeepSeek 帮看下算法复杂度';
    if (botId === 'deepseek') return 'DeepSeek 评估复杂度 O(N log N)，可行。';
    if (botId === 'grok') {
      grokPrompts.push(params.prompt);
      return 'Grok 红队意见：别过度设计。';
    }
    return '[PASS]';
  };

  const config = makeTestConfig(6, {
    extraBots,
    defaultSpeakers: ['claude', 'codex', 'agy'],
  });
  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  const adapters = makeAdapters(responder, 5, ['claude', 'codex', 'agy', 'deepseek', 'grok']);
  const controller = new FloorController(config, store, adapters, transport);

  // Boss speaks without @ -> defaultSpeakers starts with Claude -> Claude @mentions bench bot DeepSeek!
  await controller.handleBossMessage({ chatId: 'big-room', text: '讨论一个排序调度算法' });
  await controller.waitForIdle('big-room');

  assert.deepEqual(
    transport.messages.map((m) => m.botId),
    ['claude', 'deepseek'],
  );

  // Later Boss @mentions Grok (bench bot) -> Grok wakes up AND sees everything Claude & DeepSeek said!
  await controller.handleBossMessage({ chatId: 'big-room', text: '@Grok 你唱个反调' });
  await controller.waitForIdle('big-room');

  assert.equal(transport.messages.length, 3);
  assert.equal(transport.messages[2].botId, 'grok');
  assert.match(grokPrompts[0], /Claude 先提出方案/);
  assert.match(grokPrompts[0], /DeepSeek 评估复杂度/);

  store.close();
});

test('/model and /effort hot-switch model and reasoning effort per room without leaking across rooms', async () => {
  const observed: Array<{ chatIdHint: string; botId: BotId; model?: string; effort?: string }> = [];
  const responder: MockResponder = (botId, params) => {
    observed.push({
      chatIdHint: params.prompt.includes('ROOM_A') ? 'A' : 'B',
      botId,
      model: params.model,
      effort: params.reasoningEffort,
    });
    return 'ok';
  };

  const config = makeTestConfig(5);
  config.bots.claude.model = 'sonnet';
  config.bots.claude.reasoningEffort = 'low';

  const store = new HubStore(':memory:');
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, makeAdapters(responder, 5), transport);

  // Override Claude's model + all agents' effort in roomA only
  await controller.handleBossMessage({ chatId: 'roomA', text: '/model claude opus high' });
  await controller.handleBossMessage({ chatId: 'roomA', text: '/effort codex xhigh' });

  await controller.handleBossMessage({
    chatId: 'roomA',
    text: '@Claude @Codex ROOM_A check',
    explicitMentions: ['claude', 'codex'],
  });
  await controller.handleBossMessage({
    chatId: 'roomB',
    text: '@Claude ROOM_B check',
    explicitMentions: ['claude'],
  });
  await Promise.all([controller.waitForIdle('roomA'), controller.waitForIdle('roomB')]);

  const roomAClaude = observed.find((o) => o.chatIdHint === 'A' && o.botId === 'claude');
  const roomACodex = observed.find((o) => o.chatIdHint === 'A' && o.botId === 'codex');
  const roomBClaude = observed.find((o) => o.chatIdHint === 'B' && o.botId === 'claude');

  assert.equal(roomAClaude?.model, 'opus');
  assert.equal(roomAClaude?.effort, 'high');
  assert.equal(roomACodex?.effort, 'xhigh');
  // roomB remains on config defaults
  assert.equal(roomBClaude?.model, 'sonnet');
  assert.equal(roomBClaude?.effort, 'low');

  // /effort all low & /model reset
  await controller.handleBossMessage({ chatId: 'roomA', text: '/effort all low' });
  assert.equal(store.getAgentOverride('roomA', 'claude').reasoningEffort, 'low');
  assert.equal(store.getAgentOverride('roomA', 'codex').reasoningEffort, 'low');

  await controller.handleBossMessage({ chatId: 'roomA', text: '/model reset' });
  assert.deepEqual(store.getAgentOverride('roomA', 'claude'), {});

  store.close();
});
