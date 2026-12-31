import assert from 'node:assert/strict';
import test from 'node:test';
import { CustomCliAdapter } from '../src/adapters/custom-cli.js';
import {
  createAdapterForBot,
  listRegisteredDrivers,
  registerDriver,
} from '../src/adapters/index.js';
import { MockAdapter } from '../src/adapters/mock.js';
import type { AgentTurnEvent, BotConfig } from '../src/types.js';

function makeCustomBot(overrides?: Partial<BotConfig>): BotConfig {
  return {
    id: 'harness',
    driver: 'custom-cli',
    enabled: true,
    displayName: 'Harness',
    aliases: [],
    appId: '',
    appSecret: '',
    openId: '',
    cardTemplate: 'orange',
    telegramBotToken: '',
    telegramUsername: '',
    timeoutMs: 10_000,
    persona: 'Harness agent',
    command: process.execPath,
    extraArgs: [],
    promptMode: 'stdin',
    env: {},
    enableReadTools: false,
    maxToolSteps: 1,
    ...overrides,
  };
}

test('CustomCliAdapter executes external CLI with placeholder expansion and JSONL output', async () => {
  const script = `
    let input = '';
    process.stdin.on('data', c => input += c);
    process.stdin.on('end', () => {
      console.log(JSON.stringify({ session_id: 'harness-s1' }));
      console.log(JSON.stringify({ delta: 'cwd=' + process.argv[1] + ' mode=' + process.argv[2] + ' ' }));
      console.log(JSON.stringify({ result: 'cwd=' + process.argv[1] + ' mode=' + process.argv[2] + ' prompt=' + input.trim() }));
    });
  `;

  const adapter = new CustomCliAdapter(
    makeCustomBot({
      extraArgs: ['-e', script, '{{cwd}}', '{{mode}}'],
    }),
  );

  const events: AgentTurnEvent[] = [];
  for await (const ev of adapter.runTurn({
    prompt: 'check pipeline',
    cwd: '/tmp',
    mode: 'discuss',
    signal: new AbortController().signal,
  })) {
    events.push(ev);
  }

  assert.ok(events.some((e) => e.type === 'session' && e.sessionId === 'harness-s1'));
  const final = events.find((e) => e.type === 'final');
  assert.ok(final?.text?.includes('cwd=/tmp mode=discuss prompt=check pipeline'));
});

test('AdapterRegistry supports registering custom plugin drivers at runtime', () => {
  registerDriver('my-plugin-driver', (cfg) => new MockAdapter(cfg.id, () => 'from plugin'));
  assert.ok(listRegisteredDrivers().includes('my-plugin-driver'));

  const adapter = createAdapterForBot(makeCustomBot({ id: 'custom1', driver: 'my-plugin-driver' }));
  assert.equal(adapter.id, 'custom1');
});

test('CLI failure without stderr cannot promote a partial delta to a final answer', async () => {
  const adapter = new CustomCliAdapter(makeCustomBot({
    extraArgs: ['-e', "console.log(JSON.stringify({delta:'partial'})); process.exitCode=7"],
  }));
  const events: AgentTurnEvent[] = [];
  for await (const ev of adapter.runTurn({
    prompt: '', cwd: process.cwd(), mode: 'discuss', signal: new AbortController().signal,
  })) events.push(ev);
  assert.ok(events.some(ev => ev.type === 'error' && ev.text?.includes('7')));
  assert.ok(!events.some(ev => ev.type === 'final'));
});


test('CLI failure includes exit status even if stderr contains warnings', async () => {
  const adapter = new CustomCliAdapter(makeCustomBot({
    extraArgs: ['-e', "console.error('startup warning'); process.exitCode=17"],
  }));
  const events: AgentTurnEvent[] = [];
  for await (const ev of adapter.runTurn({
    prompt: '', cwd: process.cwd(), mode: 'discuss', signal: new AbortController().signal,
  })) events.push(ev);
  const error = events.find(ev => ev.type === 'error');
  assert.match(error?.text ?? '', /CLI exited: 17/);
  assert.match(error?.text ?? '', /startup warning/);
  assert.ok(!events.some(ev => ev.type === 'final'));
});
