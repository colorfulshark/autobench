/**
 * Typed data model for AutoBench YAML configuration.
 *
 * The shapes intentionally mirror the previous Pydantic models, including the
 * distinction between an omitted system-level SSH override and an explicit
 * `null` clear. Overrides are therefore stored sparsely: the presence of a key
 * means the field was set in the document.
 */

export interface SOCKS5Proxy {
  host: string;
  port: number;
  username: string | null;
  password: string | null;
}

/** Sparse system-level SSH override; only fields present in the YAML are set. */
export interface SSHOverride {
  host?: string;
  port?: number;
  username?: string;
  password?: string | null;
  client_keys?: string[];
  agent?: boolean;
  verify_host_key?: boolean;
  known_hosts?: string;
  host_key_alias?: string | null;
  proxy?: SOCKS5Proxy | null;
}

export interface SSHConfig {
  host: string;
  port: number;
  username: string;
  password: string | null;
  client_keys: string[];
  agent: boolean;
  verify_host_key: boolean;
  known_hosts: string;
  host_key_alias: string | null;
  proxy: SOCKS5Proxy | null;
}

export interface SystemConfig {
  id: string;
  enabled: boolean;
  boot_entry: string;
  grub_entry: string | null;
  init_command: string;
  ssh: SSHOverride;
  env: Record<string, string>;
}

export interface MachineConfig {
  id: string;
  ssh: SSHConfig;
  systems: SystemConfig[];
  remote_dir: string;
}

export interface BenchmarkConfig {
  id: string;
  type: 'unixbench';
  source_archive: string;
  source_subdir: string | null;
  source_sha256: string | null;
  make_args: string[];
  args: string[];
  tests: string[];
  env: Record<string, string>;
  repetitions: number;
  warmup: boolean;
  build_timeout: number;
  timeout: number;
}

export interface PolicyConfig {
  plan_name: string | null;
  parallel_machines: number;
  poll_interval: number;
  settle_seconds: number;
  reconnect_timeout: number;
  boot_timeout: number;
  connect_timeout: number;
  state_dir: string;
  output_dir: string;
}

export interface Config {
  version: 1;
  machines: MachineConfig[];
  benchmarks: BenchmarkConfig[];
  policy: PolicyConfig;
}

export const DEFAULT_REMOTE_DIR = '.local/state/autobench';
export const DEFAULT_STATE_DIR = '~/.local/state/autobench';
export const DEFAULT_OUTPUT_DIR = 'results';
export const DEFAULT_KNOWN_HOSTS = '~/.ssh/known_hosts';

/** The benchmark kinds understood by the controller. */
export const BENCHMARK_TYPES = ['unixbench'] as const;

/** Environment names reserved for build and result isolation. */
export const RESERVED_ENV = new Set(['UB_RESULTDIR', 'UB_BINDIR', 'MAKE']);

export function makePolicy(overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return {
    plan_name: null,
    parallel_machines: 4,
    poll_interval: 10,
    settle_seconds: 60,
    reconnect_timeout: 900,
    boot_timeout: 600,
    connect_timeout: 15,
    state_dir: DEFAULT_STATE_DIR,
    output_dir: DEFAULT_OUTPUT_DIR,
    ...overrides,
  };
}

/** Merge the machine's connection defaults with one system's sparse overrides. */
export function connectionFor(machine: MachineConfig, system?: SystemConfig | null): SSHConfig {
  const overrides = system ? system.ssh : {};
  const merged: Record<string, unknown> = { ...machine.ssh };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged as unknown as SSHConfig;
}

/** Effective environment: machine defaults < system overrides < benchmark overrides. */
export function mergedEnv(
  base: Record<string, string>,
  system: Record<string, string>,
  benchmark: Record<string, string>,
): Record<string, string> {
  return { ...base, ...system, ...benchmark };
}
