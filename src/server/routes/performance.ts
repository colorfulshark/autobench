/**
 * Performance engineering routes, mounted under the existing web access
 * middleware.
 *
 * Preserve status codes, Chinese error messages and the public task fields.
 * Controllers live in a process-local map so pause/stop/answers can
 * reach the live Agent session; the map entry is dropped when the task job
 * finishes and every controller is paused during service shutdown.
 *
 * The production wiring (Actions + `ActionDeps` + goal/report dependencies)
 * lives here rather than in `performance/controller.ts` so the controller stays
 * free of HTTP and build imports and can be unit-tested with fakes. Tests
 * inject a `PerformanceRuntime` with fake actions and a fake harness session.
 */

import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  inspectArchive,
  loadConfigText,
  resolveSshPaths,
  validateSSHConfig,
  type Config,
} from '../../core/config/index.js';
import { acquireFileLock, type FileLock } from '../../core/storage/locks.js';
import { Store } from '../../core/storage/store.js';
import { ConfigurationFieldError, ConfigFileConflict } from '../../shared/errors.js';
import { validateSoftwareList, softwareCommands, type SoftwareList } from '../../build/models.js';
import type { AppContext } from '../app.js';
import { HttpError, NotFoundError } from '../middleware/errors.js';
import { createRun, executeRun, validateConfig } from '../services/state.js';
import {
  Controller,
  configurationError,
  CONFIGURATION_LEGACY_ERROR,
  type ControllerActions,
  type ControllerDeps,
  type ControllerStore,
  type PerformanceTask,
  type PrepareOptimization,
} from '../../performance/controller.js';
import { configurationDiff, configurationSummary } from '../../performance/configuration.js';
import * as goals from '../../performance/goals.js';
import type { GoalDeps } from '../../performance/goals.js';
import * as diagnostics from '../../performance/diagnostics.js';
import * as harness from '../../performance/harness/index.js';
import type {
  ModelSettings,
  SessionHandle,
  SessionOptions,
} from '../../performance/harness/index.js';
import {
  CLOSED,
  DELETABLE,
  Journal,
  Settings,
  scrub,
  sensitiveEnv,
  ACTIVE,
} from '../../performance/store.js';
import { parseBody, parseQuery, revisionSchema, sendJson } from './helpers.js';

/* --------------------------------------------------------------- contracts */

/** Input for one task's action layer (root, frozen config and software). */
export interface ActionsInput {
  root: string;
  config: Config;
  software: SoftwareList;
  protected: Set<string>;
}

/**
 * Wiring seam for the performance feature.
 *
 * Production uses the default runtime; tests supply fakes so no paid model call,
 * SSH connection or real build ever happens.
 */
export interface PerformanceRuntime {
  /** Whether a `sdk-preset` capable `dsh` runtime is available. */
  available(): boolean;
  /** Model connection probe (`harness.ask`); 90-second budget. */
  ask(settings: ModelSettings, prompt: string): Promise<string>;
  /** Open one Agent session for a task. */
  openSession(
    settings: ModelSettings | null,
    root: string,
    key: string,
    options: SessionOptions,
  ): Promise<SessionHandle>;
  /** Build the action layer for one running task. */
  createActions(input: ActionsInput): Promise<ControllerActions> | ControllerActions;
  /** Services injected into the controller (runs, reports, journal store). */
  controllerDeps: ControllerDeps;
}

/* ------------------------------------------------------------------ schemas */

const booleanQuery = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .optional()
  .transform((value) => value === true || value === 'true' || value === '1');

const projectBody = z.object({ path: z.string(), revision: revisionSchema });

/** Delete payload: the project path plus the task's optimistic timestamp. */
const deleteBody = z.object({ path: z.string(), updated: z.number() });

const taskQuery = z.object({ path: z.string(), state_dir: z.string() });

const stateQuery = z.object({ state_dir: z.string() });

const sectionQuery = z.object({
  state_dir: z.string(),
  after: z.coerce.number().int().min(0).default(0),
  before: z.coerce.number().int().min(1).nullable().optional(),
  latest: booleanQuery,
  summary: booleanQuery,
  view: z.enum(['grouped', 'focus', 'history']).nullable().optional(),
  keyword: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

const messageBody = z.object({ text: z.string().min(1).max(16000) });

const answerBody = z.object({
  id: z.string(),
  selected: z.array(z.string()),
  custom: z.string().max(16000).default(''),
});

const replyBody = z.object({
  request_id: z.string(),
  answers: z.array(answerBody).min(1),
});

const decisionBody = z.object({ authorized: z.boolean().default(false) });

/** Settings are validated by the `Settings` class so the Pydantic text matches. */
const settingsBody = z.record(z.string(), z.unknown());

const artifactPattern = /^iteration-\d+-[a-f0-9]{32}\.(?:patch|txt|svg|folded)$/;

/* ------------------------------------------------------------- environment */

/** Everything a started controller needs, derived only from the saved project. */
interface Environment {
  db: Journal;
  config: Config;
  software: SoftwareList;
  protected: Set<string>;
  model: Settings;
  secrets: string[];
}

function softwareFile(project: string): string {
  return path.join(path.dirname(project), path.basename(project) + '.build-deploy.yaml');
}

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function protectInputs(
  parsed: Config,
  software: SoftwareList,
  secrets: string[],
  protectedPaths: Set<string>,
) {
  const protect = (
    ssh: {
      client_keys?: string[];
      password?: string | null;
      proxy?: { password?: string | null } | null;
    } | null,
  ): void => {
    if (!ssh) return;
    for (const key of ssh.client_keys ?? []) protectedPaths.add(key);
    if (ssh.password) secrets.push(ssh.password);
    if (ssh.proxy?.password) secrets.push(ssh.proxy.password);
  };
  for (const builder of software.builders) protect(builder.ssh);
  for (const machine of parsed.machines) {
    protect(machine.ssh);
    for (const system of machine.systems) {
      protect({
        client_keys: system.ssh.client_keys ?? machine.ssh.client_keys,
        password: system.ssh.password === undefined ? machine.ssh.password : system.ssh.password,
        proxy: system.ssh.proxy === undefined ? machine.ssh.proxy : system.ssh.proxy,
      });
      for (const [name, value] of Object.entries(system.env)) {
        if (sensitiveEnv(name, value)) secrets.push(value);
      }
    }
  }
  for (const benchmark of parsed.benchmarks) {
    for (const [name, value] of Object.entries(benchmark.env)) {
      if (sensitiveEnv(name, value)) secrets.push(value);
    }
  }
}

/** Old tasks predate the public method snapshot. Use the last formal run when available. */
function loadHistoricalSettings(db: Journal, task: PerformanceTask, secrets: string[]): void {
  const runId = task.current?.run_id ?? task.assessment?.run_id;
  if (typeof runId !== 'string' || !existsSync(path.join(db.state, 'state.sqlite3'))) return;
  let store: Store | undefined;
  try {
    store = new Store(db.state);
    const frozen = store.config(runId);
    const method = frozen.benchmarks.find((item) => item.id === task.spec.benchmark);
    if (!method || method.source_sha256 !== task.digest) return;
    frozen.benchmarks = [method];
    protectInputs(frozen, { software: [], builders: [] }, secrets, new Set());
    task.configuration ??= configurationSummary(frozen, undefined, secrets);
  } catch {
    // A retired run must not prevent access to the journal, scores or existing report.
  } finally {
    store?.close();
  }
}

interface EnvironmentHelpers {
  saved(
    body: { path: string; revision: string },
    options?: { checkSources?: boolean },
  ): Promise<Config>;
  preferences(): Journal;
  journal(stateDir: string): Journal;
  loadSoftware(
    project: string,
    revision?: string | null,
  ): Promise<{ software: SoftwareList; revision: string | null }>;
  projectRuns(stateDir: string): Promise<Array<Record<string, unknown>>>;
  environment(spec: goals.TaskSpec, expectedState?: string): Promise<Environment>;
}

/** Build the environment helpers bound to one application context. */
export function createEnvironmentHelpers(context: AppContext): EnvironmentHelpers {
  /** Load and validate a saved document, optionally inspecting archives. */
  const saved = async (
    body: { path: string; revision: string },
    options: { checkSources?: boolean } = {},
  ): Promise<Config> => {
    const document = await context.files.load(body.path, body.revision);
    context.remember(document.document);
    const parsed = await loadConfigText(document.text, document.path, { checkSources: false });
    if (options.checkSources !== false) {
      for (const [index, benchmark] of parsed.benchmarks.entries()) {
        try {
          await inspectArchive(benchmark);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const field = message.includes('source_subdir')
            ? 'source_subdir'
            : message.includes('checksum')
              ? 'source_sha256'
              : 'source_archive';
          throw new ConfigurationFieldError(message, ['benchmarks', index, field], 'source');
        }
      }
    }
    return parsed;
  };

  const preferences = (): Journal => new Journal(context.defaultState);

  const journal = (stateDir: string): Journal =>
    new Journal(context.files.path(stateDir), { create: false });

  /**
   * Load the sibling `.build-deploy.yaml`.
   *
   * A missing file is an empty software list unless a revision was pinned, in
   * which case the caller expects that exact document.
   */
  const loadSoftware = async (
    project: string,
    revision: string | null = null,
  ): Promise<{ software: SoftwareList; revision: string | null }> => {
    let document: Awaited<ReturnType<AppContext['files']['load']>>;
    try {
      document = await context.files.load(softwareFile(project), revision);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') {
        if (revision !== null) throw new HttpError(409, '软件配置已被删除，请重新加载');
        return { software: { software: [], builders: [] }, revision: null };
      }
      throw error;
    }
    if (document.parse_error !== null && document.parse_error !== undefined) {
      throw new Error('软件配置文件格式错误，请修正后重新加载');
    }
    context.remember(document.document);
    const software = validateSoftwareList(document.document, [], (value) =>
      validateSSHConfig(value),
    );
    return { software, revision: document.revision };
  };

  const projectRuns = async (stateDir: string): Promise<Array<Record<string, unknown>>> => {
    const directory = context.files.path(stateDir);
    if (!existsSync(path.join(directory, 'state.sqlite3'))) return [];
    const history = await import('../../core/history/index.js');
    const store = new Store(directory);
    try {
      await history.recover(store);
      return store.runs() as unknown as Array<Record<string, unknown>>;
    } finally {
      store.close();
    }
  };

  /**
   * Resolve the frozen task environment.
   *
   * Only user inputs are scrubbed here: every credential-bearing value found in
   * the project, model settings or software configuration is added to the secret
   * set so it can never reach a journal or a prompt.
   */
  const environment = async (
    spec: goals.TaskSpec,
    expectedState?: string,
  ): Promise<Environment> => {
    const parsed = await saved(spec, { checkSources: false });
    let config = goals.subset(parsed, spec.systems, spec.benchmark);
    await inspectArchive(config.benchmarks[0]!);
    config = validateConfig(config);
    const project = context.files.path(spec.path);
    spec.path = project;
    if (expectedState && config.policy.state_dir !== expectedState) {
      throw new HttpError(409, '任务状态目录已变化，请恢复原状态目录后再继续优化。');
    }
    const db = new Journal(config.policy.state_dir);
    const model = preferences().settings();
    const secrets: string[] = [model.api_key];
    let software: SoftwareList = { software: [], builders: [] };
    const protectedPaths = new Set<string>([
      project,
      softwareFile(project),
      config.policy.state_dir,
      path.join(context.defaultState, 'performance'),
    ]);
    if (spec.software.length > 0) {
      const loaded = await loadSoftware(project, spec.software_revision);
      software = {
        ...loaded.software,
        software: loaded.software.software.filter((item) => spec.software.includes(item.name)),
      };
      if (software.software.length !== spec.software.length) {
        throw new Error('找不到已保存的软件');
      }
      for (const item of software.software) {
        item.source_dir = context.files.path(item.source_dir);
        if (isInside(item.source_dir, path.resolve(db.root))) {
          throw new Error('关联软件的原始源码不能位于性能任务数据目录内');
        }
        if (`${item.machine}/${item.system}` !== spec.target) {
          throw new Error('软件部署目标必须与优化目标一致');
        }
        softwareCommands(item, 'build_and_deploy');
      }
      for (const builder of software.builders) {
        resolveSshPaths(builder.ssh, path.dirname(project));
      }
    }
    protectInputs(parsed, software, secrets, protectedPaths);
    if (!model.api_key) throw new Error('请先在模型设置中保存 API Key');
    const runtime = currentRuntime();
    if (!runtime.available()) throw new Error(harness.DEPENDENCY_ERROR);
    for (const key of ['goal', 'context', 'name'] as const) {
      spec[key] = scrub(spec[key], secrets) as string;
    }
    return { db, config, software, protected: protectedPaths, model, secrets };
  };

  return { saved, preferences, journal, loadSoftware, projectRuns, environment };
}

/* ------------------------------------------------------------- runtime seam */

let runtimeOverride: PerformanceRuntime | null = null;

/** Replace the production runtime (tests inject fakes; null restores default). */
export function setPerformanceRuntime(value: PerformanceRuntime | null): void {
  runtimeOverride = value;
}

function currentRuntime(): PerformanceRuntime {
  return runtimeOverride ?? defaultRuntime();
}

/** Build the production `Actions` with adapters onto the ported build modules. */
async function productionActions(input: ActionsInput): Promise<ControllerActions> {
  const [actionsModule, buildDeploy, remoteBuild, remote, sourceSync] = await Promise.all([
    import('../../performance/actions.js'),
    import('../../build/build_deploy.js'),
    import('../../build/remote_build.js'),
    import('../../ssh/remote.js'),
    import('../../build/source_sync.js'),
  ]);
  const runnerPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'remote',
    'remote_runner.py',
  );
  return new actionsModule.Actions(input.root, input.config, input.software, input.protected, {
    prepareTarget: async (options) => {
      return buildDeploy.prepareTarget(
        options.config,
        options.machine,
        options.system,
        options.autoSwitch,
        options.progress,
        { forceReboot: options.forceReboot, signal: options.signal },
      );
    },
    retryTargetLock: async (options) => {
      await buildDeploy.retryTargetLock(
        options.config,
        options.client,
        options.probe,
        options.operation,
        options.progress,
        { signal: options.signal },
      );
    },
    executeBuildDeploy: async (options) => {
      await buildDeploy.execute(
        options.config,
        options.software,
        options.source,
        options.action,
        options.progress,
        {
          remote: options.remote as unknown as
            import('../../build/remote_build.js').RemoteBuild | null,
          protected: options.protected ?? new Set<string>(),
          resume: options.resume,
          retryConnections: options.retryConnections,
          signal: options.signal,
        },
      );
    },
    createRemoteBuild: (options) =>
      new remoteBuild.RemoteBuild(
        options.builder,
        options.config.policy,
        options.root,
        options.software,
        options.runId,
        options.progress,
        {
          requireCleanGit: options.requireCleanGit,
          retryConnect: (connect) => options.retryConnect(connect),
          // `syncTransfer` is the injected façade of `transfer`: it adapts the
          // RemoteBuild argument record to the positional sync implementation.
          transfer: sourceSync.syncTransfer,
        },
      ),
    runDeployCommand: (options) =>
      buildDeploy.runDeployScript(
        options.connection,
        options.client.runnerSource,
        options.script,
        options.env,
        (update) => {
          if (Buffer.isBuffer(update.chunk)) options.onChunk(update.chunk);
        },
        options.timeout,
        { strict: options.strict, signal: options.signal },
      ),
    upload: async (client, localPath, remotePath) => {
      const connection = await client.connection();
      try {
        await remote.atomicUpload(connection, localPath, remotePath);
      } finally {
        connection.close();
      }
    },
    remoteRunnerPath: runnerPath,
  });
}

/** Report/history dependencies required by `goals.collect`. */
async function productionGoalDeps(): Promise<GoalDeps> {
  const [history, reports] = await Promise.all([
    import('../../core/history/index.js'),
    import('../../reports/index.js'),
  ]);
  return {
    groupFingerprints: (config, sourceKey) => history.groupFingerprints(config, sourceKey),
    reportGroups: (config, jobs) =>
      reports.reportGroups(config, jobs) as unknown as goals.ReportGroup[],
    readRound: (root, relative, options) => reports.readRound(root, relative, options),
    meanScore: (values) => reports.meanScore(values),
    medianScore: (values) => reports.medianScore(values),
  };
}

/** Convert the persisted `Settings` into the harness model settings shape. */
function asModelSettings(settings: Settings): ModelSettings {
  return {
    base_url: settings.base_url,
    model: settings.model,
    reasoning_effort: settings.reasoning_effort,
    api_key: settings.api_key,
  };
}

/** Production wiring: the real harness, run services and build pipeline. */
function defaultRuntime(): PerformanceRuntime {
  const controllerDeps: ControllerDeps = {
    openSession: (settings, root, key, options) =>
      harness.openSession(settings ?? { model: '' }, root, key, options),
    collect: async (config, runId) => {
      const store = new Store(config.policy.state_dir);
      try {
        return await goals.collect(config, runId, store, await productionGoalDeps());
      } finally {
        store.close();
      }
    },
    createRun: (config) => createRun(config),
    executeRun: (runId, stateDir, options) => executeRun(runId, stateDir, options),
    store: (stateDir): ControllerStore => new Store(stateDir),
  };
  return {
    available: () => harness.available(),
    ask: (settings, prompt) => harness.ask(settings, prompt),
    openSession: (settings, root, key, options) =>
      harness.openSession(settings ?? { model: '' }, root, key, options),
    createActions: (input) => productionActions(input),
    controllerDeps,
  };
}

/* --------------------------------------------------------------- projection */

/** Fix up a task left behind by a previous controller process. */
async function reconcile(
  controllers: Map<string, Controller>,
  db: Journal,
  task: PerformanceTask,
): Promise<PerformanceTask> {
  // Older controllers kept the step results but only reported a generic error.
  const op = task.operation;
  const changes = task.changes;
  const last = changes[changes.length - 1];
  if (
    task.error === CONFIGURATION_LEGACY_ERROR &&
    op &&
    op.tool === 'apply_configuration' &&
    op.status === 'failed' &&
    last !== undefined &&
    last.command === op.params.command
  ) {
    const error = configurationError(last);
    if (error) {
      task.error = error;
      op.error = error;
    }
  }
  if (ACTIVE.has(task.status) && !controllers.has(task.id)) {
    let lock: FileLock | null = null;
    try {
      lock = await acquireFileLock(path.join(db.root, task.id, 'controller.lock'));
      if (task.started) task.elapsed += Math.max(0, (task.updated ?? 0) - task.started);
      task.status = 'paused';
      task.started = null;
      task.error = '服务已中断，请核对操作后继续。';
      db.save(task, 'state', task.error);
    } catch {
      // Another controller still holds the lock; keep the task as it is.
    } finally {
      if (lock) await lock.release();
    }
  }
  return task;
}

/** Public projection of one task, with the same field trimming as Python. */
function publicTask(
  controllers: Map<string, Controller>,
  task: PerformanceTask,
  detail = true,
): Record<string, unknown> {
  const spec = task.spec as Record<string, unknown>;
  const item: Record<string, unknown> = {};
  for (const key of [
    'id',
    'status',
    'phase',
    'iteration',
    'created',
    'updated',
    'elapsed',
    'started',
    'error',
    'handled',
  ]) {
    item[key] = task[key];
  }
  for (const key of ['name', 'target', 'benchmark', 'goal', 'systems', 'software']) {
    item[key] = spec[key];
  }
  item.session_live =
    controllers.has(task.id) && (ACTIVE.has(task.status) || task.status === 'succeeded');
  item.can_delete = DELETABLE.has(task.status) && !item.session_live;
  if (!detail) return item;
  const op = task.operation;
  const controller = controllers.get(task.id);
  item.question = controller && task.status === 'running' ? controller.questionState : null;
  const operation: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(op ?? {})) {
    if (['id', 'tool', 'status', 'phase', 'run_id', 'error', 'started'].includes(key)) {
      operation[key] = value;
    }
  }
  const description = op?.params.description;
  if (typeof description === 'string' && description) operation.description = description;
  item.operation = operation;
  const baseline: Record<string, string> = {};
  for (const [system, group] of Object.entries(task.baseline))
    baseline[system] = String(group.run_id);
  item.baseline = baseline;
  item.pending_assessment = task.pending_assessment;
  item.pending_diagnostics = diagnostics.pending(task);
  item.assessment = task.assessment;
  item.final_report = task.final_report ?? null;
  item.report_revision = task.report_revision ?? 0;
  item.proposal = task.proposal;
  item.changes = task.changes;
  item.context = spec.context;
  return item;
}

/* ------------------------------------------------------------------- routes */

export interface PerformanceRouteOptions {
  /** Test seam: replace the production harness/build wiring. */
  runtime?: PerformanceRuntime;
}

/**
 * Mount `/api/performance` and return its shutdown hook.
 *
 * The shutdown hook pauses every live controller (never cancels remote jobs)
 * and waits for their jobs to settle, exactly like the Python lifespan hook.
 */
export function registerPerformanceRoutes(
  server: FastifyInstance,
  context: AppContext,
  options: PerformanceRouteOptions = {},
): () => Promise<void> {
  const controllers = new Map<string, Controller>();
  const helpers = createEnvironmentHelpers(context);
  const use = (): PerformanceRuntime => options.runtime ?? currentRuntime();

  const shutdown = async (): Promise<void> => {
    const live = [...controllers.values()];
    for (const controller of live) {
      if (controller.t.status === 'running') controller.request('pause');
      await controller.cancel();
    }
    await Promise.all(
      live.map((controller) => controller.job?.catch(() => undefined) ?? Promise.resolve()),
    );
    controllers.clear();
  };

  // The task root contains the controller lock; it is created lazily by
  // `Journal.new()` (through `privateDir`), so the route recomputes it here.
  const taskRoot = (db: Journal, key: string): string => path.join(db.root, key);

  server.get('/api/performance/settings', async (_request, reply) => {
    const settings = helpers.preferences().settings();
    await sendJson(reply, { ...settings.public(), available: use().available() });
  });

  server.put('/api/performance/settings', async (request, reply) => {
    const body = parseBody(settingsBody, request);
    const saved = helpers.preferences().settings(new Settings(body), { save: true });
    await sendJson(reply, saved.public());
  });

  server.post('/api/performance/settings/test', async (request, reply) => {
    const body = parseBody(settingsBody, request);
    const value = helpers.preferences().settings(new Settings(body), {});
    await use().ask(asModelSettings(value), '只回答 OK。');
    await sendJson(reply, { ok: true });
  });

  server.post('/api/performance/project', async (request, reply) => {
    const body = parseBody(projectBody, request);
    const config = await helpers.saved(body, { checkSources: false });
    const software = await helpers.loadSoftware(context.files.path(body.path));
    const state = config.policy.state_dir;
    const runs = await helpers.projectRuns(state);
    await sendJson(reply, {
      state_dir: state,
      software_revision: software.revision,
      software: software.software.software
        .filter(
          (item) =>
            item.build_command.trim() &&
            (item.deploy_command.trim() || item.deploy_files.length > 0),
        )
        .map((item) => ({ name: item.name, target: `${item.machine}/${item.system}` })),
      systems: config.machines.flatMap((machine) =>
        machine.systems
          .filter((system) => system.enabled)
          .map((system) => `${machine.id}/${system.id}`),
      ),
      benchmarks: config.benchmarks.map((benchmark) => benchmark.id),
      runs: runs.filter((run) =>
        ['succeeded', 'failed', 'cancelled', 'merged'].includes(String(run.status)),
      ),
    });
  });

  server.get('/api/performance/tasks', async (request, reply) => {
    const query = parseQuery(taskQuery, request);
    const project = context.files.path(query.path);
    if (
      !existsSync(path.join(context.files.path(query.state_dir), 'performance', 'tasks.sqlite3'))
    ) {
      await sendJson(reply, []);
      return;
    }
    const db = helpers.journal(query.state_dir);
    const items: Array<Record<string, unknown>> = [];
    for (const task of db.tasks(project)) {
      await reconcile(controllers, db, task as PerformanceTask);
      items.push(publicTask(controllers, task as PerformanceTask, false));
    }
    await sendJson(reply, items);
  });

  server.post('/api/performance/tasks', async (request, reply) => {
    const spec = goals.validateTaskSpec(request.body ?? {});
    const environment = await helpers.environment(spec);
    spec.name = spec.name.trim() || `${spec.target} · ${spec.benchmark}`;
    if (spec.name.split(/\r\n|\r|\n/).length !== 1) throw new Error('任务名称必须为单行');
    const digest = environment.config.benchmarks[0]!.source_sha256 ?? '';
    const task = environment.db.new(
      spec,
      digest,
      configurationSummary(environment.config, environment.software, environment.secrets),
    );
    await sendJson(reply, publicTask(controllers, task as PerformanceTask), 201);
  });

  server.get('/api/performance/tasks/:key', async (request, reply) => {
    const { key } = request.params as { key: string };
    const query = parseQuery(stateQuery, request);
    const db = helpers.journal(query.state_dir);
    const task = await reconcile(controllers, db, db.load(key) as PerformanceTask);
    const item = publicTask(controllers, task);
    // A long tool sequence can push the last message outside the timeline page.
    const latest = db.records(key, { kind: 'agent', latest: true, limit: 1 });
    item.latest_agent = latest.length > 0 ? latest[0] : null;
    await sendJson(reply, item);
  });

  server.post('/api/performance/tasks/:key/template', async (request, reply) => {
    const { key } = request.params as { key: string };
    const body = parseBody(projectBody, request);
    const config = await helpers.saved(body, { checkSources: false });
    const spec = helpers.journal(config.policy.state_dir).load(key).spec as Record<string, unknown>;
    if (spec.path !== context.files.path(body.path)) {
      throw new NotFoundError('当前项目中未找到该优化任务');
    }
    // Copy only user inputs. In particular, an automatically collected baseline
    // must not become a pinned run in the new task.
    const result: Record<string, unknown> = {};
    for (const field of [
      'initial',
      'systems',
      'target',
      'benchmark',
      'software',
      'goal',
      'context',
    ]) {
      result[field] = spec[field];
    }
    await sendJson(reply, result);
  });

  server.post('/api/performance/tasks/:key/delete', async (request, reply) => {
    const { key } = request.params as { key: string };
    const query = parseQuery(stateQuery, request);
    const body = parseBody(deleteBody, request);
    if (controllers.has(key)) throw new HttpError(409, '任务仍在执行，请暂停或停止后再删除');
    const db = helpers.journal(query.state_dir);
    await sendJson(reply, await db.delete(key, context.files.path(body.path), body.updated));
  });

  server.get('/api/performance/tasks/:key/report', async (request, reply) => {
    const { key } = request.params as { key: string };
    const query = parseQuery(stateQuery, request);
    const task = helpers.journal(query.state_dir).load(key);
    if (!task.final_report) throw new NotFoundError('暂无最终报告');
    await reply
      .type('text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="autobench-${key}.md"`)
      .send(task.final_report);
  });

  server.get('/api/performance/tasks/:key/artifacts/:name', async (request, reply) => {
    const { key, name } = request.params as { key: string; name: string };
    const query = parseQuery(stateQuery, request);
    const db = helpers.journal(query.state_dir);
    db.load(key);
    if (!artifactPattern.test(name)) throw new NotFoundError('未知补丁');
    const selected = path.join(taskRoot(db, key), 'artifacts', name);
    let resolved: string;
    try {
      resolved = realpathSync(selected);
    } catch {
      throw new NotFoundError('未找到补丁');
    }
    let size: number;
    try {
      if (!statSync(resolved).isFile()) throw new NotFoundError('未找到补丁');
      size = statSync(resolved).size;
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      throw new NotFoundError('未找到补丁');
    }
    if (resolved !== selected) throw new NotFoundError('未找到补丁');
    await reply
      .header('content-type', 'application/octet-stream')
      .header('content-length', String(size))
      .header('content-disposition', `attachment; filename="${name}"`)
      .send(createReadStream(resolved));
  });

  server.get('/api/performance/tasks/:key/:section', async (request, reply) => {
    const { key, section } = request.params as { key: string; section: string };
    if (!['events', 'prompts', 'memory', 'iterations', 'artifacts'].includes(section)) {
      // FastAPI rejected an out-of-literal value as a request-validation error.
      throw new HttpError(
        422,
        "Input should be 'events', 'prompts', 'memory', 'iterations' or 'artifacts'",
      );
    }
    const query = parseQuery(sectionQuery, request);
    const db = helpers.journal(query.state_dir);
    db.load(key);
    if (section === 'memory' && (query.view || query.keyword || query.category)) {
      const matches = db.memory(key).search({
        view: query.view ?? null,
        include_history: query.view === 'history',
        keyword: query.keyword ?? null,
        category: query.category ?? null,
        after: query.after,
      });
      const before = query.before ?? null;
      const rows = matches.filter((row) => before === null || row.seq < before);
      await sendJson(reply, query.latest ? rows.slice(-query.limit) : rows.slice(0, query.limit));
      return;
    }
    const kinds: Record<string, string | null> = {
      events: null,
      prompts: 'prompt',
      memory: 'memory',
      iterations: 'iteration',
      artifacts: 'artifact',
    };
    await sendJson(
      reply,
      db.records(key, {
        kind: kinds[section] ?? null,
        after: query.after,
        limit: query.limit,
        latest: query.latest,
        before: query.before ?? null,
        prompt_summary: section === 'events' || query.summary,
      }),
    );
  });

  function executionActions(db: Journal, key: string, environment: Environment) {
    return use().createActions({
      root: taskRoot(db, key),
      config: environment.config,
      software: environment.software,
      protected: environment.protected,
    });
  }

  /** Resolve disk revisions only when the user requests execution, including on a live session. */
  function prepareOptimization(db: Journal, task: PerformanceTask): PrepareOptimization {
    return async (confirm) => {
      const spec = goals.validateTaskSpec(task.spec);
      const revision = (await context.files.load(spec.path)).revision;
      const softwareRevision = spec.software.length
        ? (await context.files.load(softwareFile(spec.path))).revision
        : spec.software_revision;
      const candidate = { ...spec, revision, software_revision: softwareRevision };
      let environment = await helpers.environment(candidate, db.state);
      const digest = environment.config.benchmarks[0]!.source_sha256 ?? '';
      const changes: string[] = [];
      const compare = (label: string, old: string | null, current: string | null) => {
        if (old !== current)
          changes.push(label + '　' + old?.slice(0, 12) + ' → ' + current?.slice(0, 12));
      };
      compare('主配置', spec.revision, revision);
      compare('构建部署配置', spec.software_revision, softwareRevision);
      compare('测试源码摘要', task.digest, digest);
      const configuration = configurationSummary(
        environment.config,
        environment.software,
        environment.secrets,
      );
      if (changes.length) {
        const detail = [
          ...changes,
          ...configurationDiff(task.configuration, configuration),
          '请核对 ' +
            spec.path +
            (spec.software.length ? ' 及其 .build-deploy.yaml 文件' : '') +
            '。这里只列出主要设置，不展示凭据、环境变量值和部署命令。',
          '接受后将按新配置执行测试和相关构建部署，旧报告与评估仅保留在历史记录中。拒绝后可继续对话和修改报告。',
        ].join('\n');
        if (!(await confirm(scrub(detail, environment.secrets)))) return null;
        // Pin both documents and the inspected archive to the exact version shown.
        try {
          environment = await helpers.environment(candidate, db.state);
        } catch (error) {
          if (error instanceof ConfigFileConflict)
            throw new HttpError(409, '确认期间配置再次变化，未启动优化。请重新核对最新差异。');
          throw error;
        }
        if (environment.config.benchmarks[0]!.source_sha256 !== digest) {
          throw new HttpError(409, '确认期间测试源码再次变化，请重新核对后继续。');
        }
      }
      return {
        actions: await executionActions(db, task.id, environment),
        configuration,
        spec: candidate,
        digest,
        secrets: environment.secrets,
        changed: changes.length > 0,
      };
    };
  }

  async function startController(db: Journal, task: PerformanceTask): Promise<Controller> {
    const key = task.id;
    const spec = goals.validateTaskSpec(task.spec);
    const conversation =
      task.status === 'succeeded' || task.phase === 'review' || task.phase === 'reporting';
    let actions: ControllerActions | null = null;
    let model: Settings;
    let secrets: string[];
    if (conversation) {
      model = helpers.preferences().settings();
      if (!model.api_key) throw new Error('请先在模型设置中保存 API Key');
      if (!use().available()) throw new Error(harness.DEPENDENCY_ERROR);
      secrets = [model.api_key];
      loadHistoricalSettings(db, task, secrets);
    } else {
      const environment = await helpers.environment(spec, db.state);
      if (environment.config.benchmarks[0]!.source_sha256 !== task.digest) {
        throw new HttpError(409, '任务状态目录或测试源码已变化');
      }
      actions = await executionActions(db, key, environment);
      model = environment.model;
      secrets = environment.secrets;
    }
    if (controllers.has(key)) throw new HttpError(409, '任务已启动');
    if ((db.load(key).updated ?? 0) !== (task.updated ?? 0)) {
      throw new HttpError(409, '任务已更新，请刷新后重试');
    }
    const created = new Controller(
      db,
      task,
      actions,
      asModelSettings(model),
      secrets,
      use().controllerDeps,
      prepareOptimization(db, task),
    );
    await created.begin();
    controllers.set(key, created);
    const job = created.job;
    if (job)
      void job.then(
        () => controllers.delete(key),
        () => controllers.delete(key),
      );
    return created;
  }

  server.post('/api/performance/tasks/:key/messages', async (request, reply) => {
    const { key } = request.params as { key: string };
    const query = parseQuery(stateQuery, request);
    const body = parseBody(messageBody, request);
    const db = helpers.journal(query.state_dir);
    const task = db.load(key) as PerformanceTask;
    if ((CLOSED.has(task.status) && task.status !== 'succeeded') || !body.text.trim()) {
      throw new HttpError(409, '任务已结束或消息为空');
    }
    let controller = controllers.get(key);
    if (controller && controller.db.state !== db.state)
      throw new HttpError(409, '任务状态目录不匹配');
    // The live controller normally owns this conversation. After a restart,
    // resume the original Harness key using only the task journal and model settings.
    if (task.status === 'succeeded' && !controller) {
      controller = await startController(db, task);
    }
    const secrets = controller ? controller.secrets : [helpers.preferences().settings().api_key];
    const text = scrub(context.clean(body.text.trim()) as string, secrets) as string;
    const seq = db.record(task, 'message', text);
    db.record(task, 'memory', { category: '人工指导', text });
    controller?.notifyGuidance();
    await sendJson(reply, { seq });
  });

  server.post('/api/performance/tasks/:key/answers', async (request, reply) => {
    const { key } = request.params as { key: string };
    const query = parseQuery(stateQuery, request);
    const body = parseBody(replyBody, request);
    const controller = controllers.get(key);
    if (!controller || controller.db.state !== context.files.path(query.state_dir)) {
      throw new HttpError(409, '任务未在运行，请刷新任务详情');
    }
    controller.respond(
      body.request_id,
      body.answers.map((answer) => ({
        id: answer.id,
        selected: answer.selected,
        ...(answer.custom ? { custom: answer.custom } : {}),
      })),
    );
    await sendJson(reply, { answered: true });
  });

  server.post('/api/performance/tasks/:key/:action', async (request, reply) => {
    const { key, action } = request.params as { key: string; action: string };
    if (!['start', 'resume', 'pause', 'stop'].includes(action)) {
      // FastAPI rejected an out-of-literal value as a request-validation error.
      throw new HttpError(422, "Input should be 'start', 'resume', 'pause' or 'stop'");
    }
    const query = parseQuery(stateQuery, request);
    const body = parseBody(decisionBody, request);
    const db = helpers.journal(query.state_dir);
    const task = await reconcile(controllers, db, db.load(key) as PerformanceTask);
    const controller = controllers.get(key);
    if (action === 'pause' || action === 'stop') {
      if (
        controller &&
        controller.db.state === db.state &&
        ['running', 'succeeded'].includes(task.status)
      ) {
        controller.request(action as 'pause' | 'stop');
        await sendJson(reply, publicTask(controllers, controller.t));
        return;
      }
      if (action === 'stop' && ['pending', 'paused', 'blocked'].includes(task.status)) {
        task.status = 'stopped';
        db.save(task, 'state', '已停止');
        await sendJson(reply, publicTask(controllers, task));
        return;
      }
      throw new HttpError(409, '当前任务无法执行该操作');
    }
    const allowed = action === 'start' ? new Set(['pending']) : new Set(['paused', 'blocked']);
    if (controller || !allowed.has(task.status)) {
      throw new HttpError(409, '任务状态已更改');
    }
    if (!body.authorized) throw new Error('请核对优化目标并授权执行');
    const created = await startController(db, task);
    await sendJson(reply, publicTask(controllers, created.t));
  });

  return shutdown;
}

/** Re-export the helpers used by the app factory and the integration tests. */
export { configurationError, CONFIGURATION_LEGACY_ERROR, ACTIVE };
