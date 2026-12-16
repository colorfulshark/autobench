/**
 * Fixtures for the performance controller and HTTP API tests.
 *
 * Everything is built in a temporary directory: a realistic frozen project (one
 * machine, two systems, one UnixBench benchmark), a journal, a fake action layer
 * and fake service dependencies. No SSH connection, build or paid model call
 * ever happens here.
 */

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeTarArchive } from './config-fixtures.js';
import { loadConfigText, type Config } from '../../src/core/config/index.js';
import { Store } from '../../src/core/storage/store.js';
import {
  Controller,
  type ControllerActions,
  type ControllerDeps,
  type ControllerStore,
} from '../../src/performance/controller.js';
import { Journal, Settings, type TaskRecord } from '../../src/performance/store.js';
import type { CollectedGroup } from '../../src/performance/goals.js';
import type { Progress } from '../../src/performance/actions.js';
import type { ModelSettings } from '../../src/performance/harness/index.js';
import type { SessionHandle, SessionOptions } from '../../src/performance/harness/index.js';

export const TARGET = 'host1/os2';
export const SYSTEMS = ['host1/os1', TARGET];
export const SECRET = 'fixture-secret';

export interface ControllerFixture {
  directory: string;
  config: Config;
  stateDir: string;
  outputDir: string;
  journal: Journal;
  task: TaskRecord;
  actions: FakeActions;
  deps: FakeDeps;
  controller: Controller;
  /** Rebuild a controller from the current journal snapshot (restart tests). */
  reopen(): Controller;
}

/** Recording fake of the action layer used by the MCP tools. */
export class FakeActions implements ControllerActions {
  readonly root: string;
  readonly config: Config;
  readonly method: Config['benchmarks'][number];
  readonly systems: Map<
    string,
    { machine: Config['machines'][number]; system: Config['machines'][number]['systems'][number] }
  >;
  readonly sourcesCalls: number[] = [];
  readonly remoteCalls: Array<{ tool: string; system: string; params: Record<string, unknown> }> =
    [];
  readonly buildCalls: Array<{ software: string; resume: boolean }> = [];
  readonly kernelCalls: string[] = [];
  remoteHandler:
    | ((
        tool: string,
        system: string,
        params: Record<string, unknown>,
        progress: Progress,
        signal?: AbortSignal,
      ) => Promise<Record<string, unknown>>)
    | null = null;
  buildHandler:
    | ((
        software: string,
        op: Record<string, unknown>,
        progress: Progress,
        resume: boolean,
      ) => Promise<void>)
    | null = null;
  kernelsHandler: ((system: string) => Promise<Array<Record<string, unknown>>>) | null = null;

  constructor(root: string, config: Config) {
    this.root = root;
    this.config = config;
    this.method = config.benchmarks[0]!;
    this.systems = new Map();
    for (const machine of config.machines) {
      for (const system of machine.systems) {
        this.systems.set(`${machine.id}/${system.id}`, { machine, system });
      }
    }
  }

  sources(): Record<string, Record<string, unknown>> {
    this.sourcesCalls.push(1);
    return {};
  }

  connections(): Record<string, { host: string; port: number; username: string }> {
    return {};
  }

  benchmarkMethod(system: string): Record<string, unknown> {
    return {
      system,
      id: this.method.id,
      type: this.method.type,
      source_archive: this.method.source_archive,
      source_sha256: this.method.source_sha256,
      build: 'make',
      run: './Run',
      warmup: this.method.warmup,
      repetitions: this.method.repetitions,
      settle_seconds: this.config.policy.settle_seconds,
    };
  }

  async build(
    software: string,
    op: Record<string, unknown>,
    progress: Progress,
    resume = false,
  ): Promise<void> {
    this.buildCalls.push({ software, resume });
    if (this.buildHandler) await this.buildHandler(software, op, progress, resume);
  }

  async kernels(system: string): Promise<Array<Record<string, unknown>>> {
    this.kernelCalls.push(system);
    if (this.kernelsHandler) return await this.kernelsHandler(system);
    return [{ id: 'candidate', kernel: '6.6.0', current: false }];
  }

  async remote(
    tool: string,
    system: string,
    params: Record<string, unknown>,
    progress: Progress,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.remoteCalls.push({ tool, system, params });
    if (this.remoteHandler) return await this.remoteHandler(tool, system, params, progress, signal);
    return { exit_code: 0, output: '', truncated: false };
  }
}

/** One collected group as `goals.collect` returns it. */
function collected(runId: string, scores: Array<Record<string, unknown>>): CollectedGroup {
  return {
    run_id: runId,
    group: `${TARGET}/ub`,
    scores: scores as unknown as CollectedGroup['scores'],
  };
}

/** Recording fake of the injected services. */
export class FakeDeps implements ControllerDeps {
  readonly stateDir: string;
  readonly storeFactory: (stateDir: string) => ControllerStore;
  createRunCalls: Config[] = [];
  executeRunCalls: string[] = [];
  collectCalls: string[] = [];
  collectResult: Record<string, CollectedGroup> = {
    [SYSTEMS[0]!]: collected('baseline-run', [
      {
        metric: 'index',
        copies: 1,
        test: null,
        partial: false,
        scope: [],
        samples: [100],
        mean: 100,
        median: 100,
      },
    ]),
    [TARGET]: collected('baseline-run', [
      {
        metric: 'index',
        copies: 1,
        test: null,
        partial: false,
        scope: [],
        samples: [100],
        mean: 100,
        median: 100,
      },
    ]),
  };
  executeRunResult = 'succeeded';
  sessionFactory: ((options: SessionOptions) => SessionHandle) | null = null;
  sessions: SessionOptions[] = [];

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.storeFactory = (directory) => new Store(directory);
  }

  async openSession(
    _settings: ModelSettings | null,
    _root: string,
    _key: string,
    options: SessionOptions,
  ): Promise<SessionHandle> {
    this.sessions.push(options);
    if (this.sessionFactory) return this.sessionFactory(options);
    throw new Error('no fake session configured');
  }

  async collect(config: Config, runId: string): Promise<Record<string, CollectedGroup>> {
    this.collectCalls.push(runId);
    // Only the systems in the frozen subset are collected, like the real
    // report collector; a group that is missing fails the completeness check.
    const result: Record<string, CollectedGroup> = {};
    for (const machine of config.machines) {
      for (const system of machine.systems) {
        const key = `${machine.id}/${system.id}`;
        const group = this.collectResult[key];
        result[key] = group === undefined ? collected(runId, []) : { ...group, run_id: runId };
      }
    }
    return result;
  }

  createRun(config: Config): string {
    this.createRunCalls.push(config);
    const store = new Store(config.policy.state_dir);
    try {
      return store.create(config);
    } finally {
      store.close();
    }
  }

  async executeRun(
    runId: string,
    stateDir: string,
    options: { report?: (line: string) => void } = {},
  ): Promise<string> {
    this.executeRunCalls.push(runId);
    options.report?.('scheduler started');
    if (this.executeRunResult === 'succeeded') {
      // Mirror the real service: a successful run is sealed before collection.
      const store = new Store(stateDir);
      try {
        store.setRunStatus(runId, 'succeeded');
      } finally {
        store.close();
      }
    }
    return this.executeRunResult;
  }

  store(stateDir: string): ControllerStore {
    return this.storeFactory(stateDir);
  }
}

/** Build a fake harness session returning the given scripted answers. */
export function fakeSession(
  answers: Array<string | ((prompt: string, options: SessionOptions) => Promise<string>)>,
): (options: SessionOptions) => SessionHandle {
  return (options) => {
    let index = 0;
    return {
      key: 'fixture-session',
      async run(prompt: string): Promise<string> {
        const entry = answers[index];
        index += 1;
        if (entry === undefined) return 'BLOCKED: 无更多脚本';
        return typeof entry === 'string' ? entry : await entry(prompt, options);
      },
      async close(): Promise<void> {
        // Nothing to release in the fake.
      },
    };
  };
}

export interface FixtureOptions {
  spec?: Record<string, unknown>;
  settings?: Settings | null;
  secrets?: string[];
}

/**
 * Create a temporary frozen project plus a running task and controller.
 *
 * The task snapshot is created through the real journal so `updated`,
 * `handled` and record sequencing behave exactly like production.
 */
export async function controllerFixture(options: FixtureOptions = {}): Promise<ControllerFixture> {
  const directory = await mkdtemp(path.join(tmpdir(), 'ab-controller-'));
  const archive = await makeTarArchive(path.join(directory, 'source.tar.gz'), [
    { name: 'UnixBench/Run', content: '#!/bin/sh\n', mode: 0o755 },
    { name: 'UnixBench/Makefile', content: 'all:\n', mode: 0o644 },
  ]);
  const projectPath = path.join(directory, 'project.yaml');
  const stateDir = path.join(directory, 'state');
  const outputDir = path.join(directory, 'output');
  const document = {
    version: 1,
    machines: [
      {
        id: 'host1',
        ssh: {
          host: 'localhost',
          username: 'bench',
          known_hosts: path.join(directory, 'known_hosts'),
        },
        systems: [
          { id: 'os1', boot_entry: '0001', env: { SHARED: 'system' } },
          { id: 'os2', boot_entry: '0002', env: { SHARED: 'other-system' } },
        ],
      },
    ],
    benchmarks: [{ id: 'ub', source_archive: archive, env: { SHARED: 'benchmark' } }],
    policy: {
      state_dir: stateDir,
      output_dir: outputDir,
      poll_interval: 0.001,
      settle_seconds: 0,
      reconnect_timeout: 0.1,
      boot_timeout: 0.05,
    },
  };
  await writeFile(path.join(directory, 'known_hosts'), '', 'utf8');
  await writeFile(projectPath, JSON.stringify(document), 'utf8');
  const config = await loadConfigText(JSON.stringify(document), projectPath);
  const journal = new Journal(stateDir);
  const spec: Record<string, unknown> = {
    path: projectPath,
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
    ...options.spec,
  };
  const task = journal.new(spec as never, config.benchmarks[0]!.source_sha256 ?? 'digest');
  task.status = 'running';
  journal.save(task, 'state', '开始执行');
  const actions = new FakeActions(path.join(journal.root, task.id), config);
  const deps = new FakeDeps(stateDir);
  const settings =
    options.settings === undefined
      ? new Settings({ api_key: SECRET, model: 'fixture-model' })
      : options.settings;
  const secrets = options.secrets ?? [SECRET];
  const build = (snapshot: TaskRecord): Controller =>
    new Controller(
      journal,
      snapshot,
      actions,
      settings ? (settings.toJSON() as ModelSettings) : null,
      secrets,
      deps,
    );
  const controller = build(task);
  return {
    directory,
    config,
    stateDir,
    outputDir,
    journal,
    task,
    actions,
    deps,
    controller,
    reopen(): Controller {
      return build(journal.load(task.id));
    },
  };
}

/** Wait until `condition` holds, polling every few milliseconds. */
export async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5);
      timer.unref?.();
    });
  }
  throw new Error('condition not met in time');
}
