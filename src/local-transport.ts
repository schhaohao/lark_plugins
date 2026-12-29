import type { BotId, HubConfig, MessageTransport, TurnStreamHandle } from './types.js';

const ANSI: Record<BotId | 'reset' | 'dim' | 'yellow', string> = {
  claude: '\x1b[35m', // magenta/purple
  codex: '\x1b[34m', // blue
  agy: '\x1b[36m', // cyan
  yellow: '\x1b[33m',
  dim: '\x1b[2m',
  reset: '\x1b[0m',
};

/**
 * Interactive local terminal transport for testing the 4-person group chat
 * without needing Feishu credentials first (`npm run dev:local` or `npm run dev:mock`).
 */
export class LocalTerminalTransport implements MessageTransport {
  constructor(private readonly config: HubConfig) {}

  async startTurnStream(
    _chatId: string,
    botId: BotId,
    opts?: { replyToMessageId?: string; status?: string },
  ): Promise<TurnStreamHandle> {
    const bot = this.config.bots[botId];
    const color = ANSI[botId];
    let lastPrintedLen = 0;
    let headerPrinted = false;

    const ensureHeader = () => {
      if (!headerPrinted) {
        headerPrinted = true;
        process.stdout.write(`\n${color}[${bot.displayName}]${ANSI.reset} `);
      }
    };

    if (opts?.status && opts.status.startsWith('正在调用工具')) {
      process.stdout.write(`\n${ANSI.dim}[${bot.displayName}] ${opts.status}${ANSI.reset}\n`);
    }

    return {
      update: async (markdown: string) => {
        ensureHeader();
        if (markdown.length > lastPrintedLen) {
          process.stdout.write(markdown.slice(lastPrintedLen));
          lastPrintedLen = markdown.length;
        }
      },
      finish: async (finalMarkdown: string) => {
        ensureHeader();
        if (finalMarkdown.length > lastPrintedLen) {
          process.stdout.write(finalMarkdown.slice(lastPrintedLen));
        }
        process.stdout.write('\n');
        return `local-${Date.now()}`;
      },
      cancel: async (reason?: string) => {
        if (headerPrinted && reason) {
          process.stdout.write(` ${ANSI.dim}${reason}${ANSI.reset}\n`);
        }
      },
    };
  }

  async sendNotice(
    _chatId: string,
    botId: BotId,
    text: string,
    opts?: { title?: string },
  ): Promise<string | undefined> {
    const bot = this.config.bots[botId];
    const title = opts?.title ? ` (${opts.title})` : '';
    process.stdout.write(
      `\n${ANSI.yellow}[系统/${bot.displayName}${title}]${ANSI.reset} ${text}\n`,
    );
    return `local-notice-${Date.now()}`;
  }
}
