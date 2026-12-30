import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Attachment,
  BotId,
  ReasoningEffort,
  RoomAgentOverride,
  RoomMessage,
  RoomMode,
  RoomState,
  SenderRole,
} from './types.js';

export class HubStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS room_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        feishu_message_id TEXT,
        sender_role TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        epoch_id INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_room_messages_chat_id_id
        ON room_messages (chat_id, id);

      CREATE TABLE IF NOT EXISTS bot_cursors (
        chat_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        last_seen_msg_id INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_id, bot_id)
      );

      CREATE TABLE IF NOT EXISTS agent_sessions (
        chat_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, bot_id)
      );

      CREATE TABLE IF NOT EXISTS room_state (
        chat_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'discuss',
        worktree_enabled INTEGER NOT NULL DEFAULT 0,
        epoch_id INTEGER NOT NULL DEFAULT 0,
        max_auto_turns INTEGER NOT NULL DEFAULT 5,
        paused INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_events (
        event_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_agent_overrides (
        chat_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        model TEXT,
        reasoning_effort TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, bot_id)
      );
    `);

    // Backwards-compatible column migrations for existing Phase 1 SQLite files
    this.ensureColumn('room_state', 'worktree_enabled', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('room_messages', 'attachments_json', "TEXT NOT NULL DEFAULT '[]'");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!rows.some((r) => r.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  close(): void {
    this.db.close();
  }

  markEventProcessed(eventKey: string): boolean {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO processed_events (event_key, created_at) VALUES (?, ?)`,
    );
    const result = stmt.run(eventKey, Date.now());
    return Number(result.changes) > 0;
  }

  getOrCreateRoomState(
    chatId: string,
    defaults: { cwd: string; mode: RoomMode; maxAutoTurns: number },
  ): RoomState {
    const existing = this.getRoomState(chatId);
    if (existing) return existing;

    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO room_state (chat_id, cwd, mode, worktree_enabled, epoch_id, max_auto_turns, paused, updated_at)
         VALUES (?, ?, ?, 0, 0, ?, 0, ?)`,
      )
      .run(chatId, defaults.cwd, defaults.mode, defaults.maxAutoTurns, now);

    return {
      chatId,
      cwd: defaults.cwd,
      mode: defaults.mode,
      worktreeEnabled: false,
      epochId: 0,
      maxAutoTurns: defaults.maxAutoTurns,
      paused: false,
      updatedAt: now,
    };
  }

  getRoomState(chatId: string): RoomState | undefined {
    const row = this.db
      .prepare(
        `SELECT chat_id, cwd, mode, worktree_enabled, epoch_id, max_auto_turns, paused, updated_at
         FROM room_state WHERE chat_id = ?`,
      )
      .get(chatId) as
      | {
          chat_id: string;
          cwd: string;
          mode: RoomMode;
          worktree_enabled: number;
          epoch_id: number;
          max_auto_turns: number;
          paused: number;
          updated_at: number;
        }
      | undefined;

    if (!row) return undefined;
    return {
      chatId: row.chat_id,
      cwd: row.cwd,
      mode: row.mode,
      worktreeEnabled: Boolean(row.worktree_enabled),
      epochId: row.epoch_id,
      maxAutoTurns: row.max_auto_turns,
      paused: Boolean(row.paused),
      updatedAt: row.updated_at,
    };
  }

  updateRoomState(
    chatId: string,
    patch: Partial<
      Pick<RoomState, 'cwd' | 'mode' | 'worktreeEnabled' | 'epochId' | 'maxAutoTurns' | 'paused'>
    >,
  ): RoomState {
    const current = this.getRoomState(chatId);
    if (!current) {
      throw new Error(`Room state not initialized for chatId=${chatId}`);
    }
    const next: RoomState = {
      ...current,
      ...patch,
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        `UPDATE room_state
         SET cwd = ?, mode = ?, worktree_enabled = ?, epoch_id = ?, max_auto_turns = ?, paused = ?, updated_at = ?
         WHERE chat_id = ?`,
      )
      .run(
        next.cwd,
        next.mode,
        next.worktreeEnabled ? 1 : 0,
        next.epochId,
        next.maxAutoTurns,
        next.paused ? 1 : 0,
        next.updatedAt,
        chatId,
      );
    return next;
  }

  bumpEpoch(chatId: string): number {
    const current = this.getRoomState(chatId);
    if (!current) {
      throw new Error(`Room state not initialized for chatId=${chatId}`);
    }
    const nextEpoch = current.epochId + 1;
    this.updateRoomState(chatId, { epochId: nextEpoch });
    return nextEpoch;
  }

  appendMessage(input: {
    chatId: string;
    feishuMessageId?: string;
    senderRole: SenderRole;
    senderName: string;
    content: string;
    mentions?: string[];
    attachments?: Attachment[];
    epochId: number;
  }): RoomMessage {
    const createdAt = Date.now();
    const mentions = input.mentions ?? [];
    const attachments = input.attachments ?? [];
    const result = this.db
      .prepare(
        `INSERT INTO room_messages
         (chat_id, feishu_message_id, sender_role, sender_name, content, mentions_json, attachments_json, epoch_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.chatId,
        input.feishuMessageId ?? null,
        input.senderRole,
        input.senderName,
        input.content,
        JSON.stringify(mentions),
        JSON.stringify(attachments),
        input.epochId,
        createdAt,
      );

    return {
      id: Number(result.lastInsertRowid),
      chatId: input.chatId,
      feishuMessageId: input.feishuMessageId,
      senderRole: input.senderRole,
      senderName: input.senderName,
      content: input.content,
      mentions,
      attachments,
      epochId: input.epochId,
      createdAt,
    };
  }

  getMessagesSince(chatId: string, afterId: number, limit = 50): RoomMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, chat_id, feishu_message_id, sender_role, sender_name, content, mentions_json, attachments_json, epoch_id, created_at
         FROM room_messages
         WHERE chat_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(chatId, afterId, limit) as Array<{
      id: number;
      chat_id: string;
      feishu_message_id: string | null;
      sender_role: SenderRole;
      sender_name: string;
      content: string;
      mentions_json: string;
      attachments_json: string | null;
      epoch_id: number;
      created_at: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      chatId: row.chat_id,
      feishuMessageId: row.feishu_message_id ?? undefined,
      senderRole: row.sender_role,
      senderName: row.sender_name,
      content: row.content,
      mentions: safeParseArray(row.mentions_json),
      attachments: safeParseAttachments(row.attachments_json),
      epochId: row.epoch_id,
      createdAt: row.created_at,
    }));
  }

  getRecentMessages(chatId: string, limit = 20): RoomMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, chat_id, feishu_message_id, sender_role, sender_name, content, mentions_json, attachments_json, epoch_id, created_at
         FROM room_messages
         WHERE chat_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(chatId, limit) as Array<{
      id: number;
      chat_id: string;
      feishu_message_id: string | null;
      sender_role: SenderRole;
      sender_name: string;
      content: string;
      mentions_json: string;
      attachments_json: string | null;
      epoch_id: number;
      created_at: number;
    }>;

    return rows.reverse().map((row) => ({
      id: row.id,
      chatId: row.chat_id,
      feishuMessageId: row.feishu_message_id ?? undefined,
      senderRole: row.sender_role,
      senderName: row.sender_name,
      content: row.content,
      mentions: safeParseArray(row.mentions_json),
      attachments: safeParseAttachments(row.attachments_json),
      epochId: row.epoch_id,
      createdAt: row.created_at,
    }));
  }

  getLatestMessageId(chatId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM room_messages WHERE chat_id = ?`)
      .get(chatId) as { max_id: number };
    return Number(row.max_id ?? 0);
  }

  getBotCursor(chatId: string, botId: BotId): number {
    const row = this.db
      .prepare(`SELECT last_seen_msg_id FROM bot_cursors WHERE chat_id = ? AND bot_id = ?`)
      .get(chatId, botId) as { last_seen_msg_id: number } | undefined;
    return row ? Number(row.last_seen_msg_id) : 0;
  }

  setBotCursor(chatId: string, botId: BotId, lastSeenMsgId: number): void {
    this.db
      .prepare(
        `INSERT INTO bot_cursors (chat_id, bot_id, last_seen_msg_id)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_id, bot_id) DO UPDATE SET last_seen_msg_id = excluded.last_seen_msg_id`,
      )
      .run(chatId, botId, lastSeenMsgId);
  }

  getAgentSession(chatId: string, botId: BotId): string | undefined {
    const row = this.db
      .prepare(`SELECT session_id FROM agent_sessions WHERE chat_id = ? AND bot_id = ?`)
      .get(chatId, botId) as { session_id: string } | undefined;
    return row?.session_id;
  }

  setAgentSession(chatId: string, botId: BotId, sessionId: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_sessions (chat_id, bot_id, session_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(chat_id, bot_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )
      .run(chatId, botId, sessionId, Date.now());
  }

  clearRoomSessions(chatId: string): void {
    this.db.prepare(`DELETE FROM agent_sessions WHERE chat_id = ?`).run(chatId);
  }

  advanceAllCursorsToLatest(chatId: string, botIds: BotId[]): void {
    const latest = this.getLatestMessageId(chatId);
    for (const botId of botIds) {
      this.setBotCursor(chatId, botId, latest);
    }
  }

  getAgentOverride(chatId: string, botId: BotId): RoomAgentOverride {
    const row = this.db
      .prepare(
        `SELECT model, reasoning_effort FROM room_agent_overrides WHERE chat_id = ? AND bot_id = ?`,
      )
      .get(chatId, botId) as { model: string | null; reasoning_effort: string | null } | undefined;
    if (!row) return {};
    return {
      model: row.model ?? undefined,
      reasoningEffort: (row.reasoning_effort as ReasoningEffort | null) ?? undefined,
    };
  }

  setAgentOverride(chatId: string, botId: BotId, patch: { model?: string | null; reasoningEffort?: ReasoningEffort | null }): RoomAgentOverride {
    const current = this.getAgentOverride(chatId, botId);
    const nextModel = patch.model === undefined ? current.model : (patch.model ?? undefined);
    const nextEffort =
      patch.reasoningEffort === undefined
        ? current.reasoningEffort
        : (patch.reasoningEffort ?? undefined);

    if (!nextModel && !nextEffort) {
      this.db
        .prepare(`DELETE FROM room_agent_overrides WHERE chat_id = ? AND bot_id = ?`)
        .run(chatId, botId);
      return {};
    }

    this.db
      .prepare(
        `INSERT INTO room_agent_overrides (chat_id, bot_id, model, reasoning_effort, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, bot_id) DO UPDATE SET
           model = excluded.model,
           reasoning_effort = excluded.reasoning_effort,
           updated_at = excluded.updated_at`,
      )
      .run(chatId, botId, nextModel ?? null, nextEffort ?? null, Date.now());

    return { model: nextModel, reasoningEffort: nextEffort };
  }

  clearRoomAgentOverrides(chatId: string, botId?: BotId): void {
    if (botId) {
      this.db
        .prepare(`DELETE FROM room_agent_overrides WHERE chat_id = ? AND bot_id = ?`)
        .run(chatId, botId);
    } else {
      this.db.prepare(`DELETE FROM room_agent_overrides WHERE chat_id = ?`).run(chatId);
    }
  }
}

function safeParseArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function safeParseAttachments(raw: string | null): Attachment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Attachment[]) : [];
  } catch {
    return [];
  }
}
