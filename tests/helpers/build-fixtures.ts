/**
 * Shared fixtures for build/deploy tests: a fake source synchroniser that
 * speaks the `build_worker.py` manifest protocol, local tar receivers, and a
 * probe-driven fake client for the switch logic that needs no SSH server.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { Readable, Writable } from 'node:stream';
import type { ClientFactory } from '../../src/core/scheduler/switcher.js';
import type {
  Config,
  MachineConfig,
  PolicyConfig,
  SystemConfig,
} from '../../src/core/config/types.js';
import { makePolicy } from '../../src/core/config/types.js';
import type { RemoteClient, RemoteProbe, SftpSession } from '../../src/ssh/client.js';
import type {
  Progress,
  ProgressUpdate,
  SyncTransfer,
  SyncTransferArgs,
} from '../../src/build/remote_build.js';
import type { ReceiverProcess } from '../../src/build/deploy_files.js';
import type { Builder, Software } from '../../src/build/models.js';

export function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Minimal but valid software model for build/deploy tests. */
export function softwareFor(overrides: Partial<Software> = {}): Software {
  return {
    name: 'lib',
    source_dir: '/tmp/source',
    machine: '',
    system: '',
    builder: null,
    sync_method: 'scp',
    excludes: [],
    build_command: '',
    deploy_files: [],
    deploy_command: '',
    auto_switch: false,
    ...overrides,
  };
}

export function builderFor(machine: MachineConfig, overrides: Partial<Builder> = {}): Builder {
  return { name: 'builder', ssh: machine.ssh, root: '/tmp/ab-builder-root', ...overrides };
}

export function policyFor(stateDir: string, overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return makePolicy({
    state_dir: stateDir,
    output_dir: `${stateDir}/results`,
    poll_interval: 0.05,
    reconnect_timeout: 5,
    boot_timeout: 5,
    connect_timeout: 5,
    ...overrides,
  });
}

export function systemFor(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    id: 'os1',
    enabled: true,
    boot_entry: '0001',
    grub_entry: null,
    init_command: '',
    ssh: {},
    env: {},
    ...overrides,
  };
}

export function machineFor(config: {
  id?: string;
  ssh: MachineConfig['ssh'];
  systems: SystemConfig[];
  remote_dir?: string;
}): MachineConfig {
  return {
    id: config.id ?? 'host1',
    ssh: config.ssh,
    systems: config.systems,
    remote_dir: config.remote_dir ?? '.local/state/autobench',
  };
}

export function configFor(machine: MachineConfig, policy: PolicyConfig): Config {
  return {
    version: 1,
    machines: [machine],
    benchmarks: [
      {
        id: 'ub',
        type: 'unixbench',
        source_archive: '/tmp/unixbench.tar',
        source_subdir: null,
        source_sha256: null,
        make_args: [],
        args: [],
        tests: [],
        env: {},
        repetitions: 1,
        warmup: false,
        build_timeout: 60,
        timeout: 60,
      },
    ],
    policy,
  };
}

export interface RecordedProgress {
  progress: Progress;
  updates: ProgressUpdate[];
  /** Concatenated `chunk` payloads decoded as UTF-8. */
  text: () => string;
  /** Concatenated `chunk` payloads for binary comparisons. */
  bytes: () => Buffer;
}

export function recordProgress(): RecordedProgress {
  const updates: ProgressUpdate[] = [];
  const chunks = (): Buffer[] => updates.filter((u) => u.chunk).map((u) => u.chunk as Buffer);
  return {
    updates,
    progress: (update) => updates.push(update),
    text: () => Buffer.concat(chunks()).toString('utf8'),
    bytes: () => Buffer.concat(chunks()),
  };
}

/** Local target-side receiver so the tar pipe is exercised without SSH. */
export function localReceiver(
  command: string,
  options: { cwd?: string } = {},
): { process: ReceiverProcess; child: ChildProcess } {
  const child = spawn('bash', ['-c', command], {
    cwd: options.cwd,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let code: number | null = null;
  const controller = new AbortController();
  let eofSent = false;
  const receiver: ReceiverProcess = {
    stdin: child.stdin as Writable,
    stderr: child.stderr as Readable,
    broken: controller.signal,
    closed: new Promise<number | null>((resolve) => {
      child.once('close', (status: number | null) => {
        code = status;
        controller.abort();
        resolve(status);
      });
    }),
    returncode: () => code,
    writeEof: () => {
      if (eofSent) return;
      eofSent = true;
      child.stdin?.end();
    },
    close: () => {
      try {
        child.stdin?.destroy();
      } catch {
        // Already destroyed.
      }
    },
  };
  return { process: receiver, child };
}

/** Read a gzip manifest from SFTP, mirroring `build_worker.manifest`. */
async function remoteManifest(
  sftp: SftpSession,
  path: string,
): Promise<{ id: unknown; files: Record<string, unknown> }> {
  if (!(await sftp.exists(path))) return { id: null, files: {} };
  try {
    const raw = gunzipSync(await sftp.readFile(path));
    return JSON.parse(raw.toString('utf8')) as {
      id: unknown;
      files: Record<string, unknown>;
    };
  } catch {
    return { id: null, files: {} };
  }
}

export interface FakeTransferOptions {
  /** Files to place in the remote source tree, keyed by relative path. */
  files: Record<string, Buffer | string>;
  /** Throw instead of uploading, to exercise the discard-on-failure path. */
  fail?: Error;
  onTransfer?: (args: SyncTransferArgs) => void;
}

/**
 * Fake `SyncTransfer`: writes `incoming/`, computes digests and uploads the
 * `next.gz` manifest exactly as `source_sync.transfer` would over SFTP. The
 * manifest chaining (`base`) is honoured so consecutive builds still validate.
 */
export function fakeTransfer(options: FakeTransferOptions): SyncTransfer {
  return async (args: SyncTransferArgs): Promise<void> => {
    options.onTransfer?.(args);
    if (options.fail) throw options.fail;
    const previous = args.info.manifest
      ? await remoteManifest(args.sftp, `${args.job}/base.gz`)
      : { id: null, files: {} };
    const entries: Record<string, [string, number, number, string]> = {};
    const changed: string[] = [];
    let index = 0;
    for (const [name, content] of Object.entries(options.files)) {
      const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      await args.sftp.writeFile(`${args.job}/incoming/${String(index)}`, data, 0o600);
      entries[name] = ['file', 0o600, Date.now() * 1_000_000, sha256(data)];
      changed.push(name);
      index += 1;
    }
    const manifest = {
      base: previous.id,
      id: args.job.split('/').pop() ?? '',
      files: entries,
      changed,
      method: args.software.sync_method,
    };
    await args.sftp.writeFile(
      `${args.job}/next.gz`,
      gzipSync(Buffer.from(JSON.stringify(manifest), 'utf8'), { level: 1 }),
      0o600,
    );
  };
}

export interface FakeProbeState {
  bootId: string;
  efiCurrent: string | null;
  /** Active EFI entries by boot-entry number. */
  entries: Record<string, { label?: string; active: boolean }>;
  next?: string | null;
  grub?: Record<string, unknown>;
}

export function probeFrom(state: FakeProbeState): RemoteProbe {
  const probe: RemoteProbe = {
    boot_id: state.bootId,
    home: '/home/bench',
    python: [3, 12, 0],
    systemd_version: 255,
    systemd_available: true,
    disk_free: 10 * 1024 * 1024 * 1024,
    commands: { python3: '/usr/bin/python3' },
    efi: {
      current: state.efiCurrent ?? undefined,
      next: state.next ?? null,
      entries: state.entries,
    },
  };
  if (state.grub !== undefined) probe.grub = state.grub;
  return probe;
}

/**
 * Stand-in for `RemoteClient` covering the methods `prepareTarget` uses.
 * A submitted switch updates the simulated firmware so `waitBoot` terminates.
 */
export class FakeProbeClient {
  probeCalls = 0;
  switchCalls: Array<Record<string, unknown>> = [];
  state: FakeProbeState;
  readonly policy: PolicyConfig;
  readonly label = 'host1';
  readonly ssh: MachineConfig['ssh'];
  readonly runnerSource = '';
  /** Optional hook to model drift between probes (e.g. a reboot mid-check). */
  transform?: (probe: RemoteProbe) => RemoteProbe;

  constructor(
    state: FakeProbeState,
    options: {
      policy: PolicyConfig;
      machine: MachineConfig;
      transform?: (probe: RemoteProbe) => RemoteProbe;
    },
  ) {
    this.state = state;
    this.policy = options.policy;
    this.ssh = options.machine.ssh;
    this.transform = options.transform;
  }

  async probe(requirements?: string[], options?: { grub?: boolean }): Promise<RemoteProbe> {
    this.probeCalls += 1;
    void requirements;
    // A GRUB verification probe must see the menu; the simulated state always
    // carries one when the system declares grub_entry.
    if (options?.grub === true && this.state.grub === undefined) {
      throw new Error('no GRUB menu in fake state');
    }
    const probe = probeFrom(this.state);
    return this.transform ? this.transform(probe) : probe;
  }

  async call(
    action: string,
    payload: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (action !== 'switch') throw new Error(`unexpected call ${action}`);
    this.switchCalls.push(payload);
    const grub = payload.grub as Record<string, unknown> | undefined;
    const menu = (this.state.grub ?? {}) as Record<string, unknown>;
    const entries = (menu.entries ?? []) as Array<Record<string, unknown>>;
    this.state = {
      ...this.state,
      // Model the reboot: the next probe reports the requested EFI entry. A
      // one-shot GRUB selection is consumed and the matching entry is booted.
      bootId: `boot-${String(this.switchCalls.length)}`,
      efiCurrent: String(payload.boot_entry),
      next: null,
      ...(grub === undefined
        ? {}
        : {
            grub: {
              ...menu,
              next_entry: null,
              prev_saved_entry: null,
              entries: entries.map((entry) => ({
                ...entry,
                matches_boot:
                  entry.id === grub.id && entry.signature === grub.signature
                    ? true
                    : entry.matches_boot,
              })),
            },
          }),
    };
    return { ok: true };
  }

  root(): string {
    return '/tmp/fake-target-state';
  }

  async connection(): Promise<never> {
    throw new Error('FakeProbeClient does not open connections');
  }

  asClient(): RemoteClient {
    return this as unknown as RemoteClient;
  }
}

export function fakeClientFactory(client: FakeProbeClient): ClientFactory {
  return () => client.asClient();
}

/**
 * A GRUB menu with one selectable entry. `matchesBoot` starts false when the
 * entry still has to be selected with a one-shot reboot.
 */
export function grubMenu(
  bootEntry = '0001',
  selector = 'linux',
  matchesBoot = true,
): Record<string, unknown> {
  return {
    boot_entry: bootEntry,
    identity: 'menu-identity',
    one_shot: true,
    next_entry: null,
    prev_saved_entry: null,
    entries: [
      {
        id: 'entry-1',
        signature: 'sig-1',
        selectors: [[selector]],
        selectable: true,
        matches_boot: matchesBoot,
      },
    ],
  };
}

export { statSync };
