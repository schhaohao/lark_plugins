import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BotId } from './types.js';

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  botId: BotId;
  branch: string;
  path: string;
  created: boolean;
}

export interface WorktreeStatusSummary {
  botId: BotId;
  branch: string;
  path: string;
  exists: boolean;
  dirtyFiles: string[];
  aheadCount: number;
}

function sanitizeSegment(raw: string): string {
  // Preserve existing simple names. Reserve a dot separator for hashed
  // names so a literal identifier cannot alias a generated one.
  if (/^[a-z0-9_-]{1,32}$/.test(raw)) return raw;
  const prefix = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'room';
  const suffix = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return `${prefix}.${suffix}`;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const out = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
    return out === 'true';
  } catch {
    return false;
  }
}

export async function getGitRepoRoot(dir: string): Promise<string> {
  return runGit(dir, ['rev-parse', '--show-toplevel']);
}

export class WorktreeManager {
  constructor(private readonly worktreeRootDirName = '.lark-worktrees') {}

  getWorktreePath(repoRoot: string, chatId: string, botId: BotId): string {
    return path.join(
      repoRoot,
      this.worktreeRootDirName,
      sanitizeSegment(chatId),
      sanitizeSegment(botId),
    );
  }

  getBranchName(chatId: string, botId: BotId): string {
    return `lark/${sanitizeSegment(chatId)}/${sanitizeSegment(botId)}`;
  }

  /**
   * Ensures an isolated git worktree exists for `(chatId, botId)` under the repository root.
   * Safe to call repeatedly: reuses existing worktree if already created.
   */
  async ensureBotWorktree(
    projectCwd: string,
    chatId: string,
    botId: BotId,
  ): Promise<WorktreeInfo> {
    if (!(await isGitRepository(projectCwd))) {
      throw new Error(`Directory is not a Git repository: ${projectCwd}`);
    }

    const repoRoot = await getGitRepoRoot(projectCwd);
    const targetPath = this.getWorktreePath(repoRoot, chatId, botId);
    const branch = this.getBranchName(chatId, botId);

    if (fs.existsSync(path.join(targetPath, '.git'))) {
      return { botId, branch, path: targetPath, created: false };
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    // Check whether branch already exists
    let branchExists = false;
    try {
      await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      await runGit(repoRoot, ['worktree', 'add', targetPath, branch]);
    } else {
      await runGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, 'HEAD']);
    }

    return { botId, branch, path: targetPath, created: true };
  }

  async getRoomWorktreeStatuses(
    projectCwd: string,
    chatId: string,
    botIds: BotId[],
  ): Promise<WorktreeStatusSummary[]> {
    if (!(await isGitRepository(projectCwd))) {
      return [];
    }
    const repoRoot = await getGitRepoRoot(projectCwd);
    const summaries: WorktreeStatusSummary[] = [];

    for (const botId of botIds) {
      const targetPath = this.getWorktreePath(repoRoot, chatId, botId);
      const branch = this.getBranchName(chatId, botId);
      const exists = fs.existsSync(path.join(targetPath, '.git'));
      if (!exists) {
        summaries.push({ botId, branch, path: targetPath, exists: false, dirtyFiles: [], aheadCount: 0 });
        continue;
      }

      let dirtyFiles: string[] = [];
      let aheadCount = 0;
      try {
        const statusOut = await runGit(targetPath, ['status', '--short']);
        dirtyFiles = statusOut ? statusOut.split('\n').filter(Boolean) : [];
      } catch {
        dirtyFiles = [];
      }
      try {
        const aheadOut = await runGit(repoRoot, ['rev-list', '--count', `HEAD..${branch}`]);
        aheadCount = Number(aheadOut) || 0;
      } catch {
        aheadCount = 0;
      }

      summaries.push({ botId, branch, path: targetPath, exists: true, dirtyFiles, aheadCount });
    }

    return summaries;
  }

  /**
   * Removes clean worktrees for a room. Dirty worktrees are skipped unless `force` is true.
   */
  async cleanRoomWorktrees(
    projectCwd: string,
    chatId: string,
    botIds: BotId[],
    opts?: { force?: boolean },
  ): Promise<{ removed: BotId[]; skippedDirty: BotId[] }> {
    const removed: BotId[] = [];
    const skippedDirty: BotId[] = [];

    if (!(await isGitRepository(projectCwd))) {
      return { removed, skippedDirty };
    }
    const repoRoot = await getGitRepoRoot(projectCwd);

    for (const botId of botIds) {
      const targetPath = this.getWorktreePath(repoRoot, chatId, botId);
      if (!fs.existsSync(targetPath)) continue;

      try {
        const statusOut = await runGit(targetPath, ['status', '--short']);
        if (statusOut && !opts?.force) {
          skippedDirty.push(botId);
          continue;
        }
        const args = ['worktree', 'remove'];
        if (opts?.force) args.push('--force');
        args.push(targetPath);
        await runGit(repoRoot, args);
        removed.push(botId);
      } catch {
        skippedDirty.push(botId);
      }
    }

    try {
      await runGit(repoRoot, ['worktree', 'prune']);
    } catch {
      // non-fatal
    }

    return { removed, skippedDirty };
  }
}
