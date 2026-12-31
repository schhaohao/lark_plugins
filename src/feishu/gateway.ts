import fs from 'node:fs';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import { createLogger } from '../logger.js';
import type { HubStore } from '../store.js';
import type {
  Attachment,
  BotConfig,
  BotId,
  BossMessageInput,
  HubConfig,
  MessageTransport,
  TurnStreamHandle,
} from '../types.js';
import {
  buildInteractiveCard,
  FeishuCardStreamer,
  renderFeishuCardMentions,
} from './card-streamer.js';

const log = createLogger('feishu-gateway');

interface FeishuMentionItem {
  key?: string;
  id?: {
    open_id?: string;
    user_id?: string;
    union_id?: string;
  };
  name?: string;
}

interface FeishuMessageEvent {
  sender?: {
    sender_type?: string;
    sender_id?: {
      open_id?: string;
      union_id?: string;
      user_id?: string;
    };
  };
  message?: {
    message_id?: string;
    parent_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    mentions?: FeishuMentionItem[];
  };
}

interface BotConnection {
  bot: BotConfig;
  client: lark.Client;
  wsClient: lark.WSClient;
}

export class FeishuGateway implements MessageTransport {
  private readonly connections = new Map<BotId, BotConnection>();
  // Cross-app Boss identity learned dynamically once Boss is verified on any bot app
  private readonly learnedBossIds = new Set<string>();
  // Prefer tenant-wide user_id for `<at id=...>` across all 3 apps; fallback to per-(chat, bot) open_id
  private readonly lastBossUserIdByChat = new Map<string, string>();
  private readonly lastBossOpenIdByChatAndBot = new Map<string, string>();
  private onBossMessage?: (input: BossMessageInput) => Promise<void>;

  constructor(
    private readonly config: HubConfig,
    private readonly store: HubStore,
  ) {}

  setBossMessageHandler(handler: (input: BossMessageInput) => Promise<void>): void {
    this.onBossMessage = handler;
  }

  async start(): Promise<void> {
    const domain =
      this.config.feishu.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;

    const enabledBots = Object.values(this.config.bots).filter((b) => b.enabled);
    for (const bot of enabledBots) {
      const client = new lark.Client({
        appId: bot.appId,
        appSecret: bot.appSecret,
        domain,
        loggerLevel: lark.LoggerLevel.warn,
      });

      const wsClient = new lark.WSClient({
        appId: bot.appId,
        appSecret: bot.appSecret,
        domain,
        loggerLevel: lark.LoggerLevel.warn,
      });

      this.connections.set(bot.id, { bot, client, wsClient });

      // Auto-discover bot open_id if not explicitly configured
      if (!bot.openId) {
        await this.resolveBotOpenId(bot, client);
      }
    }

    // Start WebSocket long connections for all enabled bots
    await Promise.all(
      Array.from(this.connections.values()).map(async ({ bot, wsClient }) => {
        const dispatcher = new lark.EventDispatcher({}).register({
          'im.message.receive_v1': async (data: unknown) => {
            // Fire-and-forget to strictly stay within Feishu's 3-second ACK deadline
            void this.handleIncomingEvent(bot.id, data as FeishuMessageEvent);
          },
        });

        await wsClient.start({ eventDispatcher: dispatcher });
        log.info('Feishu WSClient connected', {
          botId: bot.id,
          displayName: bot.displayName,
          openId: bot.openId || '(unresolved)',
          isPrimaryListener: bot.id === this.config.feishu.primaryListener,
        });
      }),
    );
  }

  async stop(): Promise<void> {
    for (const { bot, wsClient } of this.connections.values()) {
      try {
        wsClient.close({ force: true });
        log.info('Feishu WSClient closed', { botId: bot.id });
      } catch (err) {
        log.warn('Error closing WSClient', {
          botId: bot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.connections.clear();
  }

  private async resolveBotOpenId(bot: BotConfig, client: lark.Client): Promise<void> {
    try {
      const resp = (await client.request({
        method: 'GET',
        url: '/open-apis/bot/v3/info',
      })) as { bot?: { open_id?: string; app_name?: string } };
      const openId = resp?.bot?.open_id;
      if (openId) {
        bot.openId = openId;
        log.info('Auto-resolved bot open_id', { botId: bot.id, openId });
      }
    } catch (err) {
      log.warn('Could not auto-resolve bot open_id (native bot-to-bot @ highlight will fall back to bold)', {
        botId: bot.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleIncomingEvent(
    receivedByBotId: BotId,
    event: FeishuMessageEvent,
  ): Promise<void> {
    try {
      const message = event?.message;
      const sender = event?.sender;
      if (!message?.message_id || !message.chat_id) return;

      // Never re-ingest bot messages via Feishu events (bots share GroupBus locally)
      if (sender?.sender_type && sender.sender_type !== 'user') {
        return;
      }

      const senderOpenId = sender?.sender_id?.open_id || '';
      const senderUnionId = sender?.sender_id?.union_id || '';
      const senderUserId = sender?.sender_id?.user_id || '';
      const senderCandidateIds = [senderOpenId, senderUnionId, senderUserId].filter(Boolean);

      // Optional chat_id allowlist check
      if (
        this.config.room.allowedChatIds.length > 0 &&
        !this.config.room.allowedChatIds.includes(message.chat_id)
      ) {
        log.warn('Ignored message from non-allowlisted chat', {
          chatId: message.chat_id,
          senderOpenId,
        });
        return;
      }

      // Strict Boss whitelist check (supports app-scoped open_id as well as cross-app union_id / user_id)
      if (this.config.room.bossOpenIds.length > 0) {
        const authorized = senderCandidateIds.some(
          (id) => this.config.room.bossOpenIds.includes(id) || this.learnedBossIds.has(id),
        );
        if (!authorized) {
          log.warn(
            'Blocked message from unauthorized sender (tip: use cross-app union_id or user_id in BOSS_OPEN_IDS so all 3 bots recognize you)',
            {
              chatId: message.chat_id,
              receivedByBotId,
              senderOpenId,
              senderUnionId,
              senderUserId,
            },
          );
          return;
        }
        // Learn cross-app union_id / user_id so sibling bot apps also recognize Boss immediately
        for (const id of [senderUnionId, senderUserId].filter(Boolean)) {
          this.learnedBossIds.add(id);
        }
      }

      // Atomic deduplication across all WSClients AFTER authorization check
      if (!this.store.markEventProcessed(message.message_id)) {
        log.debug('Duplicate Feishu message ignored', {
          messageId: message.message_id,
          receivedByBotId,
        });
        return;
      }

      if (senderUserId) {
        this.lastBossUserIdByChat.set(message.chat_id, senderUserId);
      }
      if (senderOpenId) {
        this.lastBossOpenIdByChatAndBot.set(`${message.chat_id}:${receivedByBotId}`, senderOpenId);
      }

      const { text, explicitMentions, resourceRefs } = this.parseFeishuMessageContent(
        message.message_type || 'text',
        message.content || '',
        message.mentions || [],
      );

      const attachments = await this.downloadMessageAttachments(
        receivedByBotId,
        message.chat_id,
        message.message_id,
        resourceRefs,
      );

      if (!text.trim() && attachments.length === 0) return;

      log.info('Received Boss message from Feishu', {
        chatId: message.chat_id,
        messageId: message.message_id,
        receivedByBotId,
        explicitMentions,
        attachments: attachments.length,
        preview: text.slice(0, 80),
      });

      if (this.onBossMessage) {
        await this.onBossMessage({
          chatId: message.chat_id,
          messageId: message.message_id,
          parentMessageId: message.parent_id,
          senderOpenId,
          senderName: this.config.room.bossName,
          text,
          explicitMentions,
          attachments,
        });
      }
    } catch (err) {
      log.error('Failed handling incoming Feishu event', {
        receivedByBotId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private parseFeishuMessageContent(
    msgType: string,
    rawContent: string,
    mentions: FeishuMentionItem[],
  ): {
    text: string;
    explicitMentions: BotId[];
    resourceRefs: Array<{ kind: 'image' | 'file'; key: string; fileName: string }>;
  } {
    let text = '';
    const resourceRefs: Array<{ kind: 'image' | 'file'; key: string; fileName: string }> = [];

    try {
      const parsed = JSON.parse(rawContent) as Record<string, unknown>;
      if (msgType === 'text' && typeof parsed.text === 'string') {
        text = parsed.text;
      } else if (msgType === 'image' && typeof parsed.image_key === 'string') {
        resourceRefs.push({
          kind: 'image',
          key: parsed.image_key,
          fileName: `${parsed.image_key}.png`,
        });
      } else if (msgType === 'file' && typeof parsed.file_key === 'string') {
        resourceRefs.push({
          kind: 'file',
          key: parsed.file_key,
          fileName:
            typeof parsed.file_name === 'string' && parsed.file_name
              ? parsed.file_name
              : `${parsed.file_key}.bin`,
        });
      } else if (msgType === 'post') {
        const post = extractPostContent(parsed);
        text = post.text;
        for (const imgKey of post.imageKeys) {
          resourceRefs.push({ kind: 'image', key: imgKey, fileName: `${imgKey}.png` });
        }
      } else {
        text = typeof parsed.text === 'string' ? parsed.text : '';
      }
    } catch {
      text = rawContent;
    }

    const explicitMentions: BotId[] = [];
    for (const m of mentions) {
      const matchedBot = this.matchMentionToBot(m);
      if (matchedBot && !explicitMentions.includes(matchedBot.id)) {
        explicitMentions.push(matchedBot.id);
      }
      // Replace Feishu placeholder key (e.g. @_user_1) with readable @DisplayName
      if (m.key) {
        const replacement = matchedBot ? `@${matchedBot.displayName}` : m.name ? `@${m.name}` : '';
        text = text.split(m.key).join(replacement);
      }
    }

    return { text: text.trim(), explicitMentions, resourceRefs };
  }

  private async downloadMessageAttachments(
    receivedByBotId: BotId,
    chatId: string,
    messageId: string,
    refs: Array<{ kind: 'image' | 'file'; key: string; fileName: string }>,
  ): Promise<Attachment[]> {
    if (refs.length === 0) return [];
    const conn = this.connections.get(receivedByBotId) ?? this.connections.values().next().value;
    if (!conn) return [];

    const safeChat = chatId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const baseDir = path.join(path.dirname(this.config.storage.dbPath), 'attachments', safeChat);
    fs.mkdirSync(baseDir, { recursive: true });

    const out: Attachment[] = [];
    for (const ref of refs) {
      const safeName = ref.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const localPath = path.join(baseDir, `${Date.now()}-${safeName}`);
      try {
        const res = (await conn.client.im.v1.messageResource.get({
          path: { message_id: messageId, file_key: ref.key },
          params: { type: ref.kind },
        })) as { writeFile?: (p: string) => Promise<unknown> };

        if (typeof res?.writeFile === 'function') {
          await res.writeFile(localPath);
          out.push({
            kind: ref.kind,
            localPath,
            fileName: ref.fileName,
            mimeType: ref.kind === 'image' ? 'image/png' : undefined,
          });
        }
      } catch (err) {
        log.warn('Failed to download Feishu message attachment', {
          chatId,
          messageId,
          fileKey: ref.key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  private matchMentionToBot(m: FeishuMentionItem): BotConfig | undefined {
    const openId = m.id?.open_id;
    const mentionName = (m.name || '').trim().toLowerCase();

    for (const bot of Object.values(this.config.bots)) {
      if (!bot.enabled) continue;
      if (openId && bot.openId && openId === bot.openId) return bot;
      const names = [bot.id, bot.displayName, ...bot.aliases].map((n) => n.trim().toLowerCase());
      if (mentionName && names.includes(mentionName)) return bot;
    }
    return undefined;
  }

  private resolveBossAtId(chatId: string, botId: BotId): string | undefined {
    // Prefer tenant-wide user_id (valid across all Custom Apps), otherwise same-app open_id
    return (
      this.lastBossUserIdByChat.get(chatId) ||
      this.lastBossOpenIdByChatAndBot.get(`${chatId}:${botId}`)
    );
  }

  async startTurnStream(
    chatId: string,
    botId: BotId,
    opts?: { replyToMessageId?: string; status?: string },
  ): Promise<TurnStreamHandle> {
    const conn = this.connections.get(botId);
    if (!conn) {
      throw new Error(`No Feishu connection registered for bot "${botId}"`);
    }

    const streamer = new FeishuCardStreamer({
      client: conn.client,
      chatId,
      bot: conn.bot,
      allBots: this.config.bots,
      bossName: this.config.room.bossName,
      bossOpenId: this.resolveBossAtId(chatId, botId),
      throttleMs: this.config.feishu.streamThrottleMs,
      maxCardBytes: this.config.feishu.maxCardBytes,
      initialStatus: opts?.status,
    });

    await streamer.init();
    return streamer;
  }

  async sendNotice(
    chatId: string,
    botId: BotId,
    text: string,
    opts?: { replyToMessageId?: string; title?: string },
  ): Promise<string | undefined> {
    const conn = this.connections.get(botId) ?? this.connections.values().next().value;
    if (!conn) {
      throw new Error('No Feishu bot connections available to send notice.');
    }

    const rendered = renderFeishuCardMentions(
      text,
      this.config.bots,
      this.config.room.bossName,
      this.resolveBossAtId(chatId, conn.bot.id),
    );

    const card = buildInteractiveCard({
      title: opts?.title || `${conn.bot.displayName} · 群提示`,
      template: 'wathet',
      markdown: rendered,
    });

    const resp = await conn.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: card,
      },
    });
    return resp.data?.message_id;
  }
}

function extractPostContent(parsed: Record<string, unknown>): {
  text: string;
  imageKeys: string[];
} {
  // Feishu post message may have { title, content } directly or nested under locale key (zh_cn / en_us)
  const root =
    (parsed.zh_cn as Record<string, unknown> | undefined) ||
    (parsed.en_us as Record<string, unknown> | undefined) ||
    parsed;

  const lines: string[] = [];
  const imageKeys: string[] = [];
  if (typeof root.title === 'string' && root.title.trim()) {
    lines.push(root.title.trim());
  }

  const paragraphs = Array.isArray(root.content) ? root.content : [];
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue;
    const segments: string[] = [];
    for (const node of para) {
      if (!node || typeof node !== 'object') continue;
      const n = node as Record<string, unknown>;
      if (n.tag === 'text' && typeof n.text === 'string') {
        segments.push(n.text);
      } else if (n.tag === 'at' && typeof n.user_name === 'string') {
        segments.push(`@${n.user_name}`);
      } else if (n.tag === 'a' && typeof n.text === 'string') {
        segments.push(n.text);
      } else if (n.tag === 'img' && typeof n.image_key === 'string') {
        imageKeys.push(n.image_key);
      }
    }
    if (segments.length > 0) lines.push(segments.join(''));
  }

  return { text: lines.join('\n').trim(), imageKeys };
}
