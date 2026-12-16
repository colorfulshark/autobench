/**
 * Operations shared by the CLI and the local Web controller.
 *
 * This is the TypeScript counterpart of `src/autobench/services.py`: connection
 * probes, boot-entry discovery, configuration validation and run execution.
 */

import { statSync } from 'node:fs';
import {
  AutoBenchError,
  AuthenticationFailed,
  ConfigurationFieldError,
  ConnectionLost,
  SshHandshakeTimeout,
} from '../../shared/errors.js';
import {
  connectionFor,
  makePolicy,
  type Config,
  type MachineConfig,
  type SSHConfig,
  type SystemConfig,
} from '../../core/config/index.js';
import { Store } from '../../core/storage/store.js';
import { RemoteClient } from '../../ssh/client.js';
import { Scheduler, inspectMachine } from '../../core/scheduler/index.js';
import { remoteRunnerSource } from '../../core/scheduler/switcher.js';

export interface ProbeCheck {
  id: string;
  status: 'passed' | 'failed';
  message: string;
}

export interface BootEntry {
  id: string;
  label: string;
  active: boolean;
}

export interface GrubMenu {
  boot_entry: string | null;
  default_entry: string | null;
  entries: Array<{ id: string; label: string; selectable: boolean }>;
  error: string | null;
}

export interface BootEntriesResult {
  entries: BootEntry[];
  grub?: GrubMenu;
}

function clientFor(ssh: SSHConfig, connectTimeout: number, label = 'connection'): RemoteClient {
  const policy = makePolicy({ connect_timeout: connectTimeout, reconnect_timeout: connectTimeout });
  const machine: MachineConfig = {
    id: label,
    ssh,
    systems: [
      {
        id: 'probe',
        enabled: true,
        boot_entry: '0000',
        grub_entry: null,
        init_command: '',
        ssh: {},
        env: {},
      },
    ],
    remote_dir: '.local/state/autobench',
  };
  return new RemoteClient({ machine, system: null, policy }, remoteRunnerSource());
}

/**
 * Run one probe and translate transport failures into user-facing messages.
 * Peer addresses and credentials are never echoed.
 */
async function probeSsh(
  ssh: SSHConfig,
  connectTimeout: number,
  requirements: string[],
  options: { grub?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (ssh.verify_host_key) {
    try {
      statSync(ssh.known_hosts);
    } catch {
      throw new AutoBenchError('主机密钥文件不存在，请在高级设置中选择已核验的 known_hosts 文件。');
    }
  }
  for (const keyPath of ssh.client_keys) {
    try {
      statSync(keyPath);
    } catch {
      throw new AutoBenchError('私钥文件不存在，请选择服务器上的私钥文件。');
    }
  }
  const client = clientFor(ssh, connectTimeout);
  try {
    if (options.grub) {
      return (await client.probe(requirements, { grub: true })) as unknown as Record<
        string,
        unknown
      >;
    }
    return (await client.probe(requirements)) as unknown as Record<string, unknown>;
  } catch (error) {
    if (error instanceof AuthenticationFailed) {
      throw new AutoBenchError('SSH 认证失败，请检查用户名和所选认证方式。');
    }
    if (error instanceof SshHandshakeTimeout) {
      throw new AutoBenchError('SSH 握手超时，请检查目标主机的 SSH 服务、端口和网络连接。');
    }
    if (error instanceof ConnectionLost) {
      throw new AutoBenchError('连接失败，请检查主机地址、端口、网络和代理设置。');
    }
    if (error instanceof AutoBenchError) {
      throw new AutoBenchError('无法读取远端信息，请确认远端已安装 Python 3 并检查登录 Shell。');
    }
    throw error;
  }
}

/** Read UEFI and GRUB entries without modifying boot state or configuration. */
export async function identifyBootEntries(
  ssh: SSHConfig,
  connectTimeout = 15,
): Promise<BootEntriesResult> {
  const probe = await probeSsh(ssh, connectTimeout, ['efibootmgr'], { grub: true });
  const efi = (probe.efi ?? {}) as {
    current?: string;
    entries?: Record<string, { label?: string; active?: boolean }>;
  };
  const entries: BootEntry[] = Object.entries(efi.entries ?? {})
    .filter(([entry]) => /^[a-fA-F0-9]{4}$/.test(entry))
    .map(([entry, item]) => ({
      id: entry.toUpperCase(),
      label: item.label ?? '',
      active: Boolean(item.active),
    }));
  if (entries.length === 0) {
    let message = '未识别到 UEFI 启动项，请检查 efibootmgr 与非交互 sudo 权限。';
    if (typeof probe.efi_error === 'string' && probe.efi_error) message += ' ' + probe.efi_error;
    throw new AutoBenchError(message);
  }
  const result: BootEntriesResult = { entries };
  const menu = probe.grub as Record<string, unknown> | undefined;
  if (menu) {
    result.grub = {
      boot_entry: (menu.boot_entry as string | null) ?? null,
      default_entry: (menu.default_entry as string | null) ?? null,
      entries: ((menu.entries ?? []) as Array<Record<string, unknown>>).map((entry) => ({
        id: typeof entry.id === 'string' ? entry.id : String(entry.id),
        label: typeof entry.label === 'string' ? entry.label : '',
        selectable: Boolean(entry.selectable) && Boolean(menu.one_shot),
      })),
      error: menu.one_shot ? null : '此 GRUB 环境不支持一次性启动。',
    };
  } else if (probe.grub_error) {
    result.grub = {
      boot_entry: efi.current ?? null,
      default_entry: null,
      entries: [],
      error:
        '无法识别 GRUB 启动项。 ' +
        String(typeof probe.grub_error === 'string' ? probe.grub_error : ''),
    };
  }
  return result;
}

/** Test connection and runtime requirements without creating state or changing UEFI. */
export async function probeConnection(
  ssh: SSHConfig,
  connectTimeout = 15,
): Promise<{ checks: ProbeCheck[] }> {
  const requirements = ['python3', 'systemd-run', 'systemctl', 'efibootmgr'];
  let probe: Record<string, unknown>;
  try {
    probe = await probeSsh(ssh, connectTimeout, requirements);
  } catch (error) {
    if (error instanceof AutoBenchError) {
      return {
        checks: [{ id: 'connection', status: 'failed', message: error.message }],
      };
    }
    throw error;
  }
  const check = (id: string, passed: boolean, message: string): ProbeCheck => ({
    id,
    status: passed ? 'passed' : 'failed',
    message,
  });
  const efi = (probe.efi ?? {}) as { current?: string };
  const commands = (probe.commands ?? {}) as Record<string, string | null>;
  const python = (probe.python ?? []) as number[];
  const checks: ProbeCheck[] = [
    check(
      'connection',
      true,
      ssh.verify_host_key ? 'SSH 连接及主机密钥校验通过' : '连接成功，已忽略主机密钥校验',
    ),
    check(
      'uefi',
      Boolean(efi.current),
      efi.current ? '已读取 UEFI 启动项' : '无法读取 UEFI，请检查 efibootmgr 与非交互 sudo 权限',
    ),
    check(
      'runtime',
      Boolean(probe.systemd_available) &&
        Number(probe.systemd_version ?? 0) >= 240 &&
        compareVersion(python, [3, 8]) >= 0,
      '运行环境要求 Python ≥3.8、systemd ≥240 和非交互管理权限',
    ),
    check(
      'dependencies',
      requirements.every((name) => Boolean(commands[name])),
      '基础命令：Python、systemd-run、systemctl、efibootmgr',
    ),
    check(
      'disk',
      Number(probe.disk_free ?? 0) >= 256 * 1024 * 1024,
      '远端可用空间需不少于 256 MiB',
    ),
  ];
  return { checks };
}

function compareVersion(left: number[], right: number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a - b;
  }
  return 0;
}

/**
 * Validate local SSH files with field locations, then select enabled systems.
 * Document indices are preserved even when earlier targets are disabled.
 */
export function validateConfig(config: Config): Config {
  for (let machineIndex = 0; machineIndex < config.machines.length; machineIndex += 1) {
    const machine = config.machines[machineIndex]!;
    if (!machine.systems.some((system) => system.enabled)) continue;
    const candidates: Array<SystemConfig | null> = [null, ...machine.systems];
    for (let systemIndex = 0; systemIndex < candidates.length; systemIndex += 1) {
      const system = candidates[systemIndex]!;
      if (system !== null && !system.enabled) continue;
      const ssh = connectionFor(machine, system);
      const paths: Array<{
        field: 'known_hosts' | 'client_keys';
        index: number | null;
        value: string;
      }> = [];
      if (ssh.verify_host_key)
        paths.push({ field: 'known_hosts', index: null, value: ssh.known_hosts });
      ssh.client_keys.forEach((value, index) => paths.push({ field: 'client_keys', index, value }));
      for (const entry of paths) {
        if (fileExists(entry.value)) continue;
        const location: Array<string | number> = ['machines', machineIndex];
        if (
          system !== null &&
          (entry.field in system.ssh ||
            (entry.field === 'known_hosts' && !machine.ssh.verify_host_key))
        ) {
          location.push('systems', systemIndex - 1);
        }
        location.push('ssh', entry.field);
        if (entry.index !== null) location.push(entry.index);
        throw new ConfigurationFieldError(
          `local SSH file does not exist: ${entry.value}`,
          location,
          'file_missing',
        );
      }
    }
  }
  return forRun(config);
}

function fileExists(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Re-export the enabled-system selection for callers that already validated. */
function forRun(config: Config): Config {
  const machines = config.machines
    .map((machine) => ({ ...machine, systems: machine.systems.filter((system) => system.enabled) }))
    .filter((machine) => machine.systems.length > 0);
  if (machines.length === 0) {
    throw new ConfigurationFieldError('请至少启用一个系统参与测试。', [], 'no_enabled_system');
  }
  return { ...config, machines };
}

/** Read-only discovery: only the currently booted OS is inspected. */
export async function inspections(
  config: Config,
  selected: string | null = null,
  clientFactory?: Parameters<typeof inspectMachine>[2],
): Promise<Array<Record<string, unknown>>> {
  const machines = forRun(config).machines.filter(
    (machine) => selected === null || machine.id === selected,
  );
  if (machines.length === 0) {
    if (config.machines.some((machine) => machine.id === selected)) {
      throw new Error(`机器 ${selected} 没有启用参与测试的系统。`);
    }
    throw new Error(`unknown machine: ${selected}`);
  }
  const result: Array<Record<string, unknown>> = [];
  for (const machine of machines) {
    try {
      result.push(await inspectMachine(config, machine, clientFactory));
    } catch (error) {
      if (error instanceof AutoBenchError) {
        result.push({ machine: machine.id, errors: [error.message] });
      } else throw error;
    }
  }
  return result;
}

export function createRun(config: Config): string {
  const store = new Store(config.policy.state_dir);
  try {
    return store.create(config);
  } finally {
    store.close();
  }
}

export interface ExecuteRunOptions {
  fetchOnly?: boolean;
  cancel?: boolean;
  report?: (message: string) => void;
  signal?: AbortSignal;
}

export async function executeRun(
  runId: string,
  stateDir: string,
  options: ExecuteRunOptions = {},
): Promise<string> {
  const store = new Store(stateDir);
  const report = options.report ?? (() => undefined);
  try {
    if (options.cancel) {
      // The active controller observes this even while it owns the run lock.
      store.requestCancel(runId);
      let locked = true;
      try {
        const lock = await store.runLock(runId);
        await lock.release();
      } catch (error) {
        if (!(error instanceof AutoBenchError)) throw error;
        locked = false;
      }
      if (!locked) {
        report('Cancellation requested; the active controller will apply it.');
        return 'cancel_requested';
      }
    }
    const scheduler = new Scheduler({ store, runId, report, signal: options.signal });
    return await scheduler.execute({ fetchOnly: options.fetchOnly ?? false });
  } finally {
    store.close();
  }
}

export interface RunStatusJob {
  id: string;
  machine: string;
  system: string;
  benchmark: string;
  repetition: number;
  status: string;
  reason: string | null;
  output: string | null;
  phase: string;
  wait_seconds?: number;
  source_run_id?: string;
}

export interface RunStatus {
  run_id: string;
  status: string;
  cancel_requested: boolean;
  jobs: RunStatusJob[];
  sources?: Array<Record<string, unknown>>;
}

export function runStatus(store: Store, runId: string): RunStatus {
  const run = store.run(runId);
  const jobs = store.jobs(runId);
  const result: RunStatus = {
    run_id: runId,
    status: run.status,
    cancel_requested: Boolean(run.cancel_requested),
    jobs: jobs.map((job) => ({
      id: job.id,
      machine: job.machine,
      system: job.system,
      benchmark: job.benchmark,
      repetition: job.repetition,
      status: job.status,
      reason: (job.details.reason as string | undefined) ?? null,
      output: (job.details.output as string | undefined) ?? null,
      phase: job.status,
    })),
  };
  for (const [index, job] of result.jobs.entries()) {
    const stored = jobs[index]!;
    if (run.status === 'merged') {
      job.source_run_id = String(stored.details.source_run_id);
    }
    const readyAt = stored.details.ready_at;
    if (job.status === 'stabilizing' && typeof readyAt === 'number' && Number.isFinite(readyAt)) {
      job.wait_seconds = Math.max(0, Math.ceil(readyAt - Date.now() / 1000));
    }
  }
  if (run.status === 'merged') {
    result.sources = store.mergeSources(runId).map((source) => ({
      run_id: source.run_id,
      status: source.status,
      created: source.created,
      folder: source.folder,
    }));
  }
  return result;
}
