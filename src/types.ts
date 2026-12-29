export type BotId = 'claude' | 'codex' | 'agy';

export const ALL_BOT_IDS: readonly BotId[] = ['claude', 'codex', 'agy'] as const;

export type SenderRole = 'boss' | BotId | 'system';

export type RoomMode = 'discuss' | 'work';

export interface BotConfig {
  id: BotId;
  enabled: boolean;
  displayName: string;
  aliases: string[];
  appId: string;
  appSecret: string;
  openId: string;
  cardTemplate: string;
  command: string;
  extraArgs: string[];
  timeoutMs: number;
  persona: string;
}

export interface HubConfig {
  workspace: {
    defaultCwd: string;
    defaultMode: RoomMode;
  };
  storage: {
    dbPath: string;
  };
  room: {
    maxAutoTurns: number;
    defaultOrder: BotId[];
    bossName: string;
    allowedChatIds: string[];
    bossOpenIds: string[];
  };
  feishu: {
    domain: 'feishu' | 'lark';
    primaryListener: BotId;
    streamThrottleMs: number;
    maxCardBytes: number;
  };
  bots: Record<BotId, BotConfig>;
}

export interface RoomMessage {
  id: number;
  chatId: string;
  feishuMessageId?: string;
  senderRole: SenderRole;
  senderName: string;
  content: string;
  mentions: string[];
  epochId: number;
  createdAt: number;
}

export interface RoomState {
  chatId: string;
  cwd: string;
  mode: RoomMode;
  epochId: number;
  maxAutoTurns: number;
  paused: boolean;
  updatedAt: number;
}

export interface AgentTurnEvent {
  type: 'session' | 'thinking' | 'tool_start' | 'tool_end' | 'delta' | 'final' | 'error';
  text?: string;
  sessionId?: string;
  toolName?: string;
  raw?: unknown;
}

export interface AgentTurnParams {
  prompt: string;
  systemPrompt?: string;
  sessionId?: string;
  cwd: string;
  mode: RoomMode;
  signal: AbortSignal;
}

export interface AgentAdapter {
  readonly id: BotId;
  runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent>;
}

export interface TurnStreamHandle {
  update(markdown: string, status?: string): Promise<void>;
  finish(finalMarkdown: string, status?: string): Promise<string | undefined>;
  cancel(reason?: string): Promise<void>;
}

export interface MessageTransport {
  startTurnStream(
    chatId: string,
    botId: BotId,
    opts?: { replyToMessageId?: string; status?: string },
  ): Promise<TurnStreamHandle>;
  sendNotice(
    chatId: string,
    botId: BotId,
    text: string,
    opts?: { replyToMessageId?: string; title?: string },
  ): Promise<string | undefined>;
}

export interface BossMessageInput {
  chatId: string;
  messageId?: string;
  senderOpenId?: string;
  senderName?: string;
  text: string;
  explicitMentions?: BotId[];
}
