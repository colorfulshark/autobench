/**
 * JSON-RPC client for the DeepSeek Harness SDK runtime.
 *
 * Ported from `deepseek_harness/client.py`. The runtime is an external `dsh`
 * process booted with `--profile sdk-preset`; this class owns its stdin/stdout,
 * correlates request ids, fans notifications out to subscriptions, answers the
 * runtime's own requests (`user-question/ask`, `approval/request`) and shuts the
 * child down within a bounded budget.
 *
 * Reliability notes:
 * - exactly one reader consumes stdout, so responses and notifications keep wire
 *   order and a slow handler can never reorder or drop a response;
 * - request waiters are keyed by id and removed on timeout, so a late frame is
 *   ignored instead of resolving an unrelated call;
 * - on transport failure every waiter and subscriber receives the same error,
 *   matching the Python SDK's `_fail_waiters`;
 * - the reader never blocks on a handler: user questions and approvals run in
 *   their own task so cancellation and shutdown still reach the reader.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { TimeoutError } from '../../shared/async.js';
import { HarnessError, JsonRpcError, SdkProtocolError, TransportClosedError } from './errors.js';
import { encodeJsonLine, LineReader, parseJsonLine } from './line.js';
import { AsyncQueue } from './queue.js';
import { runtimePath } from './runtime.js';
import type {
  ApprovalHandler,
  ApprovalRequestParams,
  CommandExecution,
  ContentBlock,
  HarnessConfig,
  InitializeOptions,
  InitializeResult,
  IncomingRequest,
  JsonObject,
  JsonRpcId,
  JsonRpcMessage,
  JsonValue,
  Notification,
  UserQuestionAnswer,
  UserQuestionHandler,
  UserQuestionRequest,
} from './types.js';

const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_000;
const DEFAULT_PROFILE = 'sdk';
const STDERR_TAIL_LINES = 400;
/** How often a pumping request hands queued notifications to its callback. */
const PUMP_INTERVAL_MS = 50;

/** Notification filter, mirroring the Python SDK's `NotificationFilter`. */
export type NotificationFilter = (notification: Notification) => boolean;

interface PendingRequest {
  resolve: (value: JsonValue | undefined) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

interface QuestionTask {
  controller: AbortController;
}

function asObject(value: JsonValue | undefined): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function objectPayload(value: JsonValue | undefined): JsonObject {
  return (asObject(value) ?? {}) as JsonObject;
}

function stringField(object: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = object?.[key];
  return typeof value === 'string' ? value : undefined;
}

/** Validate a user-question payload like the Python SDK's pydantic model. */
function parseUserQuestion(payload: Record<string, unknown>): UserQuestionRequest {
  const requestId = payload.requestId;
  const sessionId = payload.sessionId;
  const questions = payload.questions;
  if (typeof requestId !== 'string' || !requestId) {
    throw new SdkProtocolError('user-question/ask requires a non-empty requestId');
  }
  if (typeof sessionId !== 'string') {
    throw new SdkProtocolError('user-question/ask requires a sessionId');
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new SdkProtocolError('user-question/ask requires a non-empty questions array');
  }
  for (const item of questions) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new SdkProtocolError('questions require id and question strings');
    }
    const record = item as Record<string, unknown>;
    if (typeof record.id !== 'string' || typeof record.question !== 'string') {
      throw new SdkProtocolError('questions require id and question strings');
    }
  }
  return {
    requestId,
    sessionId,
    questions: questions as Record<string, JsonValue>[],
  };
}

/** Error stored in a subscription queue; keeps `Error` values distinguishable. */
class StoredError {
  constructor(readonly error: Error) {}
}

/** A subscription over the runtime notification stream. */
export class NotificationSubscription {
  private closed = false;

  constructor(
    private readonly client: HarnessClient,
    readonly id: string,
    readonly queue: AsyncQueue<Notification | StoredError>,
    private readonly predicate?: NotificationFilter,
  ) {}

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client.unsubscribe(this.id);
  }

  /** Read one notification; a stored transport failure is rethrown. */
  async next(timeoutMs?: number | null): Promise<Notification> {
    const item = await this.queue.next(timeoutMs);
    if (item instanceof StoredError) throw item.error;
    return item;
  }

  /** Invoke `onNotification` for every buffered notification, in wire order. */
  drain(onNotification: (notification: Notification) => void): void {
    this.queue.drain((item) => {
      if (item instanceof StoredError) throw item.error;
      onNotification(item);
    });
  }

  /** Whether this subscription accepts a notification. */
  matches(notification: Notification): boolean {
    return this.predicate ? this.predicate(notification) : true;
  }
}

/**
 * The stdio JSON-RPC client.
 *
 * Construction is side-effect free; `start()` launches the child and `close()`
 * reaps it. `initialize()` must run once before any session method.
 */
export class HarnessClient {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private reader: LineReader | undefined;
  private responseDecoder: StringDecoder | undefined;
  private stderrDecoder: StringDecoder | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly subscribers = new Map<string, NotificationSubscription>();
  private readonly sessionParents = new Map<string, string>();
  private readonly questionTasks = new Map<string, QuestionTask>();
  private readonly stderrTail: string[] = [];
  private requests = new AsyncQueue<IncomingRequest | StoredError>();
  private unmatched = new AsyncQueue<Notification | StoredError>();
  private closing = false;
  private userQuestionHandler: UserQuestionHandler | undefined;
  private approvalHandler: ApprovalHandler | undefined;
  private writeFailed: Error | undefined;

  constructor(private readonly config: HarnessConfig = {}) {}

  /** Launch the runtime subprocess without initializing it. Idempotent. */
  start(): void {
    if (this.proc) return;
    this.closing = false;
    this.writeFailed = undefined;
    this.sessionParents.clear();
    this.questionTasks.clear();
    // A previous run may have failed these queues permanently; a restarted
    // runtime needs fresh ones.
    this.requests = new AsyncQueue<IncomingRequest | StoredError>();
    this.unmatched = new AsyncQueue<Notification | StoredError>();
    this.userQuestionHandler = this.config.onUserQuestion;
    this.approvalHandler = this.config.onApprovalRequest;
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.config.env ?? {}) };
    const args = this.launchArgs(env);
    const child = spawn(args[0] as string, args.slice(1), {
      cwd: this.config.cwd ? path.resolve(this.config.cwd) : undefined,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = child;
    this.responseDecoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');
    this.reader = new LineReader({ onLine: (line) => this.handleLine(line) });
    child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stdout.on('end', () => this.onStdoutEnd());
    child.stdout.on('error', (error: Error) => this.failWaiters(error));
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.stderr.on('error', () => undefined);
    child.stdin.on('error', (error: Error) => {
      this.writeFailed = error;
    });
    child.on('error', (error: Error) => this.failWaiters(error));
    child.on('exit', (code, signal) => {
      if (this.proc !== child) return;
      this.failWaiters(
        this.transportError(
          `DeepSeek Harness runtime exited (code ${String(code)}, signal ${String(signal)})`,
        ),
      );
    });
  }

  /** Close the runtime after a bounded opportunity to flush durable state. */
  async close(): Promise<void> {
    this.closing = true;
    for (const task of this.questionTasks.values()) task.controller.abort();
    this.questionTasks.clear();
    const child = this.proc;
    if (!child) return;
    const budget = this.config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    let shutdownCompleted = false;
    // A child that already exited cannot answer; asking would only burn the
    // shutdown budget on a doomed wait.
    if (child.exitCode === null) {
      try {
        await this.request('shutdown', undefined, { timeoutMs: budget });
        shutdownCompleted = true;
      } catch (error) {
        this.stderrTail.push(`shutdown request failed: ${(error as Error).message}`);
      }
    }
    try {
      child.stdin.end();
    } catch (error) {
      this.stderrTail.push(`stdin close failed: ${(error as Error).message}`);
    }
    if (shutdownCompleted) await waitExit(child, budget);
    if (child.exitCode === null) child.kill('SIGTERM');
    if (child.exitCode === null) await waitExit(child, budget);
    if (child.exitCode === null) child.kill('SIGKILL');
    this.proc = undefined;
    this.failWaiters(new TransportClosedError('DeepSeek Harness runtime closed'));
  }

  /**
   * Initialize the runtime.
   *
   * `approvalRequests` enables server-to-client approval calls; without it the
   * runtime's composed answerers stay in control. Capabilities are only declared
   * when a user-question handler is installed.
   */
  async initialize(options: InitializeOptions): Promise<InitializeResult> {
    const payload: JsonObject = {
      cwd: path.resolve(options.cwd),
      provider: options.provider,
      model: options.model,
    };
    if (options.approvalRequests) payload.approvalRequests = true;
    if (options.reasoningEffort !== undefined && options.reasoningEffort !== null) {
      payload.reasoningEffort = options.reasoningEffort;
    }
    if (options.maxTokens !== undefined && options.maxTokens !== null) {
      payload.maxTokens = options.maxTokens;
    }
    if (this.userQuestionHandler) payload.capabilities = { userQuestions: true };
    try {
      const result = await this.request('initialize', payload, {
        timeoutMs: this.config.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS,
      });
      return (asObject(result) ?? {}) as InitializeResult;
    } catch (error) {
      // A failed or timed-out handshake leaves an unusable child behind.
      await this.close();
      if (error instanceof TimeoutError) {
        throw new TimeoutError(
          `${error.message}\nselected dsh profile ${JSON.stringify(this.config.profile ?? DEFAULT_PROFILE)}`,
        );
      }
      if (error instanceof JsonRpcError) {
        const diagnostics = this.runtimeDiagnostics();
        if (diagnostics) {
          throw new JsonRpcError(error.code, `${error.message}\n${diagnostics}`, error.data);
        }
      }
      throw error;
    }
  }

  /** Queue one prompt without command routing; resolves to the message id. */
  async sessionPrompt(
    sessionId: string,
    contentBlocks: ContentBlock[],
    options: {
      onNotification?: (notification: Notification) => void;
      subscription?: NotificationSubscription;
      timeZone?: string;
    } = {},
  ): Promise<string> {
    const payload: JsonObject = { sessionId, contentBlocks };
    if (options.timeZone !== undefined) payload.timeZone = options.timeZone;
    const result = await this.request('session/prompt', payload, {
      onNotification: options.onNotification,
      notificationFilter: this.notificationBelongsToSessionTree(sessionId),
      subscription: options.subscription,
    });
    const messageId = stringField(asObject(result), 'messageId');
    if (!messageId) throw new SdkProtocolError('session/prompt response requires a messageId');
    return messageId;
  }

  /** Restore persisted history; an explicit permission preset replaces saved permissions. */
  async resumeSession(
    sessionId: string,
    options: { permission_mode?: string } | null = null,
  ): Promise<void> {
    const params: JsonObject = { sessionId };
    if (options !== null) {
      for (const key of Object.keys(options)) {
        if (key !== 'permission_mode') {
          throw new TypeError(
            `unknown resume_session option ${JSON.stringify(key)}; expected 'permission_mode'`,
          );
        }
      }
      if (options.permission_mode !== undefined) params.permissionMode = options.permission_mode;
    }
    await this.request('session/resume', params);
  }

  /**
   * Submit content through the native input router.
   *
   * Resolves to a prompt receipt (message id) for ordinary input, or a
   * `CommandExecution` when the first text block selected a native command. The
   * caller distinguishes the two with `isCommandExecution`.
   *
   * The optional subscription is pumped while the RPC is outstanding so a
   * notification that arrives before the receipt is delivered in wire order; any
   * notification still queued afterwards stays for the caller's idle loop.
   */
  async query(
    sessionId: string,
    input: string | ContentBlock[],
    options: {
      timeZone?: string;
      onNotification?: (notification: Notification) => void;
      subscription?: NotificationSubscription;
    } = {},
  ): Promise<string | CommandExecution> {
    const blocks: ContentBlock[] =
      typeof input === 'string' ? [{ type: 'text', text: input }] : input;
    const params: JsonObject = { sessionId, contentBlocks: blocks };
    if (options.timeZone !== undefined) params.timeZone = options.timeZone;
    const result = asObject(
      await this.request('session/query', params, {
        subscription: options.subscription,
        onNotification: options.onNotification,
      }),
    );
    if (!result) {
      throw new SdkProtocolError(
        'session/query requires a prompt messageId or command execution result',
      );
    }
    if (result.kind === 'prompt') {
      const messageId = result.messageId;
      if (typeof messageId === 'string' && messageId) return messageId;
    }
    if (result.kind === 'command') {
      return commandExecution(result.execution as JsonValue | undefined);
    }
    throw new SdkProtocolError(
      'session/query requires a prompt messageId or command execution result',
    );
  }

  /** Read a session's effective directory. */
  async getWorkingDirectory(sessionId: string): Promise<string> {
    const result = await this.request('session/working-directory/get', { sessionId });
    const cwd = stringField(asObject(result), 'cwd');
    if (!cwd) throw new SdkProtocolError('session/working-directory/get requires a cwd');
    return cwd;
  }

  /** Change a session's effective directory (origin and write boundary follow). */
  async setWorkingDirectory(sessionId: string, directory: string): Promise<string> {
    const result = await this.request('session/working-directory/set', {
      sessionId,
      path: directory,
    });
    const cwd = stringField(asObject(result), 'cwd');
    if (!cwd) throw new SdkProtocolError('session/working-directory/set requires a cwd');
    return cwd;
  }

  /** Wait for one session and its managed descendants to finish. */
  async sessionWait(sessionId: string): Promise<void> {
    await this.request('session/wait', { sessionId });
  }

  /**
   * Send one request and await its result.
   *
   * When `onNotification` is supplied the client subscribes for the duration of
   * the wait (unless a persistent `subscription` is passed) and hands queued
   * notifications to the callback in wire order.
   */
  async request(
    method: string,
    params?: JsonObject,
    options: {
      timeoutMs?: number | null;
      onNotification?: (notification: Notification) => void;
      notificationFilter?: NotificationFilter;
      subscription?: NotificationSubscription;
    } = {},
  ): Promise<JsonValue | undefined> {
    const id = randomUUID();
    const temporary =
      options.onNotification && !options.subscription
        ? this.subscribeNotifications(options.notificationFilter)
        : undefined;
    const subscription = options.subscription ?? temporary;
    const onNotification = options.onNotification;
    const timeoutMs =
      options.timeoutMs === undefined ? (this.config.requestTimeoutMs ?? null) : options.timeoutMs;
    const waiter = this.installWaiter(id, method, timeoutMs);
    const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    try {
      this.writeMessage(message);
    } catch (error) {
      this.dropPending(id);
      temporary?.close();
      throw error;
    }
    try {
      if (subscription && onNotification) {
        let settled = false;
        const settledPromise = waiter.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        while (!settled) {
          subscription.drain(onNotification);
          await Promise.race([settledPromise, delay(PUMP_INTERVAL_MS)]);
        }
        subscription.drain(onNotification);
      }
      return await waiter;
    } finally {
      this.dropPending(id);
      temporary?.close();
    }
  }

  /** Send a JSON-RPC notification (no response expected). */
  notify(method: string, params?: JsonObject): void {
    this.writeMessage(
      params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params },
    );
  }

  /** Answer one runtime request. */
  respond(id: JsonRpcId, result: JsonValue): void {
    this.writeMessage({ jsonrpc: '2.0', id, result });
  }

  /** Answer one runtime request with a JSON-RPC error. */
  respondError(id: JsonRpcId, code: number, message: string, data?: JsonValue): void {
    const error: Record<string, unknown> = { code, message };
    if (data !== undefined) error.data = data;
    this.writeMessage({ jsonrpc: '2.0', id, error });
  }

  /** Read the oldest notification that no subscriber matched. */
  async nextNotification(): Promise<Notification> {
    const item = await this.unmatched.next();
    if (item instanceof StoredError) throw item.error;
    return item;
  }

  /** Read the oldest runtime-to-host request no native handler consumed. */
  async nextRequest(): Promise<IncomingRequest> {
    const item = await this.requests.next();
    if (item instanceof StoredError) throw item.error;
    return item;
  }

  /** Register a notification filter and return its subscription. */
  subscribeNotifications(predicate?: NotificationFilter): NotificationSubscription {
    const id = randomUUID();
    const subscription = new NotificationSubscription(
      this,
      id,
      new AsyncQueue<Notification | StoredError>(),
      predicate,
    );
    this.subscribers.set(id, subscription);
    return subscription;
  }

  /** Subscribe to a session and the descendants discovered from subagent edges. */
  subscribeSessionNotifications(sessionId: string): NotificationSubscription {
    return this.subscribeNotifications(this.notificationBelongsToSessionTree(sessionId));
  }

  /** Drop a subscription; late notifications fall through to `nextNotification`. */
  unsubscribe(id: string): void {
    this.subscribers.delete(id);
  }

  /** Recent stderr lines, used for diagnostics without leaking request data. */
  stderr(): string[] {
    return [...this.stderrTail];
  }

  /* --------------------------------------------------------------- internals */

  private launchArgs(env: NodeJS.ProcessEnv): string[] {
    if (!this.config.dshHome) {
      throw new HarnessError(
        'HarnessConfig requires an explicit dshHome or non-empty DSH_HOME; the SDK never uses ~/.dsh implicitly',
      );
    }
    env.DSH_HOME = path.resolve(this.config.dshHome);
    const base = path.resolve(this.config.dshBin ?? runtimePath());
    const patches: string[] = [];
    for (const patch of this.config.patches ?? []) {
      patches.push('--patch', path.resolve(patch));
    }
    return [base, '--profile', this.config.profile ?? DEFAULT_PROFILE, ...patches];
  }

  private installWaiter(
    id: string,
    method: string,
    timeoutMs: number | null,
  ): Promise<JsonValue | undefined> {
    return new Promise<JsonValue | undefined>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      if (typeof timeoutMs === 'number') {
        pending.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          const diagnostics = this.runtimeDiagnostics();
          reject(
            new TimeoutError(
              `${method} timed out waiting for DeepSeek Harness runtime${diagnostics ? `\n${diagnostics}` : ''}`,
            ),
          );
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.pending.set(id, pending);
    });
  }

  private dropPending(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pending.delete(id);
  }

  private writeMessage(message: Record<string, unknown>): void {
    const child = this.proc;
    if (!child || child.stdin.destroyed || this.writeFailed) {
      throw this.transportError('DeepSeek Harness runtime is not running');
    }
    try {
      child.stdin.write(encodeJsonLine(message));
    } catch (error) {
      throw this.transportError('Failed to write to DeepSeek Harness runtime', error);
    }
  }

  private onStdout(chunk: Buffer): void {
    const text = this.responseDecoder?.write(chunk) ?? chunk.toString('utf8');
    this.reader?.push(text);
  }

  private onStdoutEnd(): void {
    const tail = this.responseDecoder?.end() ?? '';
    if (tail) this.reader?.push(tail);
    this.reader?.end();
    this.failWaiters(this.transportError('DeepSeek Harness runtime stdout closed'));
  }

  private onStderr(chunk: Buffer): void {
    const text = this.stderrDecoder?.write(chunk) ?? chunk.toString('utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trimEnd();
      if (!trimmed) continue;
      this.stderrTail.push(trimmed);
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    }
  }

  private handleLine(line: string): void {
    const message = parseJsonLine(line);
    if (!message) return;
    this.handleMessage(message as JsonRpcMessage);
  }

  private handleMessage(message: JsonRpcMessage): void {
    const id = message.id;
    const method = message.method;
    if ((typeof id === 'string' || typeof id === 'number') && typeof method === 'string') {
      const request: IncomingRequest = { id, method, payload: objectPayload(message.params) };
      if (method === 'user-question/ask' && this.userQuestionHandler) {
        this.startUserQuestion(request);
      } else if (method === 'approval/request' && this.approvalHandler) {
        this.startApprovalRequest(request);
      } else {
        this.requests.push(request);
      }
      return;
    }
    if (typeof id === 'string' || typeof id === 'number') {
      const key = String(id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.dropPending(key);
      if (message.error && typeof message.error === 'object') {
        const code = typeof message.error.code === 'number' ? message.error.code : undefined;
        const text =
          typeof message.error.message === 'string' ? message.error.message : 'JSON-RPC error';
        pending.reject(new JsonRpcError(code, text, message.error.data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof method === 'string')
      this.dispatchNotification({ method, payload: objectPayload(message.params) });
  }

  private dispatchNotification(notification: Notification): void {
    if (notification.method === 'user-question.cancelled') {
      const requestId = notification.payload.requestId;
      if (typeof requestId === 'string') this.questionTasks.get(requestId)?.controller.abort();
    }
    this.recordSessionRelationship(notification);
    let delivered = false;
    for (const subscription of [...this.subscribers.values()]) {
      if (subscription.matches(notification)) {
        subscription.queue.push(notification);
        delivered = true;
      }
    }
    if (!delivered) this.unmatched.push(notification);
  }

  private startUserQuestion(request: IncomingRequest): void {
    const handler = this.userQuestionHandler;
    if (!handler) return;
    let parsed: UserQuestionRequest;
    try {
      parsed = parseUserQuestion(request.payload as Record<string, unknown>);
    } catch {
      this.respondError(request.id, -32602, 'invalid user-question/ask parameters');
      return;
    }
    if (this.questionTasks.has(parsed.requestId)) {
      this.respondError(request.id, -32602, 'duplicate user-question requestId');
      return;
    }
    const controller = new AbortController();
    this.questionTasks.set(parsed.requestId, { controller });
    void (async () => {
      try {
        const answer = await handler(parsed, controller.signal);
        if (controller.signal.aborted || this.closing) return;
        this.respond(request.id, answerPayload(answer));
      } catch (error) {
        if (controller.signal.aborted || this.closing) return;
        try {
          this.respondError(request.id, -32603, (error as Error).message);
        } catch {
          controller.abort();
        }
      } finally {
        this.questionTasks.delete(parsed.requestId);
      }
    })();
  }

  private startApprovalRequest(request: IncomingRequest): void {
    const handler = this.approvalHandler;
    if (!handler) return;
    const payload = request.payload as unknown as ApprovalRequestParams;
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await handler(payload, controller.signal);
        if (this.closing) return;
        this.respond(request.id, { outcome: result.outcome });
      } catch (error) {
        if (this.closing) return;
        try {
          this.respondError(request.id, -32603, (error as Error).message);
        } catch {
          controller.abort();
        }
      }
    })();
  }

  private recordSessionRelationship(notification: Notification): void {
    if (notification.method !== 'subagent.started') return;
    const parent = notification.payload.parentSessionId;
    const child = notification.payload.childSessionId;
    if (
      typeof parent === 'string' &&
      parent &&
      typeof child === 'string' &&
      child &&
      parent !== child
    ) {
      this.sessionParents.set(child, parent);
    }
  }

  private notificationBelongsToSessionTree(sessionId: string): NotificationFilter {
    return (notification) => {
      const payload = notification.payload;
      if (
        notification.method === 'subagent.started' ||
        notification.method === 'subagent.finished'
      ) {
        const parentId = payload.parentSessionId;
        if (typeof parentId === 'string' && this.sessionIsDescendantOf(parentId, sessionId)) {
          return true;
        }
        return payload.childSessionId === sessionId;
      }
      const related = payload.sessionId;
      return typeof related === 'string' && this.sessionIsDescendantOf(related, sessionId);
    };
  }

  private sessionIsDescendantOf(sessionId: string, rootSessionId: string): boolean {
    let current: string | undefined = sessionId;
    const visited = new Set<string>();
    while (current !== undefined && !visited.has(current)) {
      if (current === rootSessionId) return true;
      visited.add(current);
      current = this.sessionParents.get(current);
    }
    return false;
  }

  private failWaiters(error: Error): void {
    for (const task of this.questionTasks.values()) task.controller.abort();
    this.questionTasks.clear();
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const waiter of pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    const subscriptions = [...this.subscribers.values()];
    this.subscribers.clear();
    const stored = new StoredError(error);
    for (const subscription of subscriptions) subscription.queue.push(stored);
    this.unmatched.fail(error);
    this.requests.fail(error);
  }

  private transportError(reason: string, cause?: unknown): TransportClosedError {
    const diagnostics = this.runtimeDiagnostics();
    const error = new TransportClosedError(diagnostics ? `${reason}\n${diagnostics}` : reason);
    if (cause !== undefined) (error as Error & { cause?: unknown }).cause = cause;
    return error;
  }

  /** Subprocess state for transport failures and timeouts, never request data. */
  runtimeDiagnostics(): string {
    const parts: string[] = [];
    const child = this.proc;
    if (child && child.exitCode !== null) parts.push(`exit code: ${String(child.exitCode)}`);
    if (this.stderrTail.length > 0) parts.push(`stderr tail:\n${this.stderrTail.join('\n')}`);
    return parts.join('\n');
  }
}

/** Encode one answer for the wire, omitting absent optional fields. */
function answerPayload(answer: UserQuestionAnswer): JsonValue {
  return {
    answers: answer.answers.map((item) => {
      const entry: JsonObject = { id: item.id, selected: item.selected };
      if (item.custom !== undefined) entry.custom = item.custom;
      return entry;
    }),
  };
}

/** Decode and validate a native command result; malformed data is a protocol error. */
function commandExecution(value: JsonValue | undefined): CommandExecution {
  const object = asObject(value);
  if (!object) throw new SdkProtocolError('session/query returned an invalid command result');
  const commandId = object.commandId;
  if (typeof commandId !== 'string' || !commandId) {
    throw new SdkProtocolError('session/query returned an invalid command result');
  }
  const result = asObject(object.result as JsonValue | undefined);
  if (!result) throw new SdkProtocolError('session/query returned an invalid command result');
  if (result.kind === 'success') {
    const decoded: CommandExecution['result'] = { kind: 'success' };
    if (result.text !== undefined && result.text !== null) {
      if (typeof result.text !== 'string') {
        throw new SdkProtocolError('session/query returned an invalid command result');
      }
      decoded.text = result.text;
    }
    if (result.sourceEventSeq !== undefined && result.sourceEventSeq !== null) {
      if (typeof result.sourceEventSeq !== 'number') {
        throw new SdkProtocolError('session/query returned an invalid command result');
      }
      decoded.sourceEventSeq = result.sourceEventSeq;
    }
    return { commandId, result: decoded };
  }
  if (result.kind === 'error') {
    if (typeof result.text !== 'string' || !result.text.trim()) {
      throw new SdkProtocolError('session/query returned an invalid command result');
    }
    return { commandId, result: { kind: 'error', text: result.text } };
  }
  throw new SdkProtocolError('session/query returned an invalid command result');
}

/** True when a `query()` result is a settled native command. */
export function isCommandExecution(value: string | CommandExecution): value is CommandExecution {
  return typeof value !== 'string';
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Wait for a child exit, bounded by `timeoutMs`; the caller escalates signals. */
function waitExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export { encodeJsonLine, LineReader, parseJsonLine } from './line.js';
