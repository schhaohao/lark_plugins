import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { createLogger } from '../logger.js';
import type {
  AgentAdapter,
  AgentTurnEvent,
  AgentTurnParams,
  BotConfig,
  ReasoningEffort,
} from '../types.js';

const log = createLogger('codex-app-server');

export function mapCodexAppServerEffort(
  effort: ReasoningEffort,
): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' {
  if (effort === 'none') return 'minimal';
  if (effort === 'max') return 'xhigh';
  return effort;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveTurnSink {
  threadId: string;
  turnId?: string;
  accumulated: string;
  onEvent: (event: AgentTurnEvent) => void;
  onDone: () => void;
}

/**
 * Pure notification translator for Codex app-server v2 JSON-RPC notifications.
 * Exported for deterministic unit testing.
 */
export function translateCodexAppServerNotification(
  method: string,
  params: Record<string, unknown>,
  state: { accumulated: string },
): { events: AgentTurnEvent[]; completed?: boolean } {
  const events: AgentTurnEvent[] = [];

  if (method === 'item/agentMessage/delta') {
    const delta = typeof params.delta === 'string' ? params.delta : '';
    if (delta) {
      state.accumulated += delta;
      events.push({ type: 'delta', text: delta });
    }
    return { events };
  }

  if (method === 'item/started') {
    const item = params.item as Record<string, unknown> | undefined;
    const itemType = typeof item?.type === 'string' ? item.type : '';
    if (
      itemType === 'commandExecution' ||
      itemType === 'fileChange' ||
      itemType === 'mcpToolCall' ||
      itemType === 'webSearch'
    ) {
      const label =
        typeof item?.command === 'string'
          ? item.command.slice(0, 60)
          : typeof item?.tool === 'string'
            ? item.tool
            : itemType;
      events.push({ type: 'tool_start', toolName: label });
    }
    return { events };
  }

  if (method === 'item/completed') {
    const item = params.item as Record<string, unknown> | undefined;
    const itemType = typeof item?.type === 'string' ? item.type : '';
    if (itemType === 'agentMessage' && typeof item?.text === 'string' && item.text) {
      if (item.text.startsWith(state.accumulated)) {
        const missing = item.text.slice(state.accumulated.length);
        if (missing) {
          state.accumulated = item.text;
          events.push({ type: 'delta', text: missing });
        }
      } else if (!state.accumulated) {
        state.accumulated = item.text;
        events.push({ type: 'delta', text: item.text });
      }
    }
    return { events };
  }

  if (method === 'turn/completed') {
    const turn = params.turn as Record<string, unknown> | undefined;
    const status = typeof turn?.status === 'string' ? turn.status : 'completed';
    if (status === 'failed') {
      const errObj = turn?.error as Record<string, unknown> | undefined;
      const errMsg =
        typeof errObj?.message === 'string' ? errObj.message : 'Codex app-server turn failed.';
      events.push({ type: 'error', text: errMsg });
    } else if (status === 'completed') {
      events.push({ type: 'final', text: state.accumulated });
    }
    return { events, completed: true };
  }

  if (method === 'error') {
    const errObj = params.error as Record<string, unknown> | undefined;
    const willRetry = Boolean(params.willRetry);
    if (!willRetry) {
      const msg =
        typeof errObj?.message === 'string'
          ? errObj.message
          : typeof params.message === 'string'
            ? params.message
            : 'Codex app-server error';
      events.push({ type: 'error', text: msg });
    }
    return { events };
  }

  return { events };
}

/**
 * Persistent JSON-RPC 2.0 client talking to `codex app-server --stdio`.
 *
 * Benefits over one-shot `codex exec`:
 * 1. Threads are classified with `source = 'vscode'` and synced to the Codex Desktop App sidebar.
 * 2. Eliminates process cold-start latency across turns.
 * 3. True token-by-token streaming (`item/agentMessage/delta`) and clean `turn/interrupt`.
 */
export class CodexAppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly loadedThreads = new Set<string>();
  private readonly activeTurns = new Map<string, ActiveTurnSink>();
  private currentMode: 'discuss' | 'work' = 'discuss';

  constructor(
    private readonly command: string,
    private readonly env: Record<string, string> = {},
  ) {}

  setCurrentMode(mode: 'discuss' | 'work'): void {
    this.currentMode = mode;
  }

  async ensureReady(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.spawnAndInitialize();
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      this.dispose();
      throw err;
    }
  }

  private async spawnAndInitialize(): Promise<void> {
    const child = spawn(this.command, ['app-server', '--stdio'], {
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.loadedThreads.clear();

    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.handleMessageLine(trimmed);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        log.debug('codex app-server stderr', { line: text.slice(0, 300) });
      }
    });

    child.on('exit', (code, signal) => {
      log.warn('codex app-server exited', { code, signal });
      const err = new Error(`codex app-server exited (code=${code}, signal=${signal})`);
      for (const p of this.pending.values()) {
        p.reject(err);
      }
      this.pending.clear();
      for (const sink of this.activeTurns.values()) {
        sink.onEvent({ type: 'error', text: err.message });
        sink.onDone();
      }
      this.activeTurns.clear();
      this.loadedThreads.clear();
      this.child = null;
      this.initPromise = null;
    });

    child.on('error', (err) => {
      log.error('codex app-server spawn error', { error: err.message });
    });

    await this.request('initialize', {
      clientInfo: {
        name: 'lark_plugins',
        title: 'Lark Multi-Agent Group Hub',
        version: '0.1.0',
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    this.notify('initialized', {});
    log.info('codex app-server initialized (threads sync to Codex Desktop sidebar)');
  }

  private handleMessageLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // 1. Response to one of our RPC requests
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);

      if (msg.error) {
        const errObj = msg.error as Record<string, unknown>;
        pending.reject(
          new Error(
            typeof errObj.message === 'string'
              ? errObj.message
              : JSON.stringify(msg.error),
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request (e.g., approval prompt) -> respond immediately so server never deadlocks
    if (hasId && hasMethod) {
      this.handleServerRequest(msg.id as string | number, String(msg.method));
      return;
    }

    // 3. Server notification
    if (hasMethod) {
      const method = String(msg.method);
      const params = (msg.params as Record<string, unknown> | undefined) ?? {};
      const threadId = typeof params.threadId === 'string' ? params.threadId : undefined;
      if (!threadId) return;

      const sink = this.activeTurns.get(threadId);
      if (!sink) return;

      const { events, completed } = translateCodexAppServerNotification(method, params, sink);
      for (const ev of events) {
        sink.onEvent(ev);
      }
      if (completed) {
        this.activeTurns.delete(threadId);
        sink.onDone();
      }
    }
  }

  private handleServerRequest(id: string | number, method: string): void {
    const decision = this.currentMode === 'work' ? 'accept' : 'decline';
    log.debug('Auto-responding to codex app-server request', { method, decision });

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      this.writeJson({ jsonrpc: '2.0', id, result: { decision } });
      return;
    }

    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      this.writeJson({
        jsonrpc: '2.0',
        id,
        result: { decision: this.currentMode === 'work' ? 'approved' : 'denied' },
      });
      return;
    }

    this.writeJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported server request in headless hub: ${method}` },
    });
  }

  async request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    if (!this.child || this.child.exitCode !== null) {
      throw new Error('codex app-server process is not running');
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.writeJson({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.exitCode !== null) return;
    this.writeJson({ jsonrpc: '2.0', method, params });
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.child?.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  markThreadLoaded(threadId: string): void {
    this.loadedThreads.add(threadId);
  }

  isThreadLoaded(threadId: string): boolean {
    return this.loadedThreads.has(threadId);
  }

  registerTurnSink(sink: ActiveTurnSink): void {
    this.activeTurns.set(sink.threadId, sink);
  }

  unregisterTurnSink(threadId: string): void {
    this.activeTurns.delete(threadId);
  }

  dispose(): void {
    this.rl?.close();
    this.rl = null;
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      this.child.kill('SIGTERM');
    }
    this.child = null;
    this.initPromise = null;
    this.loadedThreads.clear();
  }
}

export class CodexAppServerAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'codex-app-server' as const;
  private readonly client: CodexAppServerClient;

  constructor(private readonly botConfig: BotConfig) {
    this.id = botConfig.id;
    this.client = new CodexAppServerClient(botConfig.command || 'codex', botConfig.env);
    process.once('exit', () => this.client.dispose());
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    if (params.signal.aborted) return;

    this.client.setCurrentMode(params.mode);
    await this.client.ensureReady();

    const sandboxMode = params.mode === 'discuss' ? 'read-only' : 'workspace-write';
    const sandboxPolicy =
      params.mode === 'discuss'
        ? { type: 'readOnly', networkAccess: false }
        : { type: 'workspaceWrite', writableRoots: [params.cwd], networkAccess: false };

    const effectiveModel = params.model ?? this.botConfig.model ?? null;
    const rawEffort = params.reasoningEffort ?? this.botConfig.reasoningEffort;
    const effectiveEffort = rawEffort ? mapCodexAppServerEffort(rawEffort) : null;

    let threadId = params.sessionId;

    if (threadId && !this.client.isThreadLoaded(threadId)) {
      try {
        await this.client.request('thread/resume', {
          threadId,
          cwd: params.cwd,
          model: effectiveModel,
          sandbox: sandboxMode,
          approvalPolicy: 'never',
        });
        this.client.markThreadLoaded(threadId);
      } catch (err) {
        log.warn('thread/resume failed, starting fresh app-server thread', {
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
        threadId = undefined;
      }
    }

    if (!threadId) {
      const started = await this.client.request<{ thread: { id: string } }>('thread/start', {
        cwd: params.cwd,
        model: effectiveModel,
        sandbox: sandboxMode,
        approvalPolicy: 'never',
        ephemeral: false,
      });
      threadId = started.thread.id;
      this.client.markThreadLoaded(threadId);
      yield { type: 'session', sessionId: threadId };
    }

    if (params.signal.aborted) return;

    // Build structured UserInput[] including local image attachments
    const input: Array<Record<string, unknown>> = [{ type: 'text', text: params.prompt }];
    for (const att of params.attachments ?? []) {
      if (att.kind === 'image' && att.localPath) {
        input.push({ type: 'localImage', path: att.localPath });
      }
    }

    const queue: AgentTurnEvent[] = [];
    let notifyQueue: (() => void) | null = null;
    let turnDone = false;

    const pushEvent = (ev: AgentTurnEvent) => {
      queue.push(ev);
      if (notifyQueue) {
        const fn = notifyQueue;
        notifyQueue = null;
        fn();
      }
    };

    const sink: ActiveTurnSink = {
      threadId,
      accumulated: '',
      onEvent: pushEvent,
      onDone: () => {
        turnDone = true;
        if (notifyQueue) {
          const fn = notifyQueue;
          notifyQueue = null;
          fn();
        }
      },
    };

    this.client.registerTurnSink(sink);

    let turnId: string | undefined;
    const onAbort = () => {
      if (threadId && turnId) {
        void this.client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
      }
      turnDone = true;
      if (notifyQueue) {
        const fn = notifyQueue;
        notifyQueue = null;
        fn();
      }
    };
    params.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const turnResp = await this.client.request<{ turn: { id: string } }>('turn/start', {
        threadId,
        input,
        cwd: params.cwd,
        model: effectiveModel,
        effort: effectiveEffort,
        approvalPolicy: 'never',
        sandboxPolicy,
      });
      turnId = turnResp.turn.id;
      sink.turnId = turnId;

      if (params.signal.aborted) {
        void this.client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
        return;
      }

      while (true) {
        while (queue.length > 0) {
          yield queue.shift()!;
        }
        if (turnDone) return;
        await new Promise<void>((resolve) => {
          notifyQueue = resolve;
        });
      }
    } finally {
      params.signal.removeEventListener('abort', onAbort);
      this.client.unregisterTurnSink(threadId);
    }
  }
}
