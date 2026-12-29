import assert from 'node:assert/strict';
import test from 'node:test';
import { CompositeTransport } from '../src/channels/composite-transport.js';
import { buildTelegramRoomId, parseTelegramIncomingMessage } from '../src/telegram/gateway.js';
import {
  markdownToTelegramHtml,
  parseTelegramRoomId,
  renderTelegramMentions,
  splitTelegramText,
  type TelegramApiLike,
  TelegramMessageStreamer,
} from '../src/telegram/streamer.js';
import type { BotConfig, BotId, MessageTransport, TurnStreamHandle } from '../src/types.js';

function makeBots(): Record<BotId, BotConfig> {
  const mk = (id: string, displayName: string, aliases: string[], tgUser: string): BotConfig => ({
    id,
    driver: 'mock',
    enabled: true,
    displayName,
    aliases,
    appId: '',
    appSecret: '',
    openId: '',
    cardTemplate: 'blue',
    telegramBotToken: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    telegramUsername: tgUser,
    timeoutMs: 10_000,
    persona: displayName,
    extraArgs: [],
    promptMode: 'stdin',
    env: {},
    enableReadTools: false,
    maxToolSteps: 4,
  });

  return {
    claude: mk('claude', 'Claude', ['cc'], 'my_claude_dev_bot'),
    codex: mk('codex', 'Codex', ['cx'], 'my_codex_dev_bot'),
    agy: mk('agy', 'AGY', ['gemini'], 'my_agy_dev_bot'),
  };
}

test('markdownToTelegramHtml safely converts code blocks, inline code, bold, links, and escapes HTML', () => {
  const md = [
    '### 总结',
    '使用 **SQLite** 处理 `a < b && c > d`，参考 [Docs](https://example.com)。',
    '```ts',
    'const x = a < b ? "ok" : "no";',
    '```',
  ].join('\n');

  const html = markdownToTelegramHtml(md);
  assert.match(html, /<b>总结<\/b>/);
  assert.match(html, /<b>SQLite<\/b>/);
  assert.match(html, /<code>a &lt; b &amp;&amp; c &gt; d<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com">Docs<\/a>/);
  assert.match(html, /<pre><code>const x = a &lt; b \? "ok" : "no";<\/code><\/pre>/);
});

test('renderTelegramMentions converts @DisplayName and aliases into @telegram_username', () => {
  const bots = makeBots();
  const out = renderTelegramMentions('交给 @Claude 和 @cx 看一下，dev@claude.com 不变', bots);
  assert.equal(out, '交给 @my_claude_dev_bot 和 @my_codex_dev_bot 看一下，dev@claude.com 不变');
});

test('buildTelegramRoomId and parseTelegramRoomId isolate Forum Topics cleanly', () => {
  const normal = buildTelegramRoomId(-100123456, { isolateForumTopics: true });
  assert.equal(normal, 'tg:-100123456');
  assert.deepEqual(parseTelegramRoomId(normal), { tgChatId: '-100123456', threadId: undefined });

  const topic = buildTelegramRoomId(-100123456, {
    threadId: 42,
    isTopicMessage: true,
    isolateForumTopics: true,
  });
  assert.equal(topic, 'tg:-100123456:42');
  assert.deepEqual(parseTelegramRoomId(topic), { tgChatId: '-100123456', threadId: 42 });
});

test('parseTelegramIncomingMessage handles @username mentions, /cmd@bot normalization, and direct bot replies', () => {
  const bots = makeBots();

  const m1 = parseTelegramIncomingMessage(
    {
      text: '@my_codex_dev_bot 帮我查下测试',
      entities: [{ type: 'mention', offset: 0, length: 17 }],
    },
    bots,
  );
  assert.deepEqual(m1.explicitMentions, ['codex']);
  assert.equal(m1.text, '@Codex 帮我查下测试');

  const m2 = parseTelegramIncomingMessage(
    {
      text: '/status@my_agy_dev_bot',
      entities: [{ type: 'bot_command', offset: 0, length: 22 }],
    },
    bots,
  );
  assert.equal(m2.text, '/status');
  assert.deepEqual(m2.explicitMentions, ['agy']);

  const m3 = parseTelegramIncomingMessage(
    {
      text: '这个方案再细化一下',
      reply_to_message: { from: { is_bot: true, username: 'my_claude_dev_bot' } },
    },
    bots,
  );
  assert.deepEqual(m3.explicitMentions, ['claude']);
});

test('TelegramMessageStreamer streams with throttling, chunks >maxChars, supports Forum Topics, and recalls on silent cancel', async () => {
  const bots = makeBots();
  const sentCalls: Array<{ chatId: number | string; text: string; threadId?: number; parseMode?: string }> = [];
  const editCalls: Array<{ messageId: number; text: string; parseMode?: string }> = [];
  const deleteCalls: number[] = [];
  let nextId = 100;

  const mockApi: TelegramApiLike = {
    sendMessage: async (chatId, text, other) => {
      const id = ++nextId;
      sentCalls.push({
        chatId,
        text,
        threadId: other?.message_thread_id,
        parseMode: other?.parse_mode,
      });
      return { message_id: id };
    },
    editMessageText: async (_chatId, messageId, text, other) => {
      editCalls.push({ messageId, text, parseMode: other?.parse_mode });
    },
    deleteMessage: async (_chatId, messageId) => {
      deleteCalls.push(messageId);
    },
  };

  // 1. Streaming + long rollover + Forum Topic thread_id
  const streamer = new TelegramMessageStreamer({
    api: mockApi,
    roomId: 'tg:-100999:7',
    bot: bots.claude,
    allBots: bots,
    throttleMs: 50,
    maxMessageChars: 40,
  });
  await streamer.init();
  assert.equal(sentCalls[0].chatId, '-100999');
  assert.equal(sentCalls[0].threadId, 7);

  const longReply = '第一段 **加粗** 超过四十个字符用来测试自动分段拆条逻辑。\n第二段继续输出给 @Codex 接手。';
  await streamer.finish(longReply);

  assert.equal(editCalls.length, 1);
  assert.equal(editCalls[0].parseMode, 'HTML');
  assert.match(editCalls[0].text, /<b>加粗<\/b>/);
  assert.ok(sentCalls.length >= 2, 'Expected continuation message for overflow chunk');
  assert.equal(sentCalls[1].threadId, 7);
  assert.match(sentCalls[1].text, /@my_codex_dev_bot/);

  // 2. Silent recall on cancel() without reason
  const silentStreamer = new TelegramMessageStreamer({
    api: mockApi,
    roomId: 'tg:-100999',
    bot: bots.agy,
    allBots: bots,
    throttleMs: 50,
    maxMessageChars: 3900,
  });
  await silentStreamer.init();
  await silentStreamer.cancel();
  assert.equal(deleteCalls.length, 1);
});

test('splitTelegramText splits safely under maxChars', () => {
  const chunks = splitTelegramText('line1\nline2\nline3\nline4', 12);
  assert.ok(chunks.every((c) => c.length <= 12));
  assert.equal(chunks.join('\n'), 'line1\nline2\nline3\nline4');
});

test('CompositeTransport routes tg: chats to Telegram and Feishu chats to Feishu', async () => {
  const hits: string[] = [];
  const mkTransport = (label: string): MessageTransport => ({
    startTurnStream: async (chatId) => {
      hits.push(`${label}:stream:${chatId}`);
      return {
        update: async () => {},
        finish: async () => undefined,
        cancel: async () => {},
      };
    },
    sendNotice: async (chatId) => {
      hits.push(`${label}:notice:${chatId}`);
      return undefined;
    },
  });

  const composite = new CompositeTransport([
    { name: 'telegram', matches: (id) => id.startsWith('tg:'), transport: mkTransport('tg') },
    { name: 'feishu', matches: (id) => !id.startsWith('tg:'), transport: mkTransport('feishu') },
  ]);

  await composite.sendNotice('tg:-100123:5', 'agy', 'hi tg');
  await composite.startTurnStream('oc_feishu_room', 'claude');

  assert.deepEqual(hits, ['tg:notice:tg:-100123:5', 'feishu:stream:oc_feishu_room']);
});
