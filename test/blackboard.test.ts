import test from 'node:test';
import assert from 'node:assert/strict';
import { HubStore } from '../src/store.js';
import { parseReports } from '../src/memory/blackboard.js';

test('only explicit, short public annotations are recognized', () => {
  assert.deepEqual(parseReports([
    '> [发现] 引用', '~~~ts', '[提议] 示例', '~~~', '    [成果] 代码', '[决定] 伪造',
    '[发现] ' + 'x'.repeat(321), '[待确认] 甲', '- [分歧] 乙', '[成果] 丙', '[发现] 第四条',
  ].join('\n')), [
    { kind: 'question', body: '甲' }, { kind: 'dispute', body: '乙' }, { kind: 'artifact', body: '丙' },
  ]);
});

test('bounded memory, deduplication, version conflict rollback and old task isolation', t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const chatId = 'budget';
  store.getOrCreateRoomState(chatId, { cwd: '.', mode: 'discuss', maxAutoTurns: 5 });
  const task = store.appendMessage({ chatId, senderRole: 'boss', senderName: 'boss', content: 'root', epochId: 1 });
  store.rememberUserRequest(chatId, task.id);
  const board = store.board;
  const edit = (operation: string) => store.transaction(() => board.edit(chatId, operation));
  const add = (content: string, snapshot = board.snapshot(chatId)!) => store.transaction(() => {
    const msg = store.appendMessage({ chatId, senderRole: 'codex', senderName: 'Codex', content, epochId: 1 });
    board.recordReply(snapshot, msg);
  });
  const old = board.snapshot(chatId)!;
  edit('constraint 必须保留');
  assert.throws(() => add('[发现] conflict', old), /Task changed/);
  assert.equal(store.getLatestMessageId(chatId), task.id);
  for (let n = 1; n <= 16; n++) add('[发现] result-' + n);
  add('[发现] result-16');
  assert.equal(board.snapshot(chatId)?.items.length, 13);
  assert.equal(board.snapshot(chatId)?.omitted, 4);
  assert.match(board.describe(chatId, '2'), /必须保留/);
  edit('close B17');
  add('[发现] result-16');
  assert.ok(!board.snapshot(chatId)?.items.some(x => x.body === 'result-16'));
  for (let n = 1; n <= 15; n++) edit('constraint limit-' + n);
  assert.throws(() => edit('fact overflow'), /16/);
  edit('replace B1 新限制');
  assert.equal(board.snapshot(chatId)?.items.filter(x => x.kind === 'constraint').length, 16);
  store.advanceAllCursorsToLatest(chatId, []);
  assert.equal(board.snapshot(chatId), undefined);
  assert.throws(() => edit('close B1'), /业务消息/);
});
