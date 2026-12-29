import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
  'target',
]);

/**
 * Resolves a relative path strictly inside `cwd`, blocking directory traversal (`..`)
 * and symlink escape outside the project root.
 */
export function resolveSafeWorkspacePath(cwd: string, targetPath = '.'): string {
  const realRoot = fs.realpathSync(cwd);
  const candidate = path.resolve(realRoot, targetPath || '.');
  const rel = path.relative(realRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Access denied: path "${targetPath}" escapes project root.`);
  }
  if (fs.existsSync(candidate)) {
    const realCandidate = fs.realpathSync(candidate);
    const realRel = path.relative(realRoot, realCandidate);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error(`Access denied: symlink "${targetPath}" escapes project root.`);
    }
    return realCandidate;
  }
  return candidate;
}

export function listWorkspaceFiles(
  cwd: string,
  opts?: { dir?: string; maxDepth?: number; maxEntries?: number },
): string {
  const startDir = resolveSafeWorkspacePath(cwd, opts?.dir || '.');
  const maxDepth = Math.min(Math.max(opts?.maxDepth ?? 3, 1), 6);
  const maxEntries = Math.min(Math.max(opts?.maxEntries ?? 120, 10), 300);

  if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
    return `Directory not found: ${opts?.dir || '.'}`;
  }

  const realRoot = fs.realpathSync(cwd);
  const results: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || results.length >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxEntries) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(realRoot, full) || '.';
      if (entry.isDirectory()) {
        results.push(`${rel}/`);
        walk(full, depth + 1);
      } else {
        results.push(rel);
      }
    }
  };

  walk(startDir, 1);
  if (results.length === 0) return '(empty directory)';
  const suffix = results.length >= maxEntries ? `\n... (truncated at ${maxEntries} entries)` : '';
  return results.join('\n') + suffix;
}

export function readWorkspaceFile(
  cwd: string,
  filePath: string,
  opts?: { startLine?: number; endLine?: number },
): string {
  const safePath = resolveSafeWorkspacePath(cwd, filePath);
  if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
    return `File not found: ${filePath}`;
  }

  const stat = fs.statSync(safePath);
  if (stat.size > 1024 * 1024) {
    return `File too large to read directly (${stat.size} bytes): ${filePath}`;
  }

  const raw = fs.readFileSync(safePath, 'utf8');
  const lines = raw.split('\n');
  const start = Math.max(1, opts?.startLine ?? 1);
  const end = Math.min(lines.length, opts?.endLine ?? Math.min(lines.length, start + 199));

  const slice = lines.slice(start - 1, end);
  const numbered = slice.map((line, idx) => `${start + idx}: ${line}`).join('\n');
  const clipped =
    numbered.length > 16_000
      ? `${numbered.slice(0, 16_000)}\n... (truncated at 16KB)`
      : numbered;

  return `File: ${filePath} (lines ${start}-${end} of ${lines.length})\n${clipped}`;
}

export function grepWorkspace(
  cwd: string,
  query: string,
  opts?: { dir?: string; maxResults?: number },
): string {
  if (!query.trim()) return 'Empty search query.';
  const startDir = resolveSafeWorkspacePath(cwd, opts?.dir || '.');
  const maxResults = Math.min(Math.max(opts?.maxResults ?? 30, 1), 80);
  const needle = query.toLowerCase();
  const realRoot = fs.realpathSync(cwd);
  const hits: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 6 || hits.length >= maxResults) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hits.length >= maxResults) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      try {
        const stat = fs.statSync(full);
        if (stat.size > 256 * 1024) continue;
        const content = fs.readFileSync(full, 'utf8');
        if (content.includes('\u0000')) continue; // skip binary files
        const lines = content.split('\n');
        const rel = path.relative(realRoot, full);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
            if (hits.length >= maxResults) break;
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  };

  walk(startDir, 1);
  return hits.length > 0 ? hits.join('\n') : `No matches found for "${query}".`;
}

export const READONLY_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories inside the current project workspace (read-only).',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Relative subdirectory path, defaults to "."' },
          maxDepth: { type: 'number', description: 'Directory depth (1-6), defaults to 3' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file inside the current project workspace (read-only).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file inside workspace' },
          startLine: { type: 'number', description: '1-based start line number' },
          endLine: { type: 'number', description: '1-based end line number (max ~200 lines)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Search for a case-insensitive text pattern across files in the current workspace.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text substring to search for' },
          dir: { type: 'string', description: 'Optional relative subdirectory to narrow search' },
        },
        required: ['query'],
      },
    },
  },
] as const;

export function executeReadonlyTool(
  cwd: string,
  name: string,
  rawArgs: string,
): string {
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return `Invalid JSON tool arguments: ${rawArgs}`;
  }

  try {
    if (name === 'list_files') {
      return listWorkspaceFiles(cwd, {
        dir: typeof args.dir === 'string' ? args.dir : undefined,
        maxDepth: typeof args.maxDepth === 'number' ? args.maxDepth : undefined,
      });
    }
    if (name === 'read_file') {
      if (typeof args.path !== 'string' || !args.path) {
        return 'Missing required argument: path';
      }
      return readWorkspaceFile(cwd, args.path, {
        startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
        endLine: typeof args.endLine === 'number' ? args.endLine : undefined,
      });
    }
    if (name === 'grep_search') {
      if (typeof args.query !== 'string' || !args.query) {
        return 'Missing required argument: query';
      }
      return grepWorkspace(cwd, args.query, {
        dir: typeof args.dir === 'string' ? args.dir : undefined,
      });
    }
    return `Unknown tool: ${name}`;
  } catch (err) {
    return `Tool error: ${err instanceof Error ? err.message : String(err)}`;
  }
}
