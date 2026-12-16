/**
 * Build/deploy orchestration.
 *
 * Reliability rules preserved from the Python controller:
 *  - commands are validated before anything runs;
 *  - one source directory is built by only one controller at a time (flock);
 *  - a machine is deployed to only while holding its deployment lock;
 *  - the deployment reservation is held on one SSH channel across the artifact
 *    transfer and the deploy script;
 *  - a lost connection while holding the reservation is an uncertain outcome
 *    and never replayed.
 */

import { throwIfAborted } from '../shared/async.js';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AutoBenchError,
  ChecksumError,
  ConnectionLost,
  Paused,
  RemoteError,
  TargetMismatch,
  UncertainSubmission,
} from '../shared/errors.js';
import {
  connectionFor,
  type Config,
  type MachineConfig,
  type SystemConfig,
} from '../core/config/types.js';
import { withFileLock, machineLockPath } from '../core/storage/locks.js';
import { runDeploymentScript, withDeploymentLock } from '../ssh/remote.js';
import type { RemoteClient, SshConnection } from '../ssh/client.js';
import { SystemSwitcher, type ClientFactory } from '../core/scheduler/switcher.js';
import {
  COMMAND_TIMEOUT,
  softwareCommands,
  softwareTarget,
  type BuildAction,
  type Software,
} from './models.js';
import { transferFiles } from './deploy_files.js';
import type { Progress, RemoteBuild } from './remote_build.js';

export type { BuildAction } from './models.js';

/** `exit_code` in progress updates mirrors the Python keyword arguments. */
function checkStatus(progress: Progress, label: string, status: number): void {
  progress({ exit_code: status });
  if (status !== 0) throw new RemoteError(`${label}命令失败，退出码 ${status}`);
}

/**
 * Run a build script locally with Bash strict mode.
 *
 * The script is passed through an inherited file descriptor (`/dev/fd/3`) so it
 * never appears in the process argument list, and the process starts its own
 * session so a timeout can terminate the whole pipeline.
 */
export async function runLocalBuild(
  source: string,
  script: string,
  progress: Progress,
  options: { signal?: AbortSignal; timeoutSeconds?: number } = {},
): Promise<number> {
  const directory = mkdtempSync(path.join(tmpdir(), 'ab-build-'));
  const scriptPath = path.join(directory, 'script');
  const fd = openSync(scriptPath, 'w', 0o600);
  try {
    writeSync(fd, script);
  } finally {
    closeSync(fd);
  }
  // Re-open read-only so Bash can execute it through the inherited descriptor.
  const readFd = openSync(scriptPath, 'r');
  try {
    const child = spawn('bash', ['-e', '-o', 'pipefail', '/dev/fd/3'], {
      cwd: source,
      stdio: ['ignore', 'pipe', 'pipe', readFd],
      detached: true,
    });
    let timedOut = false;
    const timeoutMs = (options.timeoutSeconds ?? COMMAND_TIMEOUT) * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);
    timer.unref();
    const killOnAbort = (): void => killGroup(child.pid);
    options.signal?.addEventListener('abort', killOnAbort, { once: true });
    try {
      // Python merged stderr into stdout (`stderr=STDOUT`); a shared pass-through
      // preserves the arrival order of both streams in one progress sequence.
      const merged = new PassThrough();
      child.stdout?.pipe(merged);
      child.stderr?.pipe(merged);
      const streamed = drain(merged, progress);
      const status = await new Promise<number>((resolve, reject) => {
        child.once('spawn', () => undefined);
        child.once('error', (error: Error) =>
          reject(
            new RemoteError(`无法在 AutoBench 主机启动 Bash：${error.message}`, { cause: error }),
          ),
        );
        child.once('close', (code: number | null) => resolve(code ?? 1));
      });
      await streamed;
      if (timedOut) throw new RemoteError('命令运行超过 24 小时，已终止');
      return status;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', killOnAbort);
      // A finished pipeline may still have children in the session.
      killGroup(child.pid);
    }
  } finally {
    closeSync(readFd);
    rmSync(directory, { recursive: true, force: true });
  }
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The process group is already gone.
  }
}

async function drain(stream: NodeJS.ReadableStream | null, progress: Progress): Promise<void> {
  if (stream === null) return;
  for await (const chunk of stream) progress({ chunk: chunk as Buffer });
}

export interface PrepareTargetOptions {
  forceReboot?: boolean;
  signal?: AbortSignal;
  clientFactory?: ClientFactory;
}

export interface PreparedTarget {
  client: RemoteClient;
  probe: import('../ssh/client.js').RemoteProbe;
  grub: Record<string, unknown> | null;
  switchReason?: string;
}

/**
 * Ensure the machine boots the requested system and verify it from the target
 * profile. A reboot is never issued twice for the same transition: the switch is
 * submitted once and then observed.
 */
export async function prepareTarget(
  config: Config,
  machine: MachineConfig,
  system: SystemConfig,
  autoSwitch: boolean,
  progress: Progress,
  options: PrepareTargetOptions = {},
): Promise<PreparedTarget> {
  const switcher = new SystemSwitcher(config, options.clientFactory, options.signal);
  const reboot = async (
    current: RemoteClient,
    probe: import('../ssh/client.js').RemoteProbe,
    flags: { grub?: Record<string, unknown> | null; efiOnly?: boolean } = {},
  ): Promise<{ client: RemoteClient; probe: import('../ssh/client.js').RemoteProbe }> => {
    throwIfAborted(options.signal);
    progress({ phase: 'switching' });
    const target = switcher.prepareSwitch(probe, system, {
      grub: flags.grub ?? null,
      efiOnly: flags.efiOnly ?? false,
    });
    await SystemSwitcher.submitSwitch(
      current,
      probe,
      system,
      randomUUID().replace(/-/g, ''),
      flags.grub ?? null,
      options.signal,
    );
    try {
      return await switcher.waitBoot(machine, system, target, options.signal);
    } catch (error) {
      if (error instanceof Paused) {
        throw new RemoteError('等待目标系统启动超时，请先确认机器当前状态', { cause: error });
      }
      throw error;
    }
  };

  progress({ phase: 'checking' });
  let current = await switcher.retry(() => switcher.findCurrent(machine, system), {
    signal: options.signal,
  });
  let probe = current.probe;
  const firmware = probe.efi ?? {};
  if (!firmware.current) throw new RemoteError('无法识别当前 UEFI 启动项，已停止操作');
  let grub: Record<string, unknown> | null = null;
  const switchReason = options.forceReboot
    ? '已要求强制重启'
    : SystemSwitcher.targetMismatch(probe, system);
  if (switchReason) {
    if (!autoSwitch) throw new TargetMismatch(switchReason);
    if (system.grub_entry !== null && firmware.current !== system.boot_entry) {
      // Boot the EFI entry first; the GRUB menu can only be read from it.
      current = await reboot(current.client, probe, { efiOnly: true });
      probe = current.probe;
    }
    if (options.forceReboot === true || !SystemSwitcher.isTarget(probe, system)) {
      if (system.grub_entry !== null) {
        grub = SystemSwitcher.grubTarget(machine, system, probe);
      }
      const switched = await reboot(current.client, probe, { grub });
      probe = switched.probe;
    }
  }
  progress({ phase: 'checking' });
  const target = switcher.client(machine, system);
  const verified = await switcher.retry(() => switcher.probeSystem(target, system), {
    signal: options.signal,
  });
  const mismatch = SystemSwitcher.targetMismatch(verified, system, grub);
  if (mismatch || verified.boot_id !== probe.boot_id) {
    throw new RemoteError(
      `目标系统在准备期间发生变化，${mismatch ?? '启动 ID 已改变'}，已停止操作`,
    );
  }
  return { client: target, probe: verified, grub, switchReason: switchReason ?? undefined };
}

export interface RetryTargetLockOptions {
  signal?: AbortSignal;
  clientFactory?: ClientFactory;
}

/**
 * Retry only connection loss before the deployment reservation is entered.
 *
 * Once the callback has started the remote side may already have changed state
 * (files extracted, script partially executed), so an interruption there raises
 * `UncertainSubmission` and is never replayed.
 */
export async function retryTargetLock(
  config: Config,
  target: RemoteClient,
  probe: import('../ssh/client.js').RemoteProbe,
  operation: (connection: import('../ssh/client.js').SshConnection) => Promise<void>,
  progress: Progress,
  options: RetryTargetLockOptions = {},
): Promise<void> {
  const switcher = new SystemSwitcher(config, options.clientFactory, options.signal);
  let entered = false;
  const locked = async (connection: import('../ssh/client.js').SshConnection): Promise<void> => {
    throwIfAborted(options.signal);
    entered = true;
    await operation(connection);
  };
  const attempt = async (): Promise<void> => {
    try {
      await withDeploymentLock(target, target.root(probe), probe.boot_id, locked);
    } catch (error) {
      if (error instanceof ConnectionLost || error instanceof ChecksumError) {
        if (entered) {
          // Also covers the race where the lock channel closes before the
          // command channel reports its exit code. Never replay the callback.
          throw new UncertainSubmission(`远端操作期间通信中断：${error.message}`, {
            cause: error,
          });
        }
        progress({ phase: 'reconnecting', retry_error: error.message });
        throw error;
      }
      throw error;
    }
  };
  try {
    await switcher.retry(attempt, { signal: options.signal });
  } catch (error) {
    if (error instanceof Paused) {
      if (entered) throw error;
      throw new RemoteError(`重连超时，未执行远端操作：${error.message}`, { cause: error });
    }
    throw error;
  }
}

/**
 * Run the deploy script on the connection holding the deployment reservation.
 *
 * Thin wrapper over the transport helper so callers keep the richer progress
 * callback shape used by the build journal.
 */
export async function runDeployScript(
  connection: SshConnection,
  runnerSource: string,
  script: string,
  env: Record<string, string>,
  progress: Progress,
  timeoutSeconds: number,
  options: { strict?: boolean; signal?: AbortSignal } = {},
): Promise<number> {
  return runDeploymentScript(
    connection,
    runnerSource,
    script,
    env,
    (update) => {
      if (update.chunk !== undefined) progress({ chunk: update.chunk });
      if (update.exitCode !== undefined) progress({ exit_code: update.exitCode });
    },
    timeoutSeconds,
    options,
  );
}

export interface ExecuteOptions {
  remote?: RemoteBuild | null;
  protected?: Set<string>;
  resume?: boolean;
  retryConnections?: boolean;
  signal?: AbortSignal;
  clientFactory?: ClientFactory;
  /**
   * Injection seam for target preparation. Production callers leave this unset
   * so the real EFI/GRUB check runs; tests substitute a prepared fixture.
   */
  prepare?: PrepareTargetFn;
}

export type PrepareTargetFn = (
  config: Config,
  machine: MachineConfig,
  system: SystemConfig,
  autoSwitch: boolean,
  progress: Progress,
  options: PrepareTargetOptions,
) => Promise<PreparedTarget>;

/**
 * Build and/or deploy one software package.
 *
 * The action is validated up front; the local build holds a source-scoped
 * cross-process lock, and every deployment holds the machine lock while it
 * prepares the target, transfers files and runs the deploy command.
 */
export async function execute(
  config: Config,
  software: Software,
  source: string,
  action: BuildAction,
  progress: Progress,
  options: ExecuteOptions = {},
): Promise<void> {
  const commands = softwareCommands(software, action);
  const remote = options.remote ?? null;
  const protectedPaths = options.protected ?? new Set<string>();
  const retryConnections = options.retryConnections ?? false;
  const stateDir = config.policy.state_dir;
  const sourceKey = createHash('sha256').update(Buffer.from(source, 'utf8')).digest('hex');
  const lockPath = path.join(stateDir, 'locks', `software-source-${sourceKey}.lock`);
  await withFileLock(lockPath, async () => {
    if (!isDirectory(source)) {
      throw new AutoBenchError('AutoBench 主机上不存在此源码目录');
    }
    for (const [phase, command] of commands) {
      throwIfAborted(options.signal);
      if (phase === 'building') {
        let status: number;
        if (remote !== null) {
          status = await remote.run(
            source,
            protectedPaths,
            options.resume ?? false,
            options.signal,
          );
        } else {
          progress({ phase });
          status = await runLocalBuild(source, command, progress, { signal: options.signal });
        }
        throwIfAborted(options.signal);
        checkStatus(progress, '构建', status);
        continue;
      }

      const { machine, system } = softwareTarget(software, config);
      if (remote !== null) {
        progress({ phase: 'connecting' });
        const expected = remote.runId;
        if (retryConnections) {
          await new SystemSwitcher(config, options.clientFactory, options.signal).retry(
            () => remote.latest(),
            {
              signal: options.signal,
            },
          );
        } else {
          await remote.latest();
        }
        if (action !== 'deploy' && remote.runId !== expected) {
          throw new RemoteError('远程工作目录已被其他构建更新，已停止部署');
        }
      }
      const machineLock = machineLockPath(stateDir, machine.id);
      await withFileLock(machineLock, async () => {
        // Deployment targets the EFI installation, regardless of the test kernel.
        const deploySystem: SystemConfig = { ...system, grub_entry: null };
        const prepare = options.prepare ?? prepareTarget;
        const prepared = await prepare(
          config,
          machine,
          deploySystem,
          software.auto_switch,
          progress,
          { signal: options.signal, clientFactory: options.clientFactory },
        );
        const target = prepared.client;
        const ssh = connectionFor(machine, system);
        const env: Record<string, string> = {
          ...(remote !== null ? remote.environment() : {}),
          AUTOBENCH_TARGET_MACHINE: machine.id,
          AUTOBENCH_TARGET_SYSTEM: system.id,
          AUTOBENCH_TARGET_HOST: ssh.host,
          AUTOBENCH_TARGET_PORT: String(ssh.port),
          AUTOBENCH_TARGET_USER: ssh.username,
        };
        const deploy = async (
          connection: import('../ssh/client.js').SshConnection,
        ): Promise<void> => {
          throwIfAborted(options.signal);
          if (software.deploy_files.length > 0) {
            await transferFiles(software.deploy_files, source, remote, connection, progress, {
              signal: options.signal,
            });
          }
          throwIfAborted(options.signal);
          if (command.trim()) {
            progress({ phase: 'deploying' });
            const status = await runDeployScript(
              connection,
              target.runnerSource,
              command,
              env,
              progress,
              COMMAND_TIMEOUT,
              { signal: options.signal },
            );
            checkStatus(progress, '部署', status);
          }
        };
        if (retryConnections) {
          await retryTargetLock(config, target, prepared.probe, deploy, progress, {
            signal: options.signal,
            clientFactory: options.clientFactory,
          });
          return;
        }
        try {
          await withDeploymentLock(
            target,
            target.root(prepared.probe),
            prepared.probe.boot_id,
            deploy,
          );
        } catch (error) {
          if (error instanceof ConnectionLost) {
            throw new RemoteError('无法保持与部署目标的 SSH 连接，请检查目标系统状态', {
              cause: error,
            });
          }
          throw error;
        }
      });
    }
  });
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}
