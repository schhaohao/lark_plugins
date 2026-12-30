import assert from 'node:assert/strict';
import test from 'node:test';
import { renderFeishuCardMentions } from '../src/feishu/card-streamer.js';
import {
  buildIncrementalPrompt,
  extractMentions,
  isPassResponse,
  mightStillBePassPrefix,
} from '../src/prompts.js';
import type { BotConfig, BotId, HubConfig, RoomMessage, RoomState } from '../src/types.js';

function makeConfig(): HubConfig {
  const mkBot = (id: BotId, displayName: string, aliases: string[]): BotConfig => ({
    id,
    driver: 'mock',
    enabled: true,
    displayName,
    aliases,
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
    timeoutMs: 60_000,
    persona: `I am ${displayName}.`,
  });

  return {
    workspace: { defaultCwd: '/tmp', defaultMode: 'discuss' },
    projects: {},
    rooms: {},
    storage: { dbPath: ':memory:' },
    room: {
      maxAutoTurns: 5,
      defaultSpeakers: ['claude', 'codex', 'agy'],
      bossName: '老板',
      allowedChatIds: [],
      bossOpenIds: ['ou_boss'],
    },
    feishu: {
      enabled: true,
      domain: 'feishu',
      primaryListener: 'agy',
      streamThrottleMs: 300,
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
    bots: {
      claude: mkBot('claude', 'Claude', ['cc']),
      codex: mkBot('codex', 'Codex', ['cx']),
      agy: mkBot('agy', 'AGY', ['gemini']),
    },
  };
}

test('isPassResponse recognizes [PASS] variants and ignores real replies', () => {
  assert.equal(isPassResponse('[PASS]'), true);
  assert.equal(isPassResponse('  `[pass]`  '), true);
  assert.equal(isPassResponse('[PASS].'), true);
  assert.equal(isPassResponse('PASS'), true);
  assert.equal(isPassResponse('我觉得可以，不用 [PASS]'), false);
  assert.equal(isPassResponse('先用令牌桶方案'), false);
});

test('mightStillBePassPrefix buffers only short PASS prefixes including trailing newlines', () => {
  assert.equal(mightStillBePassPrefix(''), true);
  assert.equal(mightStillBePassPrefix('['), true);
  assert.equal(mightStillBePassPrefix('[PA'), true);
  assert.equal(mightStillBePassPrefix('[PASS]'), true);
  assert.equal(mightStillBePassPrefix('[PASS]\n'), true);
  assert.equal(mightStillBePassPrefix('  `[PASS]`.\n'), true);
  assert.equal(mightStillBePassPrefix('建议用 Redis'), false);
  assert.equal(mightStillBePassPrefix('[注意] 这里有竞态条件'), false);
});

test('renderFeishuCardMentions highlights bots in a single pass without double-wrapping aliases', () => {
  const cfg = makeConfig();
  cfg.bots.agy.aliases = ['agy', '产品'];
  cfg.bots.codex.aliases = ['codex', '后端'];
  const out = renderFeishuCardMentions(
    '请 @AGY 和 @后端 以及 @老板 一起确认',
    cfg.bots,
    cfg.room.bossName,
    'ou_boss_1',
  );
  assert.equal(
    out,
    "请 **<font color='blue'>@AGY</font>** 和 **<font color='blue'>@Codex</font>** 以及 <at id=ou_boss_1></at> 一起确认",
  );
});

test('extractMentions preserves order, supports aliases, and ignores email addresses', () => {
  const cfg = makeConfig();
  const res = extractMentions(
    '联系 dev@claude.com 不算点名，但 @AGY 先查资料，然后 @cx 看代码，最后汇报 @老板',
    cfg.bots,
    cfg.room.bossName,
  );
  assert.deepEqual(res.bots, ['agy', 'codex']);
  assert.equal(res.boss, true);
});

test('buildIncrementalPrompt includes full handbook only on first turn', () => {
  const cfg = makeConfig();
  const state: RoomState = {
    chatId: 'c1',
    cwd: '/repo',
    mode: 'discuss',
    worktreeEnabled: false,
    epochId: 1,
    maxAutoTurns: 5,
    paused: false,
    updatedAt: Date.now(),
  };
  const msgs: RoomMessage[] = [
    {
      id: 1,
      chatId: 'c1',
      senderRole: 'boss',
      senderName: '老板',
      content: '大家讨论一下限流',
      mentions: [],
      epochId: 1,
      createdAt: Date.now(),
    },
  ];

  const first = buildIncrementalPrompt({
    bot: cfg.bots.claude,
    config: cfg,
    state,
    unseenMessages: msgs,
    hasExistingSession: false,
  });
  assert.match(first, /群聊协作规范/);
  assert.match(first, /\[老板\]: 大家讨论一下限流/);

  const resumed = buildIncrementalPrompt({
    bot: cfg.bots.claude,
    config: cfg,
    state,
    unseenMessages: msgs,
    hasExistingSession: true,
  });
  assert.doesNotMatch(resumed, /群聊协作规范/);
  assert.match(resumed, /\[群聊新增消息\]/);
});
