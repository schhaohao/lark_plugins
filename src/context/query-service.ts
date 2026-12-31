import type { DatabaseSync } from 'node:sqlite';
import { estimate } from './token-budget.js';

const fields = {
  messageId: { type: 'integer', minimum: 1 }, handoffId: { type: 'integer', minimum: 1 },
  offset: { type: 'integer', minimum: 0 }, query: { type: 'string', maxLength: 100 },
  sender: { type: 'string' }, cursor: { type: 'integer', minimum: 1 },
  limit: { type: 'integer', minimum: 1, maximum: 5 }, depth: { type: 'integer', minimum: 1, maximum: 3 },
  kind: { type: 'string' }, page: { type: 'integer', minimum: 1 }, sourceId: { type: 'integer', minimum: 1 },
};
function tool(name: string, description: string, keys: (keyof typeof fields)[], required: string[] = []) {
  return { name, description, inputSchema: {
    type: 'object', properties: Object.fromEntries(keys.map(k => [k, fields[k]])), required, additionalProperties: false,
  } };
}
export const historyTools = [
  tool('get_message', '读取本任务消息原文片段', ['messageId','offset'], ['messageId']),
  tool('get_thread', '读取消息的父链和直接回复', ['messageId','depth'], ['messageId']),
  tool('search_messages', '在当前任务按关键词查找消息，cursor 为上一页最后的 id', ['query','sender','limit','cursor'], ['query']),
  tool('get_board', '查询共享记录及来源', ['page','kind']),
  tool('get_handoff', '查询本人参与的交接', ['handoffId'], ['handoffId']),
  tool('get_artifacts', '查询成果及 Git 观察', ['sourceId','page']),
];

export interface QueryScope {
  chat: string; bot: string; task: number; epoch: number; through: number; revision: number;
  turn: string; trace: string[];
}

export class QueryService {
  private calls = 0;
  private remaining = 2000;
  private readonly cache = new Map<string,string>();
  constructor(private db: DatabaseSync, private scope: QueryScope) {}

  call(name: string, args: Record<string, unknown>): string {
    const { chat, bot, task, epoch, through, revision, turn, trace } = this.scope;
    const current = this.db.prepare(`SELECT 1 FROM room_state r JOIN agent_turns t ON t.chat_id=r.chat_id
      WHERE r.chat_id=? AND r.first_request_id=? AND r.context_floor<? AND r.epoch_id=? AND r.paused=0
      AND t.id=? AND t.bot_id=? AND t.epoch=r.epoch_id AND t.mode=r.mode AND t.task_id=r.first_request_id
      AND t.state='running' AND t.snapshot=? AND t.revision=?`).get(chat,task,task,epoch,turn,bot,through,revision);
    if (!current) return '查询已失效';
    const schema = historyTools.find(x => x.name === name)?.inputSchema;
    if (!schema || !args || typeof args !== 'object' || Array.isArray(args) ||
        schema.required.some(k => !Object.hasOwn(args,k))) return '参数错误';
    for (const [k,v] of Object.entries(args)) {
      if (!Object.hasOwn(schema.properties,k)) return '参数错误';
      if (schema.properties[k].type === 'integer') {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < (k === 'offset' ? 0 : 1)) return '参数错误';
      } else if (typeof v !== 'string' || !v.trim() || v.length > 100) return '参数错误';
    }
    const key = JSON.stringify([name,Object.entries(args).sort(([a],[b])=>a.localeCompare(b))]);
    const cached = this.cache.get(key);
    if (cached) return cached;
    if (++this.calls > 3 || this.remaining < 64) return '查询预算已用完';
    const rows = this.read(name, args);
    let result = JSON.stringify(rows);
    while (rows.length > 1 && estimate(result) > this.remaining) {
      rows.pop();
      result = JSON.stringify(rows);
    }
    if (estimate(result) > this.remaining) return '查询结果超出剩余预算';
    const cost = estimate(result);
    this.remaining -= cost;
    trace.push(`${name} [${rows.map(x=>x.id).join(',')}] ~${cost}`);
    this.cache.set(key,result);
    return result;
  }

  private read(name: string, a: Record<string, unknown>): Record<string,unknown>[] {
    const { chat, bot, task, through, revision } = this.scope;
    const range = 'chat_id=? AND id BETWEEN ? AND ?';
    const base = [chat,task,through];
    const id = Number(a.messageId);
    if (name === 'get_message') {
      const offset = Number(a.offset ?? 0);
      if (offset > 10000000) return [];
      return this.db.prepare(`SELECT id,sender_role,substr(content,?,800) AS text,
        CASE WHEN length(content)>? THEN ? END AS nextOffset FROM room_messages WHERE ${range} AND id=?`)
        .all(offset+1,offset+800,offset+800,...base,id);
    }
    if (name === 'search_messages') {
      const cursor = Math.min(Number(a.cursor ?? through+1),through+1);
      const q = String(a.query);
      return this.db.prepare(`SELECT id,sender_role,substr(content,max(1,instr(lower(content),lower(?))-50),150) AS excerpt
        FROM room_messages WHERE ${range} AND id<? AND (? IS NULL OR sender_role=?)
        AND instr(lower(content),lower(?))>0 ORDER BY id DESC LIMIT ?`)
        .all(q,...base,cursor,a.sender as string ?? null,a.sender as string ?? null,q,Math.min(5,Number(a.limit ?? 5)));
    }
    if (name === 'get_thread') {
      return this.db.prepare(`WITH RECURSIVE chain(mid,depth) AS (
        SELECT id,0 FROM room_messages WHERE ${range} AND id=?
        UNION ALL SELECT parent,depth+1 FROM message_links JOIN chain ON child=mid
        WHERE depth<? AND parent BETWEEN ? AND ?)
        SELECT id,sender_role,substr(content,1,140) AS text FROM room_messages WHERE ${range}
        AND (id IN (SELECT mid FROM chain) OR id IN (SELECT child FROM message_links
        WHERE parent=? AND EXISTS(SELECT 1 FROM chain))) ORDER BY id LIMIT 6`)
        .all(...base,id,Math.min(3,Number(a.depth ?? 2)),task,through,...base,id);
    }
    if (name === 'get_handoff') {
      return this.db.prepare(`SELECT id,sender,target,source,status,substr(instruction,1,320) AS instruction,result
        FROM handoffs WHERE task_id=? AND id=? AND (sender=? OR target=?) AND source<=? AND (result IS NULL OR result<=?)`)
        .all(task,Number(a.handoffId),bot,bot,through,through);
    }
    const filter = name === 'get_artifacts' ? "kind IN ('artifact','git') AND (? IS NULL OR source=?)" : '(? IS NULL OR kind=?)';
    const value = (a.kind ?? a.sourceId ?? null) as string | number | null;
    return this.db.prepare(`SELECT id,author,kind,source,body FROM board_events b
      WHERE task_id=? AND id<=? AND kind<>'closed' AND ${filter}
      AND NOT EXISTS(SELECT 1 FROM board_events n WHERE n.replaces=b.id AND n.id<=?)
      ORDER BY id DESC LIMIT 3 OFFSET ?`).all(task,revision,value,value,revision,3*(Math.min(100000,Number(a.page ?? 1))-1));
  }
}
