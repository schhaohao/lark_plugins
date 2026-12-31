import fs from 'node:fs';
import path from 'node:path';
import { Bot } from 'grammy';
import type { Message, MessageEntity } from 'grammy/types';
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
  markdownToTelegramHtml,
  parseTelegramRoomId,
  renderTelegramMentions,
  splitTelegramText,
  type TelegramApiLike,
  TelegramMessageStreamer,
} from './streamer.js';

const log = createLogger('telegram-gateway');

interface TelegramBotConnection {
  botConfig: BotConfig;
  bot: Bot;
  tgBotId?: number;
  canReadAllGroupMessages?: boolean;
}

export function buildTelegramRoomId(
  chatId: number | string,
  opts?: { threadId?: number; isTopicMessage?: boolean; isolateForumTopics?: boolean },
): string {
  if (opts?.isolateForumTopics && opts.isTopicMessage && opts.threadId) {
    return `tg:${chatId}:${opts.threadId}`;
  }
  return `tg:${chatId}`;
}

/**
 * Extracts readable text + explicit BotId mentions from a Telegram message,
 * handling `@bot_username` mentions, `/cmd@bot_username` commands, and direct replies to a bot.
 */
export function parseTelegramIncomingMessage(
  msg: {
    text?: string;
    caption?: string;
    entities?: MessageEntity[];
    caption_entities?: MessageEntity[];
    reply_to_message?: { from?: { is_bot?: boolean; username?: string } };
  },
  bots: Record<BotId, BotConfig>,
): { text: string; explicitMentions: BotId[]; ignore?: boolean } {
  const rawText = msg.text ?? msg.caption ?? '';
  const entities = msg.text ? (msg.entities ?? []) : (msg.caption_entities ?? []);

  const enabledBots = Object.values(bots).filter((b) => b.enabled);
  const byUsername = new Map<string, BotConfig>();
  for (const b of enabledBots) {
    if (b.telegramUsername) {
      byUsername.set(b.telegramUsername.toLowerCase(), b);
    }
  }

  const explicitMentions: BotId[] = [];
  const addMention = (id: BotId) => {
    if (!explicitMentions.includes(id)) explicitMentions.push(id);
  };

  let normalizedText = rawText;

  for (const ent of entities) {
    const slice = rawText.slice(ent.offset, ent.offset + ent.length);
    if (ent.type === 'mention') {
      const uname = slice.replace(/^@/, '').toLowerCase();
      const matched = byUsername.get(uname);
      if (matched) {
        addMention(matched.id);
      }
    } else if (ent.type === 'bot_command') {
      // Normalize `/status@my_agy_bot` -> `/status` so FloorController slash commands match cleanly
      const atIdx = slice.indexOf('@');
      if (atIdx !== -1) {
        const cmdPart = slice.slice(0, atIdx);
        const uname = slice.slice(atIdx + 1).toLowerCase();
        const matched = byUsername.get(uname);
        if (!matched && !rawText.slice(0, ent.offset).trim()) {
          return { text: rawText, explicitMentions: [], ignore: true };
        }
        if (matched) {
          addMention(matched.id);
          normalizedText = normalizedText.replace(slice, cmdPart);
        }
      }
    }
  }

  // If Boss directly replied to a specific bot's message without mentioning others, route to that bot
  const repliedFrom = msg.reply_to_message?.from;
  if (explicitMentions.length === 0 && repliedFrom?.is_bot && repliedFrom.username) {
    const matched = byUsername.get(repliedFrom.username.toLowerCase());
    if (matched) addMention(matched.id);
  }

  // Replace @telegram_username with @DisplayName so shared GroupBus transcript stays clean & readable
  for (const bot of enabledBots) {
    if (!bot.telegramUsername) continue;
    const escaped = bot.telegramUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    normalizedText = normalizedText.replace(
      new RegExp(`(?<![A-Za-z0-9_])@${escaped}(?![A-Za-z0-9_])`, 'gi'),
      `@${bot.displayName}`,
    );
  }

  return {
    text: normalizedText.trim(),
    explicitMentions,
  };
}

export class TelegramGateway implements MessageTransport {
  private readonly connections = new Map<BotId, TelegramBotConnection>();
  private onBossMessage?: (input: BossMessageInput) => Promise<void>;

  constructor(
    private readonly config: HubConfig,
    private readonly store: HubStore,
  ) {}

  setBossMessageHandler(handler: (input: BossMessageInput) => Promise<void>): void {
    this.onBossMessage = handler;
  }

  async start(): Promise<void> {
    if (this.config.telegram.proxyUrl) {
      // Enable Node 24 native env proxy support if proxyUrl is provided
      process.env.HTTPS_PROXY = process.env.HTTPS_PROXY || this.config.telegram.proxyUrl;
      process.env.HTTP_PROXY = process.env.HTTP_PROXY || this.config.telegram.proxyUrl;
      log.info('Configured Telegram proxy environment', {
        proxyUrl: this.config.telegram.proxyUrl,
      });
    }

    const enabledBots = Object.values(this.config.bots).filter(
      (b) => b.enabled && Boolean(b.telegramBotToken),
    );

    for (const botConfig of enabledBots) {
      const bot = new Bot(botConfig.telegramBotToken);
      bot.catch((err) => {
        log.error('Telegram bot polling/middleware error', {
          botId: botConfig.id,
          error: err.message,
        });
      });

      const me = await bot.api.getMe();
      if (me.username) {
        botConfig.telegramUsername = me.username;
      }

      const conn: TelegramBotConnection = {
        botConfig,
        bot,
        tgBotId: me.id,
        canReadAllGroupMessages: Boolean(me.can_read_all_group_messages),
      };
      this.connections.set(botConfig.id, conn);

      if (
        botConfig.id === this.config.telegram.primaryListener &&
        !me.can_read_all_group_messages
      ) {
        log.warn(
          'Primary Telegram listener still has Group Privacy Mode ENABLED! To let Boss speak without @, run /setprivacy -> Disable in @BotFather (or make this bot group admin).',
          { botId: botConfig.id, username: `@${me.username}` },
        );
      }

      bot.on('message', (ctx) => {
        // Non-blocking dispatch so long-polling loop remains responsive
        void this.handleIncomingMessage(botConfig.id, ctx.msg);
      });
    }

    // Start long polling concurrently across all bots
    for (const { botConfig, bot, canReadAllGroupMessages } of this.connections.values()) {
      void bot
        .start({
          drop_pending_updates: true,
          onStart: () => {
            log.info('Telegram Bot polling started', {
              botId: botConfig.id,
              username: botConfig.telegramUsername ? `@${botConfig.telegramUsername}` : '(unknown)',
              canReadAllGroupMessages,
              isPrimaryListener: botConfig.id === this.config.telegram.primaryListener,
            });
          },
        })
        .catch((err) => {
          log.error('Telegram bot polling stopped unexpectedly', {
            botId: botConfig.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }

  async stop(): Promise<void> {
    await Promise.all(
      Array.from(this.connections.values()).map(async ({ botConfig, bot }) => {
        try {
          await bot.stop();
          log.info('Telegram Bot stopped', { botId: botConfig.id });
        } catch (err) {
          log.warn('Error stopping Telegram Bot', {
            botId: botConfig.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
    this.connections.clear();
  }

  private async handleIncomingMessage(receivedByBotId: BotId, msg: Message): Promise<void> {
    try {
      const from = msg.from;
      if (!from || from.is_bot) return;

      const dedupKey = `tg:${msg.chat.id}:${msg.message_id}`;
      if (this.store.hasProcessedEvent(dedupKey)) return;
      const roomId = buildTelegramRoomId(msg.chat.id, {
        threadId: msg.message_thread_id,
        isTopicMessage: msg.is_topic_message,
        isolateForumTopics: this.config.telegram.isolateForumTopics,
      });

      // Optional chat allowlist check
      if (this.config.telegram.allowedChatIds.length > 0) {
        const rawChat = String(msg.chat.id);
        const allowed = this.config.telegram.allowedChatIds.some(
          (id) => id === rawChat || id === roomId || id === `tg:${rawChat}`,
        );
        if (!allowed) {
          log.warn('Ignored Telegram message from non-allowlisted chat', {
            roomId,
            tgChatId: rawChat,
            senderUserId: from.id,
          });
          return;
        }
      }

      // Strict Boss numeric user_id whitelist check
      if (
        this.config.telegram.bossUserIds.length > 0 &&
        !this.config.telegram.bossUserIds.includes(from.id)
      ) {
        log.warn(
          'Blocked Telegram message from unauthorized user (add senderUserId to TELEGRAM_BOSS_USER_IDS if this is you)',
          {
            roomId,
            senderUserId: from.id,
            username: from.username,
          },
        );
        return;
      }

      const { text, explicitMentions, ignore } = parseTelegramIncomingMessage(msg, this.config.bots);
      const hasAttachments = Boolean(msg.photo?.length || msg.document);
      if (ignore || (!text && !hasAttachments)) return;

      log.info('Received Boss message from Telegram', {
        roomId,
        messageId: msg.message_id,
        receivedByBotId,
        explicitMentions,
        hasAttachments,
        preview: text.slice(0, 80),
      });

      if (this.onBossMessage) {
        await this.onBossMessage({
          eventKey: dedupKey,
          chatId: roomId,
          messageId: String(msg.message_id),
          parentMessageId: msg.reply_to_message ? String(msg.reply_to_message.message_id) : undefined,
          senderOpenId: String(from.id),
          senderName: this.config.room.bossName,
          text,
          explicitMentions,
          downloadAttachments: hasAttachments
            ? () => this.downloadAttachments(receivedByBotId, roomId, msg) : undefined,
        });
      }
    } catch (err) {
      log.error('Failed handling incoming Telegram message', {
        receivedByBotId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async downloadAttachments(
    receivedByBotId: BotId,
    roomId: string,
    msg: Message,
  ): Promise<Attachment[]> {
    const conn = this.connections.get(receivedByBotId) ?? this.connections.values().next().value;
    if (!conn) return [];

    const targets: Array<{ kind: 'image' | 'file'; fileId: string; fileName: string; mimeType?: string }> = [];

    if (msg.photo && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1];
      targets.push({
        kind: 'image',
        fileId: largest.file_id,
        fileName: `tg-photo-${msg.message_id}.jpg`,
        mimeType: 'image/jpeg',
      });
    }

    if (msg.document) {
      const isImage = Boolean(msg.document.mime_type?.startsWith('image/'));
      targets.push({
        kind: isImage ? 'image' : 'file',
        fileId: msg.document.file_id,
        fileName: msg.document.file_name || `tg-file-${msg.message_id}`,
        mimeType: msg.document.mime_type,
      });
    }

    if (targets.length === 0) return [];

    const safeRoom = roomId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const baseDir = path.join(path.dirname(this.config.storage.dbPath), 'attachments', safeRoom);
    fs.mkdirSync(baseDir, { recursive: true });

    const downloaded: Attachment[] = [];
    for (const item of targets) {
      try {
        const fileInfo = await conn.bot.api.getFile(item.fileId);
        if (!fileInfo.file_path) continue;
        const url = `https://api.telegram.org/file/bot${conn.botConfig.telegramBotToken}/${fileInfo.file_path}`;
        const resp = await fetch(url);
        if (!resp.ok) continue;

        const buf = Buffer.from(await resp.arrayBuffer());
        const safeName = item.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const localPath = path.join(baseDir, `${Date.now()}-${safeName}`);
        fs.writeFileSync(localPath, buf);

        downloaded.push({
          kind: item.kind,
          localPath,
          fileName: item.fileName,
          mimeType: item.mimeType,
        });
      } catch (err) {
        log.warn('Failed to download Telegram attachment', {
          roomId,
          fileId: item.fileId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return downloaded;
  }

  async startTurnStream(
    chatId: string,
    botId: BotId,
    opts?: { replyToMessageId?: string; status?: string },
  ): Promise<TurnStreamHandle> {
    const conn = this.connections.get(botId);
    if (!conn) {
      throw new Error(`No Telegram bot connection registered for bot "${botId}"`);
    }

    const streamer = new TelegramMessageStreamer({
      api: conn.bot.api as unknown as TelegramApiLike,
      roomId: chatId,
      bot: conn.botConfig,
      allBots: this.config.bots,
      throttleMs: this.config.telegram.streamThrottleMs,
      maxMessageChars: this.config.telegram.maxMessageChars,
      replyToMessageId: opts?.replyToMessageId,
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
      throw new Error('No Telegram bot connections available to send notice.');
    }

    const { tgChatId, threadId } = parseTelegramRoomId(chatId);
    const body = opts?.title ? `**${opts.title}**\n${text}` : text;
    const withMentions = renderTelegramMentions(body, this.config.bots);
    const chunks = splitTelegramText(withMentions, this.config.telegram.maxMessageChars);

    let firstMsgId: string | undefined;
    for (const chunk of chunks) {
      const html = markdownToTelegramHtml(chunk);
      try {
        const sent = await conn.bot.api.sendMessage(tgChatId, html, {
          parse_mode: 'HTML',
          message_thread_id: threadId,
        });
        if (!firstMsgId) firstMsgId = String(sent.message_id);
      } catch {
        const sent = await conn.bot.api.sendMessage(tgChatId, chunk, {
          message_thread_id: threadId,
        });
        if (!firstMsgId) firstMsgId = String(sent.message_id);
      }
    }
    return firstMsgId;
  }
}
