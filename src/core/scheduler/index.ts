/**
 * Scheduler: drives every job of a run to a terminal, archived state.
 *
 * Reliability invariants implemented here (mirrors the Python scheduler):
 *  - machines run in parallel, jobs of one machine strictly serial;
 *  - submission intent is persisted before the remote start RPC;
 *  - a reboot intent is persisted before the switch request;
 *  - a lost reply is reconciled from remote state, never replayed;
 *  - artifacts must be downloaded and verified before acknowledgement;
 *  - the next system's jobs only start when the current jobs are archived.
 */

import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { posix } from 'node:path';
import {
  AuthenticationFailed,
  Cancelled,
  ConnectionLost,
  Paused,
  RemoteError,
  UncertainSubmission,
} from '../../shared/errors.js';
import { sleep, throwIfAborted } from '../../shared/async.js';
import { mergedEnv, type Config, type MachineConfig, type SystemConfig } from '../config/index.js';
import type { Job, JobDetails, Store } from '../storage/store.js';
import { TERMINAL } from '../storage/store.js';
import type { RemoteProbe } from '../../ssh/client.js';
import {
  acknowledgeJob,
  cancelJob,
  downloadArtifacts,
  jobStatus,
  stageJob,
  startJob,
} from '../../ssh/remote.js';
import { getAdapter } from '../../adapters/index.js';
import { remoteRunnerSource } from './runner-source.js';
import { SystemSwitcher, checkProbe, requirementsFor, type ClientFactory } from './switcher.js';

export type ProgressReporter = (message: string) => void;

export interface SchedulerOptions {
  store: Store;
  runId: string;
  clientFactory?: ClientFactory;
  report?: ProgressReporter;
  /** Aborted by SIGINT/SIGTERM: stops local work, never cancels remote jobs. */
  signal?: AbortSignal;
}

export class Scheduler extends SystemSwitcher {
  private readonly store: Store;
  private readonly runId: string;
  private readonly report: ProgressReporter;

  constructor(options: SchedulerOptions) {
    super(options.store.config(options.runId), options.clientFactory, options.signal);
    this.store = options.store;
    this.runId = options.runId;
    this.report = options.report ?? (() => undefined);
  }

  private event(job: Job | null, message: string): void {
    this.store.event(this.runId, job ? job.id : null, message);
    const label = job ? `${job.machine}/${job.system}/${job.id.slice(0, 8)}: ` : '';
    this.report(label + message);
  }

  private cancelled(): boolean {
    return Boolean(this.store.run(this.runId).cancel_requested);
  }

  private destination(job: Job): string {
    const round = `round-${String(job.repetition).padStart(3, '0')}`;
    return path.join(
      this.config.policy.output_dir,
      this.runId,
      job.machine,
      job.system,
      job.benchmark,
      round,
    );
  }

  private async requestSwitch(
    current: import('../../ssh/client.js').RemoteClient,
    probe: RemoteProbe,
    system: SystemConfig,
    job: Job,
    options: { grub?: Record<string, unknown> | null; efiOnly?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const target = this.prepareSwitch(probe, system, options);
    let key = 'switch';
    let token = job.id;
    let destination = `switching to Boot${system.boot_entry}`;
    if (options.efiOnly) {
      key = 'efi_bootstrap';
      token += '-efi';
      destination = `先切换到 UEFI 启动项 Boot${system.boot_entry}，确认后使用 grubby 检索内核`;
    } else if (options.grub) {
      destination += ` / GRUB ${String(options.grub.id)}`;
    }
    throwIfAborted(this.signal);
    if (this.cancelled()) throw new Cancelled('cancelled before switching');
    this.store.update(job.id, 'switching', { reason: null, [key]: target });
    this.event(job, destination);
    if (
      !(await SystemSwitcher.submitSwitch(
        current,
        probe,
        system,
        token,
        options.grub ?? null,
        this.signal,
      ))
    ) {
      this.event(job, 'reboot acknowledgement lost; checking the original reboot');
    }
    return target;
  }

  /** Ensure the machine boots the requested system, reconciling durable intents. */
  async ensureSystem(
    machine: MachineConfig,
    system: SystemConfig,
    job: Job,
  ): Promise<{
    client: import('../../ssh/client.js').RemoteClient;
    probe: RemoteProbe;
    grub: Record<string, unknown> | null;
  }> {
    let current = await this.retry(() => this.findCurrent(machine, system));
    checkProbe(current.probe);
    const details: JobDetails = this.store.job(job.id).details;
    const switchIntent = details.switch as Record<string, unknown> | undefined;
    let grub: Record<string, unknown> | null = null;
    if (!switchIntent && system.grub_entry) {
      let bootstrap = details.efi_bootstrap as Record<string, unknown> | undefined;
      if (!bootstrap && current.probe.efi?.current !== system.boot_entry) {
        bootstrap = await this.requestSwitch(current.client, current.probe, system, job, {
          efiOnly: true,
        });
      }
      if (bootstrap) {
        if (current.probe.boot_id === bootstrap.previous_boot_id) {
          current = await this.waitBoot(machine, system, bootstrap, this.signal);
        } else if (!SystemSwitcher.switchedTarget(current.probe, system, bootstrap)) {
          throw new RemoteError(`重启后未确认已进入 UEFI 启动项 Boot${system.boot_entry}`);
        }
        checkProbe(current.probe);
      }
    }
    let alreadyBooted: boolean;
    if (switchIntent) {
      grub = (switchIntent.grub as Record<string, unknown> | undefined) ?? null;
      if (current.probe.boot_id !== switchIntent.previous_boot_id) {
        if (!SystemSwitcher.switchedTarget(current.probe, system, switchIntent)) {
          throw new RemoteError('reboot reached an unexpected operating system or boot entry');
        }
      } else {
        // A durable intent may mean the SSH request reached the remote host.
        // Never send a second reboot; wait for or reconcile the original one.
        current = await this.waitBoot(machine, system, switchIntent, this.signal);
      }
      alreadyBooted = true;
    } else {
      alreadyBooted = SystemSwitcher.isTarget(current.probe, system);
      if (system.grub_entry) {
        grub = SystemSwitcher.grubTarget(machine, system, current.probe);
        if (!alreadyBooted && SystemSwitcher.isTarget(current.probe, system, grub)) {
          const evidence = { boot_id: current.probe.boot_id, target: grub };
          alreadyBooted = this.store
            .jobs(this.runId, machine.id)
            .some((item) => isDeepStrictEqual(item.details.grub_boot, evidence));
        }
      }
    }
    if (!switchIntent && !alreadyBooted) {
      const target = await this.requestSwitch(current.client, current.probe, system, job, { grub });
      current = await this.waitBoot(machine, system, target, this.signal);
    }
    // Use the target profile even if bootstrap credentials worked on the other OS.
    const target = this.client(machine, system);
    const requirements = requirementsFor(this.config);
    const targetProbe = await this.retry(() => this.probeSystem(target, system, requirements));
    if (
      !SystemSwitcher.isTarget(targetProbe, system, grub) ||
      targetProbe.boot_id !== current.probe.boot_id
    ) {
      throw new RemoteError('system boot changed during preparation');
    }
    checkProbe(targetProbe, requirements);

    return { client: target, probe: targetProbe, grub };
  }

  private async collect(
    client: import('../../ssh/client.js').RemoteClient,
    job: Job,
    remote: Awaited<ReturnType<typeof jobStatus>>,
  ): Promise<void> {
    const outcome = remote.state.status;
    if (!outcome || !TERMINAL.has(outcome)) {
      throw new RemoteError('invalid terminal remote state');
    }
    this.store.update(job.id, 'collecting', { remote_outcome: outcome, reason: null });
    const details = this.store.job(job.id).details;
    const directory = String(details.remote_dir);
    this.event(job, `collecting artifacts (${outcome})`);
    const common = remote.common;
    if (common?.inventory === undefined || common.inventory === null) {
      throw new RemoteError('shared build artifacts are not sealed');
    }
    await this.retry(() =>
      downloadArtifacts(
        client,
        String(common.directory),
        common.inventory,
        path.dirname(this.destination(job)),
        { signal: this.signal },
      ),
    );
    await this.retry(() =>
      downloadArtifacts(client, directory, remote.inventory, this.destination(job), {
        signal: this.signal,
      }),
    );
    // Acknowledge only after verification and durable local directory commit.
    await this.retry(() => acknowledgeJob(client, job.id, directory));
    const state = remote.state;
    const commands = state.commands ?? {};
    const command =
      commands.run ??
      state.warmup?.command ??
      commands.initialize ??
      ({} as { exit_code?: number });
    const code = command.exit_code;
    this.store.update(job.id, outcome, {
      archived: true,
      output: this.destination(job),
      reason: state.reason ?? null,
      ...(outcome === 'failed' && typeof code === 'number' && code !== 0
        ? { exit_code: code }
        : {}),
    });
    this.event(job, `archived: ${outcome}`);
  }

  private async drive(
    machine: MachineConfig,
    system: SystemConfig,
    job: Job,
    options: { fetchOnly?: boolean } = {},
  ): Promise<void> {
    const benchmark = this.config.benchmarks.find((item) => item.id === job.benchmark);
    if (!benchmark) throw new RemoteError(`unknown benchmark: ${job.benchmark}`);
    let details = job.details;
    if (details.archived) return;
    let directory = details.remote_dir;
    let client: import('../../ssh/client.js').RemoteClient;
    if (directory) {
      client = this.client(machine, system);
      const probe = await this.retry(() => this.probeSystem(client, system));
      const evidence = details.grub_boot as { target?: Record<string, unknown> } | undefined;
      const grub = evidence?.target ?? null;
      if (!SystemSwitcher.isTarget(probe, system, grub)) {
        throw new Paused('job OS is not currently booted; no automatic switch during recovery');
      }
    } else if (options.fetchOnly) {
      return;
    } else if (this.cancelled()) {
      this.store.update(job.id, 'cancelled', { reason: 'cancelled before remote staging' });
      return;
    } else {
      const prepared = await this.ensureSystem(machine, system, job);
      client = prepared.client;
      const root = client.root(prepared.probe);
      directory = posix.join(root, 'jobs', job.id);
      details = this.store.job(job.id).details;
      const adapter = getAdapter(benchmark.type);
      const manifest: Record<string, unknown> = {
        schema_version: 2,
        job_id: job.id,
        build_id: details.build_id,
        run_id: this.runId,
        machine: machine.id,
        system: system.id,
        benchmark: benchmark.id,
        repetition: job.repetition,
        warmup: benchmark.warmup && job.repetition === 1,
        boot_id: prepared.probe.boot_id,
        efi: prepared.probe.efi,
        source_path: posix.join(root, 'sources', `${benchmark.source_sha256}.tar`),
        source_sha256: benchmark.source_sha256,
        system_env: system.env,
        benchmark_env: benchmark.env,
        execution: adapter.execution(benchmark),
        tool: adapter.metadata(benchmark),
        settle_seconds: this.config.policy.settle_seconds,
      };
      const bootDetails: Record<string, unknown> = {};
      const initialized = this.store.initialized(
        this.runId,
        machine.id,
        system.id,
        prepared.probe.boot_id,
      );
      if (system.init_command.trim() && !initialized) bootDetails.initialize = true;
      if (prepared.grub !== null) {
        manifest.grub_entry = prepared.grub.id;
        bootDetails.grub_boot = {
          boot_id: prepared.probe.boot_id,
          target: prepared.grub,
        };
      }
      this.store.update(job.id, 'preparing', {
        remote_dir: directory,
        manifest,
        remote_boot_id: prepared.probe.boot_id,
        reason: null,
        ...bootDetails,
      });
      details = this.store.job(job.id).details;
    }
    let status = await this.retry(() =>
      jobStatus(client, job.id, directory!, { signal: this.signal }),
    );
    if (this.cancelled() && !options.fetchOnly) {
      if (status.phase === 'absent') {
        this.store.update(job.id, 'cancelled', {
          reason: 'cancelled before remote staging',
        });
        return;
      }
      this.store.update(job.id, 'cancel_pending', {});
      status = await this.retry(() => cancelJob(client, job.id, directory!));
    }
    if (options.fetchOnly && status.phase !== 'terminal') return;
    if (status.phase === 'absent' || status.phase === 'staged') {
      if (details.submission_intent) {
        throw new UncertainSubmission(
          'local submission intent exists but remote execution evidence ' +
            'is missing; automatic replay is disabled',
        );
      }
      // A staged manifest can precede either upload. Complete both before recording intent.
      const probe = await this.retry(() => this.probeSystem(this.client(machine, system), system));
      const expectedBoot = (details.manifest as Record<string, unknown>).boot_id;
      if (probe.boot_id !== expectedBoot) {
        throw new RemoteError('boot ID changed before submission; job will not be replayed');
      }
      this.store.update(job.id, 'preparing', { reason: null });
      let manifest = details.manifest as Record<string, unknown>;
      if (details.initialize) {
        // Only the private remote manifest needs the frozen script.
        manifest = { ...manifest, init_command: system.init_command };
      }
      await this.retry(() =>
        stageJob(this.client(machine, system), {
          sourcePath: benchmark.source_archive,
          runnerSource: remoteRunnerSource(),
          sourceSha256: String(benchmark.source_sha256),
          jobId: job.id,
          directory: directory!,
          manifest,
          signal: this.signal,
        }),
      );
      if (this.cancelled() && !options.fetchOnly) {
        status = await this.retry(() => cancelJob(client, job.id, directory!));
      } else {
        throwIfAborted(this.signal);
        this.store.update(job.id, 'submitting', { submission_intent: true });
        this.event(job, 'submitting detached benchmark job');
        try {
          // Do not retry this RPC. An absent response is not an absent service.
          await startJob(this.client(machine, system), job.id, directory!, this.signal);
        } catch (error) {
          if (error instanceof ConnectionLost) {
            this.event(job, 'submission response lost; reconciling the original job');
          } else throw error;
        }
        status = await this.retry(() =>
          jobStatus(client, job.id, directory!, { signal: this.signal }),
        );
      }
    }
    while (status.phase !== 'terminal') {
      if (status.phase === 'uncertain' || status.phase === 'absent' || status.phase === 'staged') {
        throw new UncertainSubmission(
          'submission outcome is uncertain; automatic replay is disabled',
        );
      }
      if (this.cancelled() && !options.fetchOnly) {
        this.store.update(job.id, 'cancel_pending', {});
        status = await this.retry(() => cancelJob(client, job.id, directory!));
      } else {
        let phase = status.state?.status ?? 'preparing';
        const allowed = new Set(['preparing', 'building', 'stabilizing', 'warming_up', 'running']);
        if (!allowed.has(phase)) phase = 'preparing';
        const previous = this.store.job(job.id).status;
        const readyAt = status.state?.ready_at;
        this.store.update(job.id, phase, { ready_at: readyAt, reason: null });
        if (phase !== previous) {
          const remaining =
            phase === 'stabilizing' && readyAt !== undefined
              ? ` (${Math.max(0, readyAt - Date.now() / 1000).toFixed(0)}s remaining)`
              : '';
          this.event(job, (phase === 'warming_up' ? '预热中' : phase) + remaining);
        }
        await sleep(this.config.policy.poll_interval * 1000, this.signal);
        status = await this.retry(() =>
          jobStatus(client, job.id, directory!, { signal: this.signal }),
        );
      }
    }
    const finalJob = this.store.job(job.id);
    await this.collect(client, finalJob, status);
  }

  private async machine(
    machine: MachineConfig,
    semaphore: Semaphore,
    fetchOnly: boolean,
  ): Promise<void> {
    await semaphore.acquire();
    try {
      throwIfAborted(this.signal);
      const lock = await this.store.machineLock(machine.id);
      try {
        let stopped = false;
        for (const job of this.store.jobs(this.runId, machine.id)) {
          throwIfAborted(this.signal);
          if (job.status === 'succeeded' || job.details.archived) {
            if (job.status !== 'succeeded') stopped = true;
            continue;
          }
          if (stopped && !fetchOnly && !this.cancelled()) {
            if (job.status === 'pending') {
              this.store.update(job.id, 'blocked', {
                reason: 'earlier job on this machine failed',
              });
            }
            continue;
          }
          if (TERMINAL.has(job.status)) {
            stopped = true;
            continue;
          }
          const system = machine.systems.find((item) => item.id === job.system);
          if (!system) throw new RemoteError(`unknown system: ${job.system}`);
          try {
            await this.drive(machine, system, job, { fetchOnly });
          } catch (error) {
            if (this.signal?.aborted) {
              this.store.update(job.id, 'paused', {
                reason: 'Controller stopped; resume to reconcile the job.',
              });
              break;
            }
            if (
              error instanceof Cancelled &&
              this.cancelled() &&
              !this.store.job(job.id).details.remote_dir
            ) {
              this.store.update(job.id, 'cancelled', { reason: error.message });
              continue;
            }
            if (
              error instanceof Paused ||
              error instanceof ConnectionLost ||
              error instanceof AuthenticationFailed ||
              error instanceof UncertainSubmission
            ) {
              const status = this.cancelled() ? 'cancel_pending' : 'paused';
              this.store.update(job.id, status, { reason: (error as Error).message });
              this.event(job, (error as Error).message);
              // A temporarily paused job must not advance to the next OS.
              if (!this.cancelled()) break;
            } else if (error instanceof Error) {
              // Preserve jobs with a remote reference for recovery/collection.
              const hasRemote = Boolean(this.store.job(job.id).details.remote_dir);
              this.store.update(job.id, hasRemote ? 'paused' : 'failed', {
                reason: (error as Error).message,
              });
              this.event(job, (error as Error).message);
              stopped = true;
              if (hasRemote) break;
            } else throw error;
          }
          const final = this.store.job(job.id);
          if (TERMINAL.has(final.status) && final.status !== 'succeeded') stopped = true;
        }
      } finally {
        await lock.release();
      }
    } finally {
      semaphore.release();
    }
  }

  async execute(options: { fetchOnly?: boolean } = {}): Promise<string> {
    const root = path.join(this.config.policy.output_dir, this.runId);
    const lock = await this.store.runLock(this.runId);
    try {
      throwIfAborted(this.signal);
      this.store.requireExecutable(this.runId);
      requirementsFor(this.config);
      this.store.setRunStatus(this.runId, 'running');
      this.store.snapshot(this.runId, root);
      const semaphore = new Semaphore(this.config.policy.parallel_machines);
      try {
        const results = await Promise.allSettled(
          this.config.machines.map((machine) =>
            this.machine(machine, semaphore, options.fetchOnly ?? false),
          ),
        );
        for (const result of results) {
          if (result.status === 'rejected') {
            this.event(null, `machine scheduler stopped: ${String(result.reason)}`);
          }
        }
        return this.store.summarize(this.runId);
      } finally {
        if (this.store.run(this.runId).status === 'running') {
          this.store.summarize(this.runId);
        }
        this.store.snapshot(this.runId, root);
      }
    } finally {
      await lock.release();
    }
  }
}

class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(count: number) {
    this.available = count;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available += 1;
  }
}

/** Read-only discovery/doctor: never boot other systems to inspect them. */
export async function inspectMachine(
  config: Config,
  machine: MachineConfig,
  clientFactory?: ClientFactory,
): Promise<Record<string, unknown>> {
  const switcher = new SystemSwitcher(config, clientFactory);
  const requirements = requirementsFor(config);
  const client = switcher.client(machine, null);
  const probe = await client.probe(requirements, { grub: true });
  const errors: string[] = [];
  try {
    checkProbe(probe, requirements);
  } catch (error) {
    if (error instanceof RemoteError) errors.push(error.message);
    else throw error;
  }
  const systems = machine.systems.map((system) => {
    const entry = probe.efi?.entries?.[system.boot_entry];
    const current = SystemSwitcher.isTarget(probe, system);
    if (!entry || !entry.active) errors.push(`missing/inactive EFI entry for ${system.id}`);
    let checked = Boolean(entry && entry.active) && !system.grub_entry;
    if (system.grub_entry && probe.efi?.current === system.boot_entry) {
      try {
        SystemSwitcher.grubTarget(machine, system, probe);
        checked = true;
      } catch (error) {
        if (error instanceof RemoteError) errors.push(error.message);
        else throw error;
      }
    }
    return {
      id: system.id,
      current,
      dependencies_checked: current,
      boot_entry_checked: checked,
      configured_environment: Object.fromEntries(
        config.benchmarks.map((benchmark) => [
          benchmark.id,
          mergedEnv({}, system.env, benchmark.env),
        ]),
      ),
    };
  });
  return {
    machine: machine.id,
    verify_host_key: machine.ssh.verify_host_key,
    probe,
    systems,
    errors,
    warnings: [
      'UnixBench may overwrite LANG internally; launch env is archived verbatim.',
      ...machine.systems
        .filter((system) => system.grub_entry && probe.efi?.current !== system.boot_entry)
        .map(
          (system) => `${system.id}: GRUB 内核将在进入 Boot${system.boot_entry} 后使用 grubby 校验`,
        ),
    ],
  };
}

export { SystemSwitcher, checkProbe, requirementsFor };
