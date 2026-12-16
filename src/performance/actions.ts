/**
 * Execution primitives for the task-scoped MCP tools.
 *
 * Port of `src/autobench/performance/actions.py`. The class owns the frozen
 * benchmark method, the associated software packages/builders and the mapping
 * from `machine/system` keys to configuration, and executes the remote
 * operations behind `ssh_exec`, `prepare_benchmark`, `run_quick_check`,
 * `run_configuration_experiment`, `apply_configuration`, `switch_system` and
 * `build_deploy`.
 *
 * The build/deploy orchestration (`build_deploy.py`, `remote_build.py`,
 * `deploy_files.py`) is owned by another porting task. It is injected through
 * `ActionDeps` instead of imported directly so this module stays unit-testable
 * in isolation and a failure in the build pipeline cannot make the MCP data
 * layer unimportable. Every dependency is a thin, named function so wiring is
 * explicit in `src/services.ts`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, posix } from 'node:path';
import { AutoBenchError, ConfigurationFieldError } from '../shared/errors.js';
import { shellJoin, shellQuote } from '../shared/shell.js';
import {
  connectionFor,
  type BenchmarkConfig,
  type Config,
  type MachineConfig,
  type SystemConfig,
} from '../core/config/index.js';
import type { Builder, BuildAction, Software } from '../build/models.js';
import { getAdapter } from '../adapters/index.js';
import { throwIfAborted } from '../shared/async.js';
import { acquireFileLock, machineLockPath, privateDir } from '../core/storage/locks.js';
import { SystemSwitcher } from '../core/scheduler/switcher.js';
import type { RemoteClient, RemoteProbe, SshConnection } from '../ssh/client.js';
import { runExperiment, type ExperimentStepResult } from './experiment.js';
import { sensitiveEnv } from './store.js';

/** Operations that run a command on a test system (and need the target check). */
export const SYSTEM_OPERATIONS = new Set([
  'ssh_exec',
  'prepare_benchmark',
  'run_quick_check',
  'run_configuration_experiment',
  'apply_configuration',
]);

/** Progress callbacks carry a phase name, output chunks or an exit code. */
export interface ProgressUpdate {
  phase?: string;
  chunk?: Buffer;
  exit_code?: number;
  retry_error?: string;
  [key: string]: unknown;
}

export type Progress = (update: ProgressUpdate) => void;

/** One command execution on the target, exactly as the controller records it. */
export interface CommandOutput {
  exit_code: number;
  output: string;
  truncated: boolean;
}

export interface PreparedTarget {
  client: RemoteClient;
  probe: RemoteProbe;
}

export interface PrepareTargetOptions {
  signal?: AbortSignal;
  config: Config;
  machine: MachineConfig;
  system: SystemConfig;
  autoSwitch: boolean;
  progress: Progress;
  forceReboot?: boolean;
}

export interface DeployCommandOptions {
  signal?: AbortSignal;
  client: RemoteClient;
  connection: SshConnection;
  script: string;
  env: Record<string, string>;
  timeout: number;
  strict: boolean;
  onChunk: (chunk: Buffer) => void;
}

/** The subset of `RemoteBuild` (`src/build/remote_build.ts`) used here. */
export interface RemoteBuildLike {
  root: string;
  runId: string;
}

export interface RemoteBuildOptions {
  builder: Builder;
  config: Config;
  root: string;
  software: Software;
  runId: string;
  progress: Progress;
  requireCleanGit: boolean;
  /** Retry a connection-class failure; the builder's `SystemSwitcher.retry`. */
  retryConnect: <T>(operation: () => Promise<T>) => Promise<T>;
}

export interface BuildDeployOptions {
  signal?: AbortSignal;
  config: Config;
  software: Software;
  source: string;
  action: BuildAction;
  progress: Progress;
  remote: RemoteBuildLike | null;
  protected: Set<string> | null;
  resume: boolean;
  retryConnections: boolean;
}

/**
 * Dependencies that live in modules owned by the build/deploy porting task.
 * `src/services.ts` (or the controller wiring) supplies the real functions.
 */
export interface ActionDeps {
  /** `build_deploy.prepare_target`: verify (and switch to) the target system. */
  prepareTarget(options: PrepareTargetOptions): Promise<PreparedTarget>;
  /** `build_deploy.retry_target_lock`: retry only connection/reservation. */
  retryTargetLock(options: {
    signal?: AbortSignal;
    config: Config;
    client: RemoteClient;
    probe: RemoteProbe;
    operation: (connection: SshConnection) => Promise<void>;
    progress: Progress;
  }): Promise<void>;
  /** `build_deploy.execute`: run the software's build and deploy steps. */
  executeBuildDeploy(options: BuildDeployOptions): Promise<void>;
  /** `remote_build.RemoteBuild` constructor. */
  createRemoteBuild(options: RemoteBuildOptions): RemoteBuildLike;
  /** `RemoteClient.run_deploy_command`: run a script through the locked channel. */
  runDeployCommand(options: DeployCommandOptions): Promise<number>;
  /** `RemoteClient.upload`: atomic content-addressed upload over a new connection. */
  upload(client: RemoteClient, localPath: string, remotePath: string): Promise<void>;
  /** Local path of `remote/remote_runner.py` (uploaded next to the job). */
  remoteRunnerPath: string;
}

/** `remote_build.key(name)`: a stable 16-hex-character directory name. */
export function remoteBuildKey(name: string): string {
  return createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 16);
}

/** Keep credential-bearing overrides out of method descriptions and agent logs. */
export function publicEnv(env: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!sensitiveEnv(name, value)) result[name] = value;
  }
  return result;
}

/** Describe a frozen benchmark method without probing a host or opening the archive. */
export function methodInfo(method: BenchmarkConfig): Record<string, unknown> {
  const execution = getAdapter(method.type).execution(method) as {
    build_argv: string[];
    run_argv: string[];
  };
  return {
    id: method.id,
    type: method.type,
    build: shellJoin(execution.build_argv),
    run: shellJoin(execution.run_argv),
    source_sha256: method.source_sha256,
    subdir: method.source_subdir,
    warmup: method.warmup,
    repetitions: method.repetitions,
    environment: Object.keys(publicEnv(method.env)),
  };
}

/**
 * POSIX path join matching `pathlib`'s `/` operator: duplicate separators and
 * `.` segments collapse, `..` is preserved (it is never resolved here), and an
 * absolute segment restarts the path.
 */
function remotePath(...parts: string[]): string {
  const segments: string[] = [];
  let absolute = false;
  for (const part of parts) {
    if (part === '') continue;
    if (part.startsWith('/')) {
      absolute = true;
      segments.length = 0;
    }
    for (const segment of part.split('/')) {
      if (segment === '' || segment === '.') continue;
      segments.push(segment);
    }
  }
  const joined = segments.join('/');
  if (absolute) return `/${joined}`;
  return joined === '' ? '.' : joined;
}

function systemKey(machine: MachineConfig, system: SystemConfig): string {
  return `${machine.id}/${system.id}`;
}

function lstatOrNull(target: string): import('node:fs').Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

export class Actions {
  readonly root: string;
  readonly config: Config;
  readonly method: BenchmarkConfig;
  readonly deps: ActionDeps;
  /** Mutable by design: the controller updates the deployed GRUB entry. */
  readonly systems: Map<string, { machine: MachineConfig; system: SystemConfig }>;
  private readonly packages: Map<string, Software>;
  private readonly builders: Map<string, Builder>;
  private readonly protected: Set<string>;

  constructor(
    root: string,
    config: Config,
    software: { software: Software[]; builders: Builder[] },
    protectedPaths: Iterable<string>,
    deps: ActionDeps,
  ) {
    this.root = privateDir(root);
    this.config = config;
    const method = config.benchmarks[0];
    if (!method) throw new AutoBenchError('配置中没有测试方法');
    this.method = method;
    this.deps = deps;
    this.packages = new Map(software.software.map((item) => [item.name, item]));
    this.builders = new Map(software.builders.map((item) => [item.name, item]));
    this.protected = new Set(protectedPaths);
    this.systems = new Map();
    for (const machine of config.machines) {
      for (const system of machine.systems) {
        this.systems.set(systemKey(machine, system), { machine, system });
      }
    }
  }

  /** Look up an authorized `machine/system` pair. */
  target(key: string): { machine: MachineConfig; system: SystemConfig } {
    const entry = this.systems.get(key);
    if (!entry) throw new ConfigurationFieldError('系统未获授权', []);
    return entry;
  }

  /** Describe the frozen test without probing a host or opening the archive. */
  benchmarkMethod(system: string): Record<string, unknown> {
    const { system: target } = this.target(system);
    const method = this.method;
    return {
      ...methodInfo(method),
      system,
      source_archive: method.source_archive,
      build_timeout: method.build_timeout,
      timeout: method.timeout,
      settle_seconds: this.config.policy.settle_seconds,
      system_env: publicEnv(target.env),
      benchmark_env: publicEnv(method.env),
      env_order: '测试环境变量覆盖同名系统变量。仅列出非敏感配置，运行目录由 AutoBench 设置。',
      results: {
        round_dir: remotePath(
          this.config.policy.output_dir,
          '{run_id}',
          system,
          method.id,
          'round-{repetition:03d}',
        ),
        reports: '优先解析 results/ 下的文本报告，无可解析结果时读取 run.stdout。',
        metrics:
          '按并发副本数和测试项读取 UnixBench 最终表格。result 为原始结果，index 为相对基准的指数。综合分仅取自 Index Score。',
        aggregation: '按正式轮次返回 samples、算术平均值 mean 和中位数 median，预热不计入。',
      },
    };
  }

  /** Software sources, including the legacy build copy when one exists. */
  sources(): Record<string, Record<string, unknown>> {
    const sources: Record<string, Record<string, unknown>> = {};
    for (const [name, software] of this.packages) {
      // Python uses `or` / truthiness here, so an empty builder means "local".
      const builder = software.builder || 'local';
      const info: Record<string, unknown> = {
        source_dir: software.source_dir,
        builder,
        sync_method: software.builder ? software.sync_method : null,
        target: `${software.machine}/${software.system}`,
      };
      const legacy = remotePath(this.root, remoteBuildKey(name));
      const legacyInfo = lstatOrNull(legacy);
      if (legacyInfo?.isDirectory() && !legacyInfo.isSymbolicLink()) {
        info.legacy_copy = legacy;
      }
      sources[name] = info;
    }
    return sources;
  }

  /** Public connection identity per system; credentials are never returned. */
  connections(): Record<string, { host: string; port: number; username: string }> {
    const result: Record<string, { host: string; port: number; username: string }> = {};
    for (const [key, { machine, system }] of this.systems) {
      const ssh = connectionFor(machine, system);
      result[key] = { host: ssh.host, port: ssh.port, username: ssh.username };
    }
    return result;
  }

  /**
   * Build (and deploy) one associated software package.
   *
   * `auto_switch` is forced on for the run so the shared deployment path checks
   * and switches EFI under the machine lock after a successful build, without
   * changing the user's saved setting.
   */
  async build(
    name: string,
    op: Record<string, unknown>,
    progress: Progress,
    resume = false,
    signal?: AbortSignal,
  ): Promise<void> {
    const saved = this.packages.get(name);
    if (!saved) throw new ConfigurationFieldError('找不到已保存的软件', []);
    const software: Software = { ...saved, auto_switch: true };
    const builder = software.builder === null ? undefined : this.builders.get(software.builder);
    let remote: RemoteBuildLike | null = null;
    if (builder) {
      const switcher = new SystemSwitcher(this.config);
      remote = this.deps.createRemoteBuild({
        builder,
        config: this.config,
        root: this.root,
        software,
        runId: String(op.id),
        progress,
        requireCleanGit: true,
        retryConnect: (operation) => switcher.retry(operation, { signal }),
      });
      // A resumed build continues inside the existing remote work directory.
      if (resume && typeof op.work_dir === 'string') {
        remote.root = posix.dirname(op.work_dir);
      }
    }
    await this.deps.executeBuildDeploy({
      config: this.config,
      software,
      source: software.source_dir,
      action: 'build_and_deploy',
      progress,
      remote,
      protected: this.protected,
      resume,
      retryConnections: true,
      signal,
    });
  }

  /** Candidate kernels after a deployment, verified under the machine lock. */
  async kernels(system: string): Promise<Array<{ id: string; kernel: string; current: boolean }>> {
    const { machine, system: target } = this.target(system);
    const lock = await acquireFileLock(machineLockPath(this.config.policy.state_dir, machine.id));
    try {
      const switcher = new SystemSwitcher(this.config);
      const client = switcher.client(machine, target);
      const probe = await switcher.retry(() =>
        client.probe([], { grub: true, grubBootEntry: target.boot_entry }),
      );
      const firmware = (probe.efi ?? {}) as { current?: string };
      if (firmware.current !== target.boot_entry) {
        throw new AutoBenchError('部署后未能核验目标系统');
      }
      const menu = (probe.grub ?? {}) as { entries?: Array<Record<string, unknown>> };
      return (menu.entries ?? [])
        .filter((entry) => Boolean(entry.selectable) && Boolean(entry.same_os))
        .map((entry) => ({
          id: String(entry.id),
          kernel: String(entry.kernel),
          current: Boolean(entry.matches_boot),
        }));
    } finally {
      await lock.release();
    }
  }

  /**
   * Execute one remote operation on an authorized system.
   *
   * `switch_system` returns the verified boot id. Every other operation runs
   * under the remote deployment lock channel so a system switch cannot
   * interleave with a running command.
   */
  async remote(
    tool: string,
    system: string,
    args: Record<string, unknown>,
    progress: Progress,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const switching = tool === 'switch_system';
    if (!switching && !SYSTEM_OPERATIONS.has(tool)) {
      throw new ConfigurationFieldError('此工具不执行远程操作', []);
    }
    const entry = this.target(system);
    const machine = entry.machine;
    let target = entry.system;
    const switcher = new SystemSwitcher(this.config, undefined, signal);
    const machineLock = await acquireFileLock(
      machineLockPath(this.config.policy.state_dir, machine.id),
    );
    try {
      throwIfAborted(signal);
      const candidate = typeof args.candidate_grub === 'string' ? args.candidate_grub : '';
      if (candidate) {
        // A candidate kernel must resolve to a verified, selectable GRUB entry,
        // including on a shared EFI installation.
        target = { ...target, grub_entry: candidate };
        const found = await switcher.retry(() => switcher.findCurrent(machine, target));
        SystemSwitcher.grubTarget(machine, target, found.probe);
      }
      const prepared = await this.deps.prepareTarget({
        config: this.config,
        machine,
        system: target,
        autoSwitch: switching,
        signal,
        progress,
        ...(candidate ? { forceReboot: true } : {}),
      });
      const client = prepared.client;
      const probe = prepared.probe;
      if (switching) {
        if (candidate) entry.system.grub_entry = candidate;
        return { system, boot_id: probe.boot_id, grub: target.grub_entry };
      }
      progress({ phase: 'connecting' });
      const root = client.root(probe);
      const method = this.method;
      const work = remotePath(root, 'performance', basename(this.root));
      const result: Record<string, unknown> = {};

      const execute = async (connection: SshConnection): Promise<void> => {
        const run = async (
          script: string,
          env: Record<string, string> = {},
          timeout = 1800,
        ): Promise<CommandOutput> => {
          throwIfAborted(signal);
          progress({ phase: 'executing' });
          const chunks: Buffer[] = [];
          let total = 0;
          const limit = args.save_as ? 8 * 1024 * 1024 : 65536;
          const onChunk = (chunk: Buffer): void => {
            total += chunk.length;
            chunks.push(chunk);
            // Keep only the trailing `limit` bytes; the truncation flag is sticky.
            let length = chunks.reduce((sum, item) => sum + item.length, 0);
            while (length > limit && chunks.length > 0) {
              const head = chunks[0];
              if (head === undefined) break;
              const excess = length - limit;
              if (head.length <= excess) {
                chunks.shift();
                length -= head.length;
              } else {
                chunks[0] = head.subarray(excess);
                length -= excess;
              }
            }
          };
          const code = await this.deps.runDeployCommand({
            client,
            connection,
            script,
            env,
            timeout,
            strict: tool !== 'ssh_exec',
            signal,
            onChunk,
          });
          return {
            exit_code: code,
            output: Buffer.concat(chunks).toString('utf8'),
            truncated: total > limit,
          };
        };

        if (tool === 'run_configuration_experiment') {
          const experiment = await runExperiment(
            args as unknown as Parameters<typeof runExperiment>[0],
            async (command, env) => {
              const output = await run(command, env ?? {});
              return output as ExperimentStepResult;
            },
          );
          Object.assign(result, experiment);
        } else if (tool === 'apply_configuration') {
          // Strict Bash: a failed step stops the sequence and the restore state
          // recorded here is what the controller uses to decide the task error.
          const inspectCommand = String(args.inspect_command);
          const verifyCommand =
            typeof args.verify_command === 'string' && args.verify_command !== ''
              ? args.verify_command
              : inspectCommand;
          for (const [key, command] of [
            ['before', inspectCommand],
            ['apply', String(args.command)],
            ['after', verifyCommand],
          ] as const) {
            const output = await run(command);
            result[key] = output;
            if (output.exit_code !== 0) break;
          }
          result.restore = args.restore;
        } else if (tool === 'prepare_benchmark' || tool === 'run_quick_check') {
          const adapter = getAdapter(method.type);
          const execution = adapter.execution(method) as {
            run_argv: string[];
            artifact_dir: string;
          };
          const boot = probe.boot_id;
          const buildId = createHash('sha256')
            .update(`${system}:${boot}`)
            .digest('hex')
            .slice(0, 32);
          const job = remotePath(work, 'jobs', buildId);
          const sample = randomUUID().replace(/-/g, '');
          const archive = remotePath(job, 'source.tar');
          await switcher.retry(() => this.deps.upload(client, method.source_archive, archive));
          await switcher.retry(() =>
            this.deps.upload(client, this.deps.remoteRunnerPath, remotePath(job, 'runner.py')),
          );
          const manifest = {
            build_id: buildId,
            boot_id: boot,
            system_env: target.env,
            benchmark_env: method.env,
            source_path: archive,
            source_sha256: method.source_sha256,
            execution,
          };
          const payload = {
            manifest,
            sample,
            run: tool === 'run_quick_check',
            prefix: Array.isArray(args.profile_prefix) ? args.profile_prefix : [],
          };
          const script =
            `cd ${shellQuote(job)}\npython3 runner.py diagnostic <<'AB_PAYLOAD'\n` +
            `${JSON.stringify(payload)}\nAB_PAYLOAD\n`;
          Object.assign(result, await run(script, {}, method.timeout + method.build_timeout + 30));
          if (result.exit_code === 0) {
            const cwd = remotePath(job, sample, 'work');
            Object.assign(result, methodInfo(method), {
              cwd,
              executable: remotePath(cwd, execution.run_argv[0] ?? ''),
              result_dir: remotePath(job, sample, 'artifacts', execution.artifact_dir),
              binary_dir: remotePath(
                work,
                'builds',
                buildId,
                'source',
                method.source_subdir ?? '',
                'pgms',
              ),
              system_env: Object.keys(publicEnv(target.env)),
              official: false,
            });
          }
        } else {
          // The controller validates non-empty params before dispatch; this guard
          // keeps a missing command from silently running `undefined`.
          if (typeof args.command !== 'string' || args.command.trim() === '') {
            throw new ConfigurationFieldError('操作内容不能为空', []);
          }
          Object.assign(result, await run(args.command));
        }
      };

      await this.deps.retryTargetLock({
        config: this.config,
        client,
        probe,
        operation: execute,
        signal,
        progress,
      });
      return result;
    } finally {
      await machineLock.release();
    }
  }
}
