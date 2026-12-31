import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface GitBaseline {
  head: string;
  dirty: Set<string>;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await run('git', ['--no-optional-locks', ...args], {
    cwd, timeout: 2500, maxBuffer: 512 * 1024,
  });
  return result.stdout;
}

// Inspect tracked paths only. No patch contents, untracked files or log text
// become model inputs. Ignore pre-existing edits even if they changed again.
async function changed(cwd: string, head: string) {
  const names = await git(cwd, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative',
    '--name-only', '-z', head, '--', '.',
  ]);
  return names.split('\0').filter(Boolean);
}

export async function beginEvidence(cwd: string): Promise<GitBaseline | undefined> {
  try {
    const head = (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).trim();
    return { head, dirty: new Set(await changed(cwd, head)) };
  } catch {
    return undefined; // Unversioned, unborn HEAD or unavailable Git.
  }
}

export async function finishEvidence(cwd: string, before: GitBaseline, branch?: string): Promise<string | undefined> {
  try {
    const paths = (await changed(cwd, before.head)).filter(name =>
      !before.dirty.has(name) && /^[\p{L}\p{N}_./ -]{1,120}$/u.test(name) &&
      !/(?:^|\/)\.|secret|token|config|passwd|password|credentials|private|\.pem$|\.key$/i.test(name));
    if (!paths.length) return;
    const prefix = branch ? `独立分支 ${branch.slice(0, 80)}` : '共享目录';
    const header = `${prefix}，相对 ${before.head.slice(0, 12)} 观察到新增差异（归属未确认）：`;
    const shown: string[] = [];
    for (const name of paths) {
      if ([header, ...shown, name].join('、').length > 295) break;
      shown.push(name);
    }
    return header + shown.join('、') + (shown.length < paths.length ? ' 等' : '');
  } catch {
    return undefined;
  }
}
