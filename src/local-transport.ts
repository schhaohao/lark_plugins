import type { BotId, HubConfig, MessageTransport, TurnStreamHandle } from './types.js';

const NAMED_COLORS: Record<string, string> = {
  claude: '\x1b[35m', // magenta
  codex: '\x1b[34m', // blue
  agy: '\x1b[36m', // cyan
  deepseek: '\x1b[32m', // green
  grok: '\x1b[31m', // red
  harness: '\x1b[93m', // bright yellow
};

const PALETTE = ['\x1b[35m', '\x1b[34m', '\x1b[36m', '\x1b[32m', '\x1b[91m', '\x1b[93m', '\x1b[95m'];
const YELLOW = '\x1b[33m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

function colorForBot(botId: BotId): string {
  const known = NAMED_COLORS[botId.toLowerCase()];
  if (known) return known;
  let hash = 0;
  for (let i = 0; i < botId.length; i++) {
    hash = (hash * 31 + botId.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

/**
 * Interactive local terminal transport for testing N-agent group chats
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
    const displayName = bot?.displayName || botId;
    const color = colorForBot(botId);
    let lastPrintedLen = 0;
    let headerPrinted = false;

    const ensureHeader = () => {
      if (!headerPrinted) {
        headerPrinted = true;
        process.stdout.write(`\n${color}[${displayName}]${RESET} `);
      }
    };

    if (opts?.status && opts.status.startsWith('正在调用工具')) {
      process.stdout.write(`\n${DIM}[${displayName}] ${opts.status}${RESET}\n`);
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
          process.stdout.write(` ${DIM}${reason}${RESET}\n`);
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
    const displayName = bot?.displayName || botId;
    const title = opts?.title ? ` (${opts.title})` : '';
    process.stdout.write(`\n${YELLOW}[系统/${displayName}${title}]${RESET} ${text}\n`);
    return `local-notice-${Date.now()}`;
  }
}
