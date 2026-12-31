import type { QueryService } from './context/query-service.js';
export type BotId = string;

export type DriverType =
  | 'claude-cli'
  | 'codex-cli'
  | 'codex-app-server'
  | 'codex-exec'
  | 'agy-cli'
  | 'openai-compatible'
  | 'custom-cli'
  | 'mock'
  | (string & {});

export type SenderRole = 'boss' | 'system' | BotId;

export type RoomMode = 'discuss' | 'work';

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export interface RoomAgentOverride {
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface BotConfig {
  id: BotId;
  driver: DriverType;
  enabled: boolean;
  displayName: string;
  aliases: string[];

  // Feishu / Lark bot credentials
  appId: string;
  appSecret: string;
  openId: string;
  cardTemplate: string;

  // Telegram bot credentials
  telegramBotToken: string;
  telegramUsername: string;

  timeoutMs: number;
  persona: string;

  // CLI driver options (claude-cli, codex-cli, agy-cli, custom-cli)
  command?: string;
  extraArgs: string[];
  promptMode: 'stdin' | 'arg';
  env: Record<string, string>;

  // Model & reasoning effort (supported across Claude / Codex / AGY / OpenAI-compatible / Custom CLI)
  model?: string;
  reasoningEffort?: ReasoningEffort;

  // OpenAI-compatible HTTP API driver options (DeepSeek, Grok, Qwen, Kimi, Ollama, etc.)
  baseUrl?: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  enableReadTools: boolean;
  maxToolSteps: number;
}

export interface RoomPresetConfig {
  name?: string;
  cwd?: string;
  mode?: RoomMode;
  maxAutoTurns?: number;
  defaultSpeakers?: BotId[];
}

export interface HubConfig {
  workspace: {
    defaultCwd: string;
    defaultMode: RoomMode;
  };
  projects: Record<string, string>;
  rooms: Record<string, RoomPresetConfig>;
  storage: {
    dbPath: string;
  };
  room: {
    contextTokens?: number;
    historyTools?: boolean;
    maxAutoTurns: number;
    defaultSpeakers: BotId[];
    bossName: string;
    allowedChatIds: string[];
    bossOpenIds: string[];
  };
  feishu: {
    enabled: boolean;
    domain: 'feishu' | 'lark';
    primaryListener: BotId;
    streamThrottleMs: number;
    maxCardBytes: number;
  };
  telegram: {
    enabled: boolean;
    primaryListener: BotId;
    bossUserIds: number[];
    allowedChatIds: string[];
    streamThrottleMs: number;
    maxMessageChars: number;
    isolateForumTopics: boolean;
    proxyUrl?: string;
  };
  bots: Record<BotId, BotConfig>;
}

export interface Attachment {
  kind: 'image' | 'file';
  localPath: string;
  fileName: string;
  mimeType?: string;
}

export interface RoomMessage {
  id: number;
  chatId: string;
  feishuMessageId?: string;
  senderRole: SenderRole;
  senderName: string;
  content: string;
  mentions: string[];
  attachments?: Attachment[];
  epochId: number;
  createdAt: number;
}

export interface RoomState {
  chatId: string;
  cwd: string;
  mode: RoomMode;
  worktreeEnabled: boolean;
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
  history?: QueryService;
  historyMcp?: {command: string; args: string[]};
  prompt: string;
  systemPrompt?: string;
  sessionId?: string;
  cwd: string;
  mode: RoomMode;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  attachments?: Attachment[];
  signal: AbortSignal;
}

export interface AgentAdapter {
  readonly id: BotId;
  readonly driver: DriverType;
  hasSession?(sessionId: string): boolean;
  runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent>;
}

export interface TurnStreamHandle {
  readonly externalId?: string;
  update(markdown: string, status?: string): Promise<void>;
  finish(finalMarkdown: string, status?: string, signal?: AbortSignal): Promise<string | undefined>;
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
  eventKey?: string;
  parentMessageId?: string;
  senderOpenId?: string;
  senderName?: string;
  text: string;
  explicitMentions?: BotId[];
  /** Deferred so the scheduler can order arrivals before any network I/O. */
  downloadAttachments?: () => Promise<Attachment[]>;
  attachments?: Attachment[];
}
