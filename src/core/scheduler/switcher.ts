/**
 * Task state machine and orchestration.
 *
 * Every reliability rule from the Python scheduler is encoded explicitly here:
 * per-machine serialization, durable submission intent, reconcile-not-replay
 * after a lost reply, artifact verification before acknowledgement, and the
 * rule that a system may not switch while its jobs are unarchived.
 */

import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import path from 'node:path';
import {
  AutoBenchError,
  AuthenticationFailed,
  ChecksumError,
  ConnectionLost,
  Paused,
  RemoteError,
  TargetMismatch,
  UncertainSubmission,
} from '../../shared/errors.js';
import { retryWithBackoff, sleep, throwIfAborted } from '../../shared/async.js';
import {
  connectionFor,
  mergedEnv,
  type Config,
  type MachineConfig,
  type PolicyConfig,
  type SystemConfig,
} from '../config/index.js';
import { Store, type Job } from '../storage/store.js';
import { RemoteClient, type RemoteProbe } from '../../ssh/client.js';
import {
  acknowledgeJob,
  cancelJob,
  downloadArtifacts,
  jobStatus,
  stageJob,
  startJob,
  submitSwitch,
  type RemoteJobStatus,
} from '../../ssh/remote.js';
import { getAdapter } from '../../adapters/index.js';
import { remoteRunnerSource } from './runner-source.js';

export interface BenchmarkRequirement {
  requirements(benchmark: Config['benchmarks'][number]): string[];
  execution(benchmark: Config['benchmarks'][number]): Record<string, unknown>;
  metadata(benchmark: Config['benchmarks'][number]): Record<string, unknown>;
}

export type ClientFactory = (
  machine: MachineConfig,
  system: SystemConfig | null,
  policy: PolicyConfig,
) => RemoteClient;

/** Remote probe prerequisites, evaluated exactly like the Python `check_probe`. */
export function checkProbe(probe: RemoteProbe, requirements: string[] = []): void {
  const errors: string[] = [];
  const python = probe.python ?? [];
  if (compareVersion(python, [3, 8]) < 0) errors.push('Python >=3.8 required');
  if ((probe.systemd_version ?? 0) < 240 || !probe.systemd_available) {
    errors.push('systemd >=240 and root/passwordless sudo required');
  }
  if (!probe.efi?.current) {
    errors.push(`UEFI/efibootmgr unavailable: ${probe.efi_error ?? 'missing BootCurrent'}`);
  }
  const missing = requirements.filter((name) => !probe.commands?.[name]);
  if (missing.length > 0) errors.push(`missing dependencies: ${missing.join(', ')}`);
  if ((probe.disk_free ?? 0) < 256 * 1024 * 1024) {
    errors.push('less than 256 MiB free in remote home');
  }
  if (errors.length > 0) throw new RemoteError(errors.join('; '));
}

function compareVersion(left: number[], right: number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a - b;
  }
  return 0;
}

/** Requirements for every configured benchmark plus the base runtime tools. */
export function requirementsFor(config: Config): string[] {
  const names = new Set(['python3', 'systemd-run', 'systemctl', 'efibootmgr']);
  for (const benchmark of config.benchmarks) {
    for (const name of getAdapter(benchmark.type).requirements(benchmark)) names.add(name);
  }
  return [...names].sort();
}

/**
 * Locate one GRUB menu entry by the `>`-separated selector, requiring a unique
 * match across every selector list.
 */
export function resolveGrubEntry(
  entries: Array<Record<string, unknown>>,
  selector: string | null,
): Record<string, unknown> | null {
  if (!selector) return null;
  const parts = selector.split('>');
  const matches = entries.filter((item) => {
    const selectors = item.selectors as string[][] | undefined;
    if (!Array.isArray(selectors) || selectors.length !== parts.length) return false;
    return parts.every((part, index) => (selectors[index] ?? []).includes(part));
  });
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export class SystemSwitcher {
  protected readonly config: Config;
  private readonly clientFactory: ClientFactory;

  constructor(
    config: Config,
    clientFactory?: ClientFactory,
    protected readonly signal?: AbortSignal,
  ) {
    this.config = config;
    this.clientFactory = clientFactory ?? defaultClientFactory;
  }

  client(machine: MachineConfig, system: SystemConfig | null): RemoteClient {
    return this.clientFactory(machine, system, this.config.policy);
  }

  /** Retry only connection-class failures with exponential backoff. */
  async retry<T>(
    operation: () => Promise<T>,
    options: { timeoutSeconds?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const timeoutMs = (options.timeoutSeconds ?? this.config.policy.reconnect_timeout) * 1000;
    return retryWithBackoff(operation, {
      timeoutMs,
      signal: options.signal ?? this.signal,
      retry: (error: unknown) => error instanceof ConnectionLost || error instanceof ChecksumError,
      onTimeout: (error) => new Paused(error instanceof Error ? error.message : String(error)),
    });
  }

  /**
   * Find a reachable profile for a machine. Authentication failure on one OS is
   * not proof of outage, so every configured profile is attempted.
   */
  async findCurrent(
    machine: MachineConfig,
    preferred: SystemConfig,
  ): Promise<{ client: RemoteClient; probe: RemoteProbe }> {
    const failures: Error[] = [];
    const seen = new Set<string>();
    for (const system of [preferred, null, ...machine.systems]) {
      throwIfAborted(this.signal);
      const connection = connectionFor(machine, system);
      const key = JSON.stringify(connection);
      if (seen.has(key)) continue;
      seen.add(key);
      const client = this.client(machine, system);
      try {
        return { client, probe: await this.probeSystem(client, preferred) };
      } catch (error) {
        if (error instanceof AuthenticationFailed || error instanceof ConnectionLost) {
          failures.push(error);
        } else throw error;
      }
    }
    if (failures.length > 0 && failures.every((error) => error instanceof AuthenticationFailed)) {
      throw new AuthenticationFailed(`no configured SSH profile authenticates to ${machine.id}`);
    }
    if (failures.length === 1) {
      const only = failures[0];
      if (only) throw only;
    }
    throw new ConnectionLost(`no configured SSH profile reaches ${machine.id}`);
  }

  async probeSystem(
    client: RemoteClient,
    system: SystemConfig,
    requirements?: string[],
  ): Promise<RemoteProbe> {
    const probe = await client.probe(requirements ?? [], { signal: this.signal });
    throwIfAborted(this.signal);
    if (system.grub_entry && probe.efi?.current === system.boot_entry) {
      const menu = await client.probe(requirements ?? [], {
        grub: true,
        grubBootEntry: system.boot_entry,
        signal: this.signal,
      });
      throwIfAborted(this.signal);
      return menu;
    }
    return probe;
  }

  static isTarget(
    probe: RemoteProbe,
    system: SystemConfig,
    grub: Record<string, unknown> | null = null,
  ): boolean {
    return SystemSwitcher.targetMismatch(probe, system, grub) === null;
  }

  /** Explain the same boot checks used to authorize execution. */
  static targetMismatch(
    probe: RemoteProbe,
    system: SystemConfig,
    grub: Record<string, unknown> | null = null,
  ): string | null {
    const boot = `Boot${system.boot_entry}`;
    if (!probe.efi?.current) return '无法识别当前 UEFI 启动项';
    if (probe.efi.current !== system.boot_entry) {
      return `当前系统的 UEFI 启动项 Boot${probe.efi.current} 与目标 ${boot} 不匹配`;
    }
    if (!system.grub_entry) return null;
    const prefix = `UEFI 启动项 ${boot} 已匹配，`;
    const menu = (probe.grub ?? {}) as Record<string, unknown>;
    if (menu.boot_entry !== system.boot_entry) return prefix + '无法核验该启动项的 GRUB 菜单';
    const entries = (menu.entries ?? []) as Array<Record<string, unknown>>;
    const entry = resolveGrubEntry(entries, system.grub_entry);
    if (!entry || !entry.selectable) {
      return prefix + `无法唯一确定可启动的 GRUB 条目 ${system.grub_entry}`;
    }
    if (!entry.matches_boot) {
      if (entry.same_os === false) {
        return prefix + `当前系统的根分区参数与目标 GRUB 条目 ${system.grub_entry} 不匹配`;
      }
      if (entry.matches_boot !== false) return prefix + '缺少运行内核与 GRUB 条目的匹配信息';
      const current = probe.kernel_release ? ` ${probe.kernel_release}` : '';
      const target =
        typeof entry.kernel === 'string' && entry.kernel
          ? `目标内核镜像 ${entry.kernel}`
          : `目标 GRUB 条目 ${system.grub_entry}`;
      return prefix + `当前运行内核${current} 与${target} 不匹配`;
    }
    if (grub !== null) {
      if (
        grub.id !== entry.id ||
        grub.signature !== entry.signature ||
        !isDeepStrictEqual(grub.identity, menu.identity)
      ) {
        return prefix + 'GRUB 条目或菜单与切换前的记录不一致';
      }
    } else if (entries.filter((item) => Boolean(item.matches_boot)).length !== 1) {
      return prefix + '多个 GRUB 条目匹配当前内核，无法唯一核验启动项';
    }
    return null;
  }

  static grubTarget(
    machine: MachineConfig,
    system: SystemConfig,
    probe: RemoteProbe,
  ): Record<string, unknown> {
    const menu = probe.grub as Record<string, unknown> | undefined;
    if (!menu || menu.boot_entry !== system.boot_entry) {
      if (probe.grub_error_code === 'esp_unmounted') {
        throw new RemoteError(
          `无法读取 Boot${system.boot_entry} 的 GRUB 菜单。请在目标系统中挂载对应的 EFI 系统分区后重试。`,
        );
      }
      const reason = probe.grub_error ?? 'the selected UEFI entry has no verified menu';
      throw new RemoteError(`cannot read the GRUB menu for Boot${system.boot_entry}: ${reason}`);
    }
    const entries = (menu.entries ?? []) as Array<Record<string, unknown>>;
    const entry = resolveGrubEntry(entries, system.grub_entry);
    if (!entry || !entry.selectable) {
      throw new RemoteError(`GRUB entry is missing or cannot be verified: ${system.grub_entry}`);
    }
    for (const other of machine.systems) {
      if (other.id !== system.id && other.boot_entry === system.boot_entry) {
        if (resolveGrubEntry(entries, other.grub_entry) === entry) {
          throw new RemoteError(`systems ${system.id} and ${other.id} select the same GRUB entry`);
        }
      }
    }
    return { id: entry.id, signature: entry.signature, identity: menu.identity };
  }

  static switchedTarget(
    probe: RemoteProbe,
    system: SystemConfig,
    target: Record<string, unknown>,
  ): boolean {
    if (target.efi_only) {
      const firmware = probe.efi ?? { entries: {} };
      return firmware.current === system.boot_entry && !firmware.next;
    }
    const menu = (probe.grub ?? {}) as Record<string, unknown>;
    return (
      SystemSwitcher.isTarget(probe, system, (target.grub as Record<string, unknown>) ?? null) &&
      !probe.efi?.next &&
      (!system.grub_entry || !(menu.next_entry || menu.prev_saved_entry))
    );
  }

  prepareSwitch(
    probe: RemoteProbe,
    system: SystemConfig,
    options: { grub?: Record<string, unknown> | null; efiOnly?: boolean } = {},
  ): Record<string, unknown> {
    if (probe.efi?.next) {
      throw new RemoteError('existing BootNext conflicts with automatic switching');
    }
    const entry = probe.efi?.entries?.[system.boot_entry];
    if (!entry || !entry.active) {
      throw new RemoteError('target EFI entry is missing or inactive');
    }
    const now = Date.now() / 1000;
    const target: Record<string, unknown> = {
      previous_boot_id: probe.boot_id,
      requested: now,
      deadline: now + this.config.policy.boot_timeout,
    };
    if (options.grub) {
      const menu = probe.grub as Record<string, unknown>;
      if (!menu.one_shot) {
        throw new RemoteError('the shared GRUB environment does not support one-time boot');
      }
      if (menu.next_entry || menu.prev_saved_entry) {
        throw new RemoteError('existing GRUB boot selection conflicts with automatic switching');
      }
      target.grub = options.grub;
    }
    if (options.efiOnly) target.efi_only = true;
    return target;
  }

  /** Submit a reboot; a lost acknowledgement is reconciled, never replayed. */
  static async submitSwitch(
    current: RemoteClient,
    probe: RemoteProbe,
    system: SystemConfig,
    token: string,
    grub: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      throwIfAborted(signal);
      await submitSwitch(
        current,
        {
          root: current.root(probe),
          previousBootId: probe.boot_id,
          bootEntry: system.boot_entry,
          token,
          ...(grub !== null ? { grub } : {}),
        },
        signal,
      );
      return true;
    } catch (error) {
      if (error instanceof ConnectionLost || error instanceof UncertainSubmission) return false;
      throw error;
    }
  }

  async waitBoot(
    machine: MachineConfig,
    system: SystemConfig,
    target: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ client: RemoteClient; probe: RemoteProbe }> {
    const deadline = target.deadline as number;
    while (Date.now() / 1000 < deadline) {
      throwIfAborted(signal);
      try {
        const current = await this.findCurrent(machine, system);
        if (current.probe.boot_id !== target.previous_boot_id) {
          if (!SystemSwitcher.switchedTarget(current.probe, system, target)) {
            if (target.efi_only) {
              throw new RemoteError(`重启后未确认已进入 UEFI 启动项 Boot${system.boot_entry}`);
            }
            const detail = SystemSwitcher.targetMismatch(
              current.probe,
              system,
              (target.grub as Record<string, unknown>) ?? null,
            );
            throw new RemoteError(`重启后核验失败，${detail ?? '一次性启动项尚未清除'}`);
          }
          return current;
        }
      } catch (error) {
        if (!(error instanceof ConnectionLost) && !(error instanceof AuthenticationFailed)) {
          throw error;
        }
      }
      const remaining = Math.max(0, deadline - Date.now() / 1000);
      await sleep(Math.min(this.config.policy.poll_interval, remaining) * 1000, signal);
    }
    throw new Paused('boot timeout; reconcile the existing reboot intent before resuming');
  }
}

function defaultClientFactory(
  machine: MachineConfig,
  system: SystemConfig | null,
  policy: PolicyConfig,
): RemoteClient {
  return new RemoteClient({ machine, system, policy }, remoteRunnerSource());
}

export { RemoteClient, Store, SystemSwitcher as Switcher, mergedEnv, path, posix };
export type { Job, RemoteJobStatus };
export { acknowledgeJob, cancelJob, downloadArtifacts, jobStatus, stageJob, startJob };
export { AutoBenchError, TargetMismatch, randomUUID, remoteRunnerSource };
