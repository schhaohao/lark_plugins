import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OpenAICompatibleAdapter } from '../src/adapters/openai-compatible.js';
import {
  executeReadonlyTool,
  resolveSafeWorkspacePath,
} from '../src/adapters/workspace-tools.js';
import type { AgentTurnEvent, BotConfig } from '../src/types.js';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeOpenAIBotConfig(overrides?: Partial<BotConfig>): BotConfig {
  return {
    id: 'deepseek',
    driver: 'openai-compatible',
    enabled: true,
    displayName: 'DeepSeek',
    aliases: ['ds'],
    appId: '',
    appSecret: '',
    openId: '',
    cardTemplate: 'indigo',
    telegramBotToken: '',
    telegramUsername: '',
    timeoutMs: 30_000,
    persona: 'DeepSeek advisor',
    extraArgs: [],
    promptMode: 'stdin',
    env: {},
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'test-key',
    model: 'deepseek-chat',
    enableReadTools: true,
    maxToolSteps: 4,
    ...overrides,
  };
}

test('workspace-tools blocks directory traversal outside project root', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-hub-ws-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'hello.ts'), 'export const answer = 42;\n');

    assert.throws(() => resolveSafeWorkspacePath(tmpDir, '../../etc/passwd'), /escapes project root/);
    const readRes = executeReadonlyTool(tmpDir, 'read_file', JSON.stringify({ path: 'hello.ts' }));
    assert.match(readRes, /export const answer = 42/);

    const grepRes = executeReadonlyTool(tmpDir, 'grep_search', JSON.stringify({ query: 'answer' }));
    assert.match(grepRes, /hello\.ts:1:/);

    const listRes = executeReadonlyTool(tmpDir, 'list_files', '{}');
    assert.match(listRes, /hello\.ts/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OpenAICompatibleAdapter streams SSE, handles reasoning_content, and executes sandboxed read_file tool', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-hub-oai-'));
  fs.writeFileSync(path.join(tmpDir, 'version.txt'), 'v9.8.7\n');

  let callCount = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    callCount += 1;
    const reqBody = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };

    if (callCount === 1) {
      // First call emits reasoning_content + a streaming tool_call for read_file
      return makeSseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先看下版本号文件' } }] })}\n\n`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    function: { name: 'read_file', arguments: '{"path":"ver' },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'sion.txt"}' } }],
              },
            },
          ],
        })}\n\n`,
        'data: [DONE]\n\n',
      ]);
    }

    // Second call receives tool output containing v9.8.7 and streams final response
    const toolMsg = reqBody.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg && toolMsg.content.includes('v9.8.7'));

    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: '查到了，当前版本是 ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'v9.8.7。' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  };

  try {
    const adapter = new OpenAICompatibleAdapter(makeOpenAIBotConfig(), fakeFetch);
    const events: AgentTurnEvent[] = [];
    for await (const ev of adapter.runTurn({
      prompt: '查一下 version.txt 的版本',
      systemPrompt: '你是 DeepSeek',
      cwd: tmpDir,
      mode: 'discuss',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    assert.equal(callCount, 2);
    assert.ok(events.some((e) => e.type === 'thinking' && e.text === '先看下版本号文件'));
    assert.ok(events.some((e) => e.type === 'tool_start' && e.toolName === 'read_file'));
    assert.ok(events.some((e) => e.type === 'final' && e.text === '查到了，当前版本是 v9.8.7。'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OpenAICompatibleAdapter retries without tools when provider returns HTTP 400 on tools', async () => {
  let calls = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (calls === 1) {
      assert.ok(body.tools);
      return new Response('tools not supported by this model', { status: 400 });
    }
    assert.equal(body.tools, undefined);
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: '纯对话兜底成功' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  };

  const adapter = new OpenAICompatibleAdapter(makeOpenAIBotConfig(), fakeFetch);
  const events: AgentTurnEvent[] = [];
  for await (const ev of adapter.runTurn({
    prompt: 'hello',
    cwd: process.cwd(),
    mode: 'discuss',
    signal: new AbortController().signal,
  })) {
    events.push(ev);
  }

  assert.equal(calls, 2);
  assert.ok(events.some((e) => e.type === 'final' && e.text === '纯对话兜底成功'));
});

test('incomplete SSE must not enter recoverable private history or generate board annotations', async () => {
  const requests: string[] = [];
  const adapter = new OpenAICompatibleAdapter(makeOpenAIBotConfig(), async (_, init) => {
    requests.push(String(init?.body));
    const chunk = (text: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n';
    return requests.length === 2
      ? makeSseResponse([chunk('[发现] interrupted')])
      : makeSseResponse([chunk('ok'), 'data: [DONE]']);
  });
  const run = async (prompt: string) => {
    for await (const ev of adapter.runTurn({
      sessionId: 's', prompt, cwd: process.cwd(), mode: 'discuss', signal: new AbortController().signal,
    })) {
      if (ev.type === 'final') assert.equal(ev.text, 'ok');
    }
  };
  assert.equal(adapter.hasSession('s'), false);
  await run('first input');
  assert.equal(adapter.hasSession('s'), true);
  await assert.rejects(run('bad input'), /completion marker/);
  await run('retry');
  assert.match(requests[2], /first input/);
  assert.doesNotMatch(requests[2], /bad input|interrupted/);
});

test('history trimming keeps whole turns and never orphans tool results', async () => {
  let calls = 0;
  const adapter = new OpenAICompatibleAdapter(makeOpenAIBotConfig(), async (_, opts) => {
    const { messages } = JSON.parse(String(opts?.body));
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[1].role, 'user');
    assert.ok(messages.length <= 41);
    const ids = new Set<string>();
    for (const message of messages) {
      for (const call of message.tool_calls ?? []) ids.add(call.id);
      if (message.role === 'tool') assert.ok(ids.delete(message.tool_call_id));
    }
    const message = ++calls % 2 ? {
      tool_calls: [{ id: 'call-' + calls, type: 'function', function: { name: 'get_board', arguments: '{}' } }],
    } : { content: 'ok' };
    return Response.json({ choices: [{ message }] });
  });
  for (let i = 0; i < 15; i++) {
    const events = await Array.fromAsync(adapter.runTurn({
      sessionId: 'session', systemPrompt: 'system', prompt: 'test', mode: 'discuss',
      cwd: process.cwd(), signal: new AbortController().signal, history: { call: () => '[]' } as never,
    }));
    assert.deepEqual(events.at(-1), { type: 'final', text: 'ok' });
  }
  assert.equal(calls, 30);
});
