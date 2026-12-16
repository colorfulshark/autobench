/**
 * Remote builds on a dedicated builder host, mirroring `remote_build.py`.
 *
 * The build helper (`remote/build_worker.py`) is executed through `python3 -c`
 * so nothing has to be installed beyond Python 3.8+. Every helper invocation is
 * one short-lived SSH connection with a JSON reply, and a lost reply is never
 * mistaken for a failed command: submission is fenced by the `submitted` flag
 * before the `start` RPC, so a lost start acknowledgement switches to watching
 * the original job instead of submitting it twice.
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ConnectionLost, RemoteError } from '../shared/errors.js';
import { sleep, throwIfAborted } from '../shared/async.js';
import { posixJoin } from '../shared/paths.js';
import { shellJoin } from '../shared/shell.js';
import { SshConnection, type SftpSession, type RemoteCallOptions } from '../ssh/client.js';
import { validateBuilder, COMMAND_TIMEOUT, type Builder, type Software } from './models.js';
import { validateSSHConfig } from '../core/config/index.js';
import type { PolicyConfig, SSHConfig } from '../core/config/types.js';

/** Progress updates are keyword-style, like the Python callable. */
export interface ProgressUpdate {
  phase?: string;
  chunk?: Buffer;
  submitted?: boolean;
  recoverable?: boolean;
  build_id?: string;
  work_dir?: string;
  remote_started?: number;
  remote_ended?: number;
  log_incomplete?: boolean;
  exit_code?: number;
  sync?: Record<string, number>;
  git_commit?: string | null;
  transfer_index?: number;
  transfer_source?: string;
  transfer_target?: string;
  transfer_bytes?: number;
  transfer_count?: number;
  transfer_size?: number;
  transferred?: number;
  retry_error?: string;
  [key: string]: unknown;
}

export type Progress = (update: ProgressUpdate) => void;

/**
 * Source synchronisation is injected: `source_sync.ts` owns rsync/git/scp and
 * is wired in by the caller. Everything else in this module is transport only.
 */
export interface SyncTransferArgs {
  connection: SshConnection;
  sftp: SftpSession;
  source: string;
  /** Absolute remote job directory (`<root>/jobs/<runId>`). */
  job: string;
  /** Local scratch directory for manifests and transfer temp files. */
  directory: string;
  software: Software;
  protected: Set<string>;
  info: Record<string, unknown>;
  progress: Progress;
  requireCleanGit: boolean;
  signal?: AbortSignal;
}

export type SyncTransfer = (args: SyncTransferArgs) => Promise<void>;

/** `sha256(name)[:16]`, the stable directory key used in the remote layout. */
export function key(name: string | { toString(): string }): string {
  return createHash('sha256').update(String(name)).digest('hex').slice(0, 16);
}

const HELPER = readFileSync(new URL('../../remote/build_worker.py', import.meta.url), 'utf8');

/** `models.ts` takes the SSH validator as a parameter to stay config-agnostic. */
function validateBuilderModel(builder: Builder): Builder {
  return validateBuilder(builder, [], (value) => validateSSHConfig(value));
}

const REQUIRED_FIELDS: Record<string, readonly string[]> = {
  probe: ['root', 'free', 'python', 'bash'],
  prepare: ['root', 'dirty', 'manifest', 'tools'],
  start: ['pid'],
  check: ['id', 'phase'],
  cancel: ['id', 'phase', 'ended'],
  discard: ['discarded'],
  latest: ['id', 'root'],
};

function replyError(action: string, result: { stderr: string }): Error {
  if (action === 'start') {
    // The worker may be running even if its acknowledgement was truncated.
    // RemoteBuild.run will watch this job instead of submitting it again.
    return new ConnectionLost('未收到有效的远程构建启动回执');
  }
  return new RemoteError(
    `构建助手响应异常，请检查 Python 3 和登录环境：${result.stderr.slice(-1024)}`,
  );
}

/**
 * Run one build-helper action over a single command channel.
 *
 * `conn.exec` is used instead of a long-lived connection because the helper is
 * stateless: workspace locking and job lifetime live in the helper itself.
 */
export async function rpc(
  connection: SshConnection,
  action: string,
  root: string,
  runId = '',
  options: RemoteCallOptions = {},
): Promise<Record<string, unknown>> {
  const command = shellJoin([
    'python3',
    '-c',
    HELPER,
    action,
    String(root),
    runId,
    String(COMMAND_TIMEOUT),
  ]);
  const result = await connection.exec(command, { ...options, timeoutMs: 60_000 });
  if (result.code === null || result.code === -1) {
    throw new ConnectionLost('远程构建助手连接中断');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch {
    throw replyError(action, result);
  }
  const required = REQUIRED_FIELDS[action];
  if (required === undefined) {
    throw new RemoteError('构建助手响应异常，请检查 Python 3 和登录环境：未知操作');
  }
  let reply: Record<string, unknown> | null = null;
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    const hasError = Boolean(record.error);
    if (hasError || required.every((field) => field in record)) reply = record;
  }
  if (reply === null) throw replyError(action, result);
  if (reply.error) throw new RemoteError(`远程构建助手：${describeError(reply.error)}`);
  return reply;
}

/** `probe` and an SFTP write/read round trip against the builder workspace. */
export async function probeBuilder(
  builder: Builder,
  policy: PolicyConfig,
): Promise<Record<string, unknown>> {
  const valid = validateBuilderModel(builder);
  const connection = await SshConnection.open(valid.ssh, policy, valid.name);
  try {
    const result = await rpc(connection, 'probe', valid.root);
    const root = String(result.root);
    const sftp = await connection.sftp();
    try {
      const probe = posixJoin(root, `.probe-${randomBytes(16).toString('hex')}`);
      await sftp.writeFile(probe, Buffer.from('test'), 0o600);
      try {
        const read = await sftp.readFile(probe);
        if (!read.equals(Buffer.from('test'))) throw new RemoteError('SFTP 文件校验失败');
      } finally {
        await sftp.remove(probe);
      }
    } finally {
      await sftp.close();
    }
    return result;
  } finally {
    connection.close();
  }
}

/** The builder-side SSH client: a connection factory plus its effective config. */
export interface BuilderClient {
  readonly ssh: SSHConfig;
  readonly policy: PolicyConfig;
  connection(): Promise<SshConnection>;
}

export class BuilderConnection implements BuilderClient {
  constructor(
    readonly builder: Builder,
    readonly policy: PolicyConfig,
  ) {}

  get ssh(): SSHConfig {
    return this.builder.ssh;
  }

  connection(): Promise<SshConnection> {
    // One authenticated connection per helper invocation; no pool keeps stale
    // failures alive, matching the Python `SSHClient.connection()` contract.
    return SshConnection.open(this.builder.ssh, this.policy, this.builder.name);
  }
}

export interface RemoteBuildOptions {
  requireCleanGit?: boolean;
  /** Retry only the connection step, never prepare/upload/start as a unit. */
  retryConnect?: (connect: () => Promise<SshConnection>) => Promise<SshConnection>;
  transfer: SyncTransfer;
}

/** Safe SFTP read window; see `readOutput` for why this is below 256 KiB. */
const MAX_OUTPUT_WINDOW = 128 * 1024;

export interface BuildState {
  id?: unknown;
  phase?: unknown;
  started?: unknown;
  ended?: unknown;
  exit_code?: unknown;
  error?: unknown;
  cancelled?: unknown;
}

export class RemoteBuild {
  client: BuilderClient;
  root: string;
  readonly software: Software;
  runId: string;
  readonly progress: Progress;
  readonly requireCleanGit: boolean;
  private readonly retryConnect?: RemoteBuildOptions['retryConnect'];
  private readonly transfer: SyncTransfer;
  private readonly policy: PolicyConfig;
  offset = 0;
  submitted = false;
  disconnectedAt: number | null = null;

  constructor(
    builder: Builder,
    policy: PolicyConfig,
    project: string,
    software: Software,
    runId: string,
    progress: Progress,
    options: RemoteBuildOptions,
  ) {
    const valid = validateBuilderModel(builder);
    this.policy = policy;
    this.client = new BuilderConnection(valid, policy);
    this.root = posixJoin(valid.root, key(project), key(software.name));
    this.software = software;
    this.runId = runId;
    this.progress = progress;
    this.requireCleanGit = options.requireCleanGit ?? false;
    this.retryConnect = options.retryConnect;
    this.transfer = options.transfer;
  }

  get job(): string {
    return posixJoin(this.root, 'jobs', this.runId);
  }

  private get sourceDirectory(): string {
    return posixJoin(this.root, 'src');
  }

  /** Environment exported to the build and deployment commands. */
  environment(): Record<string, string> {
    const ssh = this.client.ssh;
    return {
      AUTOBENCH_BUILD_HOST: ssh.host,
      AUTOBENCH_BUILD_PORT: String(ssh.port),
      AUTOBENCH_BUILD_USER: ssh.username,
      AUTOBENCH_BUILD_DIR: this.sourceDirectory,
      AUTOBENCH_BUILD_ID: this.runId,
    };
  }

  /** Recover the last successful build id instead of trusting local state. */
  async latest(): Promise<void> {
    const connection = await this.client.connection();
    try {
      const result = await rpc(connection, 'latest', this.root);
      this.root = String(result.root);
      const id = String(result.id);
      if (!/^[a-f0-9]{32}$/.test(id)) {
        throw new RemoteError('远程工作目录中的构建 ID 无效，已停止部署');
      }
      this.runId = id;
      this.progress({ build_id: this.runId, work_dir: this.sourceDirectory });
    } finally {
      connection.close();
    }
  }

  /**
   * Prepare the staging directory, upload sources and start the worker.
   *
   * Submission is deliberately not idempotent: once `submitted` is set, a lost
   * reply must be reconciled by watching the original job.
   */
  async submit(source: string, protectedPaths: Set<string>, signal?: AbortSignal): Promise<void> {
    this.progress({ phase: 'connecting' });
    const connect = (): Promise<SshConnection> => this.client.connection();
    const connection = this.retryConnect ? await this.retryConnect(connect) : await connect();
    try {
      throwIfAborted(signal);
      this.progress({ phase: 'syncing' });
      const info = await rpc(connection, 'prepare', this.root, this.runId);
      this.root = String(info.root);
      this.progress({ phase: 'syncing', work_dir: this.sourceDirectory });
      try {
        throwIfAborted(signal);
        await this.upload(connection, source, protectedPaths, info, signal);
        throwIfAborted(signal);
      } catch (error) {
        // Only this run's staging directory exists before submission. Discard it
        // so a retry does not inherit a half-uploaded manifest.
        try {
          await rpc(connection, 'discard', this.root, this.runId);
        } catch {
          // The job may already be gone or the connection may have dropped.
        }
        throw error;
      }
      // Once submission is possible, never repeat it, even if its SSH reply is lost.
      this.submitted = true;
      this.progress({ submitted: true });
      try {
        await rpc(connection, 'start', this.root, this.runId);
      } catch (error) {
        if (error instanceof RemoteError) {
          this.progress({ recoverable: false });
        }
        throw error;
      }
    } finally {
      connection.close();
    }
  }

  /** Upload transferred sources, the helper and the build script. */
  async upload(
    connection: SshConnection,
    source: string,
    protectedPaths: Set<string>,
    info: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const sftp = await connection.sftp();
    try {
      // The Python implementation created the state directory here; a machine
      // resume can point at a state directory that has not been used yet.
      const stateDir = resolveStateDir(this.policy.state_dir);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const directory = mkdtempSync(path.join(stateDir, 'build-'));
      try {
        await this.transfer({
          connection,
          sftp,
          source,
          job: this.job,
          directory,
          software: this.software,
          protected: protectedPaths,
          info,
          progress: this.progress,
          requireCleanGit: this.requireCleanGit,
          signal,
        });
      } catch (error) {
        if (isFilesystemError(error)) {
          throw new RemoteError(
            `${this.software.sync_method} 同步源码失败：${errorMessage(error)}`,
            {
              cause: error,
            },
          );
        }
        throw error;
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
      throwIfAborted(signal);
      await sftp.writeFile(posixJoin(this.job, 'worker.py'), Buffer.from(HELPER, 'utf8'), 0o600);
      await sftp.writeFile(
        posixJoin(this.job, 'script'),
        Buffer.from(this.software.build_command, 'utf8'),
        0o600,
      );
    } finally {
      await sftp.close();
    }
  }

  /**
   * Stream the build log incrementally. One stat+range read per iteration
   * leaves no parallel SFTP tasks behind when the build is cancelled.
   */
  async readOutput(sftp: SftpSession, state: BuildState): Promise<void> {
    if (state.phase !== 'building') return;
    const output = posixJoin(this.job, 'output');
    const stats = await sftp.stat(output);
    if (stats === null || !stats.isFile()) return;
    const size = Number(stats.size);
    if (size <= this.offset) return;
    // Read exactly to the size observed now; the next poll picks up new output.
    // Windows stay below 256 KiB: several SFTP servers advertise a maximum read
    // length that is larger than the packet limit they actually accept.
    while (this.offset < size) {
      const length = Math.min(MAX_OUTPUT_WINDOW, size - this.offset);
      await sftp.downloadRange(output, this.offset, length, (chunk) => {
        this.offset += chunk.length;
        this.progress({ chunk });
      });
    }
  }

  /** The worker always reports either an error string or an integer status. */
  exitCode(state: BuildState): number {
    if (state.error) throw new RemoteError(describeError(state.error));
    if (typeof state.exit_code !== 'number') {
      throw new RemoteError('远程构建助手未返回退出码');
    }
    return state.exit_code;
  }

  /** Ask the worker to stop and confirm that it ended; never deploys blindly. */
  async cancel(): Promise<number | null> {
    let state: BuildState | null = null;
    let confirmed = false;
    let connection: SshConnection | null = null;
    try {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), 20_000);
      try {
        connection = await this.client.connection();
        const reply = await rpc(connection, 'cancel', this.root, this.runId, {
          signal: timeout.signal,
        });
        state = reply;
        if (
          state.id !== this.runId ||
          !['syncing', 'building'].includes(String(state.phase)) ||
          typeof state.ended !== 'number'
        ) {
          throw new RemoteError('远程任务状态不匹配');
        }
        this.progress({ phase: String(state.phase), remote_ended: state.ended });
        confirmed = true;
        const sftp = await connection.sftp();
        try {
          await this.readOutput(sftp, state);
        } finally {
          await sftp.close();
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      if (!confirmed) {
        throw new RemoteError(
          `无法确认远程任务已停止，请在构建服务器核实任务 ${this.runId}。不会继续部署。`,
          { cause: error },
        );
      }
      this.progress({ log_incomplete: true });
    } finally {
      connection?.close();
    }
    if (state === null) return null;
    return state.cancelled ? null : this.exitCode(state);
  }

  /**
   * Poll `status.json` until the build ends. Missing status files are retried a
   * bounded number of times so a lost submission shows the helper log instead of
   * hanging forever.
   */
  async watch(connection: SshConnection, signal?: AbortSignal): Promise<number> {
    const sftp = await connection.sftp();
    try {
      let lastCheck = performance.now();
      let missing = 0;
      for (;;) {
        throwIfAborted(signal);
        const statusPath = posixJoin(this.job, 'status.json');
        let state: BuildState | null = null;
        const read = await readStatusFile(sftp, statusPath);
        if (read === null) {
          missing += 1;
          if (missing > 10) {
            let diagnostic = '';
            const helperLog = posixJoin(this.job, 'helper.log');
            if (await sftp.exists(helperLog)) {
              diagnostic = (await sftp.readFile(helperLog)).subarray(0, 4096).toString('utf8');
            }
            throw new RemoteError(
              '未找到远程任务状态，提交结果未知，已停止部署。' +
                (diagnostic || `请检查 ${this.job}/helper.log`),
            );
          }
          await sleep(300, signal);
          continue;
        }
        try {
          const parsed = JSON.parse(read) as unknown;
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new TypeError('status is not an object');
          }
          state = parsed as BuildState;
        } catch (error) {
          throw new RemoteError('远程构建助手返回了无效的状态文件', { cause: error });
        }
        const phase = String(state.phase);
        if (state.id !== this.runId || !['syncing', 'building'].includes(phase)) {
          throw new RemoteError('远程任务状态不匹配');
        }
        this.progress({ phase, remote_started: state.started as number });
        await this.readOutput(sftp, state);
        this.disconnectedAt = null;
        if (state.ended !== undefined) {
          this.progress({ remote_ended: Number(state.ended), recoverable: false });
          if (state.cancelled) throw new RemoteError('远程构建已取消');
          return this.exitCode(state);
        }
        if (performance.now() - lastCheck > 30_000) {
          await rpc(connection, 'check', this.root, this.runId);
          lastCheck = performance.now();
        }
        await sleep(Math.min(1, Math.max(0.2, this.policy.poll_interval)) * 1000, signal);
      }
    } finally {
      await sftp.close();
    }
  }

  /**
   * Submit (unless resuming), then watch with connection-level reconnects. The
   * remote job is never cancelled from here; only tracking is re-established.
   */
  async run(
    source: string,
    protectedPaths: Set<string>,
    resume = false,
    signal?: AbortSignal,
  ): Promise<number> {
    if (!resume) {
      try {
        await this.submit(source, protectedPaths, signal);
      } catch (error) {
        if (!(error instanceof ConnectionLost) || !this.submitted) throw error;
      }
    }
    for (;;) {
      let connection: SshConnection | null = null;
      try {
        throwIfAborted(signal);
        connection = await this.client.connection();
        throwIfAborted(signal);
        return await this.watch(connection, signal);
      } catch (error) {
        if (!(error instanceof ConnectionLost)) throw error;
        this.progress({ phase: 'reconnecting' });
        if (this.disconnectedAt === null) this.disconnectedAt = Date.now() / 1000;
        if (Date.now() / 1000 - this.disconnectedAt >= this.policy.reconnect_timeout) {
          throw new RemoteError('重连超时，远程任务可能仍在运行。请恢复跟踪以确认结果。', {
            cause: error,
          });
        }
        await sleep(Math.min(3, Math.max(0.1, this.policy.poll_interval)) * 1000, signal);
      } finally {
        connection?.close();
      }
    }
  }
}

function resolveStateDir(stateDir: string): string {
  if (stateDir === '~') return homedir();
  if (stateDir.startsWith('~/')) return path.join(homedir(), stateDir.slice(2));
  return path.resolve(stateDir);
}

/** Read `status.json`; `null` means it does not exist yet. */
async function readStatusFile(sftp: SftpSession, file: string): Promise<string | null> {
  const SFTP_NO_SUCH_FILE = 2;
  const handle = await new Promise<Buffer | null>((resolve, reject) => {
    sftp.wrapper.open(file, 'r', (error, result) => {
      if (error) {
        if ((error as { code?: unknown }).code === SFTP_NO_SUCH_FILE) resolve(null);
        else reject(error);
        return;
      }
      resolve(result);
    });
  });
  if (handle === null) return null;
  try {
    const buffer = Buffer.alloc(16384);
    const read = await new Promise<number>((resolve, reject) => {
      sftp.wrapper.read(handle, buffer, 0, buffer.length, 0, (error, bytes) =>
        error ? reject(error) : resolve(bytes),
      );
    });
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    await new Promise<void>((resolve) => sftp.wrapper.close(handle, () => resolve()));
  }
}

function isFilesystemError(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The helper reports failures as a string; anything else is stringified safely. */
function describeError(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}
