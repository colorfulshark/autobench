/**
 * Stream each build artifact to the SSH session holding the target reservation.
 *
 * Mirrors `deploy_files.py`: the artifact is packed with `tar` on the builder
 * (remote workspace) or on the controller host (local build) and unpacked by a
 * single command on the target, so the deployment lock channel is the only
 * target-side resource. Both stderr streams are drained concurrently and both
 * exit statuses are checked; a lost exit status is always reported as
 * `UncertainSubmission`, never as success.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { ClientChannel } from 'ssh2';
import { Cancelled, ConnectionLost, RemoteError, UncertainSubmission } from '../shared/errors.js';
import { posixJoin } from '../shared/paths.js';
import { shellQuote } from '../shared/shell.js';
import { shellPath, COMMAND_TIMEOUT, type DeployFile } from './models.js';
import { rpc, type Progress, type RemoteBuild } from './remote_build.js';
import type { SshConnection } from '../ssh/client.js';

const HOME_PREFIXES = new Set(['~', '$HOME', '${HOME}']);

/** A streaming archive on either side, with an exit status that may be absent. */
export interface SenderProcess {
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Exit status if already known; `null` while running or if it never arrived. */
  returncode(): number | null;
  /** Resolves with the exit status, or `null` when the peer vanished. */
  readonly closed: Promise<number | null>;
  /**
   * Resolves as soon as `terminate()` is called. Cleanup after an abandoned
   * transfer must not wait for a peer status that will never be observed.
   */
  readonly interrupted: Promise<void>;
  /** Kill/close the packer; safe to call more than once. */
  terminate(): void;
}

/** The target-side extractor: `mkdir -p ... && exec tar -xzf - ...`. */
export interface ReceiverProcess {
  readonly stdin: Writable;
  readonly stderr: Readable;
  /** Aborted as soon as the receiver channel closes, so writes stop promptly. */
  readonly broken: AbortSignal;
  returncode(): number | null;
  readonly closed: Promise<number | null>;
  writeEof(): void;
  close(): void;
}

type ExitableChannel = ClientChannel & {
  once(event: 'exit', listener: (code: number | null) => void): void;
};

function trackExit(
  channel: ClientChannel,
  set: (code: number | null) => void,
): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    (channel as ExitableChannel).once('exit', (code: number | null) => {
      // `exit-status` is optional: only a numeric status proves a clean exit.
      if (typeof code === 'number') set(code);
      resolve(null);
    });
    channel.once('close', () => resolve(null));
    channel.once('error', () => resolve(null));
  });
}

/** Remote sender: `exec tar` over the builder's authenticated connection. */
class ChannelSender implements SenderProcess {
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly closed: Promise<number | null>;
  readonly interrupted: Promise<void>;
  private code: number | null = null;
  private readonly stop = createDeferred<void>();

  constructor(private readonly channel: ClientChannel) {
    this.stdout = channel;
    this.stderr = channel.stderr;
    this.interrupted = this.stop.promise;
    this.closed = trackExit(channel, (code) => {
      this.code = code;
    }).then(() => this.code);
  }

  returncode(): number | null {
    return this.code;
  }

  terminate(): void {
    this.stop.resolve();
    // A paused stream never emits `end`, and ssh2 then never emits `close`
    // either, so `closed` above also settles on `exit`. Resume first so the
    // buffered output drains and the channel can be torn down normally.
    try {
      this.channel.resume();
    } catch {
      // Already destroyed.
    }
    try {
      this.channel.close();
    } catch {
      // Already closed.
    }
    try {
      this.channel.destroy();
    } catch {
      // Already destroyed.
    }
  }
}

class ChannelReceiver implements ReceiverProcess {
  readonly stdin: Writable;
  readonly stderr: Readable;
  readonly broken: AbortSignal;
  readonly closed: Promise<number | null>;
  private readonly controller = new AbortController();
  private code: number | null = null;

  constructor(private readonly channel: ClientChannel) {
    this.stdin = channel;
    this.stderr = channel.stderr;
    this.broken = this.controller.signal;
    // tar's stdout is unused: drain it so the SSH window never stalls.
    channel.on('data', () => undefined);
    this.closed = trackExit(channel, (code) => {
      this.code = code;
    }).then(() => {
      this.controller.abort();
      return this.code;
    });
  }

  returncode(): number | null {
    return this.code;
  }

  writeEof(): void {
    // `end()` flushes Node's writable buffer and only then sends channel EOF.
    // Calling `channel.eof()` directly would emit EOF ahead of queued data and
    // silently truncate the tar stream on the target side.
    try {
      this.stdin.end();
    } catch {
      // Already gone; the caller checks the exit status next.
    }
  }

  close(): void {
    try {
      this.channel.close();
    } catch {
      // Already closed.
    }
  }
}

class LocalSender implements SenderProcess {
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly closed: Promise<number | null>;
  readonly interrupted: Promise<void>;
  private code: number | null = null;
  private readonly stop = createDeferred<void>();

  constructor(private readonly child: ChildProcess) {
    this.stdout = child.stdout as Readable;
    this.stderr = child.stderr as Readable;
    this.interrupted = this.stop.promise;
    this.closed = new Promise<number | null>((resolve) => {
      child.once('close', (code: number | null) => {
        this.code = code;
        resolve(code);
      });
    });
  }

  returncode(): number | null {
    return this.code;
  }

  terminate(): void {
    this.stop.resolve();
    // The packer runs in its own session: signal the group so no writer remains.
    try {
      if (this.child.pid !== undefined) process.kill(-this.child.pid, 'SIGKILL');
    } catch {
      // Already reaped.
    }
  }
}

/** Split a POSIX path into non-empty components. */
function parts(value: string): string[] {
  return value.split('/').filter((part) => part !== '');
}

/**
 * Open a tar packer for one deployment source and close it afterwards.
 *
 * A remote builder reuses its authenticated connection; a local build spawns a
 * local `tar` in a new session so cancellation can signal the whole group.
 */
export async function archive<T>(
  builder: SshConnection | null,
  base: string,
  source: string,
  use: (sender: SenderProcess) => Promise<T>,
): Promise<T> {
  const sourceParts = parts(source);
  const homeRelative = sourceParts[0] !== undefined && HOME_PREFIXES.has(sourceParts[0]);
  const full = homeRelative ? source : posixJoin(base, source);
  const fullParts = parts(full);
  const name = fullParts[fullParts.length - 1] ?? '';
  const joinedParent = fullParts.slice(0, -1).join('/');
  // `parts` drops the leading slash, so restore it for absolute paths.
  const parent = joinedParent === '' ? '/' : `${full.startsWith('/') ? '/' : ''}${joinedParent}`;
  if (builder) {
    const command = `exec tar -C ${shellPath(parent)} -czf - -- ${shellQuote(name)}`;
    const channel = await builder.openChannel(command);
    const sender = new ChannelSender(channel);
    try {
      return await use(sender);
    } finally {
      if (sender.returncode() === null) sender.terminate();
      try {
        channel.end();
      } catch {
        // Already closed.
      }
      // `terminate()` settles `interrupted`, so a cancelled transfer never
      // waits for an exit status the peer will not report.
      await Promise.race([sender.closed, sender.interrupted, withSleep(TEARDOWN_TIMEOUT_MS)]);
    }
  }
  // Only the leading home marker expands; every other character is literal.
  const localParent = homeRelative ? path.join(homedir(), ...fullParts.slice(1, -1)) : parent;
  const child = spawn('tar', ['-C', localParent, '-czf', '-', '--', name], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const sender = new LocalSender(child);
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', (error: Error) =>
      reject(new RemoteError(`本机无法启动 tar：${error.message}`, { cause: error })),
    );
  });
  try {
    return await use(sender);
  } finally {
    if (sender.returncode() === null) sender.terminate();
    await Promise.race([sender.closed, sender.interrupted, withSleep(TEARDOWN_TIMEOUT_MS)]);
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** The receiver disappeared mid-write; treated like a broken pipe. */
class PipeClosedError extends Error {
  constructor() {
    super('receiver closed before the transfer completed');
    this.name = 'PipeClosedError';
  }
}

function isPipeError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    error instanceof PipeClosedError ||
    code === 'EPIPE' ||
    code === 'ECONNRESET' ||
    code === 'ERR_STREAM_DESTROYED' ||
    code === 'ERR_STREAM_WRITE_AFTER_END'
  );
}

/**
 * Write one chunk with backpressure. ssh2's channel silently ignores writes
 * after the remote side closed, so the receiver-close signal must be able to
 * reject the pending callback; otherwise the pump would hang forever.
 */
function writeChunk(stdin: Writable, data: Buffer, broken: AbortSignal): Promise<void> {
  if (broken.aborted) return Promise.reject(new PipeClosedError());
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      broken.removeEventListener('abort', onBroken);
      if (error) reject(error);
      else resolve();
    };
    const onBroken = (): void => finish(new PipeClosedError());
    broken.addEventListener('abort', onBroken, { once: true });
    // A true return only means more data would fit in the queue.
    stdin.write(data, (error?: Error | null) => finish(error ?? undefined));
  });
}

async function relay(
  sender: SenderProcess,
  receiver: ReceiverProcess,
  progress: Progress,
): Promise<number | null> {
  let sent = 0;
  try {
    for await (const chunk of sender.stdout) {
      const data = chunk as Buffer;
      await writeChunk(receiver.stdin, data, receiver.broken);
      sent += data.length;
      progress({ transfer_bytes: sent });
    }
    if (receiver.broken.aborted) return null;
    receiver.writeEof();
    return sent;
  } catch (error) {
    if (isPipeError(error)) return null;
    throw error;
  }
}

async function logErrors(stream: Readable, prefix: string, progress: Progress): Promise<void> {
  try {
    for await (const chunk of stream) {
      progress({ chunk: Buffer.concat([Buffer.from(prefix, 'utf8'), chunk as Buffer]) });
    }
  } catch {
    // A dropped stderr stream is reported by the exit-status checks.
  }
}

export interface PipeOptions {
  signal?: AbortSignal;
}

/** How long cleanup waits for a terminated packer to report its status. */
const TEARDOWN_TIMEOUT_MS = 5_000;

/** Pending timer that is unref-ed, so vitest can exit before it fires. */
async function withSleep(ms: number): Promise<'timeout'> {
  return new Promise<'timeout'>((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    timer.unref();
  });
}

/**
 * Pump one archive into the target extractor and verify both exit statuses.
 *
 * Cancellation ends the archive before the caller releases the deployment lock:
 * a truncated stream makes tar exit without waiting for more input, and the
 * receiver must confirm its status within 10 seconds or the outcome is unknown.
 */
export async function pipeArchive(
  sender: SenderProcess,
  receiver: ReceiverProcess,
  progress: Progress,
  options: PipeOptions = {},
): Promise<number> {
  const signal = options.signal;
  let abortListener: (() => void) | null = null;
  const abortOutcome = new Promise<'abort'>((resolve) => {
    if (signal?.aborted === true) {
      resolve('abort');
      return;
    }
    abortListener = () => resolve('abort');
    signal?.addEventListener('abort', abortListener, { once: true });
  });
  // Writable emits 'error' after invoking the failed write callback. Keep
  // ownership of that event until the receiver actually closes.
  let writeError: Error | undefined;
  const onWriteError = (error: Error): void => {
    writeError = error;
  };
  receiver.stdin.on('error', onWriteError);
  receiver.stdin.once('close', () => receiver.stdin.off('error', onWriteError));
  const sourceLog = logErrors(sender.stderr, '构建端 tar · ', progress);
  const targetLog = logErrors(receiver.stderr, '目标端 tar · ', progress);
  try {
    const pump = relay(sender, receiver, progress);
    // Never leave an unhandled rejection behind when the receiver exits first.
    void pump.catch(() => undefined);
    const outcome = await Promise.race([
      pump.then((value) => ({ kind: 'pump' as const, value })),
      receiver.closed.then(() => ({ kind: 'extracted' as const })),
      abortOutcome.then(() => ({ kind: 'abort' as const })),
    ]);
    if (outcome.kind === 'abort') {
      // End the archive first: a truncated stream makes tar exit immediately.
      sender.terminate();
      try {
        receiver.writeEof();
        const confirmed = await Promise.race([receiver.closed, withSleep(10_000)]);
        if (confirmed === 'timeout' || receiver.returncode() === null) {
          throw new UncertainSubmission('无法确认文件解压已停止，请检查目标系统');
        }
      } catch (error) {
        if (error instanceof UncertainSubmission) throw error;
        throw new UncertainSubmission('无法确认文件解压已停止，请检查目标系统', {
          cause: error,
        });
      }
      throw new Cancelled();
    }
    const sent = outcome.kind === 'pump' ? outcome.value : null;
    const receiverCode = await receiver.closed;
    await targetLog;
    if (sent !== null) {
      await sender.closed;
      await sourceLog;
      const senderCode = sender.returncode();
      if (senderCode !== 0) {
        throw new RemoteError(`构建端 tar 打包失败，退出码 ${String(senderCode)}`);
      }
    }
    if (receiverCode === null) {
      throw new UncertainSubmission('未收到目标端解压退出码，请核对已传输文件');
    }
    if (receiverCode !== 0) {
      throw new RemoteError(`目标端创建目录或解压失败，退出码 ${String(receiverCode)}`);
    }
    if (writeError && !isPipeError(writeError)) throw writeError;
    if (sent === null || writeError) throw new RemoteError('目标端在传输完成前关闭了连接');
    return sent;
  } finally {
    // Abort listeners on a caller-owned signal must not accumulate.
    if (abortListener !== null) signal?.removeEventListener('abort', abortListener);
    sender.terminate();
    receiver.close();
    await Promise.allSettled([sourceLog, targetLog]);
  }
}

/** Prefix one artifact's failure so the operator can tell which one broke. */
function labelled(label: string, error: unknown): Error {
  if (error instanceof UncertainSubmission) {
    return new UncertainSubmission(`${label} ${error.message}`, { cause: error });
  }
  if (error instanceof RemoteError) {
    return new RemoteError(`${label} ${error.message}`, { cause: error });
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Transfer every configured artifact, one tar stream at a time.
 *
 * A remote build first re-checks that the build id did not change while waiting
 * for the target, so stale artifacts are never deployed.
 */
export async function transferFiles(
  files: DeployFile[],
  source: string,
  remote: RemoteBuild | null,
  target: SshConnection,
  progress: Progress,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const base = remote ? posixJoin(remote.root, 'src') : source;
  progress({ phase: 'transferring', transfer_count: files.length });
  let builder: SshConnection | null = null;
  let current = '';
  try {
    if (remote) {
      builder = await remote.client.connection();
      // The target may have rebooted since the initial workspace check.
      const latest = await rpc(builder, 'latest', remote.root);
      if (latest.id !== remote.runId) {
        throw new RemoteError('等待目标系统期间远程构建产物已更新，已停止部署');
      }
    }
    for (const [index, item] of files.entries()) {
      const position = index + 1;
      current = `[${position}/${files.length}] ${item.source} → ${item.target_dir}`;
      progress({
        transfer_index: position,
        transfer_source: item.source,
        transfer_target: item.target_dir,
        transfer_bytes: 0,
      });
      progress({ chunk: Buffer.from(current + '\n', 'utf8') });
      const dest = shellPath(item.target_dir);
      const command = `mkdir -p -- ${dest} && exec tar -xzf - -C ${dest}`;
      // COMMAND_TIMEOUT is 24h; a deadline is still enforced so a wedged tar
      // can never hold the target reservation indefinitely. A caller cancel and
      // a deadline expiry have very different meanings for the reservation, so
      // they are tracked separately.
      const deadline = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        deadline.abort();
      }, COMMAND_TIMEOUT * 1000);
      timer.unref();
      const forward = (): void => deadline.abort();
      options.signal?.addEventListener('abort', forward, { once: true });
      if (options.signal?.aborted === true) deadline.abort();
      let size: number;
      try {
        size = await archive(builder, base, item.source, async (sender) => {
          const channel = await target.openChannel(command, { signal: deadline.signal });
          const receiver = new ChannelReceiver(channel);
          try {
            return await pipeArchive(sender, receiver, progress, {
              signal: deadline.signal,
            });
          } finally {
            receiver.close();
          }
        });
      } catch (error) {
        // A caller cancel propagates unchanged; only a deadline expiry is an
        // uncertain remote outcome.
        if (error instanceof Cancelled) throw error;
        if (options.signal?.aborted === true && !timedOut) throw new Cancelled();
        if (timedOut) {
          throw new UncertainSubmission(`${current} 传输超时，请核对已传输文件`, {
            cause: error,
          });
        }
        throw labelled(current, error);
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', forward);
      }
      progress({ chunk: Buffer.from(`传输完成，压缩后 ${size} 字节\n`, 'utf8') });
    }
  } catch (error) {
    if (error instanceof ConnectionLost) {
      throw new UncertainSubmission(`部署文件传输中断：${error.message}`, { cause: error });
    }
    throw error;
  } finally {
    builder?.close();
  }
}
