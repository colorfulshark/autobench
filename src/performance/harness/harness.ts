/**
 * High-level harness facade mirroring `deepseek_harness.DeepSeekHarness` and
 * `deepseek_harness.Session`.
 *
 * `DeepSeekHarness` owns one runtime process for its lifetime; `HarnessSession`
 * runs one input through the native router and waits for quiescence. The waiting
 * semantics are a line-by-line port of `api.py:Session.run`:
 *
 * - an ordinary prompt begins at its inbox receipt and ends at the next
 *   whole-agent `session.status: idle`;
 * - a native command begins at `command/run` and ends at the matching
 *   `session.query.completed`, after which queued lifecycle events are drained so
 *   `command/done` is recorded before the result is built.
 */

import { randomUUID } from 'node:crypto';
import { TimeoutError } from '../../shared/async.js';
import { HarnessClient, isCommandExecution, type NotificationSubscription } from './client.js';
import { SdkProtocolError } from './errors.js';
import { completedCommand, RunActivity } from './result.js';
import type {
  AgentRunOptions,
  CommandExecution,
  ContentBlock,
  HarnessConfig,
  Notification,
  RunResult,
} from './types.js';

/** Settings needed to launch one runtime, derived from the controller's `Settings`. */
export interface DeepSeekHarnessOptions {
  provider?: string;
  model?: string;
  reasoningEffort?: string | null;
  maxTokens?: number | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  cwd?: string;
  runtimeCwd?: string;
  dshBin?: string;
  profile?: string;
  patches?: string[];
  dshHome?: string;
  env?: Record<string, string>;
  initializeTimeoutMs?: number;
  requestTimeoutMs?: number | null;
  shutdownTimeoutMs?: number | null;
  approvalRequests?: boolean;
  onUserQuestion?: HarnessConfig['onUserQuestion'];
  onApprovalRequest?: HarnessConfig['onApprovalRequest'];
}

const DEFAULT_PROVIDER = 'deepseek-official';
const DEFAULT_MODEL = 'deepseek-v4-flash';

/**
 * One runtime process plus the handshake state.
 *
 * The runtime starts lazily so constructing the object never spawns `dsh`.
 */
export class DeepSeekHarness {
  private readonly client: HarnessClient;
  private readonly cwd: string;
  private started = false;
  private readonly provider: string;
  private readonly model: string;
  private readonly reasoningEffort: string | null;
  private readonly maxTokens: number | null;
  private readonly approvalRequests: boolean;

  constructor(options: DeepSeekHarnessOptions = {}) {
    this.cwd = options.runtimeCwd ?? options.cwd ?? process.cwd();
    this.provider = options.provider ?? DEFAULT_PROVIDER;
    this.model = options.model ?? DEFAULT_MODEL;
    this.reasoningEffort = options.reasoningEffort ?? null;
    this.maxTokens = options.maxTokens ?? null;
    this.approvalRequests = options.approvalRequests ?? false;
    const env: Record<string, string> = { ...(options.env ?? {}) };
    if (options.baseUrl !== null && options.baseUrl !== undefined) {
      env.DEEPSEEK_BASE_URL = options.baseUrl;
    }
    if (options.apiKey !== null && options.apiKey !== undefined) {
      env.DEEPSEEK_API_KEY = options.apiKey;
    }
    this.client = new HarnessClient({
      dshBin: options.dshBin,
      profile: options.profile ?? 'sdk-preset',
      patches: options.patches ?? [],
      dshHome: options.dshHome,
      cwd: this.cwd,
      env,
      initializeTimeoutMs: options.initializeTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      onUserQuestion: options.onUserQuestion,
      onApprovalRequest: options.onApprovalRequest,
    });
  }

  /** The underlying JSON-RPC client (exposed for diagnostics and tests). */
  get transport(): HarnessClient {
    return this.client;
  }

  /** Whether the handshake has completed. */
  get initialized(): boolean {
    return this.started;
  }

  /** Start the runtime and complete the handshake. Idempotent. */
  async start(): Promise<void> {
    if (this.started) return;
    this.client.start();
    await this.client.initialize({
      cwd: this.cwd,
      provider: this.provider,
      model: this.model,
      reasoningEffort: this.reasoningEffort,
      maxTokens: this.maxTokens,
      approvalRequests: this.approvalRequests,
    });
    this.started = true;
  }

  /** Stop the runtime and release the child process. */
  async close(): Promise<void> {
    this.started = false;
    await this.client.close();
  }

  /** Create a fresh session identity and return its handle. */
  async startSession(sessionId?: string): Promise<HarnessSession> {
    await this.start();
    return new HarnessSession(this, this.client, sessionId ?? `session-${randomUUID().replaceAll('-', '')}`);
  }

  /** Restore a persisted session without enqueueing a prompt. */
  async resumeSession(
    sessionId: string,
    options: { permission_mode?: string } | null = null,
  ): Promise<HarnessSession> {
    await this.start();
    await this.client.resumeSession(sessionId, options);
    return new HarnessSession(this, this.client, sessionId);
  }

  /** Run one input on a fresh session named by `options.sessionId`. */
  async run(input: string | ContentBlock[], options: AgentRunOptions = {}): Promise<RunResult> {
    const session = await this.startSession(options.sessionId);
    return session.run(input, options);
  }
}

/** One session id bound to a running harness. */
export class HarnessSession {
  constructor(
    private readonly harness: DeepSeekHarness,
    private readonly client: HarnessClient,
    readonly id: string,
  ) {}

  /** Read the effective working directory. */
  async getWorkingDirectory(): Promise<string> {
    await this.harness.start();
    return this.client.getWorkingDirectory(this.id);
  }

  /** Change the effective working directory. */
  async setWorkingDirectory(directory: string): Promise<string> {
    await this.harness.start();
    return this.client.setWorkingDirectory(this.id, directory);
  }

  /**
   * Run text or content blocks through the native router to quiescence.
   *
   * Returns the run's events even on failure; the caller decides whether an
   * unused `finishReason` is an error (the controller maps it with
   * `responseText`).
   */
  async run(input: string | ContentBlock[], options: AgentRunOptions = {}): Promise<RunResult> {
    await this.harness.start();
    const subscription = this.client.subscribeSessionNotifications(this.id);
    try {
      const response = await this.client.query(this.id, input, {
        timeZone: options.timeZone,
        subscription,
      });
      if (isCommandExecution(response)) {
        return await this.runCommand(response, subscription, options.onNotification);
      }
      return await this.runPrompt(response, subscription, options.onNotification);
    } finally {
      subscription.close();
    }
  }

  private async runPrompt(
    messageId: string,
    subscription: NotificationSubscription,
    onNotification?: (notification: Notification) => void,
  ): Promise<RunResult> {
    const activity = new RunActivity(this.id, 'prompt', messageId);
    for (;;) {
      const notification = await subscription.next();
      if (!activity.record(notification, onNotification)) continue;
      if (
        notification.method === 'session.status' &&
        notification.payload.sessionId === this.id &&
        notification.payload.status === 'idle'
      ) {
        break;
      }
    }
    return activity.result();
  }

  private async runCommand(
    execution: CommandExecution,
    subscription: NotificationSubscription,
    onNotification?: (notification: Notification) => void,
  ): Promise<RunResult> {
    const activity = new RunActivity(this.id, 'command', execution.commandId);
    for (;;) {
      const notification = await subscription.next();
      const completed = completedCommand(notification, this.id, execution);
      if (completed) {
        // Failure completion can precede handler settlement; drain the queued
        // lifecycle so `command/done` is recorded before building the result.
        while (!activity.commandDone) {
          let queued: Notification;
          try {
            queued = await subscription.next(0);
          } catch (error) {
            if (error instanceof TimeoutError) break;
            throw error;
          }
          activity.record(queued, onNotification);
        }
        return activity.result(completed);
      }
      activity.record(notification, onNotification);
    }
  }
}

/** Export the protocol error type so callers can classify malformed frames. */
export { SdkProtocolError };
