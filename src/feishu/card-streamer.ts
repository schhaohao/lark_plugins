import type * as lark from '@larksuiteoapi/node-sdk';
import { createLogger } from '../logger.js';
import type { BotConfig, BotId, TurnStreamHandle } from '../types.js';

const log = createLogger('card-streamer');

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Renders @mentions for Feishu Card JSON 2.0 in a single pass so aliases never double-wrap:
 * - Bot mentions (@Claude / @Codex / @AGY / aliases) render as styled blue bold text.
 * - Boss mentions (@老板) use native `<at id=...></at>` when a valid user_id / same-app open_id is known.
 */
export function renderFeishuCardMentions(
  markdown: string,
  bots: Record<BotId, BotConfig>,
  bossName: string,
  bossAtId?: string,
): string {
  const tokenToReplacement = new Map<string, string>();
  const allTokens: string[] = [];

  for (const bot of Object.values(bots)) {
    const names = Array.from(
      new Set([bot.displayName, bot.id, ...bot.aliases].map((s) => s.trim()).filter(Boolean)),
    );
    const replacement = `**<font color='blue'>@${bot.displayName}</font>**`;
    for (const name of names) {
      const key = name.toLowerCase();
      if (!tokenToReplacement.has(key)) {
        tokenToReplacement.set(key, replacement);
        allTokens.push(name);
      }
    }
  }

  if (bossAtId) {
    const bossNames = Array.from(new Set([bossName, '老板', 'boss'].filter(Boolean)));
    for (const name of bossNames) {
      const key = name.toLowerCase();
      if (!tokenToReplacement.has(key)) {
        tokenToReplacement.set(key, `<at id=${bossAtId}></at>`);
        allTokens.push(name);
      }
    }
  }

  if (allTokens.length === 0) return markdown;

  // Match longest aliases first in a single non-reentrant regex pass
  allTokens.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_])@(${allTokens.map(escapeRegExp).join('|')})(?![A-Za-z0-9_])`,
    'gi',
  );

  return markdown.replace(pattern, (full, matchedName: string) => {
    return tokenToReplacement.get(matchedName.toLowerCase()) ?? full;
  });
}

export function splitMarkdownByBytes(markdown: string, maxBytes: number): string[] {
  if (Buffer.byteLength(markdown, 'utf8') <= maxBytes) {
    return [markdown];
  }

  const chunks: string[] = [];
  const lines = markdown.split('\n');
  let current = '';

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      current = candidate;
    } else {
      if (current) {
        chunks.push(current);
        current = '';
      }
      // If a single line still exceeds maxBytes, slice by character length conservatively
      if (Buffer.byteLength(line, 'utf8') > maxBytes) {
        let slice = '';
        for (const ch of line) {
          if (Buffer.byteLength(slice + ch, 'utf8') > maxBytes) {
            chunks.push(slice);
            slice = ch;
          } else {
            slice += ch;
          }
        }
        current = slice;
      } else {
        current = line;
      }
    }
  }

  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [''];
}

export function buildInteractiveCard(params: {
  title: string;
  template: string;
  markdown: string;
  footer?: string;
}): string {
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: params.markdown || '…',
    },
  ];

  if (params.footer) {
    elements.push({
      tag: 'markdown',
      content: `<font color="grey">${params.footer}</font>`,
    });
  }

  // Feishu Card JSON 2.0 supports full CommonMark (inline code, fenced code blocks, tables, colored text)
  return JSON.stringify({
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      title: {
        tag: 'plain_text',
        content: params.title,
      },
      template: params.template || 'blue',
    },
    body: {
      elements,
    },
  });
}

export interface FeishuCardStreamerOptions {
  client: lark.Client;
  chatId: string;
  bot: BotConfig;
  allBots: Record<BotId, BotConfig>;
  bossName: string;
  bossOpenId?: string;
  throttleMs: number;
  maxCardBytes: number;
  initialStatus?: string;
}

export class FeishuCardStreamer implements TurnStreamHandle {
  private messageId: string | undefined;
  get externalId() { return this.messageId; }
  private latestMarkdown = '';
  private latestStatus: string;
  private lastFlushedAt = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly opts: FeishuCardStreamerOptions) {
    this.latestStatus = opts.initialStatus || '思考中…';
  }

  async init(): Promise<void> {
    const content = buildInteractiveCard({
      title: `${this.opts.bot.displayName} · ${this.latestStatus}`,
      template: this.opts.bot.cardTemplate,
      markdown: '_正在思考…_',
    });

    const resp = await this.opts.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: this.opts.chatId,
        msg_type: 'interactive',
        content,
      },
    });
    this.messageId = resp.data?.message_id;
    if (!this.messageId || resp.code) throw new Error(`Feishu card creation failed (${resp.code})`);
    this.lastFlushedAt = Date.now();
  }

  async update(markdown: string, status?: string): Promise<void> {
    if (this.closed) return;
    this.latestMarkdown = markdown;
    if (status) this.latestStatus = status;

    const elapsed = Date.now() - this.lastFlushedAt;
    if (elapsed >= this.opts.throttleMs) {
      this.clearTimer();
      this.enqueuePatch(false);
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (!this.closed) {
          this.enqueuePatch(false);
        }
      }, this.opts.throttleMs - elapsed);
    }
  }

  async finish(finalMarkdown: string, status = '已回复', signal?: AbortSignal): Promise<string | undefined> {
    if (this.closed) return this.messageId;
    this.closed = true;
    this.clearTimer();

    const rendered = renderFeishuCardMentions(
      finalMarkdown,
      this.opts.allBots,
      this.opts.bossName,
      this.opts.bossOpenId,
    );
    const chunks = splitMarkdownByBytes(rendered, this.opts.maxCardBytes);

    this.latestMarkdown = chunks[0];
    this.latestStatus = status;
    this.enqueuePatch(true, signal);
    await this.writeChain;

    // If output exceeds Feishu card byte limit, send continuation cards
    for (let i = 1; i < chunks.length; i++) {
      if (signal?.aborted) break;
      const partCard = buildInteractiveCard({
        title: `${this.opts.bot.displayName}（续 ${i + 1}/${chunks.length}）`,
        template: this.opts.bot.cardTemplate,
        markdown: chunks[i],
      });
      try {
        const sent = await this.opts.client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: this.opts.chatId,
            msg_type: 'interactive',
            content: partCard,
          },
        });
        if (sent.code || !sent.data?.message_id) throw new Error(`Feishu continuation failed (${sent.code})`);
      } catch (err) {
        log.error('Failed to send continuation card', {
          bot: this.opts.bot.id,
          part: i + 1,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    }

    return this.messageId;
  }

  async cancel(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();

    await this.writeChain;
    if (!this.messageId) return;

    if (!reason) {
      // Recall card silently (e.g., [PASS] after a tool lookup)
      try {
        await this.opts.client.im.v1.message.delete({
          path: { message_id: this.messageId },
        });
      } catch (err) {
        log.warn('Failed to recall silent card', {
          bot: this.opts.bot.id,
          messageId: this.messageId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Mark card as interrupted
    const content = buildInteractiveCard({
      title: `${this.opts.bot.displayName} · 已中止`,
      template: 'grey',
      markdown: this.latestMarkdown
        ? `${this.latestMarkdown}\n\n---\n_${reason}_`
        : `_${reason}_`,
    });
    try {
      await this.opts.client.im.v1.message.patch({
        path: { message_id: this.messageId },
        data: { content },
      });
    } catch (err) {
      log.warn('Failed to patch cancelled card', {
        bot: this.opts.bot.id,
        messageId: this.messageId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private clearTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private enqueuePatch(isFinal: boolean, signal?: AbortSignal): void {
    const snapshotText = this.latestMarkdown;
    const snapshotStatus = this.latestStatus;

    this.writeChain = this.writeChain
      .then(async () => {
        if (!this.messageId || signal?.aborted || (!isFinal && this.closed)) return;
        const rendered = isFinal
          ? snapshotText
          : renderFeishuCardMentions(
              snapshotText,
              this.opts.allBots,
              this.opts.bossName,
              this.opts.bossOpenId,
            );
        const safeChunk = splitMarkdownByBytes(rendered, this.opts.maxCardBytes)[0] ?? '';
        const title = isFinal
          ? this.opts.bot.displayName
          : `${this.opts.bot.displayName} · ${snapshotStatus}`;
        const content = buildInteractiveCard({
          title,
          template: this.opts.bot.cardTemplate,
          markdown: safeChunk || '_正在思考…_',
        });

        const patched = await this.opts.client.im.v1.message.patch({
          path: { message_id: this.messageId },
          data: { content },
        });
        if (patched.code) throw new Error(`Feishu patch failed (${patched.code})`);
        this.lastFlushedAt = Date.now();
      })
      .catch((err) => {
        if (isFinal) throw err;
        log.warn('Card patch failed', {
          bot: this.opts.bot.id,
          messageId: this.messageId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
}
