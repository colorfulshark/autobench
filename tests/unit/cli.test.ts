/**
 * CLI acceptance tests.
 *
 * The Python suite drove Typer's runner in-process. Here the command is spawned
 * as a real process so stdout, stderr and exit codes are exactly what a user
 * sees, which is the property the migration must preserve.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config/index.js';
import { Store } from '../../src/core/storage/store.js';
import { makeTarArchive } from '../helpers/config-fixtures.js';

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

let workspace: string;
let configPath: string;
let stateDir: string;

async function cli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise<CliResult>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        path.join(process.cwd(), 'src', 'cli', 'entry.ts'),
        ...args,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args.join(' ')}`));
    }, 60_000);
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function configText(): Promise<string> {
  return [
    'version: 1',
    'policy:',
    '  state_dir: ./state',
    '  output_dir: ./results',
    'machines:',
    '  - id: host1',
    '    ssh:',
    '      host: 127.0.0.1',
    '      username: bench',
    '      known_hosts: known_hosts',
    '    systems:',
    '      - id: os1',
    '        boot_entry: "0001"',
    '      - id: os2',
    '        boot_entry: "0002"',
    'benchmarks:',
    '  - id: ub',
    '    source_archive: source.tar.gz',
  ].join('\n');
}

beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'ab-cli-'));
  await makeTarArchive(path.join(workspace, 'source.tar.gz'), [
    { name: 'UnixBench/Run', content: '#!/bin/sh\n', mode: 0o755 },
    { name: 'UnixBench/Makefile', content: 'all:\n', mode: 0o644 },
  ]);
  await writeFile(path.join(workspace, 'known_hosts'), '', 'utf8');
  configPath = path.join(workspace, 'bench.yaml');
  await writeFile(configPath, await configText(), 'utf8');
  await mkdir(path.join(workspace, 'state'), { recursive: true });
  stateDir = path.join(workspace, 'state');
});

afterAll(() => {
  void readFile;
});

describe('help and validation', () => {
  it('prints help and the version', async () => {
    const help = await cli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Resumable Linux benchmarks over SSH and UEFI.');
    expect(help.stdout).toContain('validate');
    expect(help.stdout).toContain('discover');
    expect(help.stdout).toContain('doctor');
    expect(help.stdout).toContain('run');
    expect(help.stdout).toContain('resume');
    expect(help.stdout).toContain('fetch');
    expect(help.stdout).toContain('cancel');
    expect(help.stdout).toContain('status');
    expect(help.stdout).toContain('web');
    const version = await cli(['version']);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  }, 90_000);

  it('validates a configuration and prints the source digest', async () => {
    const result = await cli(['validate', configPath]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Valid: 1 machines, 1 benchmarks');
    expect(result.stdout).toContain('SHA256');
    expect(result.stdout).toContain('source UnixBench');
    expect(result.stdout).toContain('UnixBench may overwrite LANG internally.');
  }, 90_000);

  it('exits non-zero with a clean message for a reserved environment key', async () => {
    const text = (await configText()).replace(
      '    source_archive: source.tar.gz',
      '    source_archive: source.tar.gz\n    env:\n      UB_RESULTDIR: /tmp/escape',
    );
    const bad = path.join(workspace, 'bad.yaml');
    await writeFile(bad, text, 'utf8');
    const result = await cli(['validate', bad]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('reserved');
    expect(result.stderr.startsWith('Error: ')).toBe(true);
  }, 90_000);

  it('requires known_hosts only when host key verification is enabled', async () => {
    const data = await configText();
    const verify = path.join(workspace, 'verify.yaml');
    await writeFile(
      verify,
      data.replace('      known_hosts: known_hosts', '      known_hosts: absent-hosts'),
      'utf8',
    );
    const failing = await cli(['validate', verify]);
    expect(failing.code).toBe(1);
    expect(failing.stderr).toContain('local SSH file does not exist');
    expect(failing.stderr).toContain('absent-hosts');

    const withoutVerification = path.join(workspace, 'no-verify.yaml');
    await writeFile(
      withoutVerification,
      data
        .replace('      known_hosts: known_hosts', '      known_hosts: absent-hosts')
        .replace('      username: bench', '      username: bench\n      verify_host_key: false'),
      'utf8',
    );
    const passing = await cli(['validate', withoutVerification]);
    expect(passing.code, passing.stderr).toBe(0);
    expect(passing.stdout).toContain('SHA256');
  }, 90_000);
});

describe('status', () => {
  it('reads the local snapshot without connecting', async () => {
    const config = await loadConfig(configPath);
    const store = new Store(stateDir);
    let runId: string;
    try {
      runId = store.create(config);
      const [first, second] = store.jobs(runId);
      store.update(first!.id, 'building');
      store.update(second!.id, 'stabilizing', { ready_at: Date.now() / 1000 + 30 });
    } finally {
      store.close();
    }
    const result = await cli(['status', runId, '--state-dir', stateDir]);
    expect(result.code, result.stderr).toBe(0);
    const value = JSON.parse(result.stdout) as {
      run_id: string;
      jobs: Array<{ phase: string; wait_seconds?: number }>;
    };
    expect(value.run_id).toBe(runId);
    expect(value.jobs).toHaveLength(2);
    expect(value.jobs[0]?.phase).toBe('building');
    expect(value.jobs[1]?.phase).toBe('stabilizing');
    expect(value.jobs[1]?.wait_seconds).toBeGreaterThan(0);
    expect(value.jobs[1]?.wait_seconds).toBeLessThanOrEqual(30);
  }, 90_000);

  it('reports an unknown run as a clean error', async () => {
    const missing = await cli(['status', 'missing', '--state-dir', stateDir]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('Error:');
  }, 90_000);

  it('accepts a tilde state directory', async () => {
    const result = await cli(['status', 'missing', '--state-dir', '~/definitely-absent-autobench']);
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('~');
  }, 90_000);
});

describe('web', () => {
  it('rejects invalid bind addresses before listening', async () => {
    for (const host of ['localhost', 'example.com', '256.0.0.1', '[::1]', '', 'bad::ip']) {
      const result = await cli(['web', '--host', host, '--state-dir', stateDir]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('Error:');
    }
  }, 90_000);

  it('rejects an out-of-range port', async () => {
    const zero = await cli(['web', '--port', '0', '--state-dir', stateDir]);
    expect(zero.code).not.toBe(0);
    const large = await cli(['web', '--port', '70000', '--state-dir', stateDir]);
    expect(large.code).not.toBe(0);
  }, 90_000);
});
