/**
 * SSH transport built on `ssh2`, replacing AsyncSSH.
 *
 * The contract mirrors the Python client: every remote helper invocation is one
 * short-lived connection, JSON in and JSON out, with strict error
 * classification so a lost reply is never mistaken for a failed command.
 */

import { throwIfAborted } from '../shared/async.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import {
  Client,
  type AnyAuthMethod,
  type ClientChannel,
  type ConnectConfig,
  type ParsedKey,
  type SFTPWrapper,
  type Stats,
} from 'ssh2';
import { SocksClient } from 'socks';
import {
  AuthenticationFailed,
  ConnectionLost,
  RemoteError,
  SshHandshakeTimeout,
  UncertainSubmission,
  connectionReason,
} from '../shared/errors.js';
import {
  connectionFor,
  type MachineConfig,
  type PolicyConfig,
  type SSHConfig,
  type SystemConfig,
} from '../core/config/types.js';
import { verifyHostKey, readKnownHosts } from './known_hosts.js';
import { shellJoin } from '../shared/shell.js';

export interface RemoteCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface OpenChannelOptions {
  env?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * One authenticated SSH connection. Closing it releases every channel, so the
 * scheduler opens a connection per operation and never keeps silent failures
 * alive in a pool.
 */
export class SshConnection {
  readonly sockets: Socket[] = [];
  /** Populated when host-key verification rejects the server key. */
  hostKeyError: string | null = null;

  private constructor(
    readonly client: Client,
    readonly label: string,
  ) {}

  static async open(
    ssh: SSHConfig,
    policy: PolicyConfig,
    label = 'connection',
  ): Promise<SshConnection> {
    if (ssh.verify_host_key) {
      try {
        statSync(ssh.known_hosts);
      } catch {
        throw new AuthenticationFailed(`known_hosts file does not exist: ${ssh.known_hosts}`);
      }
    }
    const timeout = Math.max(1000, policy.connect_timeout * 1000);
    const connection = new SshConnection(new Client(), label);
    const knownHosts = ssh.verify_host_key ? readKnownHosts(ssh.known_hosts) : [];
    const config: ConnectConfig = {
      host: ssh.host,
      port: ssh.port,
      username: ssh.username,
      readyTimeout: timeout,
      keepaliveInterval: 10_000,
      keepaliveCountMax: 3,
      // The SSH config file must never silently override the configured policy.
      agent: ssh.agent ? (process.env.SSH_AUTH_SOCK ?? undefined) : undefined,
    };
    const username = ssh.username;
    const methods: AnyAuthMethod[] = [{ type: 'none', username }];
    for (const keyPath of ssh.client_keys) {
      try {
        methods.push({ type: 'publickey', username, key: readFileSync(keyPath) });
      } catch {
        // A missing file should not prevent trying another configured identity.
      }
    }
    if (ssh.client_keys.length && methods.length === 1) {
      throw new AuthenticationFailed(`unable to read private key for ${label}`);
    }
    if (config.agent) methods.push({ type: 'agent', username, agent: config.agent });
    if (ssh.password !== null) methods.push({ type: 'password', username, password: ssh.password });
    config.authHandler = methods;
    if (ssh.verify_host_key) {
      config.hostVerifier = (key: Buffer): boolean => {
        const result = verifyHostKey({
          host: ssh.host,
          alias: ssh.host_key_alias,
          port: ssh.port,
          keyType: parseParsedKey(key)?.type ?? '',
          key,
          entries: knownHosts,
        });
        connection.hostKeyError = result.ok ? null : result.message;
        return result.ok;
      };
    }
    const socket = await openSocket(ssh, timeout, connection);
    if (socket !== null) config.sock = socket;
    try {
      await new Promise<void>((resolve, reject) => {
        // Let ssh2 own the handshake deadline via readyTimeout. The socket
        // may emit more errors after a failed handshake or during shutdown.
        const { client } = connection;
        let handshaking = true;
        client.on('error', (error: Error) => {
          if (handshaking) {
            handshaking = false;
            reject(connection.classify(error));
          }
          // Keep listening after ready and wake pending channels on failure.
          client.destroy();
        });
        client.once('ready', () => {
          handshaking = false;
          resolve();
        });
        client.once('close', () => {
          if (handshaking) {
            handshaking = false;
            reject(new ConnectionLost(`SSH connection closed during handshake for ${label}`));
          }
        });
        client.connect(config);
      });
    } catch (error) {
      connection.close();
      if (connection.hostKeyError !== null) {
        throw new AuthenticationFailed(
          `SSH authentication/host-key check failed for ${label}: ${connection.hostKeyError}`,
        );
      }
      throw error;
    }
    return connection;
  }

  private classify(error: Error & { level?: string; code?: string | number }): Error {
    const level = error.level;
    if (level === 'client-timeout') {
      return new SshHandshakeTimeout(`SSH 握手超时（${this.label}）`);
    }
    if (level === 'client-authentication') {
      return new AuthenticationFailed(`SSH authentication/host-key check failed for ${this.label}`);
    }
    if (
      typeof error.message === 'string' &&
      error.message.includes('Host key verification failed')
    ) {
      return new AuthenticationFailed(`SSH authentication/host-key check failed for ${this.label}`);
    }
    return new ConnectionLost(
      `SSH connection unavailable for ${this.label}（${connectionReason(error)}）`,
    );
  }

  close(): void {
    for (const socket of this.sockets.splice(0)) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }
    try {
      this.client.end();
    } catch {
      // The transport may already be gone.
    }
  }

  /** Execute a command, capturing stdout/stderr/exit status. */
  async exec(
    command: string,
    options: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {},
  ): Promise<CommandResult> {
    const channel = await this.openChannel(command, options);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    channel.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    channel.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    if (options.input !== undefined) channel.end(options.input);
    else channel.end();
    const code = await waitForExit(channel, this.label, options.timeoutMs, options.signal);
    return {
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
      code,
    };
  }

  /** Open an exec channel without consuming its output, for streaming callers. */
  async openChannel(command: string, options: OpenChannelOptions = {}): Promise<ClientChannel> {
    throwIfAborted(options.signal);
    return new Promise<ClientChannel>((resolve, reject) => {
      const settle = (error: Error): void => {
        options.signal?.removeEventListener('abort', onAbort);
        reject(this.classify(error));
      };
      const onAbort = (): void => {
        settle(new ConnectionLost(`SSH operation cancelled for ${this.label}`));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.client.exec(command, { env: options.env }, (error, channel) => {
        options.signal?.removeEventListener('abort', onAbort);
        if (error) {
          reject(this.classify(error));
          return;
        }
        resolve(channel);
      });
    });
  }

  async sftp(): Promise<SftpSession> {
    const wrapper = await new Promise<SFTPWrapper>((resolve, reject) => {
      this.client.sftp((error, sftp) => {
        if (error) reject(this.classify(error));
        else resolve(sftp);
      });
    });
    return new SftpSession(wrapper, this.label);
  }
}

function parseParsedKey(blob: Buffer): ParsedKey | null {
  // The raw blob starts with a u32 length and the key type string.
  try {
    const length = blob.readUInt32BE(0);
    const type = blob.subarray(4, 4 + length).toString('ascii');
    return { type } as ParsedKey;
  } catch {
    return null;
  }
}

async function openSocket(
  ssh: SSHConfig,
  timeoutMs: number,
  connection: SshConnection,
): Promise<Socket | null> {
  if (ssh.proxy === null) return null;
  const proxy = ssh.proxy;
  try {
    const { socket } = await SocksClient.createConnection({
      proxy: {
        host: proxy.host,
        port: proxy.port,
        type: 5,
        ...(proxy.username !== null && proxy.password !== null
          ? { userId: proxy.username, password: proxy.password }
          : {}),
      },
      command: 'connect',
      destination: { host: ssh.host, port: ssh.port },
      timeout: timeoutMs,
    });
    connection.sockets.push(socket);
    return socket;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT' || (error as Error).name === 'TimeoutError') {
      throw new ConnectionLost(`SOCKS5 proxy connection failed for ${connection.label}（超时）`);
    }
    throw new ConnectionLost(
      `SOCKS5 proxy connection failed for ${connection.label}（${connectionReason(error)}）`,
    );
  }
}

function waitForExit(
  channel: ClientChannel,
  label: string,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      channel.close();
      reject(new ConnectionLost(`SSH operation cancelled for ${label}`));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        cleanup();
        channel.close();
        reject(new ConnectionLost(`SSH command timed out for ${label}`));
      }, timeoutMs);
    }
    channel.once('exit', (code: number | null) => {
      cleanup();
      resolve(code);
    });
    channel.once('error', (error: Error) => {
      cleanup();
      reject(new ConnectionLost(`SSH command ended without a reply for ${label}`));
      void error;
    });
    channel.once('close', () => {
      cleanup();
      resolve((channel as { exitCode?: number | null }).exitCode ?? null);
    });
  });
}

/** Minimal SFTP facade with the operations the controller needs. */
export class SftpSession {
  constructor(
    private readonly sftp: SFTPWrapper,
    private readonly label: string,
  ) {
    // ssh2 flushes pending callbacks on EOF, but a request *after* EOF
    // (including cleanup of a partially read file) would wait forever.
    const disconnected = (): void => this.disconnected.abort();
    sftp.once('end', disconnected);
    sftp.once('close', disconnected);
    sftp.on('error', disconnected);
  }

  private readonly disconnected = new AbortController();

  private async request<T>(
    send: (resolve: (value: T) => void, reject: (error: Error) => void) => void,
  ): Promise<T> {
    const signal = this.disconnected.signal;
    const lost = () => new ConnectionLost(`SFTP connection closed for ${this.label}`);
    if (signal.aborted) throw lost();
    let onClose!: () => void;
    try {
      return await new Promise<T>((resolve, reject) => {
        onClose = () => reject(lost());
        signal.addEventListener('abort', onClose, { once: true });
        send(resolve, reject);
      });
    } catch (error) {
      if (signal.aborted) throw lost();
      throw error;
    } finally {
      signal.removeEventListener('abort', onClose);
    }
  }

  async mkdir(directory: string): Promise<void> {
    await this.request<void>((resolve, reject) => {
      this.sftp.mkdir(directory, { mode: 0o700 }, (error) => {
        if (
          error &&
          (error as NodeJS.ErrnoException).code !== 'EEXIST' &&
          (error as { code?: number }).code !== 4
        ) {
          reject(new RemoteError(`SFTP mkdir failed for ${this.label}: ${String(error)}`));
          return;
        }
        resolve();
      });
    });
  }

  async chmod(file: string, mode: number): Promise<void> {
    await this.request<void>((resolve, reject) => {
      this.sftp.chmod(file, mode, (error) => {
        if (error) reject(new RemoteError(`SFTP chmod failed for ${this.label}: ${String(error)}`));
        else resolve();
      });
    });
  }

  async rename(from: string, to: string): Promise<void> {
    await this.request<void>((resolve, reject) => {
      this.sftp.ext_openssh_rename(from, to, (error) => {
        if (error)
          reject(new RemoteError(`SFTP rename failed for ${this.label}: ${String(error)}`));
        else resolve();
      });
    });
  }

  async remove(file: string): Promise<void> {
    await this.request<void>((resolve, reject) => {
      this.sftp.unlink(file, (error) => {
        if (error)
          reject(new RemoteError(`SFTP remove failed for ${this.label}: ${String(error)}`));
        else resolve();
      });
    });
  }

  async exists(file: string): Promise<boolean> {
    return this.request<boolean>((resolve) => {
      this.sftp.stat(file, (error) => resolve(error === undefined || error === null));
    });
  }

  async stat(file: string): Promise<Stats | null> {
    return this.request<Stats | null>((resolve) => {
      this.sftp.stat(file, (error, stats) => resolve(error ? null : stats));
    });
  }

  async readFile(file: string): Promise<Buffer> {
    return this.request<Buffer>((resolve, reject) => {
      this.sftp.readFile(file, (error, data) => {
        if (error) reject(new RemoteError(`SFTP read failed for ${this.label}: ${String(error)}`));
        else resolve(data);
      });
    });
  }

  async writeFile(file: string, data: Buffer, mode = 0o600): Promise<void> {
    await this.request<void>((resolve, reject) => {
      this.sftp.writeFile(file, data, { mode }, (error) => {
        if (error) reject(new RemoteError(`SFTP write failed for ${this.label}: ${String(error)}`));
        else resolve();
      });
    });
  }

  /** Download a byte range starting at `offset` into a local file handle. */
  async downloadRange(
    remote: string,
    offset: number,
    length: number,
    write: (chunk: Buffer) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const handle = await this.request<Buffer>((resolve, reject) => {
      this.sftp.open(remote, 'r', (error, fileHandle) => {
        if (error) reject(new RemoteError(`SFTP open failed for ${this.label}: ${String(error)}`));
        else resolve(fileHandle);
      });
    });
    try {
      let position = offset;
      const end = offset + length;
      while (position < end) {
        if (signal?.aborted) throw new ConnectionLost(`SFTP download cancelled for ${this.label}`);
        const size = Math.min(1024 * 1024, end - position);
        const buffer = Buffer.alloc(size);
        const read = await this.request<number>((resolve, reject) => {
          this.sftp.read(handle, buffer, 0, size, position, (error, bytesRead) => {
            if (error)
              reject(new RemoteError(`SFTP read failed for ${this.label}: ${String(error)}`));
            else resolve(bytesRead);
          });
        });
        if (read === 0) throw new ConnectionLost('remote artifact ended before its declared size');
        write(buffer.subarray(0, read));
        position += read;
      }
    } finally {
      if (!this.disconnected.signal.aborted) {
        await this.request<void>((resolve) => {
          this.sftp.close(handle, () => resolve());
        });
      }
    }
  }

  async close(): Promise<void> {
    if (!this.disconnected.signal.aborted) this.sftp.end();
    this.disconnected.abort();
  }

  get wrapper(): SFTPWrapper {
    if (this.disconnected.signal.aborted)
      throw new ConnectionLost(`SFTP connection closed for ${this.label}`);
    return this.sftp;
  }
}

export interface RemoteClientOptions {
  machine: MachineConfig;
  system: SystemConfig | null;
  policy: PolicyConfig;
}

/** High-level client that adds remote helper RPC, artifact transfer and locking. */
export class RemoteClient {
  readonly ssh: SSHConfig;
  private readonly machine: MachineConfig;
  private readonly policy: PolicyConfig;
  private readonly source: string;

  constructor(options: RemoteClientOptions, source: string) {
    this.machine = options.machine;
    this.ssh = connectionFor(options.machine, options.system);
    this.policy = options.policy;
    this.source = source;
  }

  get label(): string {
    return this.machine.id;
  }

  /** Remote helper source, sent through `python3 -c` so no upload is needed. */
  get runnerSource(): string {
    return this.source;
  }

  async connection(): Promise<SshConnection> {
    return SshConnection.open(this.ssh, this.policy, this.label);
  }

  async call(
    action: string,
    payload: Record<string, unknown> = {},
    options: RemoteCallOptions = {},
  ): Promise<Record<string, unknown>> {
    throwIfAborted(options.signal);
    const encoded = JSON.stringify(payload);
    const argv = ['python3', '-c', this.source, action];
    if (action !== 'stage') argv.push(encoded);
    const connection = await this.connection();
    try {
      throwIfAborted(options.signal);
      const result = await connection.exec(shellJoin(argv), {
        timeoutMs: (options.timeoutMs ?? 60) * 1000,
        signal: options.signal,
        input: action === 'stage' ? encoded : undefined,
      });
      return parseRemoteReply(result, action, this.label);
    } finally {
      connection.close();
    }
  }

  async probe(
    requirements: string[] = [],
    options: { grub?: boolean; grubBootEntry?: string | null } & RemoteCallOptions = {},
  ): Promise<RemoteProbe> {
    const payload: Record<string, unknown> = { requirements };
    if (options.grub) {
      payload.grub = true;
      if (options.grubBootEntry !== null && options.grubBootEntry !== undefined) {
        payload.grub_boot_entry = options.grubBootEntry;
      }
    }
    return (await this.call('probe', payload, options)) as unknown as RemoteProbe;
  }

  /** Resolve the remote state root from a probe reply. */
  root(probe: RemoteProbe): string {
    let configured = this.machine.remote_dir;
    if (configured === '~' || configured.startsWith('~/')) {
      const suffix = configured === '~' ? '' : configured.slice(2);
      configured = posixJoin(probe.home, suffix);
    }
    const root = configured.startsWith('/') ? configured : posixJoin(probe.home, configured);
    if (root.split('/').includes('..') || root === '/') {
      throw new RemoteError("remote_dir must be a dedicated directory without '..'");
    }
    return root;
  }
}

export interface RemoteProbe {
  boot_id: string;
  kernel_release?: string;
  home: string;
  python: number[];
  systemd_version: number;
  systemd_available: boolean;
  disk_free: number;
  commands: Record<string, string>;
  efi: {
    current?: string;
    next?: string | null;
    entries: Record<string, { label?: string; active?: boolean }>;
  };
  efi_error?: string;
  grub?: Record<string, unknown>;
  grub_error?: string;
  grub_error_code?: string;
}

export function parseRemoteReply(
  result: CommandResult,
  action: string,
  label: string,
): Record<string, unknown> {
  let reply: unknown;
  try {
    reply = JSON.parse(result.stdout);
  } catch {
    if (action === 'switch') {
      throw new UncertainSubmission('reboot acknowledgement was missing or incomplete');
    }
    if (result.code === null || result.code === -1) {
      throw new ConnectionLost(`SSH command ended without a reply for ${label}`);
    }
    throw new RemoteError('remote helper did not return JSON; check Python and login shell output');
  }
  if (
    typeof reply !== 'object' ||
    reply === null ||
    typeof (reply as { ok?: unknown }).ok !== 'boolean' ||
    ((reply as { ok: boolean }).ok && !('value' in (reply as object)))
  ) {
    if (action === 'switch') {
      throw new UncertainSubmission('reboot acknowledgement was missing or incomplete');
    }
    throw new RemoteError('remote helper did not return JSON; check Python and login shell output');
  }
  const typed = reply as { ok: boolean; value?: unknown; error?: string };
  if (!typed.ok) throw new RemoteError(typed.error ?? 'remote helper failed');
  return typed.value as Record<string, unknown>;
}

function posixJoin(...parts: string[]): string {
  const joined = parts.filter((part) => part !== '').join('/');
  const normalized = joined.replace(/\/+/g, '/');
  if (joined.startsWith('/')) return normalized;
  return normalized;
}

/** Content hash helper shared by uploads and artifact verification. */
export function sha256File(file: string): string {
  const hash = createHash('sha256');
  hash.update(readFileSync(file));
  return hash.digest('hex');
}

/** Spawn a local command with inherited streams and a bounded lifetime. */
export function spawnLocal(
  argv: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ReturnType<typeof spawn> {
  return spawn(argv[0] ?? '', argv.slice(1), {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export type { Readable, Writable };
