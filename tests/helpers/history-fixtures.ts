/**
 * Fixtures for the history module tests.
 *
 * These mirror the pytest fixtures used by `tests/test_history.py`: one machine
 * with two systems, one benchmark, and a helper that turns a freshly created run
 * into a sealed run with result artifacts on disk.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { validateConfig, type Config } from '../../src/core/config/index.js';
import type { Store } from '../../src/core/storage/store.js';

export interface HistoryConfigOptions {
  baseDir: string;
  /** Override the state directory (defaults to `<baseDir>/state`). */
  stateDir?: string;
  /** Override the result directory (defaults to `<baseDir>/output`). */
  outputDir?: string;
  settleSeconds?: number;
  repetitions?: number;
  args?: string[];
  password?: string | null;
  /** Keep only this many systems (defaults to both pytest systems). */
  systems?: number;
  initCommand?: string;
  sourceSha256?: string | null;
  benchmarkEnv?: Record<string, string>;
}

/**
 * A configuration document shaped exactly like `tests/conftest.py`'s `config`
 * fixture, so fingerprints produced here are comparable with the Python one.
 */
export function historyConfig(options: HistoryConfigOptions): Config {
  const base = options.baseDir;
  const systems = [
    {
      id: 'os1',
      boot_entry: '0001',
      env: { SHARED: 'system', SYSTEM_ONLY: 'yes' },
      ...(options.initCommand !== undefined ? { init_command: options.initCommand } : {}),
    },
    {
      id: 'os2',
      boot_entry: '0002',
      env: { SHARED: 'other-system' },
    },
  ].slice(0, options.systems ?? 2);
  return validateConfig({
    version: 1,
    machines: [
      {
        id: 'host1',
        ssh: {
          host: 'localhost',
          username: 'bench',
          known_hosts: path.join(base, 'known_hosts'),
          ...(options.password !== undefined ? { password: options.password } : {}),
        },
        systems,
      },
    ],
    benchmarks: [
      {
        id: 'ub',
        source_archive: path.join(base, 'source.tar.gz'),
        env: options.benchmarkEnv ?? { SHARED: 'benchmark', BENCHMARK_ONLY: 'yes' },
        ...(options.sourceSha256 !== undefined ? { source_sha256: options.sourceSha256 } : {}),
        ...(options.repetitions !== undefined ? { repetitions: options.repetitions } : {}),
        ...(options.args !== undefined ? { args: options.args } : {}),
      },
    ],
    policy: {
      state_dir: options.stateDir ?? path.join(base, 'state'),
      output_dir: options.outputDir ?? path.join(base, 'output'),
      poll_interval: 0.001,
      reconnect_timeout: 0.1,
      boot_timeout: 0.05,
      ...(options.settleSeconds !== undefined ? { settle_seconds: options.settleSeconds } : {}),
    },
  });
}

/** UnixBench-like report text carrying the score the history tests only need as bytes. */
export function unixbenchText(value: number, total = value): string {
  return (
    '64 CPUs in system; running 1 parallel copy of tests\n' +
    'Dhrystone 2 using register variables     1234567.0 lps (10.0 s, 7 samples)\n' +
    'System Benchmarks Index Values     BASELINE     RESULT     INDEX\n' +
    `Dhrystone 2 using register variables     116700.0     ${value}     ${value}\n` +
    `Double-Precision Whetstone     55.0     550.0     ${value * 2}\n` +
    '                                                                  ========\n' +
    `System Benchmarks Index Score     ${total}\n`
  );
}

/** `write_round` from `tests/test_reports.py`, restricted to the history use case. */
export function writeRound(
  root: string,
  system: string,
  repetition: number,
  text: string,
  options: { machine?: string; benchmark?: string; filename?: string } = {},
): string {
  const directory = path.join(
    root,
    options.machine ?? 'host1',
    system,
    options.benchmark ?? 'ub',
    `round-${String(repetition).padStart(3, '0')}`,
  );
  mkdirSync(path.join(directory, 'results'), { recursive: true });
  writeFileSync(path.join(directory, 'results', options.filename ?? 'report'), text);
  return directory;
}

export interface CompletedRun {
  runId: string;
  root: string;
}

export interface CompletedRunOptions {
  scores?: Array<number | null>;
  status?: string;
  /** Event message, defaulting to the pytest secret-bearing message. */
  message?: string;
}

/**
 * Turn a freshly created run into a sealed run with one result directory per
 * repetition, mirroring `completed_run` in `tests/test_history.py`.
 */
export function completedRun(
  store: Store,
  config: Config,
  options: CompletedRunOptions = {},
): CompletedRun {
  const scores = options.scores ?? [10];
  const status = options.status ?? 'succeeded';
  const selected = structuredClone(config);
  const machine = selected.machines[0];
  if (machine === undefined) throw new Error('fixture config has no machine');
  machine.systems = machine.systems.slice(0, 1);
  const benchmark = selected.benchmarks[0];
  if (benchmark === undefined) throw new Error('fixture config has no benchmark');
  benchmark.repetitions = scores.length;
  const runId = store.create(selected);
  const root = store.resultDirectory(runId);
  const jobs = store.jobs(runId);
  if (jobs.length !== scores.length) {
    throw new Error(`expected ${scores.length} jobs, created ${jobs.length}`);
  }
  for (const [index, job] of jobs.entries()) {
    const score = scores[index] ?? null;
    store.update(job.id, status);
    if (score !== null) {
      writeRound(root, job.system, job.repetition, unixbenchText(score, score));
    }
  }
  const first = jobs[0];
  if (first !== undefined) {
    store.event(runId, first.id, options.message ?? 'recorded test event secret-history-password');
  }
  store.setRunStatus(runId, status);
  return { runId, root };
}

/** Replace every secret in `value` with the controller's placeholder. */
export function secretScrubber(secrets: string[]): (value: string) => string {
  const ordered = [...secrets].sort((left, right) => right.length - left.length);
  return (value: string): string => {
    let text = value;
    for (const secret of ordered) text = text.split(secret).join('********');
    return text;
  };
}
