import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger } from '../logger.js';
import type { BotConfig, BotId, TurnStreamHandle } from '../types.js';

const log = createLogger('telegram-streamer');

export interface TelegramApiLike {
  sendMessage(
    chatId: number | string,
    text: string,
    other?: {
      parse_mode?: 'HTML';
      message_thread_id?: number;
      reply_parameters?: { message_id: number; allow_sending_without_reply?: boolean };
    },
  ): Promise<{ message_id: number }>;
  editMessageText(
    chatId: number | string,
    messageId: number,
    text: string,
    other?: { parse_mode?: 'HTML' },
  ): Promise<unknown>;
  deleteMessage(chatId: number | string, messageId: number): Promise<unknown>;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Replaces @Claude / @Codex / @AGY / aliases with native Telegram `@bot_username`
 * so Telegram highlights bot mentions in blue automatically.
 */
export function renderTelegramMentions(
  markdown: string,
  bots: Record<BotId, BotConfig>,
): string {
  let out = markdown;
  for (const bot of Object.values(bots)) {
    if (!bot.telegramUsername) continue;
    const names = Array.from(
      new Set([bot.displayName, bot.id, ...bot.aliases].map((s) => s.trim()).filter(Boolean)),
    );
    for (const name of names) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_])@${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'gi');
      out = out.replace(pattern, `@${bot.telegramUsername}`);
    }
  }
  return out;
}

/**
 * Converts common Markdown constructs into Telegram-safe HTML.
 * Preserves fenced code blocks and inline code cleanly while escaping all HTML entities.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const token = `\u0000TGHTML${placeholders.length}\u0000`;
    placeholders.push(html);
    return token;
  };

  // 1. Stash fenced code blocks: ```lang\ncode\n```
  let text = markdown.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_m, _lang: string, code: string) => {
    const trimmed = code.replace(/\n$/, '');
    return stash(`<pre><code>${escapeHtml(trimmed)}</code></pre>`);
  });

  // 2. Stash inline code: `code`
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    return stash(`<code>${escapeHtml(code)}</code>`);
  });

  // 3. Escape remaining raw HTML chars
  text = escapeHtml(text);

  // 4. Markdown headings -> bold line
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');

  // 5. Bold (**text**) and italic (*text*)
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<i>$1</i>');

  // 6. Links [label](https://...)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    const safeUrl = url.replace(/"/g, '&quot;');
    return `<a href="${safeUrl}">${label}</a>`;
  });

  // 7. Restore stashed code HTML
  text = text.replace(/\u0000TGHTML(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? '');

  return text;
}

export function splitTelegramText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  const lines = text.split('\n');
  let current = '';

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) {
        chunks.push(current);
        current = '';
      }
      if (line.length > maxChars) {
        for (let i = 0; i < line.length; i += maxChars) {
          chunks.push(line.slice(i, i + maxChars));
        }
      } else {
        current = line;
      }
    }
  }

  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [''];
}

export function parseTelegramRoomId(roomId: string): {
  tgChatId: string;
  threadId?: number;
} {
  // Format: "tg:<chatId>" or "tg:<chatId>:<threadId>"
  const stripped = roomId.startsWith('tg:') ? roomId.slice(3) : roomId;
  const parts = stripped.split(':');
  const tgChatId = parts[0];
  const threadId = parts[1] ? Number(parts[1]) : undefined;
  return {
    tgChatId,
    threadId: threadId && Number.isSafeInteger(threadId) ? threadId : undefined,
  };
}

function extractRetryAfterSeconds(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const rec = err as Record<string, unknown>;
  const params = rec.parameters as Record<string, unknown> | undefined;
  if (typeof params?.retry_after === 'number' && params.retry_after > 0) {
    return params.retry_after;
  }
  const msg = typeof rec.message === 'string' ? rec.message : '';
  const match = /retry after (\d+)/i.exec(msg);
  return match ? Number(match[1]) : undefined;
}

function isMessageNotModifiedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /message is not modified/i.test(msg);
}

export interface TelegramMessageStreamerOptions {
  api: TelegramApiLike;
  roomId: string;
  bot: BotConfig;
  allBots: Record<BotId, BotConfig>;
  throttleMs: number;
  maxMessageChars: number;
  replyToMessageId?: string;
  initialStatus?: string;
}

export class TelegramMessageStreamer implements TurnStreamHandle {
  private sentMessageId: number | undefined;
  get externalId() { return this.sentMessageId ? String(this.sentMessageId) : undefined; }
  private latestText = '';
  private latestStatus: string;
  private lastFlushedAt = 0;
  private backoffUntil = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly opts: TelegramMessageStreamerOptions) {
    this.latestStatus = opts.initialStatus || '思考中…';
  }

  async init(): Promise<void> {
    const { tgChatId, threadId } = parseTelegramRoomId(this.opts.roomId);
    const replyId = this.opts.replyToMessageId ? Number(this.opts.replyToMessageId) : undefined;
    const initialBody = `${this.opts.bot.displayName} · ${this.latestStatus}`;

    const sent = await this.opts.api.sendMessage(tgChatId, initialBody, {
      message_thread_id: threadId,
      reply_parameters:
        replyId && Number.isSafeInteger(replyId)
          ? { message_id: replyId, allow_sending_without_reply: true }
          : undefined,
    });
    this.sentMessageId = sent.message_id;
    this.lastFlushedAt = Date.now();
  }

  async update(markdown: string, status?: string): Promise<void> {
    if (this.closed) return;
    this.latestText = markdown;
    if (status) this.latestStatus = status;

    const now = Date.now();
    if (now < this.backoffUntil) return;

    const elapsed = now - this.lastFlushedAt;
    if (elapsed >= this.opts.throttleMs) {
      this.clearTimer();
      this.enqueueIntermediateEdit();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (!this.closed && Date.now() >= this.backoffUntil) {
          this.enqueueIntermediateEdit();
        }
      }, this.opts.throttleMs - elapsed);
    }
  }

  async finish(finalMarkdown: string, _status?: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.closed) return this.sentMessageId ? String(this.sentMessageId) : undefined;
    this.closed = true;
    this.clearTimer();

    const withMentions = renderTelegramMentions(finalMarkdown, this.opts.allBots);
    const chunks = splitTelegramText(withMentions, this.opts.maxMessageChars);
    const { tgChatId, threadId } = parseTelegramRoomId(this.opts.roomId);

    this.writeChain = this.writeChain.then(async () => {
      if (!this.sentMessageId || signal?.aborted) return;
      const waitMs = Math.max(0, this.backoffUntil - Date.now());
      if (waitMs > 0 && waitMs <= 15_000) {
        await sleep(waitMs, undefined, { signal });
      }
      if (!signal?.aborted) await this.editHtmlWithFallback(tgChatId, this.sentMessageId, chunks[0], signal);
    });
    await this.writeChain;

    // Send continuation messages for responses exceeding Telegram's 4096-char limit
    for (let i = 1; i < chunks.length; i++) {
      if (signal?.aborted) break;
      await this.sendHtmlWithFallback(tgChatId, chunks[i], threadId, signal);
    }

    return this.sentMessageId ? String(this.sentMessageId) : undefined;
  }

  async cancel(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    await this.writeChain;

    if (!this.sentMessageId) return;
    const { tgChatId } = parseTelegramRoomId(this.opts.roomId);

    if (!reason) {
      try {
        await this.opts.api.deleteMessage(tgChatId, this.sentMessageId);
      } catch (err) {
        log.warn('Failed to delete silent Telegram message', {
          bot: this.opts.bot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    const cancelledText = this.latestText
      ? `${this.latestText.slice(0, this.opts.maxMessageChars - 60)}\n\n—— ${reason}`
      : reason;
    try {
      await this.opts.api.editMessageText(tgChatId, this.sentMessageId, cancelledText);
    } catch (err) {
      if (!isMessageNotModifiedError(err)) {
        log.warn('Failed to update cancelled Telegram message', {
          bot: this.opts.bot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private clearTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private enqueueIntermediateEdit(): void {
    const snapshot = renderTelegramMentions(this.latestText, this.opts.allBots);
    const preview =
      snapshot.length > this.opts.maxMessageChars
        ? `${snapshot.slice(0, this.opts.maxMessageChars - 20)}\n…（输出中）`
        : snapshot || `${this.opts.bot.displayName} · ${this.latestStatus}`;

    const { tgChatId } = parseTelegramRoomId(this.opts.roomId);

    this.writeChain = this.writeChain
      .then(async () => {
        if (!this.sentMessageId || this.closed) return;
        // Stream intermediate frames as plain text to avoid half-closed markdown parse errors
        await this.opts.api.editMessageText(tgChatId, this.sentMessageId, preview);
        this.lastFlushedAt = Date.now();
      })
      .catch((err) => {
        if (isMessageNotModifiedError(err)) return;
        const retryAfter = extractRetryAfterSeconds(err);
        if (retryAfter) {
          this.backoffUntil = Date.now() + (retryAfter + 1) * 1000;
          log.warn('Telegram 429 rate limit hit during streaming; backing off', {
            bot: this.opts.bot.id,
            retryAfterSec: retryAfter,
          });
          return;
        }
        log.warn('Telegram intermediate edit failed', {
          bot: this.opts.bot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async editHtmlWithFallback(
    tgChatId: string,
    messageId: number,
    markdownChunk: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const html = markdownToTelegramHtml(markdownChunk);
    try {
      await this.opts.api.editMessageText(tgChatId, messageId, html, { parse_mode: 'HTML' });
    } catch (err) {
      if (signal?.aborted || isMessageNotModifiedError(err)) return;
      const retryAfter = extractRetryAfterSeconds(err);
      if (retryAfter) {
        await sleep((retryAfter + 1) * 1000, undefined, { signal });
        if (signal?.aborted) return;
        await this.opts.api.editMessageText(tgChatId, messageId, markdownChunk).catch(err => {
          if (!isMessageNotModifiedError(err)) throw err;
        });
        return;
      }
      // Fallback to plain text if Telegram rejects HTML entities or length overflow after escaping
      await this.opts.api.editMessageText(tgChatId, messageId, markdownChunk).catch((fallbackErr) => {
        if (!isMessageNotModifiedError(fallbackErr)) {
          log.error('Telegram final edit failed even on plain text fallback', {
            bot: this.opts.bot.id,
            error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          });
          throw fallbackErr;
        }
      });
    }
  }

  private async sendHtmlWithFallback(
    tgChatId: string,
    markdownChunk: string,
    threadId?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const html = markdownToTelegramHtml(markdownChunk);
    try {
      await this.opts.api.sendMessage(tgChatId, html, {
        parse_mode: 'HTML',
        message_thread_id: threadId,
      });
    } catch {
      if (signal?.aborted) return;
      await this.opts.api
        .sendMessage(tgChatId, markdownChunk, { message_thread_id: threadId })
        .catch((err) => {
          log.error('Failed sending Telegram continuation chunk', {
            bot: this.opts.bot.id,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        });
    }
  }
}
