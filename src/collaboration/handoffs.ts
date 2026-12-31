import type { DatabaseSync } from 'node:sqlite';
import type { RoomMessage, RoomMode } from '../types.js';

export interface Handoff {
  id: number;
  source: number;
  sender: string;
  target: string;
  instruction: string;
  explicit: number;
  mode: RoomMode;
  status: 'pending' | 'running' | 'suspended' | 'blocked' | 'answered' | 'cancelled';
  reason: string;
  result: number | null;
  version: number;
  parent: number | null;
}

export function prose(text: string): string[] {
  let fence = '';
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().length >= fence.length && [...line.trim()].every(c => c === fence[0])) fence = '';
      continue;
    }
    const start = /^\s*(`{3,}|~{3,})/.exec(line);
    if (start) { fence = start[1]; continue; }
    if (/^(?:\s*>| {4}|\t|\s*(?:[-*] )?\[(?:发现|提议|分歧|待确认|成果)\])/.test(line)) continue;
    lines.push(line.replace(/(`+).*?\1/g, '').trim());
  }
  return lines;
}

export function requests(text: string, mentions: (line: string) => string[], structured: string[] = []) {
  const entries: { target: string; instruction: string; explicit: boolean }[] = [];
  const ordinary = new Set(structured);
  for (const line of prose(text)) {
    const match = /^\[请求\s+(@[^\]]+)\]\s*(.+)$/.exec(line);
    if (match) {
      for (const target of mentions(match[1])) entries.push({ target, instruction: match[2], explicit: true });
    } else {
      for (const target of mentions(line)) ordinary.add(target);
    }
  }
  for (const target of ordinary) {
    if (!entries.some(x => x.target === target)) entries.push({ target, instruction: '', explicit: false });
  }
  return entries;
}

const scope = 'task_id = (SELECT first_request_id FROM room_state WHERE chat_id = ?)';
const open = "status IN ('pending','running','blocked','suspended')";

export class HandoffStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS handoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES room_messages(id),
        source INTEGER NOT NULL REFERENCES room_messages(id), sender TEXT NOT NULL, target TEXT NOT NULL,
        ordinal INTEGER NOT NULL, instruction TEXT NOT NULL, explicit INTEGER NOT NULL, mode TEXT NOT NULL,
        status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', result INTEGER REFERENCES room_messages(id),
        version INTEGER NOT NULL DEFAULT 0, turn_id TEXT, UNIQUE(source,target,ordinal)
      );
      CREATE INDEX IF NOT EXISTS pending_by_task ON handoffs(task_id,status,target,id);
      CREATE TABLE IF NOT EXISTS message_links (
        child INTEGER PRIMARY KEY REFERENCES room_messages(id), parent INTEGER NOT NULL REFERENCES room_messages(id)
      );
      CREATE TABLE IF NOT EXISTS agent_turns (
        id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, task_id INTEGER, bot_id TEXT NOT NULL,
        epoch INTEGER NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, ids TEXT NOT NULL,
        snapshot INTEGER NOT NULL, revision INTEGER, started_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS publication_outbox (
        turn_id TEXT PRIMARY KEY REFERENCES agent_turns(id), state TEXT NOT NULL,
        payload TEXT, external_id TEXT
      );
    `);
  }

  // The Hub runs a single scheduler per database. Never replay a possibly executed write.
  recover() {
    this.db.exec(`
      UPDATE publication_outbox SET state='unknown' WHERE state='sending';
      UPDATE handoffs SET status='blocked', version=version+1, reason=CASE
        WHEN turn_id IN (SELECT turn_id FROM publication_outbox WHERE state='unknown') THEN '发布状态未知'
        ELSE '执行中断，请核对副作用' END WHERE status='running';
      UPDATE agent_turns SET state='interrupted' WHERE state='running';
    `);
  }

  suspend(chat: string, cancel = false) {
    this.db.prepare(`UPDATE handoffs SET status=?,version=version+1,
      reason=CASE WHEN status='running' AND mode='work' THEN '执行中断，请核对副作用' ELSE '用户打断' END
      WHERE ${scope} AND ${cancel ? open : "status IN ('pending','running')"}`)
      .run(cancel ? 'cancelled' : 'suspended', chat);
    this.db.prepare("UPDATE agent_turns SET state='interrupted' WHERE chat_id=? AND state='running'").run(chat);
    this.db.prepare(`UPDATE publication_outbox SET state='unknown' WHERE state='sending'
      AND turn_id IN (SELECT id FROM agent_turns WHERE chat_id=?)`).run(chat);
    this.db.prepare(`UPDATE handoffs SET status='blocked',reason='发布状态未知'
      WHERE ${scope} AND status='suspended' AND turn_id IN
      (SELECT turn_id FROM publication_outbox WHERE state='unknown')`).run(chat);
  }

  blockDisabled(chat: string, enabled: string[]) {
    this.db.prepare(`UPDATE handoffs SET status='blocked', reason='接收者不可用', version=version+1
      WHERE ${scope} AND status IN ('pending','suspended')
      AND target NOT IN (SELECT value FROM json_each(?))`).run(chat, JSON.stringify(enabled));
  }

  add(msg: RoomMessage, mode: RoomMode, entries: ReturnType<typeof requests>, parent?: number) {
    if (parent) this.db.prepare('INSERT INTO message_links(child,parent) VALUES (?,?)').run(msg.id, parent);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO handoffs
      (task_id,source,sender,target,ordinal,instruction,explicit,mode,status)
      SELECT first_request_id,?,?,?,?,?,?,?,'pending' FROM room_state
      WHERE chat_id=? AND first_request_id IS NOT NULL`);
    entries.forEach((x, i) => insert.run(msg.id, msg.senderRole, x.target, i, x.instruction, +x.explicit, mode, msg.chatId));
  }

  list(chat: string, id?: number): Handoff[] {
    return this.db.prepare(`SELECT h.*, l.parent FROM handoffs h LEFT JOIN message_links l ON l.child=h.source
      WHERE ${scope} AND ${id === undefined ? open : 'h.id=?'}
      ORDER BY (sender='boss') DESC, h.id`).all(chat, ...(id === undefined ? [] : [id])) as unknown as Handoff[];
  }

  change(item: Handoff, status: Handoff['status'], reason = '', result?: number, turn?: string) {
    const upd = this.db.prepare(`UPDATE handoffs SET status=?,reason=?,result=?,turn_id=?,version=version+1
      WHERE id=? AND version=? AND status=?`).run(status,reason,result ?? null,turn ?? null,item.id,item.version,item.status);
    if (!upd.changes) throw new Error('Stale handoff H' + item.id);
  }

  start(id: string, chat: string, bot: string, epoch: number, mode: RoomMode,
        snapshot: number, revision: number | undefined, items: Handoff[]) {
    this.db.prepare(`INSERT INTO agent_turns
      SELECT ?,chat_id,first_request_id,?,epoch_id,mode,'running',?,?,?,? FROM room_state
      WHERE chat_id=? AND epoch_id=? AND mode=?`)
      .run(id,bot,JSON.stringify(items.map(x=>x.id)),snapshot,revision ?? null,Date.now(),chat,epoch,mode);
    if (!this.db.prepare('SELECT 1 FROM agent_turns WHERE id=?').get(id)) throw new Error('Stale turn');
    for (const item of items) {
      const stored = this.list(chat, item.id)[0];
      if (!stored || stored.target !== bot || stored.mode !== mode || stored.status !== 'pending' ||
          stored.version !== item.version || stored.source > snapshot) throw new Error('Invalid handoff claim');
      this.change(stored, 'running', '', undefined, id);
    }
  }

  publishing(turn: string, text: string, externalId?: string) {
    this.db.prepare("INSERT INTO publication_outbox VALUES (?,'sending',?,?)").run(turn,text,externalId ?? null);
  }

  finish(turn: string, outcome: string, reply?: RoomMessage) {
    const claimed = this.db.prepare("UPDATE agent_turns SET state=? WHERE id=? AND state='running'").run(outcome,turn);
    if (!claimed.changes) return;
    const items = this.db.prepare("SELECT * FROM handoffs WHERE turn_id=? AND status='running'").all(turn) as unknown as Handoff[];
    const answers = new Map<number, string>();
    for (const line of prose(reply?.content ?? '')) {
      const m = /^\[(答复|阻塞)\s+H(\d+)\]\s*(.+)$/i.exec(line);
      if (m) answers.set(Number(m[2]),m[1] === '答复' ? '' : m[3].slice(0,160));
    }
    for (const item of items) {
      const implicit = reply && items.length === 1 && !item.explicit && !answers.size;
      const reason = reply ? answers.get(item.id) ?? (implicit ? '' : '未逐项答复')
        : outcome === 'publish_failed' ? '发布状态未知' : outcome;
      this.change(item, reason ? 'blocked' : 'answered', reason, reply?.id, turn);
    }
    this.db.prepare(`UPDATE publication_outbox SET state=?,payload=CASE WHEN ? THEN NULL ELSE payload END,
      external_id=COALESCE(?,external_id) WHERE turn_id=?`)
      .run(reply ? 'sent' : 'unknown', +!!reply, reply?.feishuMessageId ?? null,turn);
  }

  unknown(chat: string) {
    return this.db.prepare(`SELECT bot_id,external_id FROM publication_outbox o JOIN agent_turns t ON o.turn_id=t.id
      WHERE ${scope} AND o.state='unknown' ORDER BY started_at DESC LIMIT 5`).all(chat);
  }
}
