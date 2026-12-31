import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { createLogger } from '../logger.js';

const log = createLogger('cli-runner');

export interface SpawnJsonlOptions {
  command: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface JsonlChunk {
  type: 'json' | 'raw' | 'stderr' | 'exit';
  data?: Record<string, unknown>;
  line?: string;
  code?: number | null;
}

/**
 * Spawns a CLI process and yields parsed JSONL objects from stdout line by line.
 * Gracefully terminates the child process when AbortSignal fires.
 */
export async function* spawnJsonlProcess(opts: SpawnJsonlOptions): AsyncIterable<JsonlChunk> {
  if (opts.signal.aborted) return;
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const onAbort = () => {
    if (!child.killed) {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 2000).unref();
    }
  };

  opts.signal.addEventListener('abort', onAbort, { once: true });

  // The CLI can exit or be interrupted before consuming the prompt.
  child.stdin.on('error', err => {
    if (!opts.signal.aborted) log.warn('CLI stdin closed', { command: opts.command, error: err.message });
  });
  if (opts.stdinText !== undefined && child.stdin) {
    child.stdin.write(opts.stdinText);
    child.stdin.end();
  } else if (child.stdin) {
    child.stdin.end();
  }

  const stderrLines: string[] = [];
  const queue: JsonlChunk[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  let spawnError: Error | null = null;

  const push = (chunk: JsonlChunk) => {
    queue.push(chunk);
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  child.on('error', (err) => {
    spawnError = err;
    done = true;
    push({ type: 'stderr', line: err.message });
  });

  const stdoutRl = readline.createInterface({ input: child.stdout });
  stdoutRl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        push({ type: 'json', data: parsed as Record<string, unknown>, line: trimmed });
      } else {
        push({ type: 'raw', line: trimmed });
      }
    } catch {
      push({ type: 'raw', line: trimmed });
    }
  });

  const stderrRl = readline.createInterface({ input: child.stderr });
  stderrRl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    stderrLines.push(trimmed);
    if (stderrLines.length > 50) stderrLines.shift();
    log.debug('CLI stderr', { command: opts.command, line: trimmed });
  });

  child.on('close', (code, signal) => {
    stdoutRl.close();
    stderrRl.close();
    opts.signal.removeEventListener('abort', onAbort);
    done = true;
    if (code !== 0 && !opts.signal.aborted) {
      // Adapters synthesize a final answer on exit. Never signal success on a failed exit.
      push({ type: 'stderr', line: [`CLI exited: ${signal ?? code}`, ...stderrLines.slice(-6)].join('\n') });
      return;
    }
    push({ type: 'exit', code });
  });

  try {
    while (true) {
      while (queue.length > 0) {
        const next = queue.shift()!;
        yield next;
        if (next.type === 'exit') return;
      }
      if (done) {
        if (spawnError) throw spawnError;
        return;
      }
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGTERM');
    }
  }
}
