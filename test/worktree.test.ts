import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MockAdapter, type MockResponder } from '../src/adapters/mock.js';
import { runDoctor } from '../src/doctor.js';
import { FloorController } from '../src/floor-controller.js';
import { HubStore } from '../src/store.js';
import type {
  AgentAdapter,
  Attachment,
  BotConfig,
  BotId,
  HubConfig,
  MessageTransport,
  TurnStreamHandle,
} from '../src/types.js';
import { WorktreeManager } from '../src/worktree.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-wt-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp repo\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

class SilentTransport implements MessageTransport {
  public readonly notices: string[] = [];
  async startTurnStream(): Promise<TurnStreamHandle> {
    return {
      update: async () => {},
      finish: async () => 'm1',
      cancel: async () => {},
    };
  }
  async sendNotice(_c: string, _b: BotId, text: string): Promise<string> {
    this.notices.push(text);
    return 'n1';
  }
}

function makeConfig(cwd: string): HubConfig {
  const mkBot = (id: BotId, displayName: string): BotConfig => ({
    id,
    driver: 'mock',
    enabled: true,
    displayName,
    aliases: [],
    appId: '',
    appSecret: '',
    openId: '',
    cardTemplate: 'blue',
    telegramBotToken: '',
    telegramUsername: '',
    command: id,
    extraArgs: [],
    promptMode: 'stdin',
    env: {},
    enableReadTools: false,
    maxToolSteps: 4,
    timeoutMs: 10_000,
    persona: displayName,
  });

  return {
    workspace: { defaultCwd: cwd, defaultMode: 'discuss' },
    projects: {},
    rooms: {},
    storage: { dbPath: ':memory:' },
    room: {
      maxAutoTurns: 5,
      defaultSpeakers: ['claude', 'codex'],
      bossName: '老板',
      allowedChatIds: [],
      bossOpenIds: ['ou_boss'],
    },
    feishu: {
      enabled: true,
      domain: 'feishu',
      primaryListener: 'claude',
      streamThrottleMs: 100,
      maxCardBytes: 24000,
    },
    telegram: {
      enabled: false,
      primaryListener: 'claude',
      bossUserIds: [],
      allowedChatIds: [],
      streamThrottleMs: 1000,
      maxMessageChars: 3900,
      isolateForumTopics: true,
    },
    bots: {
      claude: mkBot('claude', 'Claude'),
      codex: mkBot('codex', 'Codex'),
    },
  };
}

test('WorktreeManager creates isolated branches per bot, tracks dirty files, and cleans safely', async () => {
  const repoDir = initTempGitRepo();
  const mgr = new WorktreeManager();

  try {
    const wtClaude = await mgr.ensureBotWorktree(repoDir, 'chat-1', 'claude');
    const wtCodex = await mgr.ensureBotWorktree(repoDir, 'chat-1', 'codex');

    assert.equal(wtClaude.created, true);
    assert.equal(wtCodex.created, true);
    assert.notEqual(wtClaude.path, wtCodex.path);
    assert.equal(wtClaude.branch, 'lark/chat-1/claude');
    assert.equal(wtCodex.branch, 'lark/chat-1/codex');

    // Second call reuses existing worktree idempotently
    const wtClaudeAgain = await mgr.ensureBotWorktree(repoDir, 'chat-1', 'claude');
    assert.equal(wtClaudeAgain.created, false);

    // Dirty only Claude's worktree
    fs.writeFileSync(path.join(wtClaude.path, 'claude_only.txt'), 'hello\n');

    const statuses = await mgr.getRoomWorktreeStatuses(repoDir, 'chat-1', ['claude', 'codex']);
    const claudeStatus = statuses.find((s) => s.botId === 'claude');
    const codexStatus = statuses.find((s) => s.botId === 'codex');
    assert.equal(claudeStatus?.dirtyFiles.length, 1);
    assert.equal(codexStatus?.dirtyFiles.length, 0);

    // Clean without --force removes clean codex worktree and preserves dirty claude worktree
    const clean1 = await mgr.cleanRoomWorktrees(repoDir, 'chat-1', ['claude', 'codex']);
    assert.deepEqual(clean1.removed, ['codex']);
    assert.deepEqual(clean1.skippedDirty, ['claude']);

    // Clean with --force removes dirty worktree too
    const clean2 = await mgr.cleanRoomWorktrees(repoDir, 'chat-1', ['claude', 'codex'], { force: true });
    assert.deepEqual(clean2.removed, ['claude']);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('FloorController routes bots to isolated worktrees in work mode and passes attachments through', async () => {
  const repoDir = initTempGitRepo();
  const seenRuns: Array<{ botId: BotId; cwd: string; attachments: Attachment[]; prompt: string }> = [];

  const responder: MockResponder = (botId, params) => {
    seenRuns.push({
      botId,
      cwd: params.cwd,
      attachments: params.attachments ?? [],
      prompt: params.prompt,
    });
    return `${botId} done`;
  };

  try {
    const config = makeConfig(repoDir);
    const store = new HubStore(':memory:');
    const transport = new SilentTransport();
    const adapters: Record<BotId, AgentAdapter> = {
      claude: new MockAdapter('claude', responder, 5),
      codex: new MockAdapter('codex', responder, 5),
    };
    const controller = new FloorController(config, store, adapters, transport);

    await controller.handleBossMessage({ chatId: 'wt-room', text: '/worktree on' });
    await controller.handleBossMessage({ chatId: 'wt-room', text: '/mode work' });

    const imgPath = path.join(repoDir, 'error.png');
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await controller.handleBossMessage({
      chatId: 'wt-room',
      text: '按这张报错图修一下',
      attachments: [{ kind: 'image', localPath: imgPath, fileName: 'error.png', mimeType: 'image/png' }],
    });
    await controller.waitForIdle('wt-room');

    assert.equal(seenRuns.length, 2);
    assert.match(seenRuns[0].cwd, /\.lark-worktrees\/wt-room\/claude$/);
    assert.match(seenRuns[1].cwd, /\.lark-worktrees\/wt-room\/codex$/);
    assert.equal(seenRuns[0].attachments.length, 1);
    assert.equal(seenRuns[0].attachments[0].localPath, imgPath);
    assert.match(seenRuns[0].prompt, /\[附件\/image\] error\.png/);
    assert.match(seenRuns[0].prompt, /独立 Git Worktree 分支: lark\/wt-room\/claude/);

    store.close();
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runDoctor validates Node runtime, config schema, and local workspace', async () => {
  const results = await runDoctor({ configPath: path.resolve(process.cwd(), 'config.example.yaml') });
  const nodeCheck = results.find((r) => r.name === 'Node.js Runtime');
  const schemaCheck = results.find((r) => r.name === 'Config Schema');
  assert.equal(nodeCheck?.severity, 'ok');
  assert.equal(schemaCheck?.severity, 'ok');
});

test('board captures newly changed tracked paths in work mode without pre-existing edits or contents', async t => {
  const dir = initTempGitRepo();
  const store = new HubStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const name of ['logic.ts', 'config.yaml']) fs.writeFileSync(path.join(dir, name), 'original');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'fixtures'], { cwd: dir });
  fs.appendFileSync(path.join(dir, 'README.md'), 'unrelated user edit');
  let reviewer = '';
  const controller = new FloorController(makeConfig(dir), store, {
    claude: new MockAdapter('claude', () => {
      for (const name of ['logic.ts', 'config.yaml', 'local.txt']) {
        fs.appendFileSync(path.join(dir, name), 'do-not-expose');
      }
      return '请 @Codex 复核';
    }, 0),
    codex: new MockAdapter('codex', (_, p) => { reviewer = p.prompt; return '[PASS]'; }, 0),
  }, new SilentTransport());
  const chatId = 'work';
  await controller.handleBossMessage({ chatId, text: '/mode work' });
  await controller.handleBossMessage({ chatId, text: '@Claude 修改逻辑' });
  await controller.waitForIdle(chatId);
  assert.match(reviewer, /Git 观察.*logic\.ts/);
  assert.doesNotMatch(reviewer, /README\.md|config\.yaml|local\.txt|do-not-expose/);
  assert.equal(store.board.snapshot(chatId)?.items[0].kind, 'git');
});

test('worktrees distinguish truncated, normalized and case-folded identifiers', async t => {
  const repo = initTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const manager = new WorktreeManager();
  const prefix = 'oc_' + 'a'.repeat(31);
  const first = await manager.ensureBotWorktree(repo, prefix + '1', 'claude');
  const second = await manager.ensureBotWorktree(repo, prefix + '2', 'claude');
  assert.notEqual(first.path, second.path);
  assert.notEqual(first.branch, second.branch);
  assert.equal((await manager.ensureBotWorktree(repo, prefix + '1', 'claude')).created, false);
  await manager.cleanRoomWorktrees(repo, prefix + '1', ['claude']);
  assert.ok(fs.existsSync(second.path));
  const branch = (chat: string, bot: string) => manager.getBranchName(chat, bot).toLowerCase();
  assert.notEqual(branch('tg:1', 'abc'), branch('tg_1', 'abc'));
  assert.notEqual(branch('tg:1', 'abc'), branch('tg:1', 'ABC'));
});
