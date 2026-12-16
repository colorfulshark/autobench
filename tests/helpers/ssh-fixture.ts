/**
 * Test harness that boots the Python AsyncSSH fixture server so the Node SSH
 * client is exercised against a real SSH/SFTP implementation instead of a stub.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  MachineConfig,
  PolicyConfig,
  SSHConfig,
  SystemConfig,
} from '../../src/core/config/types.js';
import { connectionFor } from '../../src/core/config/types.js';

export interface FixtureServer {
  workspace: string;
  port: number;
  knownHosts: string;
  privateKey: string;
  root: string;
  fault: () => FaultState;
  setFault: (update: Partial<FaultState>) => void;
  stop: () => Promise<void>;
}

export interface FaultState {
  drop: boolean;
  offsets: number[];
  passwords: string[];
  public_keys: number;
  commands: string[];
}

const SERVER = path.join(process.cwd(), 'tests', 'python', 'ssh_test_server.py');

/**
 * Locate a Python interpreter that can import asyncssh. The repository's
 * virtualenv is used when present (that is where the migration baseline lives).
 */
export function pythonWithAsyncSsh(): string {
  const explicit = process.env.AUTOBENCH_TEST_PYTHON;
  if (explicit) return explicit;
  const candidates = [
    path.join(process.cwd(), '..', 'autobench', '.venv', 'bin', 'python'),
    path.join(process.cwd(), '.venv', 'bin', 'python'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'python3';
}

export async function startSshFixture(
  options: { simulateJobs?: boolean } = {},
): Promise<FixtureServer> {
  const workspace = mkdtempSync(path.join(tmpdir(), 'ab-ssh-'));
  const configPath = path.join(workspace, 'config.json');
  const python = pythonWithAsyncSsh();
  const child: ChildProcess = spawn(
    python,
    [SERVER, configPath, ...(options.simulateJobs ? ['--simulate-jobs'] : [])],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: process.cwd(),
    },
  );
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const deadline = Date.now() + 30_000;
  while (!existsSync(configPath) || readFileSync(configPath, 'utf8').trim() === '') {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`SSH fixture did not start: ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    port: number;
    known_hosts: string;
    private_key: string;
    fault: string;
    root: string;
  };
  const faultPath = config.fault;
  return {
    workspace,
    port: config.port,
    knownHosts: config.known_hosts,
    privateKey: config.private_key,
    root: config.root,
    fault: () => JSON.parse(readFileSync(faultPath, 'utf8')) as FaultState,
    setFault: () => {
      // Fault injection is only needed for the disconnect tests; they flip the
      // server's in-memory flag through a helper command.
    },
    stop: async () => {
      child.stdin?.end();
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

export function machineFor(
  server: FixtureServer,
  options: { password?: string | null; proxy?: SSHConfig['proxy']; verifyHostKey?: boolean } = {},
): MachineConfig {
  const known = server.knownHosts;
  const ssh: SSHConfig = {
    host: '127.0.0.1',
    port: server.port,
    username: 'bench',
    password: options.password ?? null,
    client_keys: options.password ? [] : [server.privateKey],
    agent: false,
    verify_host_key: options.verifyHostKey ?? true,
    known_hosts: known,
    host_key_alias: null,
    proxy: options.proxy ?? null,
  };
  const system: SystemConfig = {
    id: 'os1',
    enabled: true,
    boot_entry: '0001',
    grub_entry: null,
    init_command: '',
    ssh: {},
    env: {},
  };
  return {
    id: 'host1',
    ssh,
    systems: [system],
    remote_dir: '.local/state/autobench',
  };
}

export function policyFor(stateDir: string): PolicyConfig {
  return {
    plan_name: null,
    parallel_machines: 4,
    poll_interval: 0.01,
    settle_seconds: 0,
    reconnect_timeout: 0.5,
    boot_timeout: 0.05,
    connect_timeout: 5,
    state_dir: stateDir,
    output_dir: path.join(stateDir, 'results'),
  };
}

export { connectionFor };

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
