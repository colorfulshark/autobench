/**
 * Remote client extensions used by the scheduler: atomic uploads, staged job
 * submission, resumable artifact download and the deployment lock channel.
 *
 * The Python implementation kept these on `RemoteClient`; they live here so the
 * pure transport stays small and the scheduler contract is explicit.
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  createReadStream,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { posix } from 'node:path';
import type { ClientChannel } from 'ssh2';
import {
  ChecksumError,
  ConnectionLost,
  RemoteError,
  UncertainSubmission,
} from '../shared/errors.js';
import { throwIfAborted } from '../shared/async.js';
import { privateDir } from '../core/storage/locks.js';
import { fileSha256 } from '../core/config/index.js';
import {
  RemoteClient,
  SftpSession,
  type CommandResult,
  type RemoteProbe,
  type SshConnection,
} from '../ssh/client.js';
import { shellJoin, shellQuote } from '../shared/shell.js';

export interface ArtifactInventoryFile {
  path: string;
  size: number;
  sha256: string;
}

export interface ArtifactInventory {
  schema_version: 1;
  files: ArtifactInventoryFile[];
}

/** Validate an artifact inventory received from the remote helper. */
export function validateInventory(inventory: unknown): ArtifactInventoryFile[] {
  if (typeof inventory !== 'object' || inventory === null) {
    throw new RemoteError('unsupported artifact inventory');
  }
  const candidate = inventory as { schema_version?: unknown; files?: unknown };
  if (candidate.schema_version !== 1 || !Array.isArray(candidate.files)) {
    throw new RemoteError('unsupported artifact inventory');
  }
  const seen = new Set<string>();
  const files: ArtifactInventoryFile[] = [];
  for (const raw of candidate.files as unknown[]) {
    if (typeof raw !== 'object' || raw === null) throw new RemoteError('unsafe artifact inventory');
    const item = raw as { path?: unknown; size?: unknown; sha256?: unknown };
    if (
      typeof item.path !== 'string' ||
      typeof item.size !== 'number' ||
      typeof item.sha256 !== 'string'
    ) {
      throw new RemoteError('unsafe artifact inventory');
    }
    const normalized = posix.normalize(item.path);
    if (
      !item.path ||
      item.path.startsWith('/') ||
      item.path.includes('\\') ||
      normalized !== item.path ||
      normalized.split('/').includes('..') ||
      seen.has(normalized) ||
      !Number.isInteger(item.size) ||
      item.size < 0 ||
      !/^[0-9a-f]{64}$/.test(item.sha256)
    ) {
      throw new RemoteError('unsafe artifact inventory');
    }
    seen.add(normalized);
    files.push({ path: normalized, size: item.size, sha256: item.sha256 });
  }
  return files;
}

/** Verify a directory tree against a validated inventory. */
export async function verifyDownload(root: string, files: ArtifactInventoryFile[]): Promise<void> {
  const resolvedRoot = path.resolve(root);
  for (const item of files) {
    const target = path.resolve(root, item.path);
    const relative = path.relative(resolvedRoot, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new ChecksumError(`local artifact verification failed: ${item.path}`);
    }
    let info;
    try {
      info = lstatSync(target);
    } catch {
      throw new ChecksumError(`local artifact verification failed: ${item.path}`);
    }
    if (info.isSymbolicLink() || !info.isFile() || info.size !== item.size) {
      throw new ChecksumError(`local artifact verification failed: ${item.path}`);
    }
    if ((await fileSha256(target)) !== item.sha256) {
      throw new ChecksumError(`local artifact verification failed: ${item.path}`);
    }
  }
}

/** `stat` with nanosecond precision and no symlink following. */
export function lstatNanos(target: string): { size: number; mtimeNs: bigint; mode: number } {
  const info = lstatSync(target, { bigint: true });
  return { size: Number(info.size), mtimeNs: info.mtimeNs, mode: Number(info.mode) };
}

/** Compute a file digest while streaming, never buffering the whole file. */
export async function streamingSha256(file: string): Promise<string> {
  return fileSha256(file);
}

/** Publish only completed transfers. A retry may replace an existing staged file. */
async function publish(
  connection: SshConnection,
  remotePath: string,
  write: (sftp: SftpSession, temp: string) => Promise<void>,
): Promise<void> {
  const sftp = await connection.sftp();
  try {
    const parent = posix.dirname(remotePath);
    const pending: string[] = [];
    let dir = parent;
    while (dir !== posix.dirname(dir) && !(await sftp.exists(dir))) {
      pending.push(dir);
      dir = posix.dirname(dir);
    }
    for (const name of pending.reverse()) await sftp.mkdir(name);
    await sftp.chmod(parent, 0o700);
    const temp = `${remotePath}.upload-${randomUUID()}`;
    try {
      await write(sftp, temp);
      await sftp.chmod(temp, 0o600);
      await sftp.rename(temp, remotePath);
    } catch (error) {
      await sftp.remove(temp).catch(() => undefined);
      throw error;
    }
  } finally {
    await sftp.close();
  }
}

export async function atomicUpload(
  connection: SshConnection,
  localPath: string,
  remotePath: string,
  signal?: AbortSignal,
): Promise<void> {
  await publish(connection, remotePath, async (sftp, temp) => {
    throwIfAborted(signal);
    await pipeline(
      createReadStream(localPath),
      sftp.wrapper.createWriteStream(temp, { mode: 0o600 }),
      { signal },
    );
  });
}

export async function atomicUploadBytes(
  connection: SshConnection,
  data: Buffer,
  remotePath: string,
): Promise<void> {
  await publish(connection, remotePath, (sftp, temp) => sftp.writeFile(temp, data, 0o600));
}

export interface StageOptions {
  sourcePath: string;
  runnerSource: string;
  sourceSha256: string;
  jobId: string;
  directory: string;
  manifest: Record<string, unknown>;
  signal?: AbortSignal;
}

/**
 * Stage sources and the runner helper, then confirm the remote digest.
 * The local archive is re-hashed so a changed file never gets staged.
 */
export async function stageJob(client: RemoteClient, options: StageOptions): Promise<void> {
  if ((await fileSha256(options.sourcePath)) !== options.sourceSha256) {
    throw new RemoteError('local source no longer matches the frozen source checksum');
  }
  const payload = { job_id: options.jobId, job_dir: options.directory, manifest: options.manifest };
  throwIfAborted(options.signal);
  const staged = (await client.call('stage', payload, { signal: options.signal })) as {
    source_valid?: boolean;
  };
  const connection = await client.connection();
  try {
    throwIfAborted(options.signal);
    if (staged.source_valid !== true) {
      await atomicUpload(
        connection,
        options.sourcePath,
        String(options.manifest.source_path),
        options.signal,
      );
    }
    throwIfAborted(options.signal);
    await atomicUploadBytes(
      connection,
      Buffer.from(options.runnerSource, 'utf8'),
      posix.join(options.directory, 'runner.py'),
    );
  } finally {
    connection.close();
  }
}

/** Start a staged job. The caller must never retry this on a lost reply. */
export async function startJob(
  client: RemoteClient,
  jobId: string,
  directory: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return client.call('start', { job_id: jobId, job_dir: directory }, { signal });
}

export async function jobStatus(
  client: RemoteClient,
  jobId: string,
  directory: string,
  options: { signal?: AbortSignal } = {},
): Promise<RemoteJobStatus> {
  return (await client.call(
    'status',
    { job_id: jobId, job_dir: directory },
    options,
  )) as unknown as RemoteJobStatus;
}

export async function cancelJob(
  client: RemoteClient,
  jobId: string,
  directory: string,
): Promise<RemoteJobStatus> {
  return (await client.call(
    'cancel',
    { job_id: jobId, job_dir: directory },
    { timeoutMs: 60 },
  )) as unknown as RemoteJobStatus;
}

export async function acknowledgeJob(
  client: RemoteClient,
  jobId: string,
  directory: string,
): Promise<Record<string, unknown>> {
  return client.call('ack', { job_id: jobId, job_dir: directory });
}

export interface RemoteJobStatus {
  phase: 'absent' | 'staged' | 'uncertain' | 'active' | 'terminal';
  state: {
    status?: string;
    reason?: string;
    ready_at?: number;
    warmup?: { command?: CommandSummary };
    commands?: Record<string, CommandSummary>;
  };
  inventory?: unknown;
  common?: { directory?: string; inventory?: unknown };
}

export interface CommandSummary {
  exit_code?: number;
}

/** Submit the reboot request; a lost acknowledgement is never replayed. */
export async function submitSwitch(
  client: RemoteClient,
  payload: {
    root: string;
    previousBootId: string;
    bootEntry: string;
    token: string;
    grub?: Record<string, unknown>;
  },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const request: Record<string, unknown> = {
    root: payload.root,
    previous_boot_id: payload.previousBootId,
    boot_entry: payload.bootEntry,
    token: payload.token,
  };
  if (payload.grub !== undefined) request.grub = payload.grub;
  return client.call('switch', request, { signal });
}

/**
 * Download one artifact directory with per-file resume, SHA-256 verification,
 * fsync, then an atomic directory rename.
 */
export async function downloadArtifacts(
  client: RemoteClient,
  directory: string,
  inventory: unknown,
  destination: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const files = validateInventory(inventory);
  privateDir(path.dirname(destination));
  if (existsPath(destination)) {
    await verifyDownload(destination, files);
    return;
  }
  const partial = privateDir(`${destination}.partial`);
  const connection = await client.connection();
  try {
    const sftp = await connection.sftp();
    try {
      for (const item of files) {
        const target = path.join(partial, item.path);
        const relative = path.relative(path.resolve(partial), path.resolve(target));
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
          throw new RemoteError('unsafe local artifact path');
        }
        if (existsPath(target) && lstatSync(target).isSymbolicLink()) {
          throw new RemoteError('unsafe local artifact path');
        }
        privateDir(path.dirname(target));
        let size = existsPath(target) ? statSync(target).size : 0;
        if (size > item.size) {
          rmSync(target);
          size = 0;
        }
        const remotePath = posix.join(directory, 'artifacts', item.path);
        const fd = openSync(target, 'a', 0o600);
        try {
          if (size < item.size) {
            await sftp.downloadRange(
              remotePath,
              size,
              item.size - size,
              (chunk) => {
                writeSync(fd, chunk);
                size += chunk.length;
              },
              options.signal,
            );
          }
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        if ((await fileSha256(target)) !== item.sha256) {
          rmSync(target);
          throw new ChecksumError(`artifact checksum mismatch: ${item.path}`);
        }
      }
    } finally {
      await sftp.close();
    }
  } finally {
    connection.close();
  }
  await verifyDownload(partial, files);
  for (const entry of walkDirectories(partial)) {
    const fd = openSync(entry, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  renameSync(partial, destination);
  const parentFd = openSync(path.dirname(destination), 'r');
  try {
    fsyncSync(parentFd);
  } finally {
    closeSync(parentFd);
  }
}

function existsPath(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function walkDirectories(root: string): string[] {
  const out: string[] = [];
  const visit = (current: string): void => {
    out.push(current);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(path.join(current, entry.name));
    }
  };
  visit(root);
  return out.reverse();
}

/**
 * Hold the remote deployment reservation on one SSH channel while `operation`
 * uses further channels on the same connection. The helper prints one JSON
 * acknowledgement; the channel stays open until the callback finishes.
 */
export async function withDeploymentLock(
  client: RemoteClient,
  root: string,
  bootId: string,
  operation: (connection: SshConnection) => Promise<void>,
): Promise<void> {
  const connection = await client.connection();
  let channel: ClientChannel | null = null;
  try {
    const command = shellJoin([
      'python3',
      '-c',
      client.runnerSource,
      'deployment-lock',
      JSON.stringify({ root, boot_id: bootId }),
    ]);
    channel = await connection.openChannel(command);
    const line = await readLine(channel, 15_000);
    if (line === '') throw new ConnectionLost('获取远端操作锁时连接中断');
    let reply: unknown;
    try {
      reply = JSON.parse(line);
    } catch {
      throw new RemoteError('无法确认目标系统已为部署保留');
    }
    if (typeof reply !== 'object' || reply === null || (reply as { ok?: unknown }).ok !== true) {
      const reason = (reply as { error?: unknown } | null)?.error;
      throw new RemoteError(typeof reason === 'string' ? reason : '无法为部署锁定目标系统');
    }
    const commandPromise = operation(connection);
    const disconnected = new Promise<void>((resolve) => {
      channel?.once('close', () => resolve());
      channel?.once('end', () => resolve());
    });
    const outcome = await Promise.race([
      commandPromise.then(() => 'command' as const),
      disconnected.then(() => 'disconnected' as const),
    ]);
    if (outcome === 'disconnected') {
      await commandPromise.catch(() => undefined);
      throw new ConnectionLost('部署期间与目标系统失去连接');
    }
    await commandPromise;
    channel.end();
    await Promise.race([
      disconnected,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new ConnectionLost('命令已结束，等待远端操作锁释放超时')), 15_000),
      ),
    ]);
  } finally {
    try {
      channel?.close();
    } catch {
      // Already closed.
    }
    connection.close();
  }
}

function readLine(channel: ClientChannel, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new ConnectionLost('等待远端操作锁超时'));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      channel.removeListener('data', onData);
      channel.removeListener('close', onClose);
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index >= 0) {
        cleanup();
        resolve(buffer.slice(0, index));
      }
    };
    const onClose = (): void => {
      cleanup();
      resolve(buffer.trim());
    };
    channel.on('data', onData);
    channel.once('close', onClose);
  });
}

/**
 * Run a deployment script through the verified connection holding the lock.
 *
 * The helper reads one JSON line from stdin and then keeps stdin open as a
 * cancellation channel: any further byte or EOF makes it return 130 and abort
 * the script's process group. Sending the payload must therefore never close
 * stdin implicitly.
 */
export async function runDeploymentScript(
  connection: SshConnection,
  runnerSource: string,
  script: string,
  env: Record<string, string>,
  progress: (update: { chunk?: Buffer; exitCode?: number }) => void,
  timeoutSeconds: number,
  options: { strict?: boolean; signal?: AbortSignal } = {},
): Promise<number> {
  const command = shellJoin(['python3', '-c', runnerSource, 'deployment-script']);
  const payload = Buffer.from(
    `${JSON.stringify({
      script,
      env,
      timeout: timeoutSeconds,
      strict: options.strict ?? true,
    })}\n`,
    'utf8',
  );
  const channel = await connection.openChannel(command, { signal: options.signal });
  let code: number | null = null;
  const exited = new Promise<number | null>((resolve) => {
    (
      channel as ClientChannel & { once(event: 'exit', cb: (status: number | null) => void): void }
    ).once('exit', (status: number | null) => {
      if (typeof status === 'number') code = status;
      resolve(code);
    });
    channel.once('error', () => resolve(null));
  });
  let cancelled = false;
  let expired = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    try {
      channel.end();
    } catch {
      // Already closed.
    }
  };
  options.signal?.addEventListener('abort', cancel, { once: true });
  // The helper enforces its own timeout; this is a backstop so a hung channel
  // cannot hold the deployment reservation forever.
  const timer = setTimeout(
    () => {
      expired = true;
      cancel();
    },
    (timeoutSeconds + 15) * 1000,
  );
  timer.unref();
  try {
    channel.on('data', (chunk: Buffer) => progress({ chunk }));
    channel.stderr.on('data', (chunk: Buffer) => progress({ chunk }));
    const closed = new Promise<void>((resolve) => {
      channel.once('close', () => resolve());
    });
    channel.write(payload);
    const status = await Promise.race([exited, closed.then(() => code)]);
    if (options.signal?.aborted === true) {
      throw new UncertainSubmission('无法确认部署命令已停止，请检查目标系统');
    }
    if (expired) {
      throw new UncertainSubmission('等待远端命令结束超时，请检查测试系统状态');
    }
    if (status === null) throw new ConnectionLost('未收到测试系统的部署命令退出码');
    return status;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    try {
      channel.end();
      channel.close();
    } catch {
      // Already closed.
    }
  }
}

export { RemoteClient, SftpSession, Readable, shellQuote, type CommandResult, type RemoteProbe };
export type { SshConnection };
