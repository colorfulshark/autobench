/**
 * Session lifecycle for one AutoBench task.
 *
 * Ported from `harness.py:session()` and `harness.py:ask()`. Each controller
 * task gets:
 *
 * - a temporary directory holding the profile patch and the private controller
 *   socket;
 * - private `workspace/` and `sdk-home/` directories under the task root, so no
 *   runtime state leaks between tasks or into `$HOME`;
 * - an MCP client row mounted only when a dispatcher exists, because the isolated
 *   model probe must not be able to run tools.
 *
 * The controller owns operations already started, so a disconnected MCP client
 * only drops its reply; it never cancels the job (`PrivateSocketServer`).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { privateDir } from '../../core/storage/locks.js';
import { TimeoutError } from '../../shared/async.js';
import { DeepSeekHarness, type HarnessSession } from './harness.js';
import {
  API_KEY_REQUIRED,
  DEPENDENCY_ERROR,
  MODEL_REQUEST_ERROR,
  MODEL_TIMEOUT_ERROR,
  PERMISSION_ERROR,
  SESSION_START_ERROR,
} from './messages.js';
import { HarnessError } from './errors.js';
import { defaultMcpArgs } from './launcher.js';
import { profile } from './profile.js';
import { available, runtimePath } from './runtime.js';
import { responseText } from './result.js';
import { PrivateSocketServer, type ControllerDispatcher } from './socket.js';
import type { JsonObject, ModelSettings, Notification, RunResult } from './types.js';

/** 90-second budget for the model-connection probe (`ask`). */
export const ASK_TIMEOUT_MS = 90_000;

/** Answer to one runtime question batch, in the controller's snake_case shape. */
export interface QuestionAnswer {
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
}

/** Request shape handed to `onQuestion`, mirroring the Python SDK's model fields. */
export interface SessionQuestion {
  request_id: string;
  session_id: string;
  questions: JsonObject[];
}

export interface SessionOptions {
  /** Controller dispatcher; enables the private MCP socket when present. */
  dispatch?: ControllerDispatcher;
  /** Restore the persisted session instead of starting a fresh one. */
  resume?: boolean;
  onCompact?: () => void;
  onTool?: (sessionId: string, event: JsonObject) => void;
  onMessage?: (text: string) => void;
  /** Human-in-the-loop answerer; only wired when a dispatcher exists. */
  onQuestion?: (request: SessionQuestion, signal: AbortSignal) => Promise<QuestionAnswer>;
  /** MCP launch override; default is `node <dist>/performance/mcp/main.js <socket>`. */
  mcp?: { command: string; args: string[] };
}

/** A live harness session with an optional controller dispatcher. */
export interface SessionHandle {
  /** Run one prompt and return its user-facing text. */
  run(prompt: string): Promise<string>;
  /** The runtime session id. */
  readonly key: string;
  /** Stop the runtime and MCP server, then remove the temporary directory. */
  close(): Promise<void>;
}

/** Launch one AutoBench harness session. */
export async function openSession(
  settings: ModelSettings,
  root: string,
  key: string,
  options: SessionOptions = {},
): Promise<SessionHandle> {
  if (!available()) {
    throw new HarnessError(DEPENDENCY_ERROR);
  }
  if (!settings.api_key) {
    throw new HarnessError(API_KEY_REQUIRED);
  }
  const temporary = await mkdtemp(path.join(tmpdir(), 'ab-mcp-'));
  const workspace = privateDir(path.join(root, 'workspace'));
  const sdkHome = privateDir(path.join(root, 'sdk-home'));
  const socketPath = options.dispatch ? path.join(temporary, 'agent.sock') : null;
  const patchPath = path.join(temporary, 'profile.yml');
  const mcp =
    options.dispatch && socketPath
      ? (options.mcp ?? { command: process.execPath, args: defaultMcpArgs(socketPath) })
      : undefined;
  profile(patchPath, { socket: socketPath, mcp });
  let server: PrivateSocketServer | undefined;
  let harness: DeepSeekHarness | undefined;
  try {
    if (options.dispatch && socketPath) {
      server = await PrivateSocketServer.listen(socketPath, options.dispatch);
    }
    harness = new DeepSeekHarness({
      provider: settings.provider ?? 'deepseek-official',
      model: settings.model,
      reasoningEffort: settings.reasoning_effort ?? null,
      maxTokens: settings.max_tokens ?? null,
      baseUrl: settings.base_url ?? null,
      apiKey: settings.api_key,
      cwd: workspace,
      runtimeCwd: workspace,
      dshBin: runtimePath(),
      profile: 'sdk-preset',
      patches: [patchPath],
      dshHome: sdkHome,
      onUserQuestion:
        options.onQuestion && options.dispatch
          ? (request, signal) =>
              options.onQuestion!(
                {
                  request_id: request.requestId,
                  session_id: request.sessionId,
                  questions: request.questions,
                },
                signal,
              )
          : undefined,
    });
    const session = await startOrResume(harness, key, options);
    const observe = observer(key, options);
    const run = async (prompt: string): Promise<string> => {
      let result: RunResult;
      try {
        result = await session.run(prompt, { onNotification: observe });
      } catch {
        // Mirrors `harness.py:run`: transport, protocol and observer failures all
        // collapse into one actionable message, so no wire content leaks.
        throw new HarnessError(MODEL_REQUEST_ERROR);
      }
      // Error mapping happens outside the catch: its Chinese text is the reply.
      return responseText(result);
    };
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      try {
        await server?.close();
      } finally {
        try {
          await harness?.close();
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      }
      server = undefined;
      harness = undefined;
    };
    return { run, key, close };
  } catch (error) {
    await server?.close().catch(() => undefined);
    await harness?.close().catch(() => undefined);
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Start a fresh session, apply full access, or resume the persisted one. */
async function startOrResume(
  harness: DeepSeekHarness,
  key: string,
  options: SessionOptions,
): Promise<HarnessSession> {
  try {
    if (options.resume) {
      return await harness.resumeSession(key, { permission_mode: 'danger-full-access' });
    }
    const session = await harness.startSession(key);
    if (options.dispatch) {
      const permission = await session.run('/permission danger-full-access');
      if (permission.finishReason !== 'completed') throw new HarnessError(PERMISSION_ERROR);
    }
    return session;
  } catch (error) {
    // A missing/occupied session log, an unsupported preset or a missing
    // `sdk-preset` profile all fail here; one actionable message covers them.
    // `PERMISSION_ERROR` is reported verbatim; everything else collapses into
    // the session-start message.
    if (error instanceof HarnessError && error.message === PERMISSION_ERROR) throw error;
    throw new HarnessError(SESSION_START_ERROR);
  }
}

/** Build the notification observer equivalent to `harness.py:observe()`. */
function observer(key: string, options: SessionOptions): (notification: Notification) => void {
  return (notification) => {
    if (notification.method !== 'session.event') return;
    const payload = notification.payload;
    const event = isObject(payload.event) ? payload.event : {};
    const type = typeof event.type === 'string' ? event.type : undefined;
    if (options.onTool && (type === 'tool/call' || type === 'tool/result')) {
      options.onTool(typeof payload.sessionId === 'string' ? payload.sessionId : '', event);
    }
    if (payload.sessionId !== key) return;
    if (options.onMessage && type === 'assistant/message') {
      // Only completed public text blocks, never reasoning or tool inputs.
      const data = isObject(event.data) ? event.data : {};
      const message = isObject(data.message) ? data.message : {};
      const content = Array.isArray(message.content) ? message.content : [];
      const text = content
        .filter(isObject)
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('');
      if (text.trim()) options.onMessage(text);
    }
    if (options.onCompact && type === 'compaction/end') options.onCompact();
  };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Run `body` with a session and always close it.
 *
 * The async-context-manager equivalent of `async with harness.session(...)`.
 */
export async function withSession<T>(
  settings: ModelSettings,
  root: string,
  key: string,
  options: SessionOptions,
  body: (run: (prompt: string) => Promise<string>) => Promise<T>,
): Promise<T> {
  const session = await openSession(settings, root, key, options);
  try {
    return await body((prompt) => session.run(prompt));
  } finally {
    await session.close();
  }
}

/**
 * Probe the model connection with a 90-second budget.
 *
 * Mirrors `harness.py:ask`: an isolated temp directory, the tool-free probe
 * persona, and no dispatcher, so the probe can never touch the machine.
 */
export async function ask(settings: ModelSettings, prompt: string): Promise<string> {
  const temporary = await mkdtemp(path.join(tmpdir(), 'ab-model-'));
  const sessionPromise = openSession(settings, temporary, 'preview');
  let handle: SessionHandle | undefined;
  try {
    handle = await Promise.race([sessionPromise, timeoutAfter(ASK_TIMEOUT_MS)]);
    try {
      return await Promise.race([handle.run(prompt), timeoutAfter(ASK_TIMEOUT_MS)]);
    } finally {
      await handle.close();
    }
  } catch (error) {
    // A session that lost the race still exists; wait for it and close it so no
    // runtime outlives the probe. Closing has its own bounded budget.
    if (!handle) {
      await sessionPromise.then(
        (late) => late.close(),
        () => undefined,
      );
    }
    if (error instanceof TimeoutError) throw new HarnessError(MODEL_TIMEOUT_ERROR);
    throw error;
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Reject with the probe timeout error; the timer never keeps the loop alive. */
function timeoutAfter(ms: number): Promise<never> {
  return new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(MODEL_TIMEOUT_ERROR)), ms);
    timer.unref?.();
  });
}

/** Convert a `RunResult` to text using the shared error mapping. */
export function runText(result: RunResult): string {
  return responseText(result);
}

/**
 * Alias matching the Python entry point `harness.session(...)`.
 *
 * The caller awaits it and closes the handle in `finally`, which is the direct
 * translation of `async with harness.session(...) as run:`. `withSession` wraps
 * that for call sites that can use a callback.
 */
export const session = openSession;
