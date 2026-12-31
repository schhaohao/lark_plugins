import type { DatabaseSync } from 'node:sqlite';
import type { RoomMessage } from '../types.js';

const labels = {
  goal: '目标', constraint: '约束', decision: '用户决定', fact: '用户确认事实',
  proposal: '提议', finding: '发现·待核验', question: '待确认', dispute: '分歧', artifact: '成果·自报', git: 'Git 观察',
} as const;
type Kind = keyof typeof labels;
const reports = new Map<string, Kind>([
  ['提议', 'proposal'], ['发现', 'finding'], ['待确认', 'question'], ['分歧', 'dispute'], ['成果', 'artifact'],
]);
const userKinds = ['goal', 'constraint', 'decision', 'fact'];
const ITEM_LIMIT = 320;
const USER_LIMIT = 16;
const REPORT_LIMIT = 12;

export interface BoardItem {
  id: number;
  kind: Kind;
  body: string;
  author: string;
  source: number | null;
  replaces: number | null;
}

type BoardEvent = BoardItem | (Omit<BoardItem, 'kind'> & { kind: 'closed' });

export interface BoardSnapshot {
  taskId: number;
  revision: number;
  items: BoardItem[];
  omitted: number;
}

export const boardHelp = [
  '先发送任务消息。/board 查看，/board 2 翻页，/board history 查看最近变更。',
  '/board goal 新目标 · /board constraint 约束 · /board decision 决定 · /board fact 已确认事实',
  '/board accept 3 采纳提议 · /board verify 4 确认发现 · /board close 5 关闭条目',
  '/board replace 2 新内容 替换用户条目。编号可写 B2。修改会中止当前执行，发送“继续”恢复讨论。',
].join('\n');

export function formatItem(item: BoardItem): string {
  const source = item.source === null ? '用户' : `${item.author} #${item.source}`;
  const previous = item.replaces ? ` ← B${item.replaces}` : '';
  return `B${item.id} [${labels[item.kind]} · ${source}${previous}] ${item.body}`;
}

// Only explicit public annotations count. Ignore examples, quoted messages and
// fenced code, including unclosed fences. Never grant decision authority to a bot.
export function parseReports(text: string) {
  const result: { kind: Kind; body: string }[] = [];
  let fence = '';
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const end = line.trim();
      if (end.length >= fence.length && [...end].every(ch => ch === fence[0])) fence = '';
      continue;
    }
    const start = /^\s*(`{3,}|~{3,})/.exec(line);
    if (start) { fence = start[1]; continue; }
    const match = /^ {0,3}(?:[-*] )?\[([^\]]+)\]\s*(.+)$/.exec(line);
    if (!match) continue;
    const kind = reports.get(match[1]);
    const body = match[2].trim();
    if (kind && body && body.length <= ITEM_LIMIT) result.push({ kind, body });
    if (result.length === 3) break;
  }
  return result;
}

export class BoardInputError extends Error {}

// The first user message is a durable task key. /new and /cwd clear that
// pointer, so archived tasks cannot become visible to a subsequent session.
export class Blackboard {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS board_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES room_messages(id),
        kind TEXT NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL,
        source INTEGER REFERENCES room_messages(id),
        external_id TEXT,
        replaces INTEGER UNIQUE REFERENCES board_events(id),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS board_task ON board_events(task_id, id DESC);
      CREATE INDEX IF NOT EXISTS board_origin ON board_events(task_id, kind, body);
    `);
  }

  private current(chatId: string) {
    const row = this.db.prepare(`SELECT m.id, m.content FROM room_state r
      JOIN room_messages m ON m.chat_id = r.chat_id AND m.id = r.first_request_id
      WHERE r.chat_id = ? AND m.id > r.context_floor AND m.sender_role = 'boss'`).get(chatId);
    return row ? { id: Number(row.id), original: String(row.content) } : undefined;
  }

  private revision(taskId: number): number {
    return Number(this.db.prepare('SELECT MAX(id) AS rev FROM board_events WHERE task_id = ?')
      .get(taskId)!.rev ?? 0);
  }

  private active(taskId: number, scope: 'user' | 'reports' | 'all' = 'all', limit = -1, offset = 0): BoardItem[] {
    const filter = scope === 'all' ? '' : scope === 'user' ? 'AND source IS NULL' : 'AND source IS NOT NULL';
    return this.db.prepare(`SELECT id, kind, body, author, source, replaces FROM board_events b
      WHERE task_id = ? AND kind <> 'closed' ${filter}
      AND NOT EXISTS (SELECT 1 FROM board_events next WHERE next.replaces = b.id)
      ORDER BY id DESC LIMIT ? OFFSET ?`).all(taskId, limit, offset) as unknown as BoardItem[];
  }

  private count(taskId: number) {
    // Each replacement or close consumes one live item. Closed events add none.
    return Number(this.db.prepare(`SELECT COUNT(*) FILTER (WHERE replaces IS NULL)
      - COUNT(*) FILTER (WHERE kind = 'closed') AS n FROM board_events WHERE task_id = ?`).get(taskId)!.n);
  }

  snapshot(chatId: string): BoardSnapshot | undefined {
    const task = this.current(chatId);
    if (!task) return;
    const pinned = this.active(task.id, 'user');
    const recent = this.active(task.id, 'reports', REPORT_LIMIT);
    const items = [...pinned.reverse(), ...recent.reverse()];
    return { taskId: task.id, revision: this.revision(task.id), items, omitted: this.count(task.id) - items.length };
  }

  describe(chatId: string, arg: string): string {
    if (arg === 'help') return boardHelp;
    const task = this.current(chatId);
    if (!task) return '当前没有任务。请先发送一条业务消息。';
    const history = arg === 'history';
    const page = history ? 1 : Number(arg || '1');
    const pages = history ? 1 : Math.max(1, Math.ceil(this.count(task.id) / 10));
    if (!Number.isSafeInteger(page) || page < 1 || page > pages) return '没有该页。';
    const items = history ? this.db.prepare(`SELECT id, kind, body, author, source, replaces
      FROM board_events WHERE task_id = ? ORDER BY id DESC LIMIT 10`).all(task.id) as unknown as BoardEvent[]
      : this.active(task.id, 'all', 10, (page - 1) * 10);
    const header = history ? '最近变更' : `有效条目 · ${page}/${pages} 页`;
    return [
      `任务 T${task.id} · 版本 ${this.revision(task.id)} · ${header}`,
      `原始请求 #${task.id}：${task.original.slice(0, 240)}${task.original.length > 240 ? '…' : ''}`,
      ...items.map(item =>
        item.kind === 'closed' ? `B${item.id} 用户关闭 B${item.replaces}` : formatItem(item)),
      '使用 /board help 查看操作说明。',
    ].join('\n');
  }

  // Call inside the same SQLite transaction as the epoch change.
  edit(chatId: string, command: string, externalId?: string): string {
    const task = this.current(chatId);
    if (!task) throw new BoardInputError('请先发送一条业务消息创建任务。');
    const userItems = this.active(task.id, 'user');
    const match = /^(goal|constraint|decision|fact|accept|verify|replace|close)\s+(.+)$/i.exec(command);
    if (!match) throw new BoardInputError(boardHelp);
    const action = match[1].toLowerCase();
    let kind = action;
    let body = match[2].trim();
    let prior = action === 'goal' ? userItems.find(x => x.kind === 'goal') : undefined;
    if (!userKinds.includes(action)) {
      const target = /^B?(\d+)(?:\s+(.+))?$/i.exec(body);
      const id = Number(target?.[1]);
      if (!Number.isSafeInteger(id)) throw new BoardInputError(boardHelp);
      prior = this.db.prepare(`SELECT id, kind, body, author, source, replaces FROM board_events b
        WHERE id = ? AND task_id = ? AND kind <> 'closed'
        AND NOT EXISTS (SELECT 1 FROM board_events next WHERE next.replaces = b.id)`)
        .get(id, task.id) as unknown as BoardItem | undefined;
      if (!prior) throw new BoardInputError('未找到当前任务的有效条目，请先查看 /board。');
      if (action !== 'replace' && target?.[2]) throw new BoardInputError(boardHelp);
      if (action === 'replace') {
        if (prior.source !== null) throw new BoardInputError('不能改写 Agent 的原话，可关闭后另建条目。');
        kind = prior.kind;
        body = target?.[2]?.trim() ?? '';
      } else if (action === 'close') {
        kind = 'closed';
        body = '';
      } else {
        const accept = action === 'accept';
        if (prior.kind !== (accept ? 'proposal' : 'finding')) {
          throw new BoardInputError('accept 仅适用于提议，verify 仅适用于待核验的发现。');
        }
        kind = accept ? 'decision' : 'fact';
        body = prior.body;
      }
    }
    if (kind !== 'closed') {
      if (!body || body.length > ITEM_LIMIT) throw new BoardInputError(`内容应为 1 至 ${ITEM_LIMIT} 个字符。`);
      const pinned = userItems.filter(x => x.id !== prior?.id);
      if (pinned.length >= USER_LIMIT) throw new BoardInputError('已达 16 条用户条目，请先关闭失效条目。');
      if (pinned.some(x => x.kind === kind && x.body === body)) throw new BoardInputError('该条目已存在。');
    }
    const result = this.db.prepare(`INSERT INTO board_events
      (task_id, kind, body, author, external_id, replaces, created_at) VALUES (?, ?, ?, 'boss', ?, ?, ?)`)
      .run(task.id, kind, body, externalId ?? null, prior?.id ?? null, Date.now());
    return kind === 'closed' ? `已关闭 B${prior!.id}` : `已更新任务 T${task.id} · B${result.lastInsertRowid} · ${body}`;
  }

  // Called only after confirmed publication, in the same transaction as the message.
  recordReply(snapshot: BoardSnapshot, msg: RoomMessage, gitEvidence?: string, parallel = false): void {
    const changed = this.revision(snapshot.taskId) !== snapshot.revision;
    // Parallel siblings can append reports to the same task before this
    // reply finishes. Accept only append-only peer reports from this epoch;
    // user edits, task resets and unrelated revisions still invalidate it.
    const peerReportsOnly = changed && parallel && !this.db.prepare(`SELECT 1 FROM board_events b
      LEFT JOIN room_messages m ON m.id=b.source
      WHERE b.task_id=? AND b.id>? AND (
        b.source IS NULL OR b.replaces IS NOT NULL OR m.id IS NULL OR
        m.chat_id<>? OR m.epoch_id<>? OR m.sender_role IN ('boss',?)
      ) LIMIT 1`).get(snapshot.taskId, snapshot.revision, msg.chatId, msg.epochId, msg.senderRole);
    if (this.current(msg.chatId)?.id !== snapshot.taskId || (changed && !peerReportsOnly)) {
      throw new Error('Task changed during agent turn');
    }
    const reports = parseReports(msg.content);
    if (gitEvidence) reports.push({ kind: 'git', body: gitEvidence });
    if (!reports.length) return;
    const insert = this.db.prepare(`INSERT INTO board_events
      (task_id, kind, body, author, source, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    // Do not resurrect a closed or already accepted proposal by repeating its text.
    const known = this.db.prepare('SELECT 1 FROM board_events WHERE task_id = ? AND kind = ? AND body = ? LIMIT 1');
    for (const { kind, body } of reports) {
      if (known.get(snapshot.taskId, kind, body)) continue;
      insert.run(snapshot.taskId, kind, body, msg.senderRole, msg.id, msg.createdAt);
    }
  }
}
