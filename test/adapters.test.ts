import assert from 'node:assert/strict';
import test from 'node:test';
import { mapAgyEffort, parseAgyJsonEvent, type AgyParseState } from '../src/adapters/agy.js';
import { mapClaudeEffort, parseClaudeJsonEvent, type ClaudeParseState } from '../src/adapters/claude.js';
import { mapCodexEffort, parseCodexJsonEvent, type CodexParseState } from '../src/adapters/codex.js';
import { mapOpenAIEffort } from '../src/adapters/openai-compatible.js';

test('parseClaudeJsonEvent extracts session, deltas, tool_use, and final result without duplication', () => {
  const state: ClaudeParseState = { streamedText: '' };

  const init = parseClaudeJsonEvent({ type: 'system', subtype: 'init', session_id: 'sess-123' }, state);
  assert.deepEqual(init, [{ type: 'session', sessionId: 'sess-123' }]);

  const delta = parseClaudeJsonEvent(
    { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Hello ' } } },
    state,
  );
  assert.deepEqual(delta, [{ type: 'delta', text: 'Hello ' }]);

  const assistant = parseClaudeJsonEvent(
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Read' },
          { type: 'text', text: 'Hello world' },
        ],
      },
    },
    state,
  );
  assert.deepEqual(assistant, [
    { type: 'tool_start', toolName: 'Read' },
    { type: 'delta', text: 'world' },
  ]);

  const result = parseClaudeJsonEvent(
    { type: 'result', is_error: false, result: 'Hello world', session_id: 'sess-123' },
    state,
  );
  assert.deepEqual(result, [{ type: 'final', text: 'Hello world' }]);
});

test('parseCodexJsonEvent handles thread.started, tool calls, agent_message, and turn.completed', () => {
  const state: CodexParseState = { lastMessageText: '', emittedFinal: false };

  const started = parseCodexJsonEvent({ type: 'thread.started', thread_id: 'th-999' }, state);
  assert.deepEqual(started, [{ type: 'session', sessionId: 'th-999' }]);

  const tool = parseCodexJsonEvent(
    { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'git status' } },
    state,
  );
  assert.deepEqual(tool, [{ type: 'tool_start', toolName: 'git status' }]);

  const msg = parseCodexJsonEvent(
    { type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: '发现一个竞态坑' } },
    state,
  );
  assert.deepEqual(msg, [{ type: 'delta', text: '发现一个竞态坑' }]);

  const done = parseCodexJsonEvent({ type: 'turn.completed' }, state);
  assert.deepEqual(done, [{ type: 'final', text: '发现一个竞态坑' }]);
});

test('parseAgyJsonEvent handles real agy 1.6+ nested init, step_update, and result payloads', () => {
  const state: AgyParseState = { streamedText: '', emittedFinal: false };

  const init = parseAgyJsonEvent(
    { event: 'init', conversation_id: 'conv-abc', init: { cwd: '/repo' } },
    state,
  );
  assert.deepEqual(init, [{ type: 'session', sessionId: 'conv-abc' }]);

  const userInput = parseAgyJsonEvent(
    {
      event: 'step_update',
      step_update: { conversation_id: 'conv-abc', step_index: 0, state: 'DONE', step_type: 'user_input' },
    },
    state,
  );
  assert.deepEqual(userInput, []);

  const stepTool = parseAgyJsonEvent(
    {
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-abc',
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'tool_call',
        tool_name: 'grep_search',
      },
    },
    state,
  );
  assert.deepEqual(stepTool, [{ type: 'tool_start', toolName: 'grep_search' }]);

  const stepText = parseAgyJsonEvent(
    {
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-abc',
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: '查证完毕，',
      },
    },
    state,
  );
  assert.deepEqual(stepText, [{ type: 'delta', text: '查证完毕，' }]);

  const final = parseAgyJsonEvent(
    {
      event: 'result',
      result: {
        conversation_id: 'conv-abc',
        status: 'SUCCESS',
        response: '查证完毕，建议采纳方案 B。\n',
      },
    },
    state,
  );
  assert.deepEqual(final, [{ type: 'final', text: '查证完毕，建议采纳方案 B。' }]);
});

test('effort mappers normalize unified ReasoningEffort safely per backend', () => {
  assert.equal(mapClaudeEffort('none'), 'low');
  assert.equal(mapClaudeEffort('max'), 'max');
  assert.equal(mapCodexEffort('none'), 'minimal');
  assert.equal(mapCodexEffort('max'), 'xhigh');
  assert.equal(mapAgyEffort('minimal'), 'low');
  assert.equal(mapAgyEffort('none'), 'none');
  assert.equal(mapOpenAIEffort('none'), undefined);
  assert.equal(mapOpenAIEffort('xhigh'), 'high');
});
