import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CodexAppServerAdapter,
  CodexAppServerClient,
  translateCodexAppServerNotification,
} from '../src/adapters/codex-app-server.js';
import type { AgentTurnEvent, BotConfig } from '../src/types.js';

test('a missing Codex binary rejects initialization and allows another attempt', { timeout: 3000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-no-codex-'));
  const client = new CodexAppServerClient(path.join(dir, 'missing'));
  t.after(() => {
    client.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 2; i++) await assert.rejects(client.ensureReady(), /ENOENT/);
});

test('Codex commentary and partial answers do not contaminate PASS or a lookup', () => {
  for (const answer of ['[PASS]', '[查询] {}']) {
    const state = { accumulated: '' };
    const emit = (method: string, params: Record<string, unknown>) =>
      translateCodexAppServerNotification(method, params, state).events;
    const events: AgentTurnEvent[] = [];
    for (const [phase, text] of [['commentary', '@Claude'], ['partial_answer', 'draft'], ['final_answer', answer]]) {
      const item = { type: 'agentMessage', id: phase, phase };
      events.push(...emit('item/started', { item }));
      events.push(...emit('item/agentMessage/delta', { itemId: phase, delta: text }));
      events.push(...emit('item/completed', { item: { ...item, text } }));
    }
    events.push(...emit('turn/completed', { turn: { id: 't', status: 'completed' } }));
    assert.deepEqual(events, [{ type: 'delta', text: answer }, { type: 'final', text: answer }]);
  }
});

test('Codex filters late turns before and after the start response on a reused thread', () => {
  const client = new CodexAppServerClient('unused');
  const events: AgentTurnEvent[] = [];
  let completed = 0;
  const sink = {
    threadId: 'shared', mode: 'discuss' as const, accumulated: '',
    onEvent: (event: AgentTurnEvent) => events.push(event), onDone: () => { completed++; },
  };
  client.registerTurnSink(sink);
  const emit = (method: string, params: Record<string, unknown>) =>
    client['handleMessageLine'](JSON.stringify({ method, params: { threadId: 'shared', ...params } }));
  const done = (id: string) => emit('turn/completed', { turn: { id, status: 'completed' } });
  emit('item/agentMessage/delta', { turnId: 'old', delta: 'stale' });
  done('old');
  emit('item/agentMessage/delta', { turnId: 'new', delta: 'early' });
  assert.deepEqual(events, []);
  client.bindTurn(sink, 'new');
  emit('item/agentMessage/delta', { turnId: 'old', delta: 'late' });
  emit('error', { turnId: 'old', message: 'stale failure' });
  done('old');
  assert.equal(completed, 0);
  emit('item/agentMessage/delta', { turnId: 'new', delta: ' answer' });
  done('new');
  assert.equal(completed, 1);
  assert.deepEqual(events, [
    { type: 'delta', text: 'early' }, { type: 'delta', text: ' answer' }, { type: 'final', text: 'early answer' },
  ]);
});

test('Codex approval replies follow the active thread and turn', () => {
  const client = new CodexAppServerClient('unused');
  const decisions: string[] = [];
  client['writeJson'] = data => decisions.push((data.result as { decision: string }).decision);
  for (const mode of ['discuss', 'work'] as const) {
    client.registerTurnSink({
      threadId: mode, turnId: 'now', mode, accumulated: '', onEvent() {}, onDone() {},
    });
  }
  for (const [threadId, turnId] of [['discuss', 'now'], ['work', 'old'], ['work', 'now']]) {
    client['handleMessageLine'](JSON.stringify({
      method: 'item/fileChange/requestApproval', id: 1, params: { threadId, turnId },
    }));
  }
  assert.deepEqual(decisions, ['decline', 'decline', 'accept']);
});

test('cancel while awaiting turn/start releases the room and interrupts a late start', { timeout: 3000 }, async t => {
  const adapter = new CodexAppServerAdapter({ id: 'codex' } as BotConfig);
  const client = adapter['client'];
  t.after(() => client.dispose());
  const pending = Promise.withResolvers<{ turn: { id: string } }>();
  const requested = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<unknown>();
  client.ensureReady = async () => {};
  client.markThreadLoaded('shared');
  client.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === 'turn/start') {
      requested.resolve();
      return await pending.promise as T;
    }
    if (method === 'turn/interrupt') interrupted.resolve(params);
    return {} as T;
  };
  const abort = new AbortController();
  const result = Array.fromAsync(adapter.runTurn({
    sessionId: 'shared', signal: abort.signal, mode: 'discuss', cwd: process.cwd(), prompt: 'test',
  }));
  await requested.promise;
  abort.abort();
  assert.deepEqual(await result, []);
  pending.resolve({ turn: { id: 'late' } });
  assert.deepEqual(await interrupted.promise, { threadId: 'shared', turnId: 'late' });
});
