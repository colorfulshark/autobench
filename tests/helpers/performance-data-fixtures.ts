/**
 * Fixtures for the performance data/actions tests.
 *
 * Builds a realistic frozen configuration (one machine, two systems, one
 * UnixBench benchmark) in a temporary directory, plus helpers to open a journal
 * and to construct memory records. Nothing here touches the real state
 * directory: every path comes from `mkdtemp`.
 */

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeTarArchive } from './config-fixtures.js';
import { loadConfigText } from '../../src/core/config/index.js';
import type { Config } from '../../src/core/config/index.js';
import { Journal } from '../../src/performance/store.js';
import type { MemoryNote, MemoryRecord } from '../../src/performance/memory.js';

export const TARGET = 'host1/os2';
export const SYSTEMS = ['host1/os1', TARGET];

export interface PerformanceFixture {
  directory: string;
  config: Config;
  stateDir: string;
  outputDir: string;
  archive: string;
  knownHosts: string;
  journal(): Journal;
}

const RUN_SCRIPT = `import json, os, pathlib
out = pathlib.Path(os.environ["UB_RESULTDIR"])
(out / "observed.json").write_text(json.dumps(dict(os.environ)))
print("benchmark finished")
`;

/** Create a temporary project: source archive, known_hosts and frozen config. */
export async function performanceFixture(): Promise<PerformanceFixture> {
  const directory = await mkdtemp(path.join(tmpdir(), 'autobench-perf-'));
  const archive = await makeTarArchive(path.join(directory, 'source.tar.gz'), [
    { name: 'UnixBench/Run', content: `#!/usr/bin/env python3\n${RUN_SCRIPT}`, mode: 0o755 },
    { name: 'UnixBench/Makefile', content: 'all:\n\t@echo build-ok\n', mode: 0o644 },
    { name: 'UnixBench/pgms/probe', content: '#!/bin/sh\necho fixture-binary\n', mode: 0o755 },
    { name: 'UnixBench/testdir/input', content: 'fresh input\n', mode: 0o644 },
  ]);
  const knownHosts = path.join(directory, 'known_hosts');
  await writeFile(knownHosts, '', 'utf8');
  const stateDir = path.join(directory, 'state');
  const outputDir = path.join(directory, 'output');
  const document = {
    version: 1,
    machines: [
      {
        id: 'host1',
        ssh: { host: 'localhost', username: 'bench', known_hosts: knownHosts },
        systems: [
          {
            id: 'os1',
            boot_entry: '0001',
            env: { SHARED: 'system', SYSTEM_ONLY: 'yes' },
          },
          {
            id: 'os2',
            boot_entry: '0002',
            env: { SHARED: 'other-system' },
          },
        ],
      },
    ],
    benchmarks: [
      {
        id: 'ub',
        source_archive: archive,
        env: { SHARED: 'benchmark', BENCHMARK_ONLY: 'yes' },
      },
    ],
    policy: {
      state_dir: stateDir,
      output_dir: outputDir,
      poll_interval: 0.001,
      settle_seconds: 0,
      reconnect_timeout: 0.1,
      boot_timeout: 0.05,
    },
  };
  const configPath = path.join(directory, 'project.yaml');
  await writeFile(configPath, JSON.stringify(document), 'utf8');
  const config = await loadConfigText(JSON.stringify(document), configPath);
  return {
    directory,
    config,
    stateDir,
    outputDir,
    archive,
    knownHosts,
    journal: () => new Journal(stateDir),
  };
}

/** Base task spec used by the journal/memory tests. */
export function taskSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    path: '/project/project.yaml',
    revision: 'a'.repeat(64),
    systems: [...SYSTEMS],
    target: TARGET,
    benchmark: 'ub',
    initial: null,
    software: [],
    software_revision: null,
    goal: '比对照提升 5%',
    context: '',
    name: '',
    ...overrides,
  };
}

/** Build one memory record row as `Journal.records(key, "memory")` returns it. */
export function memoryRecord(
  seq: number,
  body: Partial<MemoryNote> & { category: string; text: MemoryNote['text'] },
  iteration = 0,
): MemoryRecord {
  return { seq, task: 't', at: 1000 + seq, kind: 'memory', body: body as MemoryNote, iteration };
}
