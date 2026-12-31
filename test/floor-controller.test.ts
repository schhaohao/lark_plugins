import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MockAdapter, type MockResponder } from '../src/adapters/mock.js';
import { FeishuGateway } from '../src/feishu/gateway.js';
import { TelegramGateway } from '../src/telegram/gateway.js';
import { TelegramMessageStreamer } from '../src/telegram/streamer.js';
import { FeishuCardStreamer } from '../src/feishu/card-streamer.js';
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

test('delivery: long backlog keeps current request, accounts for gaps and excludes own replies', async (t) => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const chatId = 'delivery';
  const prompts: string[] = [];
  const transport = new MemoryTransport();
  const controller = new FloorController(makeTestConfig(), store, makeAdapters((_, p) => {
    prompts.push(p.prompt);
    return 'MY_PRIVATE_MARKER';
  }, 0), transport);
  for (let i = 1; i <= 45; i++) {
    store.appendMessage({ chatId, senderRole: 'claude', senderName: 'Claude', content: 'prior-' + i, epochId: 0 });
    store.appendMessage({ chatId: 'other', senderRole: 'boss', senderName: 'boss', content: 'OTHER_ROOM', epochId: 0 });
  }
  await controller.handleBossMessage({ chatId, text: '@Codex CURRENT_REQUEST' });
  await controller.waitForIdle(chatId);
  assert.match(prompts[0], /CURRENT_REQUEST/);
  assert.match(prompts[0], /prior-45/);
  assert.doesNotMatch(prompts[0], /OTHER_ROOM/);
  assert.equal(store.getBotCursor(chatId, 'codex'), 91);
  await controller.handleBossMessage({ chatId, text: '/context codex' });
  await controller.waitForIdle(chatId);
  assert.equal(prompts.length, 1);
  assert.match(transport.messages.at(-1)!.text, /省略 6 条/);
  assert.equal(store.latestDelivery(chatId, 'codex')?.selectedIds.length, 40);
  assert.equal(store.getBotCursor(chatId, 'codex'), 91);
  await controller.handleBossMessage({ chatId, text: '@Codex NEXT_REQUEST' });
  await controller.waitForIdle(chatId);
  assert.doesNotMatch(prompts[1], /MY_PRIVATE_MARKER/);
});

for (const outcome of ['timeout', 'error', 'empty', 'interrupted-stream']) {
  test('delivery: no acknowledgement or handoff on ' + outcome, async (t) => {
    const store = new HubStore(':memory:');
    t.after(() => store.close());
    const config = makeTestConfig();
    config.bots.codex.timeoutMs = 25;
    const adapters = makeAdapters(() => 'unexpected', 0);
    adapters.codex = {
      id: 'codex', driver: 'mock',
      async *runTurn({ signal }) {
        yield { type: 'session', sessionId: 'unconfirmed' };
        if (outcome === 'empty') return;
        yield { type: 'delta', text: 'partial @Claude' };
        if (outcome === 'timeout' && !signal.aborted) {
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        }
        if (outcome === 'error') yield { type: 'error', text: 'failure' };
      },
    };
    const transport = new MemoryTransport();
    const controller = new FloorController(config, store, adapters, transport);
    await controller.handleBossMessage({ chatId: 'r', text: '@Codex check' });
    await controller.waitForIdle('r');
    assert.equal(store.getLatestMessageId('r'), 1);
    assert.equal(store.getBotCursor('r', 'codex'), 0);
    assert.equal(store.getAgentSession('r', 'codex'), undefined);
    assert.equal(transport.messages.length, 1);
    assert.doesNotMatch(transport.messages[0].text, /partial/);
  });
}

test('delivery: old parent is pinned once, even after reading, and /new isolates new agents', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const config = makeTestConfig();
  const prompts: string[] = [];
  const controller = new FloorController(config, store, makeAdapters((_, p) => {
    prompts.push(p.prompt);
    return 'reply';
  }, 0), new MemoryTransport());
  const chatId = 'refs';
  const send = async (text: string, parentMessageId?: string) => {
    await controller.handleBossMessage({ chatId, text, parentMessageId });
    await controller.waitForIdle(chatId);
  };
  await send('@Codex ORIGINAL_TASK');
  store.appendMessage({ chatId, feishuMessageId: 'ref', senderName: 'Claude',
    senderRole: 'claude', content: 'SECOND_POINT', epochId: 1 });
  await send('@Codex read');
  for (let i = 0; i < 50; i++) {
    store.appendMessage({ chatId, senderName: 'AGY', senderRole: 'agy', content: 'background', epochId: 2 });
  }
  await send('@Codex verify', 'ref');
  assert.match(prompts[2], /ORIGINAL_TASK/);
  assert.match(prompts[2], /用户引用/);
  assert.equal(prompts[2].split('SECOND_POINT').length, 2);
  await send('/summary');
  assert.match(prompts[3], /@Codex verify/);
  config.bots.claude.enabled = false;
  await send('/new');
  assert.equal(store.latestDelivery(chatId, 'codex'), undefined);
  config.bots.claude.enabled = true;
  await send('@Claude after reset', 'ref');
  assert.match(prompts[4], /引用缺失/);
  assert.doesNotMatch(prompts[4], /SECOND_POINT|ORIGINAL_TASK|background/);
});

test('delivery: multiple pending handoffs reach the same reviewer in one call', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const seen: string[] = [];
  const controller = new FloorController(makeTestConfig(), store, makeAdapters((id, p) => {
    if (id === 'claude') return '@AGY 先查，@Codex 评审';
    if (id === 'agy') return '@Codex 补查';
    seen.push(p.prompt);
    return '[PASS]';
  }, 0), new MemoryTransport());
  await controller.handleBossMessage({ chatId: 'merge', text: '@Claude 开始' });
  await controller.waitForIdle('merge');
  assert.equal(seen.length, 1);
  assert.match(seen[0], /同事请求.*#2、#3/);
  assert.equal(store.latestDelivery('merge', 'codex')?.outcome, 'pass');
});

test('delivery: user interruption during publication cannot acknowledge or hand off the old reply', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const transport = new MemoryTransport();
  const chatId = 'interrupt';
  const controller = new FloorController(makeTestConfig(), store, makeAdapters(id =>
    id === 'codex' ? 'obsolete @Claude' : '[PASS]', 0), transport);
  transport.startTurnStream = async () => ({
    update: async () => {}, cancel: async () => {},
    finish: async () => {
      await controller.handleBossMessage({ chatId, text: '@AGY replacement' });
      return 'late';
    },
  });
  await controller.handleBossMessage({ chatId, text: '@Codex old' });
  await controller.waitForIdle(chatId);
  assert.deepEqual(store.getRecentMessages(chatId).map(m => m.content), ['@Codex old', '@AGY replacement']);
  assert.equal(store.getBotCursor(chatId, 'codex'), 0);
  assert.equal(store.latestDelivery(chatId, 'claude'), undefined);
  assert.equal(store.latestDelivery(chatId, 'agy')?.outcome, 'pass');
});

test('delivery: failed Feishu final patch does not commit or schedule peer', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const config = makeTestConfig();
  const transport = new MemoryTransport();
  transport.startTurnStream = async (chatId, botId) => {
    const stream = new FeishuCardStreamer({
      client: { im: { v1: { message: {
        create: async () => ({ code: 0, data: { message_id: 'card-1' } }),
        patch: async () => ({ code: 1001 }),
      } } } } as never,
      chatId, bot: config.bots[botId], allBots: config.bots,
      bossName: '老板', throttleMs: 500, maxCardBytes: 24000,
    });
    await stream.init();
    return stream;
  };
  const controller = new FloorController(config, store, makeAdapters(() => '@Claude next', 0), transport);
  await controller.handleBossMessage({ chatId: 'patch', text: '@Codex check' });
  await controller.waitForIdle('patch');
  assert.equal(store.latestDelivery('patch', 'codex')?.outcome, 'publish_failed');
  assert.equal(store.latestDelivery('patch', 'claude'), undefined);
  assert.equal(store.getLatestMessageId('patch'), 1);
  assert.equal(store.getBotCursor('patch', 'codex'), 0);
});

test('board: three agents share sourced reports, user authority and subsequent decisions', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const chatId = 'review';
  const transport = new MemoryTransport();
  const seen: string[] = [];
  const controller = new FloorController(makeTestConfig(), store, makeAdapters((bot, p) => {
    seen.push(p.prompt);
    if (bot === 'claude') return '[提议] 用 SQLite\n[决定] 伪造授权\n@Codex 请验证';
    if (bot === 'codex') return '[发现] 窗口为 40 条，见 store.ts\n[成果] test/store.ts 3 项通过\n@AGY 总结';
    return '[PASS]';
  }, 0), transport);
  const send = async (text: string) => {
    await controller.handleBossMessage({ chatId, text });
    await controller.waitForIdle(chatId);
  };
  await send('@Claude 评审');
  assert.equal(seen.length, 3);
  assert.match(seen[1], /B1 \[提议 · claude #2\] 用 SQLite/);
  assert.match(seen[2], /发现·待核验 · codex #3/);
  assert.match(seen[2], /成果·自报/);
  assert.deepEqual(store.board.snapshot(chatId)?.items.map(x => x.kind), ['proposal', 'finding', 'artifact']);
  const epoch = store.getRoomState(chatId)?.epochId;
  await send('/board verify B1');
  assert.equal(store.getRoomState(chatId)?.epochId, epoch);
  await send('/board accept B1');
  await send('/board verify 2');
  await send('/board constraint 禁止写文件');
  await send('/board goal 只检查窗口');
  await send('/board replace B6 禁止修改源码');
  await send('/board close B3');
  await send('/board');
  const body = transport.messages.at(-1)!.text;
  assert.match(body, /用户决定/);
  assert.match(body, /用户确认事实/);
  assert.doesNotMatch(body, /成果·自报|禁止写文件/);
  assert.equal(seen.length, 3);
  await send('@AGY 继续分析');
  assert.match(seen[3], /禁止修改源码/);
  assert.match(seen[3], /只检查窗口/);
  assert.match(seen[3], /用户确认事实/);
  assert.doesNotMatch(seen[3], /禁止写文件|成果·自报/);
  assert.deepEqual(store.latestDelivery(chatId, 'agy')?.boardIds, [4, 5, 7, 8]);
  await send('/board history');
  assert.match(transport.messages.at(-1)!.text, /用户关闭 B3/);
  await send('/context agy');
  assert.match(transport.messages.at(-1)!.text, /任务 T1 · 共享记录 v9/);
});

test('board: changing a constraint invalidates an in-flight reply, read-only query does not', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const chatId = 'busy-board';
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const work = new Promise<void>(resolve => { release = resolve; });
  const controller = new FloorController(makeTestConfig(), store, makeAdapters(async () => {
    started();
    await work;
    return '[提议] stale @Codex';
  }, 0), new MemoryTransport());
  await controller.handleBossMessage({ chatId, text: '@Claude review' });
  await ready;
  await controller.handleBossMessage({ chatId, text: '/board' });
  assert.equal(store.getRoomState(chatId)?.epochId, 1);
  await controller.handleBossMessage({ chatId, text: '/board constraint 只读' });
  release();
  await controller.waitForIdle(chatId);
  assert.equal(store.getRoomState(chatId)?.epochId, 2);
  assert.deepEqual(store.board.snapshot(chatId)?.items.map(x => x.body), ['只读']);
  assert.equal(store.getLatestMessageId(chatId), 1);
  assert.equal(store.latestDelivery(chatId, 'codex'), undefined);
});

test('board: restart recovers task and recent history without crossing room or reset boundaries', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-board-'));
  const file = path.join(dir, 'test.db');
  let store = new HubStore(file);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const transport = new MemoryTransport();
  const config = makeTestConfig();
  const adapters = makeAdapters(() => 'previous-result', 0);
  let controller = new FloorController(config, store, adapters, transport);
  const send = async (text: string, chatId = 'a') => {
    await controller.handleBossMessage({ chatId, text });
    await controller.waitForIdle(chatId);
  };
  await send('@Claude first');
  await send('/board decision stable');
  await send('@Claude other', 'b');
  await send('/board close B1', 'b');
  assert.equal(store.board.snapshot('a')?.items.length, 1);
  assert.equal(store.board.snapshot('b')?.items.length, 0);
  store.close();
  store = new HubStore(file);
  const seen: string[] = [];
  const fresh = makeAdapters((_, p) => {
    seen.push(p.prompt);
    return '[PASS]';
  }, 0);
  fresh.claude.hasSession = () => false;
  controller = new FloorController(config, store, fresh, transport);
  await send('@Claude next');
  assert.match(seen[0], /stable/);
  assert.doesNotMatch(seen[0], /@Claude other/);
  await send('@Claude next again');
  assert.match(seen[1], /恢复会话/);
  assert.match(seen[1], /previous-result/);
  await send('/new');
  assert.equal(store.board.snapshot('a'), undefined);
  await send('@Claude fresh');
  assert.doesNotMatch(seen[2], /stable|previous-result/);
  await send('/board decision new-record');
  await send('/cwd ' + dir);
  assert.equal(store.board.snapshot('a'), undefined);
  assert.ok(store.board.snapshot('b'));
});

test('handoff: final allowed turn delegates to bench and survives restart, duplicate events, and /continue', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-h-'));
  const file = path.join(dir, 'db');
  let store = new HubStore(file);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const config = makeTestConfig(1, {defaultSpeakers:['claude']});
  const transport = new MemoryTransport();
  const calls: string[] = [];
  const init = () => new FloorController(config,store,makeAdapters((id, p) => {
    calls.push(id);
    if (id === 'claude') return '[请求 @Codex] check resume';
    return p.prompt.includes('H1 来自 claude') ? '[答复 H1] verified' : 'missing';
  },0),transport);
  let controller = init();
  const send = async (text: string, eventKey?: string) => {
    await controller.handleBossMessage({ chatId:'r',text,eventKey });
    await controller.waitForIdle('r');
  };
  await send('review','evt');
  await send('review','evt');
  assert.deepEqual(calls,['claude']);
  store.close();
  store = new HubStore(file);
  controller = init();
  await send('/pending');
  assert.match(transport.messages.at(-1)!.text,/H1.*check resume/);
  await send('/continue');
  assert.deepEqual(calls,['claude','codex']);
  await send('/pending H1');
  assert.match(transport.messages.at(-1)!.text,/answered/);
  await send('/resume H1');
  assert.equal(calls.length,2);
});

test('handoff: partial answers, quoted mentions, explicit retry, cancellation and task boundary',async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const transport = new MemoryTransport();
  const calls: string[] = [];
  const controller = new FloorController(makeTestConfig(),store,makeAdapters((id,p) => {
    calls.push(id);
    if (id==='claude') return '> @AGY quote\n~~~\n@AGY example\n~~~\n[请求 @Codex] first\n[请求 @Codex] second';
    return p.prompt.includes('H1 来自') ? '[答复 H1] done' : '[答复 H2] verified';
  },0),transport);
  const send = async (text: string) => {
    await controller.handleBossMessage({chatId:'r',text});
    await controller.waitForIdle('r');
  };
  await send('[请求 @Codex] first\n[请求 @Codex] second');
  assert.equal(store.handoffs.list('r',1)[0].status,'answered');
  assert.equal(store.handoffs.list('r',2)[0].status,'blocked');
  await send('/resume H2');
  assert.equal(store.handoffs.list('r',2)[0].status,'answered');
  await send('@Claude review');
  assert.deepEqual(calls,['codex','codex','claude','codex']);
  await send('/cancel H4');
  assert.equal(store.handoffs.list('r',4)[0].status,'cancelled');
  await send('/new');
  await send('/pending H4');
  assert.match(transport.messages.at(-1)!.text,/暂无/);
  await send('/continue');
  assert.equal(calls.length,4);
});

test('handoff: publication uncertainty cannot replay automatically',async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const transport = new MemoryTransport();
  let calls=0;
  transport.startTurnStream = async () => ({
    externalId:'known-card',update:async()=>{},cancel:async()=>{},finish:async()=>{throw new Error('lost ACK');},
  });
  const controller = new FloorController(makeTestConfig(),store,makeAdapters(() => {
    calls++; return 'answer';
  },0),transport);
  for(const text of ['@Codex review','/continue','/resume H1','/pending']) {
    await controller.handleBossMessage({chatId:'r',text});
    await controller.waitForIdle('r');
  }
  assert.equal(calls,1);
  assert.match(transport.messages.at(-1)!.text,/发布状态未知.*known-card/s);
});

test('budget: preserves pins and stops before invoking model on oversized required input',async t=>{
  const store = new HubStore(':memory:');
  t.after(()=>store.close());
  const config=makeTestConfig();
  config.room.contextTokens=2500;
  const calls:string[]=[];
  const controller=new FloorController(config,store,makeAdapters((_,p)=>{calls.push(p.prompt);return 'ok';},0),new MemoryTransport());
  const chatId='budget';
  store.appendMessage({chatId,senderRole:'agy',senderName:'AGY',content:'background'.repeat(3000),epochId:0});
  await controller.handleBossMessage({chatId,text:'@Codex pinned'});
  await controller.waitForIdle(chatId);
  assert.equal(calls.length,1);
  assert.match(calls[0],/pinned/);
  assert.doesNotMatch(calls[0],/background/);
  assert.deepEqual(store.latestDelivery(chatId,'codex')?.droppedIds,[1]);
  const cursor=store.getBotCursor(chatId,'codex');
  await controller.handleBossMessage({chatId,text:'@Codex '+ '超'.repeat(5000)});
  await controller.waitForIdle(chatId);
  assert.equal(calls.length,1);
  assert.equal(store.latestDelivery(chatId,'codex')?.outcome,'context_overflow');
  assert.equal(store.getBotCursor(chatId,'codex'),cursor);
});

test('preview does not claim jobs, touch cursors, create sessions or call the model',async t=>{
  const store=new HubStore(':memory:');
  t.after(()=>store.close());
  const transport=new MemoryTransport();
  let calls=0;
  const controller=new FloorController(makeTestConfig(1),store,makeAdapters(()=>{
    calls++; return '@Codex check';
  },0),transport);
  const chatId='preview';
  await controller.handleBossMessage({chatId,text:'@Claude hello'});
  await controller.waitForIdle(chatId);
  const before=store.handoffs.list(chatId);
  await controller.handleBossMessage({chatId,text:'/context codex --preview'});
  await controller.waitForIdle(chatId);
  assert.match(transport.messages.at(-1)!.text,/可投递/);
  assert.equal(calls,1);
  assert.deepEqual(store.handoffs.list(chatId),before);
  assert.equal(store.latestDelivery(chatId,'codex'),undefined);
  assert.equal(store.getAgentSession(chatId,'codex'),undefined);
  assert.equal(store.getBotCursor(chatId,'codex'),0);
});

test('read-only lookup continuation stays private and reuses AGY session, never replays work',async t=>{
  const store=new HubStore(':memory:');
  t.after(()=>store.close());
  const transport=new MemoryTransport();
  const calls:string[]=[];
  const agy:AgentAdapter={
    id:'agy',driver:'agy-cli',
    async *runTurn(p) {
      calls.push(p.prompt);
      yield {type:'session',sessionId:'s'};
      const text = p.sessionId === 's' ? '[答复 H1] yes' :
        '[查询] {"name":"get_message","arguments":{"messageId":1}}';
      yield {type:'delta',text:text.slice(0,2)};
      yield {type:'delta',text:text.slice(2)};
      yield {type:'final',text};
    },
  };
  const controller=new FloorController(makeTestConfig(),store,{agy},transport);
  const chatId='lookup';
  await controller.handleBossMessage({chatId,text:'@AGY 问题'});
  await controller.waitForIdle(chatId);
  assert.equal(calls.length,2);
  assert.match(calls[1],/只读查询结果.*\n.*问题/);
  assert.equal(transport.messages.length,1);
  assert.deepEqual(store.getRecentMessages(chatId).map(x=>x.content),['@AGY 问题','[答复 H1] yes']);
  assert.match(store.latestDelivery(chatId,'agy')!.queries![0],/get_message/);
  await controller.handleBossMessage({chatId,text:'/mode work'});
  await controller.handleBossMessage({chatId,text:'@AGY work'});
  await controller.waitForIdle(chatId);
  assert.equal(calls.length,3);
  assert.doesNotMatch(calls[2],/可单独回复一行/);
});

test('replay: ten window sizes, ten targeted handoffs and ten interrupted rounds',async t=>{
  const store=new HubStore(':memory:');
  t.after(()=>store.close());
  const prompts=new Map<string,string>();
  const controller=new FloorController(makeTestConfig(1),store,makeAdapters((id,p)=>{
    if(id==='claude') return '[请求 @Codex] 复核';
    const number=p.prompt.match(/待办[^\n]*\nH(\d+) 来自/)?.[1];
    prompts.set(id,p.prompt);
    return '[答复 H'+number+'] 已查';
  },0),new MemoryTransport());
  for(const [index,n] of [0,1,8,38,39,40,41,80,160,1000].entries()){
    const chatId='case'+index;
    const send=async (text:string)=>{
      await controller.handleBossMessage({chatId,text});
      await controller.waitForIdle(chatId);
    };
    await send('@Claude 演练'+index);
    const item=store.handoffs.list(chatId)[0];
    assert.equal(item.target,'codex');
    assert.equal(item.status,'pending');
    await send('/stop');
    assert.equal(store.handoffs.list(chatId)[0].status,'suspended');
    for(let k=0;k<n;k++) store.appendMessage({chatId,senderRole:'agy',senderName:'AGY',content:'次要背景'+k,epochId:2});
    await send('/continue');
    assert.ok(prompts.get('codex')?.includes('演练'+index));
    assert.ok(prompts.get('codex')?.includes('复核'));
    assert.equal(store.handoffs.list(chatId,item.id)[0].status,'answered');
    assert.equal(store.handoffs.list(chatId).length,0);
  }
});

test('quota failure is actionable in chat and context, preserves handoff for explicit retry', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const config = makeTestConfig();
  const adapters = makeAdapters(() => '[PASS]', 0);
  let calls = 0;
  adapters.codex = {
    id: 'codex', driver: 'codex-cli',
    async *runTurn() {
      calls++;
      yield { type: 'session', sessionId: 'codex-session' };
      if (calls === 1) {
        yield { type: 'error', text: 'You’ve hit your usage limit. Try again at 5:18 PM. PRIVATE_BACKEND_DETAIL' };
        yield { type: 'error', text: 'Codex app-server turn failed.' };
        yield { type: 'final', text: 'partial output' };
      } else {
        yield { type: 'final', text: '已完成检查' };
      }
    },
  };
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, adapters, transport);
  const chatId = 'quota-room';
  await controller.handleBossMessage({ chatId, text: '@Codex 检查后端测试' });
  await controller.waitForIdle(chatId);
  const [job] = store.handoffs.list(chatId);
  assert.equal(job.status, 'blocked');
  assert.equal(job.reason, 'error');
  assert.equal(store.getBotCursor(chatId, 'codex'), 0);
  assert.equal(store.getAgentSession(chatId, 'codex'), undefined);
  assert.equal(store.getLatestMessageId(chatId), 1);
  assert.equal(calls, 1);
  assert.match(transport.messages.at(-1)!.text, /额度已用尽.*5:18 PM/);
  assert.match(transport.messages.at(-1)!.text, new RegExp('/resume H' + job.id));
  assert.doesNotMatch(transport.messages.at(-1)!.text, /PRIVATE_BACKEND_DETAIL|partial output/);
  const failed = store.latestDelivery(chatId, 'codex');
  assert.equal(failed?.failure?.code, 'usage_limit');
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_BACKEND_DETAIL/);
  await controller.handleBossMessage({ chatId, text: '/context codex' });
  assert.match(transport.messages.at(-1)!.text, /额度已用尽/);
  assert.equal(calls, 1);
  await controller.handleBossMessage({ chatId, text: '/resume H' + job.id });
  await controller.waitForIdle(chatId);
  assert.equal(calls, 2);
  assert.equal(store.handoffs.list(chatId, job.id)[0].status, 'answered');
  assert.equal(store.latestDelivery(chatId, 'codex')?.outcome, 'completed');
  assert.equal(store.latestDelivery(chatId, 'codex')?.failure, undefined);
});

test('direct multi-mention starts peers concurrently on one snapshot, then drains handoffs', { timeout: 3000 }, async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const config = makeTestConfig();
  config.workspace.defaultMode = 'work';
  const chatId = 'parallel-wave';
  const started: string[] = [];
  const prompts = new Map<string, string[]>();
  let bothStarted!: () => void;
  const ready = new Promise<void>(resolve => { bothStarted = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  const adapters = makeAdapters(async (id, params, turn) => {
    const inputs = prompts.get(id) ?? [];
    inputs.push(params.prompt);
    prompts.set(id, inputs);
    if (turn === 1) {
      started.push(id);
      if (started.length === 2) bothStarted();
      await gate;
      if (id === 'claude') return '[发现] CLAUDE_REPORT\n@AGY 帮忙复核';
      if (id === 'agy') return '[发现] AGY_REPORT';
    }
    return '已复核两份报告';
  }, 0);
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, adapters, transport);
  await controller.handleBossMessage({ chatId, text: '@Claude @AGY 汇报进度' });
  await ready;
  assert.deepEqual(new Set(started), new Set(['claude', 'agy']));
  assert.equal(store.handoffs.list(chatId).filter(x => x.status === 'running').length, 2);
  await controller.handleBossMessage({ chatId, text: '/status' });
  assert.match(transport.messages.at(-1)!.text, /正在发言：claude、agy/);
  release();
  await controller.waitForIdle(chatId);
  assert.equal(prompts.get('claude')!.length, 1);
  assert.equal(prompts.get('agy')!.length, 2);
  assert.doesNotMatch(prompts.get('agy')![0], /CLAUDE_REPORT/);
  assert.match(prompts.get('agy')![0], /并发执行提醒/);
  assert.match(prompts.get('agy')![1], /CLAUDE_REPORT/);
  assert.match(prompts.get('agy')![1], /AGY_REPORT/);
  const messages = store.getRecentMessages(chatId, 10);
  assert.equal(messages.filter(m => m.senderRole !== 'boss').length, 3);
  assert.ok(store.board.snapshot(chatId)?.items.some(x => x.body === 'CLAUDE_REPORT'));
  assert.ok(store.board.snapshot(chatId)?.items.some(x => x.body === 'AGY_REPORT'));
  assert.equal(store.latestDelivery(chatId, 'claude')?.through, 1);
  assert.equal(store.handoffs.list(chatId).length, 0);
});

test('new user message cancels every parallel sibling without committing late replies', { timeout: 3000 }, async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const config = makeTestConfig();
  const started = new Set<string>(), aborted = new Set<string>();
  let bothStarted!: () => void;
  const ready = new Promise<void>(resolve => { bothStarted = resolve; });
  const adapters = makeAdapters(() => 'NEW_RESPONSE', 0);
  for (const id of ['claude', 'codex']) {
    adapters[id] = { id, driver: 'mock', async *runTurn({ signal }) {
      started.add(id);
      yield { type: 'delta', text: 'OLD_PARTIAL' };
      await new Promise<void>(resolve => {
        const cancel = () => { aborted.add(id); resolve(); };
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
        if (started.size === 2) bothStarted();
      });
      yield { type: 'final', text: 'OLD_FINAL @AGY' };
    }};
  }
  const controller = new FloorController(config, store, adapters, new MemoryTransport());
  const chatId = 'parallel-cancel';
  await controller.handleBossMessage({ chatId, text: '@Claude @Codex old' });
  await ready;
  await controller.handleBossMessage({ chatId, text: '@AGY new' });
  await controller.waitForIdle(chatId);
  assert.deepEqual(aborted, started);
  assert.equal(aborted.size, 2);
  const replies = store.getRecentMessages(chatId, 10).filter(m => m.senderRole !== 'boss');
  assert.deepEqual(replies.map(m => m.content), ['NEW_RESPONSE']);
  assert.equal(store.getBotCursor(chatId, 'claude'), 0);
  assert.equal(store.getBotCursor(chatId, 'codex'), 0);
});

test('parallel wave preserves per-agent timeout and total reply cap', { timeout: 3000 }, async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const config = makeTestConfig(2);
  config.bots.claude.timeoutMs = 20;
  const adapters = makeAdapters(id => id === 'codex' ? '@AGY 复核' : '完成', 0);
  adapters.claude = { id: 'claude', driver: 'mock', async *runTurn({ signal }) {
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
  }};
  const controller = new FloorController(config, store, adapters, new MemoryTransport());
  const chatId = 'parallel-timeout';
  await controller.handleBossMessage({ chatId, text: '@Claude @Codex @AGY 检查' });
  await controller.waitForIdle(chatId);
  assert.equal(store.latestDelivery(chatId, 'claude')?.outcome, 'timeout');
  assert.equal(store.latestDelivery(chatId, 'codex')?.outcome, 'completed');
  assert.equal(store.latestDelivery(chatId, 'agy')?.outcome, 'completed');
  assert.equal(store.getRecentMessages(chatId, 10).filter(m => m.senderRole !== 'boss').length, 2);
});

test('parallel direct mentions reserve reply slots and retain undispatched requests at the cap', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const calls: string[] = [];
  const adapters = makeAdapters(id => {
    calls.push(id);
    return '完成';
  }, 0);
  const controller = new FloorController(makeTestConfig(2), store, adapters, new MemoryTransport());
  const chatId = 'parallel-cap';
  await controller.handleBossMessage({ chatId, text: '@Claude @Codex @AGY 检查' });
  await controller.waitForIdle(chatId);
  assert.equal(calls.length, 2);
  assert.equal(store.getRecentMessages(chatId, 10).filter(m => m.senderRole !== 'boss').length, 2);
  const [pending] = store.handoffs.list(chatId);
  assert.equal(pending.target, 'agy');
  assert.equal(pending.status, 'pending');
  await controller.handleBossMessage({ chatId, text: '/continue' });
  await controller.waitForIdle(chatId);
  assert.equal(calls.at(-1), 'agy');
  assert.equal(store.handoffs.list(chatId).length, 0);
});

test('a failed cap notice is handled even without waitForIdle, and the queue recovers', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const transport = new MemoryTransport();
  const attempted = Promise.withResolvers<void>();
  transport.sendNotice = async () => {
    attempted.resolve();
    throw new Error('simulated channel failure');
  };
  const controller = new FloorController(makeTestConfig(1), store, makeAdapters(() => 'ok', 0), transport);
  const chatId = 'notice';
  await controller.handleBossMessage({ chatId, text: 'first' });
  await attempted.promise;
  // Let Node detect any unhandled rejection before scheduling another drain.
  await new Promise(resolve => setImmediate(resolve));
  await controller.handleBossMessage({ chatId, text: '@Claude next' });
  await controller.waitForIdle(chatId);
  assert.equal(transport.messages.length, 2);
});

for (const channel of ['Telegram', 'Feishu']) {
  const chatId = channel === 'Telegram' ? 'tg:-123' : 'oc_a';

  test(channel + ' drops a slow attachment and sibling redelivery after /stop', async t => {
    const config = makeTestConfig();
    config.telegram.bossUserIds = [42];
    const store = new HubStore(':memory:');
    t.after(() => store.close());
    const transport = new MemoryTransport();
    const controller = new FloorController(config, store, makeAdapters(() => 'obsolete', 0), transport);
    const tg = new TelegramGateway(config, store);
    const fs = new FeishuGateway(config, store);
    for (const gateway of [tg, fs]) gateway.setBossMessageHandler(input => controller.handleBossMessage(input));
    const gate = Promise.withResolvers<[]>();
    let downloads = 0;
    const download = async () => ++downloads === 1 ? gate.promise : [] as [];
    tg['downloadAttachments'] = download;
    fs['downloadMessageAttachments'] = download;
    const send = (id: number, text: string, bot = 'claude') => channel === 'Telegram'
      ? tg['handleIncomingMessage'](bot, {
        from: { id: 42 }, chat: { id: -123 }, message_id: id, text, photo: id === 1 ? [{}] : undefined,
      } as never)
      : fs['handleIncomingEvent'](bot, {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_boss' } },
        message: {
          message_id: String(id), chat_id: chatId, message_type: id === 1 ? 'post' : 'text',
          content: JSON.stringify(id === 1 ? { title: text, content: [[{ tag: 'img', image_key: 'img' }]] } : { text }),
        },
      });
    const first = send(1, 'old');
    assert.equal(downloads, 1);
    await send(2, '/stop');
    await send(1, 'old', 'codex');
    gate.resolve([]);
    await first;
    await controller.waitForIdle(chatId);
    assert.equal(store.getRoomState(chatId)?.paused, true);
    assert.equal(store.getLatestMessageId(chatId), 0);
    assert.deepEqual(transport.messages.map(m => m.kind), ['notice']);
  });

  test(channel + ' checks for /stop between final chunks', async t => {
    const config = makeTestConfig();
    const store = new HubStore(':memory:');
    t.after(() => store.close());
    const transport = new MemoryTransport();
    const reply = 'a'.repeat(4000) + '\n' + 'b'.repeat(1000);
    const controller = new FloorController(config, store, makeAdapters(() => reply, 0), transport);
    let created = 0;
    const stop = async () => {
      await controller.handleBossMessage({ chatId, text: '/stop' });
      return { code: 0 };
    };
    transport.startTurnStream = async () => {
      const common = { bot: config.bots.claude, allBots: config.bots, throttleMs: 5000 };
      const stream = channel === 'Telegram'
        ? new TelegramMessageStreamer({
          ...common, roomId: chatId, maxMessageChars: 4000,
          api: { sendMessage: async () => ({ message_id: ++created }), editMessageText: stop, deleteMessage: async () => {} },
        })
        : new FeishuCardStreamer({
          ...common, chatId, bossName: '老板', maxCardBytes: 4000,
          client: { im: { v1: { message: {
            create: async () => ({ code: 0, data: { message_id: String(++created) } }), patch: stop,
          } } } } as never,
        });
      await stream.init();
      return stream;
    };
    await controller.handleBossMessage({ chatId, text: '@Claude reply' });
    await controller.waitForIdle(chatId);
    assert.equal(store.getRoomState(chatId)?.paused, true);
    assert.equal(created, 1);
    assert.equal(store.getRecentMessages(chatId).length, 1);
  });
}

test('Telegram ignores foreign commands and uses its own primary for notices and summaries', async t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const config = makeTestConfig();
  config.telegram.primaryListener = 'claude';
  config.bots.claude.telegramUsername = 'test_claude_bot';
  const transport = new MemoryTransport();
  const controller = new FloorController(config, store, makeAdapters(() => 'ok', 0), transport);
  const tg = new TelegramGateway(config, store);
  tg.setBossMessageHandler(input => controller.handleBossMessage(input));
  const chatId = 'tg:-123';
  await controller.handleBossMessage({ chatId, text: '@AGY first' });
  await controller.waitForIdle(chatId);
  const send = (id: number, text: string) => tg['handleIncomingMessage']('claude', {
    from: { id: 42 }, chat: { id: -123 }, message_id: id, text,
    entities: [{ type: 'bot_command', offset: 0, length: text.length }],
  } as never);
  await send(2, '/new@unrelated_bot');
  assert.deepEqual(store.getRequestAnchors(chatId), [1]);
  await send(3, '/status@test_claude_bot');
  await send(4, '/summary');
  await controller.waitForIdle(chatId);
  assert.deepEqual(transport.messages.map(m => m.botId), ['agy', 'claude', 'claude']);
});
