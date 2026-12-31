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

// Each caller may stop waiting independently of other rooms using this server.
function waitForRpc<T>(rpc: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    rpc.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

interface MessageState {
  accumulated: string;
  itemId?: string;
  phase?: string;
  finalAnswer?: string;
}

interface ActiveTurnSink extends MessageState {
  threadId: string;
  mode: 'discuss' | 'work';
  turnId?: string;
  early?: Array<{ method: string; params: Record<string, unknown> }>;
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
  state: MessageState,
): { events: AgentTurnEvent[]; completed?: boolean } {
  const events: AgentTurnEvent[] = [];

  const item = params.item as Record<string, unknown> | undefined;
  const isDelta = method === 'item/agentMessage/delta';
  if (isDelta || item?.type === 'agentMessage') {
    const id = isDelta ? params.itemId : item?.id;
    if (typeof id === 'string' && id !== state.itemId) {
      state.itemId = id;
      state.accumulated = '';
      state.phase = undefined;
    }
    if (typeof item?.phase === 'string') state.phase = item.phase;
    // Commentary can contain mentions or lookup text. Never promote it to a reply.
    if (state.phase === 'commentary' || state.phase === 'partial_answer') {
      state.accumulated = '';
      return { events };
    }
  }

  if (isDelta) {
    const delta = typeof params.delta === 'string' ? params.delta : '';
    if (delta) {
      state.accumulated += delta;
      events.push({ type: 'delta', text: delta });
    }
    return { events };
  }

  if (method === 'item/started') {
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
    const itemType = typeof item?.type === 'string' ? item.type : '';
    if (itemType === 'agentMessage' && typeof item?.text === 'string') {
      if (item.text.startsWith(state.accumulated)) {
        const missing = item.text.slice(state.accumulated.length);
        if (missing) events.push({ type: 'delta', text: missing });
      }
      state.accumulated = item.text;
      if (state.phase === 'final_answer') state.finalAnswer = item.text;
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
      events.push({ type: 'final', text: state.finalAnswer ?? state.accumulated });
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

  constructor(
    private readonly command: string,
    private readonly env: Record<string, string> = {},
  ) {}

  async ensureReady(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.initPromise) {
      return this.initPromise;
    }

    const init = this.spawnAndInitialize();
    this.initPromise = init;
    try {
      await init;
    } catch (err) {
      if (this.initPromise === init) this.dispose();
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
      if (this.child === child) this.handleMessageLine(trimmed);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        log.debug('codex app-server stderr', { line: text.slice(0, 300) });
      }
    });

    // A spawn error (e.g. ENOENT) need not emit exit. Old children must
    // never reject requests belonging to a newly started server.
    const fail = (err: Error) => {
      if (this.child !== child) return;
      log.warn('codex app-server unavailable', { error: err.message });
      this.dispose(err);
    };
    child.once('exit', (code, signal) => fail(
      new Error(`codex app-server exited (code=${code}, signal=${signal})`),
    ));
    child.on('error', fail);
    child.stdin.on('error', fail);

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
      this.handleServerRequest(msg.id as string | number, String(msg.method), msg.params as Record<string, unknown>);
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

      // Notifications can arrive before the turn/start response, even in
      // the same stdout chunk. Bind the authoritative id before dispatch.
      if (!sink.turnId) {
        (sink.early ??= []).push({ method, params });
        return;
      }
      this.dispatch(sink, method, params);
    }
  }

  bindTurn(sink: ActiveTurnSink, turnId: string): void {
    sink.turnId = turnId;
    for (const event of sink.early ?? []) this.dispatch(sink, event.method, event.params);
    sink.early = undefined;
  }

  private dispatch(sink: ActiveTurnSink, method: string, params: Record<string, unknown>): void {
    const turn = params.turn as Record<string, unknown> | undefined;
    const id = method === 'turn/completed' ? turn?.id : params.turnId;
    if (this.activeTurns.get(sink.threadId) !== sink || id !== sink.turnId) return;
    const { events, completed } = translateCodexAppServerNotification(method, params, sink);
    for (const ev of events) sink.onEvent(ev);
    if (completed) {
      this.activeTurns.delete(sink.threadId);
      sink.onDone();
    }
  }

  private handleServerRequest(id: string | number, method: string, params?: Record<string, unknown>): void {
    // A client serves multiple rooms. Never borrow another room's mode.
    const legacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
    const threadId = legacy ? params?.conversationId : params?.threadId;
    const sink = typeof threadId === 'string' ? this.activeTurns.get(threadId) : undefined;
    const allowed = sink?.mode === 'work' && !!sink.turnId && (legacy || params?.turnId === sink.turnId);
    const decision = allowed ? 'accept' : 'decline';
    log.debug('Auto-responding to codex app-server request', { method, decision });

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      this.writeJson({ jsonrpc: '2.0', id, result: { decision } });
      return;
    }

    if (legacy) {
      this.writeJson({
        jsonrpc: '2.0',
        id,
        result: { decision: allowed ? 'approved' : 'denied' },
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
    if (!this.child?.stdin.writable || this.child.exitCode !== null) {
      throw new Error('codex app-server process is not running');
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server RPC timed out: ${method}`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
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

  dispose(err = new Error('codex app-server disposed')): void {
    for (const pending of this.pending.values()) pending.reject(err);
    this.pending.clear();
    for (const sink of this.activeTurns.values()) {
      sink.onEvent({ type: 'error', text: err.message });
      sink.onDone();
    }
    this.activeTurns.clear();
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

    await waitForRpc(this.client.ensureReady(), params.signal);
    if (params.signal.aborted) return;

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
        await waitForRpc(this.client.request('thread/resume', {
          threadId,
          cwd: params.cwd,
          model: effectiveModel,
          sandbox: sandboxMode,
          approvalPolicy: 'never',
        }), params.signal);
        this.client.markThreadLoaded(threadId);
      } catch (err) {
        if (params.signal.aborted) return;
        log.warn('thread/resume failed, starting fresh app-server thread', {
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
        threadId = undefined;
      }
    }

    if (!threadId) {
      const started = await waitForRpc(this.client.request<{ thread: { id: string } }>('thread/start', {
        cwd: params.cwd,
        model: effectiveModel,
        sandbox: sandboxMode,
        approvalPolicy: 'never',
        ephemeral: false,
      }), params.signal);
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
      mode: params.mode,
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
      const starting = this.client.request<{ turn: { id: string } }>('turn/start', {
        threadId,
        input,
        cwd: params.cwd,
        model: effectiveModel,
        effort: effectiveEffort,
        approvalPolicy: 'never',
        sandboxPolicy,
      });
      // A cancelled start may still be accepted by the server. Interrupt
      // it as soon as its id is known, without blocking the next message.
      const started = starting.then(({ turn }) => {
        turnId = turn.id;
        if (params.signal.aborted) onAbort();
        else this.client.bindTurn(sink, turn.id);
      });
      try {
        await waitForRpc(started, params.signal);
      } catch (err) {
        // Never replay a possibly accepted turn through the exec fallback.
        if (!params.signal.aborted) yield { type: 'error', text: String(err) };
        return;
      }
      if (params.signal.aborted) return;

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
