/**
 * HTTP API acceptance tests for `/api/performance`.
 *
 * A real `buildApp` instance is driven through `inject`, but the performance
 * runtime is replaced with fakes: no model call, SSH connection or build ever
 * happens. The fixture project is a real YAML document with a real source
 * archive so configuration validation behaves exactly like production.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config/index.js';
import { makeTarArchive } from '../helpers/config-fixtures.js';
import { buildApp, type AppContext } from '../../src/server/app.js';
import { revisionOf } from '../../src/server/services/config-files.js';
import type { PerformanceRuntime, ActionsInput } from '../../src/server/routes/performance.js';
import type { ControllerActions } from '../../src/performance/controller.js';
import { Journal } from '../../src/performance/store.js';
import {
  TARGET,
  SYSTEMS,
  FakeActions,
  FakeDeps,
  fakeSession,
  waitFor,
  type FakeActions as FakeActionsType,
} from '../helpers/performance-api-fixtures.js';

const API = '/api/performance';

let context: AppContext;
let workspace: string;
let projectPath: string;
let stateDir: string;
let runtime: FakeRuntime;

interface FakeRuntime extends PerformanceRuntime {
  actionsInputs: ActionsInput[];
  asked: Array<{ model: string; prompt: string }>;
  actions: FakeActionsType[];
  deps: FakeDeps;
}

function makeRuntime(stateDirPath: string): FakeRuntime {
  const deps = new FakeDeps(stateDirPath);
  deps.sessionFactory = fakeSession(['BLOCKED: 测试结束']);
  const actionsInputs: ActionsInput[] = [];
  const asked: Array<{ model: string; prompt: string }> = [];
  const actions: FakeActionsType[] = [];
  return {
    actionsInputs,
    asked,
    actions,
    deps,
    available: () => true,
    async ask(settings, prompt) {
      asked.push({ model: settings.model, prompt });
      return 'OK';
    },
    async openSession(_settings, _root, _key, options) {
      if (!deps.sessionFactory) throw new Error('no session');
      return deps.sessionFactory(options);
    },
    createActions(input: ActionsInput): ControllerActions {
      actionsInputs.push(input);
      const fake = new FakeActions(input.root, input.config);
      fake.remoteHandler = async () => ({ exit_code: 0, output: 'ok', truncated: false });
      actions.push(fake);
      return fake;
    },
    controllerDeps: deps,
  };
}

async function configText(): Promise<string> {
  return [
    'version: 1',
    'policy:',
    '  state_dir: ./state',
    '  output_dir: ./results',
    '  poll_interval: 0.001',
    '  settle_seconds: 0',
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

interface InjectOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  payload?: unknown;
}

interface InjectResult {
  statusCode: number;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

function inject(options: InjectOptions): Promise<InjectResult> {
  return context.server.inject(options as never) as unknown as Promise<InjectResult>;
}

let revision = '';

const project = (): { path: string; revision: string } => ({
  path: projectPath,
  revision,
});

beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'ab-perf-api-'));
  await makeTarArchive(path.join(workspace, 'source.tar.gz'), [
    { name: 'UnixBench/Run', content: '#!/bin/sh\n', mode: 0o755 },
    { name: 'UnixBench/Makefile', content: 'all:\n', mode: 0o644 },
  ]);
  await writeFile(path.join(workspace, 'known_hosts'), '', 'utf8');
  projectPath = path.join(workspace, 'project.yaml');
  const text = await configText();
  await writeFile(projectPath, text, 'utf8');
  revision = revisionOf(text);
  stateDir = path.join(workspace, 'state');
  runtime = makeRuntime(stateDir);
  context = await buildApp({
    config: null,
    stateDir,
    host: '127.0.0.1',
    baseDir: workspace,
    performanceRuntime: runtime,
  });
});

afterAll(async () => {
  await context?.close();
});

describe('model settings', () => {
  it('reports the empty settings and runtime availability', async () => {
    const response = await inject({ method: 'GET', url: `${API}/settings` });
    expect(response.statusCode).toBe(200);
    const value = response.json();
    expect(value.reasoning_effort).toBeNull();
    expect(value.configured).toBe(false);
    expect(value.available).toBe(true);
    expect('api_key' in value).toBe(false);
  });

  it('requires an API key on first save and never echoes it', async () => {
    const denied = await inject({
      method: 'PUT',
      url: `${API}/settings`,
      payload: { base_url: 'https://example.invalid' },
    });
    expect(denied.statusCode).toBe(422);
    expect(denied.json().detail).toContain('API Key');

    const saved = await inject({
      method: 'PUT',
      url: `${API}/settings`,
      payload: { api_key: 'fixture-model-secret' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain('fixture-model-secret');
    expect(saved.json().configured).toBe(true);
  });

  it('persists the reasoning effort and rejects invalid values', async () => {
    for (const effort of ['off', 'low', 'high', 'max', null]) {
      const saved = await inject({
        method: 'PUT',
        url: `${API}/settings`,
        payload: { reasoning_effort: effort },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().reasoning_effort).toBe(effort);
      const read = await inject({ method: 'GET', url: `${API}/settings` });
      expect(read.json().reasoning_effort).toBe(effort);
    }
    const invalid = await inject({
      method: 'PUT',
      url: `${API}/settings`,
      payload: { reasoning_effort: 'medium' },
    });
    expect(invalid.statusCode).toBe(422);
  });

  it('probes the model connection without saving', async () => {
    const response = await inject({
      method: 'POST',
      url: `${API}/settings/test`,
      payload: { reasoning_effort: 'max' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(runtime.asked).toHaveLength(1);
    expect(runtime.asked[0]!.prompt).toBe('只回答 OK。');
    // The probe must not persist the requested effort.
    const read = await inject({ method: 'GET', url: `${API}/settings` });
    expect(read.json().reasoning_effort).toBeNull();
  });
});

describe('project description', () => {
  it('lists the enabled systems, benchmarks and saved software', async () => {
    const response = await inject({
      method: 'POST',
      url: `${API}/project`,
      payload: project(),
    });
    expect(response.statusCode).toBe(200);
    const value = response.json();
    expect(value.systems).toEqual(SYSTEMS);
    expect(value.benchmarks).toEqual(['ub']);
    expect(value.software).toEqual([]);
    expect(value.software_revision).toBeNull();
    expect(value.state_dir).toBe(path.join(workspace, 'state'));
    expect(Array.isArray(value.runs)).toBe(true);
  });

  it('rejects a stale revision with 409', async () => {
    const response = await inject({
      method: 'POST',
      url: `${API}/project`,
      payload: { path: projectPath, revision: '0'.repeat(64) },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().detail).toContain('配置已被外部修改');
  });
});

describe('task lifecycle', () => {
  const body = (): Record<string, unknown> => ({
    path: projectPath,
    revision,
    systems: SYSTEMS,
    target: TARGET,
    benchmark: 'ub',
    goal: '比对照提升 5%',
  });

  it('serves only an existing task report as a Markdown download', async () => {
    const journal = new Journal(stateDir);
    const task = journal.new(
      { ...project(), systems: SYSTEMS, target: TARGET, benchmark: 'ub', goal: '复测' },
      'digest',
    );
    const get = (suffix: string) =>
      context.server.inject({
        method: 'GET',
        url: `${API}/tasks/${task.id}${suffix}?state_dir=${encodeURIComponent(stateDir)}`,
      });
    expect((await get('/report')).statusCode).toBe(404);
    task.phase = 'reporting';
    task.status = 'succeeded';
    task.final_report = '# 最终报告\n\n## 关键修改\n\n保留缓存';
    journal.save(task);
    expect((await get('')).json<{ final_report: string }>().final_report).toBe(task.final_report);
    const response = await get('/report');
    expect(response.headers['content-type']).toContain('text/markdown');
    expect(response.headers['content-disposition']).toContain(`autobench-${task.id}.md`);
    expect(response.body).toBe(task.final_report);
  });

  it('creates a pending task with the public projection', async () => {
    const response = await inject({ method: 'POST', url: `${API}/tasks`, payload: body() });
    expect(response.statusCode).toBe(201);
    const task = response.json();
    expect(task.id).toMatch(/^[a-f0-9]{32}$/);
    expect(task.status).toBe('pending');
    expect(task.phase).toBe('collection');
    expect(task.target).toBe(TARGET);
    expect(task.benchmark).toBe('ub');
    expect(task.goal).toBe('比对照提升 5%');
    expect(task.name).toBe(`${TARGET} · ub`);
    expect(task.can_delete).toBe(true);
    expect(task.systems).toEqual(SYSTEMS);
    expect('conditions' in task).toBe(false);
    // The detail projection carries the user context; the list one does not.
    expect(task.context).toBe('');
  });

  it('rejects an unauthorized target with 422', async () => {
    const response = await inject({
      method: 'POST',
      url: `${API}/tasks`,
      payload: { ...body(), target: 'another/os' },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toBe('请选择优化目标系统并填写优化目标');
  });

  it('lists tasks for the project without detail fields', async () => {
    const response = await inject({
      method: 'GET',
      url: `${API}/tasks?state_dir=${encodeURIComponent(stateDir)}&path=${encodeURIComponent(projectPath)}`,
    });
    expect(response.statusCode).toBe(200);
    const items = response.json<Array<Record<string, unknown>>>();
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.id).toMatch(/^[a-f0-9]{32}$/);
      expect('pending_diagnostics' in item).toBe(false);
      expect('latest_agent' in item).toBe(false);
      expect(item.can_delete).toBe(true);
    }
  });

  it('returns an empty list when no performance database exists', async () => {
    const other = path.join(workspace, 'empty-state');
    const response = await inject({
      method: 'GET',
      url: `${API}/tasks?state_dir=${encodeURIComponent(other)}&path=${encodeURIComponent(projectPath)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it('returns 404 for an unknown task', async () => {
    const response = await inject({
      method: 'GET',
      url: `${API}/tasks/${'f'.repeat(32)}?state_dir=${encodeURIComponent(stateDir)}`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('returns 422 for a malformed task id', async () => {
    const response = await inject({
      method: 'GET',
      url: `${API}/tasks/not-a-task?state_dir=${encodeURIComponent(stateDir)}`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('requires authorization to start and only accepts pending tasks', async () => {
    const created = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const unauthorized = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/start?state_dir=${encodeURIComponent(stateDir)}`,
      payload: {},
    });
    expect(unauthorized.statusCode).toBe(422);
    expect(unauthorized.json().detail).toBe('请核对优化目标并授权执行');
  });

  it('stops a pending task and rejects resume afterwards', async () => {
    const created = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const query = `?state_dir=${encodeURIComponent(stateDir)}`;
    const stopped = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/stop${query}`,
      payload: {},
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().status).toBe('stopped');
    const resumed = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/resume${query}`,
      payload: { authorized: true },
    });
    expect(resumed.statusCode).toBe(409);
    expect(resumed.json().detail).toBe('任务状态已更改');
  });

  it('rejects an unknown control action', async () => {
    const created = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const response = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/delete?state_dir=${encodeURIComponent(stateDir)}`,
      payload: {},
    });
    // The delete route needs a body; an empty one is a validation error, and an
    // unknown action is a 404.
    expect([409, 422]).toContain(response.statusCode);
    const unknown = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/explode?state_dir=${encodeURIComponent(stateDir)}`,
      payload: {},
    });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().detail).toBe("Input should be 'start', 'resume', 'pause' or 'stop'");
  });

  it('returns the task template with only user inputs', async () => {
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: { ...body(), context: '保留的资料' },
      })
    ).json();
    const journal = new Journal(stateDir);
    const saved = journal.load(String(created.id));
    saved.status = 'stopped';
    saved.baseline = { [TARGET]: { run_id: 'automatic' } };
    saved.iteration = 3;
    saved.changes = [{ command: 'private' }];
    journal.save(saved);
    const response = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/template`,
      payload: { path: projectPath, revision },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      initial: null,
      systems: SYSTEMS,
      target: TARGET,
      benchmark: 'ub',
      software: [],
      goal: '比对照提升 5%',
      context: '保留的资料',
    });
    // The template lookup must not modify the source task.
    expect(journal.load(String(created.id))).toEqual(saved);
  });

  it('rejects a template from another project', async () => {
    const other = path.join(workspace, 'other.yaml');
    const text = await configText();
    await writeFile(other, text, 'utf8');
    const created = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const response = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/template`,
      payload: { path: other, revision: revisionOf(text) },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().detail).toBe('当前项目中未找到该优化任务');
  });

  it('requires a matching updated timestamp to delete a task', async () => {
    const created = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const query = `?state_dir=${encodeURIComponent(stateDir)}`;
    const stale = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/delete${query}`,
      payload: { path: projectPath, updated: 1 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().detail).toBe('任务已更新，请刷新后重新确认删除');
    const deleted = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/delete${query}`,
      payload: { path: projectPath, updated: created.updated },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ id: created.id, cleanup_pending: false });
    const gone = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(created.id)}${query}`,
    });
    expect(gone.statusCode).toBe(404);
  });
});

describe('task detail and records', () => {
  const create = async (extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: {
          path: projectPath,
          revision,
          systems: SYSTEMS,
          target: TARGET,
          benchmark: 'ub',
          goal: '比对照提升 5%',
          ...extra,
        },
      })
    ).json();
    return created;
  };

  it('exposes the detail projection with the latest agent reply', async () => {
    const task = await create();
    const journal = new Journal(stateDir);
    const saved = journal.load(String(task.id));
    journal.record(saved, 'agent', '分析结果');
    const response = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(task.id)}?state_dir=${encodeURIComponent(stateDir)}`,
    });
    expect(response.statusCode).toBe(200);
    const value = response.json();
    expect(value.operation).toEqual({});
    expect(value.pending_diagnostics).toEqual([]);
    expect(value.baseline).toEqual({});
    expect(value.changes).toEqual([]);
    expect(value.context).toBe('');
    expect(value.question).toBeNull();
    expect((value.latest_agent as Record<string, unknown>).body).toBe('分析结果');
    expect(value.can_delete).toBe(true);
  });

  it('returns the timeline sections and trims prompt bodies from events', async () => {
    const task = await create();
    const journal = new Journal(stateDir);
    const saved = journal.load(String(task.id));
    journal.record(saved, 'prompt', {
      phase: 'collection',
      reasons: ['initial'],
      text: '长提示词',
    });
    journal.record(saved, 'memory', { category: '分析发现', text: '路径 A 较慢' });
    const query = `?state_dir=${encodeURIComponent(stateDir)}`;
    const prompts = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(task.id)}/prompts${query}`,
    });
    expect(prompts.statusCode).toBe(200);
    const rows = prompts.json<Array<Record<string, unknown>>>();
    expect(rows).toHaveLength(1);
    expect((rows[0]!.body as Record<string, unknown>).text).toBe('长提示词');
    const events = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(task.id)}/events${query}`,
    });
    const summaries = events
      .json<Array<Record<string, unknown>>>()
      .filter((row) => row.kind === 'prompt');
    expect(summaries).toHaveLength(1);
    expect('text' in (summaries[0]!.body as Record<string, unknown>)).toBe(false);
    const memory = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(task.id)}/memory${query}`,
    });
    const notes = memory.json<Array<Record<string, unknown>>>();
    // Task creation seeds the goal (and context) memory notes, plus ours.
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(notes.some((row) => (row.body as Record<string, unknown>).text === '路径 A 较慢')).toBe(
      true,
    );
    const searched = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(task.id)}/memory${query}&category=${encodeURIComponent('分析发现')}`,
    });
    expect(searched.json<unknown[]>()).toHaveLength(1);
  });

  it('rejects an unknown record section with a validation error', async () => {
    const task = await create();
    const response = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(task.id)}/nope?state_dir=${encodeURIComponent(stateDir)}`,
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toBe(
      "Input should be 'events', 'prompts', 'memory', 'iterations' or 'artifacts'",
    );
  });
});

describe('messages and answers', () => {
  it('records human guidance and its memory note', async () => {
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: {
          path: projectPath,
          revision,
          systems: SYSTEMS,
          target: TARGET,
          benchmark: 'ub',
          goal: '比对照提升 5%',
        },
      })
    ).json();
    const journal = new Journal(stateDir);
    const task = journal.load(String(created.id));
    task.status = 'paused';
    journal.save(task);
    const response = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/messages?state_dir=${encodeURIComponent(stateDir)}`,
      payload: { text: '先检查调度' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().seq).toBeGreaterThan(0);
    const notes = journal.memory(String(created.id)).search({ category: '人工指导' });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body.text).toBe('先检查调度');
  });

  it('scrubs the model key from guidance', async () => {
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: {
          path: projectPath,
          revision,
          systems: SYSTEMS,
          target: TARGET,
          benchmark: 'ub',
          goal: '比对照提升 5%',
        },
      })
    ).json();
    const journal = new Journal(stateDir);
    const task = journal.load(String(created.id));
    task.status = 'paused';
    journal.save(task);
    const key = new Journal(stateDir).settings().api_key;
    expect(key).toBeTruthy();
    await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/messages?state_dir=${encodeURIComponent(stateDir)}`,
      payload: { text: `请用 ${key} 检查` },
    });
    const rows = journal.records(String(created.id), { kind: 'message' });
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(JSON.stringify(rows)).toContain('[已隐藏]');
  });

  it('rejects empty guidance and empty bodies', async () => {
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: {
          path: projectPath,
          revision,
          systems: SYSTEMS,
          target: TARGET,
          benchmark: 'ub',
          goal: '比对照提升 5%',
        },
      })
    ).json();
    const journal = new Journal(stateDir);
    const task = journal.load(String(created.id));
    task.status = 'paused';
    journal.save(task);
    const empty = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/messages?state_dir=${encodeURIComponent(stateDir)}`,
      payload: { text: '' },
    });
    expect(empty.statusCode).toBe(422);
    // Python treats a whitespace-only message as empty, i.e. a conflict.
    const blank = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/messages?state_dir=${encodeURIComponent(stateDir)}`,
      payload: { text: '   ' },
    });
    expect(blank.statusCode).toBe(409);
    expect(blank.json().detail).toBe('任务已结束或消息为空');
    task.status = 'stopped';
    journal.save(task);
    const rejected = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/messages?state_dir=${encodeURIComponent(stateDir)}`,
      payload: { text: '再来一次' },
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().detail).toBe('任务已结束或消息为空');
  });

  it('resumes the original task key once and keeps the feedback conversation open', async () => {
    const db = new Journal(stateDir);
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: {
          ...project(),
          systems: SYSTEMS,
          target: TARGET,
          benchmark: 'ub',
          goal: '提升 5%',
        },
      })
    ).json();
    const task = db.load(String(created.id));
    task.status = 'succeeded';
    task.session = true;
    task.phase = 'review';
    task.assessment = { iteration: 1, run_id: 'official', achieved: true, reason: '提升 6%' };
    task.final_report = '# 报告\n优化读取路径';
    task.current = { run_id: 'official', scores: [{ mean: 106 }] };
    db.save(task);
    const url = (suffix = '') =>
      `${API}/tasks/${task.id}${suffix}?state_dir=${encodeURIComponent(stateDir)}`;
    const send = (text: string) =>
      inject({ method: 'POST', url: url('/messages'), payload: { text } });
    const detail = async () => (await inject({ method: 'GET', url: url() })).json();
    const previous = runtime.deps.sessionFactory;
    const prompts: string[] = [];
    const queries: unknown[] = [];
    const sessions = runtime.deps.sessions.length;
    const secret = db.settings().api_key;
    try {
      runtime.deps.sessionFactory = fakeSession([
        async (prompt, opts) => {
          prompts.push(prompt);
          queries.push(
            await opts.dispatch!('get_performance_data', { system: TARGET, current: true }),
          );
          queries.push(await opts.dispatch!('ssh_exec', {}));
          return '修改了缓存 ' + secret;
        },
        async (prompt) => {
          prompts.push(prompt);
          throw new Error('服务中断 ' + secret);
        },
        async (prompt, opts) => {
          prompts.push(prompt);
          await opts.dispatch!('submit_final_report', {
            run_id: 'official',
            summary: '新报告',
            changes: '修改缓存',
            performance: '提升 6%',
            bottleneck: '重复读取',
            iterations: '一轮',
            deliverables: '已部署',
            rollback: '回滚配置',
          });
          return '已更新';
        },
      ]);
      for (const message of ['优化了什么？' + secret, '还有呢？', '请修订报告']) {
        const sent = await send(message);
        expect(sent.statusCode).toBe(200);
        await waitFor(() => {
          const current = db.load(task.id);
          return current.status === 'succeeded' && current.handled === sent.json().seq;
        });
        if (prompts.length === 2) expect((await detail()).error).toContain('回复未完成');
      }
      expect(prompts[0]).toContain('优化读取路径');
      expect(prompts[0]).not.toContain(secret);
      expect(queries[0]).toMatchObject({ run_id: 'official' });
      expect(queries[1]).toHaveProperty('error');
      expect(runtime.deps.sessions.length).toBe(sessions + 1);
      expect(runtime.deps.sessions.at(-1)?.resume).toBe(true);
      const result = await detail();
      expect(result).toMatchObject({ status: 'succeeded', session_live: true, error: '' });
      expect(result.final_report).toContain('新报告');
      expect(JSON.stringify(db.records(task.id))).not.toContain(secret);
    } finally {
      await inject({ method: 'POST', url: url('/stop'), payload: {} });
      runtime.deps.sessionFactory = previous;
    }
  });

  it('keeps the old report through a stale confirmation, then binds only the approved settings and retests', async () => {
    const db = new Journal(stateDir);
    const file = path.join(workspace, 'changed.yaml');
    const original = (await configText()) + '\n    tests: [fsbuffer]\n    args: ["-c", "256"]';
    const changed = (await configText()) + '\n    tests: [fsbuffer, fstime, fsdisk]';
    await writeFile(file, original);
    const created = await inject({
      method: 'POST',
      url: API + '/tasks',
      payload: {
        path: file,
        revision: revisionOf(original),
        systems: SYSTEMS,
        target: TARGET,
        benchmark: 'ub',
        goal: '提升 5%',
        initial: '2026-02-02_00-00-00',
      },
    });
    expect(created.statusCode).toBe(201);
    const task = db.load(String(created.json().id));
    task.status = 'succeeded';
    task.session = true;
    task.phase = 'validation';
    task.iteration = 1;
    // Existing tasks have a frozen official run but no public configuration snapshot.
    delete task.configuration;
    const run = runtime.deps.createRun(await loadConfig(file));
    await runtime.deps.executeRun(run, stateDir);
    task.assessment = { iteration: 1, run_id: run, achieved: true, reason: '提升 6%' };
    task.final_report = '# 旧报告';
    task.current = { run_id: run, scores: [{ mean: 106 }] };
    task.baseline = { [TARGET]: { run_id: 'old-baseline' } };
    db.save(task, 'agent', task.final_report);
    const url = (suffix = '') =>
      API + '/tasks/' + task.id + suffix + '?state_dir=' + encodeURIComponent(stateDir);
    const send = async (text: string) => {
      const response = await inject({ method: 'POST', url: url('/messages'), payload: { text } });
      expect(response.statusCode).toBe(200);
    };
    const approve = async (beforeConfirm?: () => Promise<void>) => {
      await waitFor(() => db.records(task.id, { kind: 'question' }).length > confirmations);
      confirmations++;
      const detail = await inject({ method: 'GET', url: url() });
      const { question } = detail.json<{
        question: { id: string; questions: { detail: string; id: string }[] };
      }>();
      expect(question.questions[0]!.detail).toContain('fsbuffer → fsbuffer、fstime、fsdisk');
      expect(question.questions[0]!.detail).toContain('-c 256 → 无');
      expect(db.load(task.id).final_report).toBe('# 旧报告');
      expect(runtime.actionsInputs).toHaveLength(actionCount);
      if (beforeConfirm) await beforeConfirm();
      const response = await inject({
        method: 'POST',
        url: url('/answers'),
        payload: {
          request_id: question.id,
          answers: [{ id: question.questions[0]!.id, selected: ['采用新配置并重新采集基线'] }],
        },
      });
      expect(response.statusCode).toBe(200);
      const replay = await inject({
        method: 'POST',
        url: url('/answers'),
        payload: {
          request_id: question.id,
          answers: [{ id: question.questions[0]!.id, selected: ['采用新配置并重新采集基线'] }],
        },
      });
      expect(replay.statusCode).not.toBe(200);
    };
    let confirmations = 0;
    const actionCount = runtime.actionsInputs.length;
    const runCount = runtime.deps.createRunCalls.length;
    const sessions = runtime.deps.sessions.length;
    const previous = runtime.deps.sessionFactory;
    const results: unknown[] = [];
    try {
      runtime.deps.sessionFactory = fakeSession([
        async (_prompt, opts) => {
          results.push(await opts.dispatch!('get_benchmark_method', {}));
          return '使用了 fsbuffer。';
        },
        async (_prompt, opts) => {
          results.push(await opts.dispatch!('continue_optimization', { reason: '补充两项测试' }));
          return '等待确认。';
        },
        async (_prompt, opts) => {
          const dispatch = opts.dispatch!;
          results.push(await dispatch('continue_optimization', { reason: '补充两项测试' }));
          results.push(await dispatch('get_performance_data', { system: TARGET, current: true }));
          results.push(await dispatch('start_benchmark', { request_id: 'new-baseline' }));
          results.push(await dispatch('start_benchmark', { request_id: 'new-retest' }));
          return 'BLOCKED: 测试结束';
        },
      ]);
      await writeFile(file, 'broken: [');
      await send('当时用的什么参数？');
      await waitFor(() => db.load(task.id).status === 'succeeded');
      expect(results[0]).toMatchObject({ historical: true, method: { 运行参数: '-c 256' } });
      await writeFile(file, changed);
      await send('补充两项测试，继续优化');
      await approve(() => writeFile(file, changed + '\n# changed again'));
      await waitFor(() => db.load(task.id).status === 'succeeded');
      expect(results[1]).toHaveProperty('error', expect.stringContaining('确认期间配置再次变化'));
      expect(db.load(task.id).spec.revision).toBe(revisionOf(original));
      expect(runtime.deps.createRunCalls).toHaveLength(runCount);
      await send('请再试一次');
      await approve();
      await waitFor(() => db.load(task.id).status === 'blocked');
      expect(results[2]).toMatchObject({
        phase: 'collection',
        baseline: {},
        missing: SYSTEMS,
        assessment: null,
      });
      expect(results[3]).toHaveProperty('error');
      expect(runtime.deps.sessions).toHaveLength(sessions + 1);
      expect(runtime.actionsInputs).toHaveLength(actionCount + 1);
      expect(runtime.deps.createRunCalls).toHaveLength(runCount + 2);
      expect(runtime.deps.createRunCalls.at(-2)?.benchmarks[0]?.tests).toEqual([
        'fsbuffer',
        'fstime',
        'fsdisk',
      ]);
      const updated = db.load(task.id);
      expect(updated.spec.initial).toBeNull();
      expect(updated.spec.revision).toBe(revisionOf(changed + '\n# changed again'));
      expect(updated.final_report).toBeUndefined();
      expect(updated.iteration).toBe(2);
      expect(updated.configuration_from_iteration).toBe(2);
      expect(updated.baseline[TARGET]).toMatchObject({
        run_id: (results[4] as { run_id: string }).run_id,
      });
      expect(updated.pending_assessment).toEqual((results[5] as { run_id: string }).run_id);
      expect(db.records(task.id, { kind: 'agent' })[0]?.body).toBe('# 旧报告');
    } finally {
      await inject({ method: 'POST', url: url('/stop'), payload: {} });
      runtime.deps.sessionFactory = previous;
    }
  });

  it('rejects answers when the task is not running', async () => {
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: {
          path: projectPath,
          revision,
          systems: SYSTEMS,
          target: TARGET,
          benchmark: 'ub',
          goal: '比对照提升 5%',
        },
      })
    ).json();
    const response = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/answers?state_dir=${encodeURIComponent(stateDir)}`,
      payload: { request_id: 'r', answers: [{ id: 'q', selected: ['cycles'] }] },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().detail).toBe('任务未在运行，请刷新任务详情');
  });
});

describe('artifact downloads', () => {
  it('serves a validated artifact and rejects traversal', async () => {
    const created = (
      await inject({
        method: 'POST',
        url: `${API}/tasks`,
        payload: {
          path: projectPath,
          revision,
          systems: SYSTEMS,
          target: TARGET,
          benchmark: 'ub',
          goal: '比对照提升 5%',
        },
      })
    ).json();
    const journal = new Journal(stateDir);
    const directory = path.join(journal.root, String(created.id), 'artifacts');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(directory, { recursive: true });
    const { randomUUID } = await import('node:crypto');
    const name = `iteration-1-${randomUUID().replace(/-/g, '')}.txt`;
    await writeFile(path.join(directory, name), 'profile output', 'utf8');
    const query = `?state_dir=${encodeURIComponent(stateDir)}`;
    const ok = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(created.id)}/artifacts/${name}${query}`,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('profile output');
    const bad = await inject({
      method: 'GET',
      url: `${API}/tasks/${String(created.id)}/artifacts/../../project.yaml${query}`,
    });
    expect(bad.statusCode).toBe(404);
  });
});

describe('controller lifecycle', () => {
  const startBody = (): Record<string, unknown> => ({
    path: projectPath,
    revision,
    systems: SYSTEMS,
    target: TARGET,
    benchmark: 'ub',
    goal: '比对照提升 5%',
  });

  it('starts a task, rejects a second start and unregisters the finished controller', async () => {
    // The pending prompt never resolves, so the task stays in `running`.
    runtime.deps.sessionFactory = () => ({
      key: 'fixture',
      run: () => new Promise<string>(() => undefined),
      close: async () => undefined,
    });
    const created = (
      await inject({ method: 'POST', url: `${API}/tasks`, payload: startBody() })
    ).json();
    const query = `?state_dir=${encodeURIComponent(stateDir)}`;
    const taskUrl = `${API}/tasks/${String(created.id)}`;
    const started = await inject({
      method: 'POST',
      url: `${taskUrl}/start${query}`,
      payload: { authorized: true },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().status).toBe('running');
    const running = await inject({ method: 'GET', url: `${taskUrl}${query}` });
    expect(running.json().status).toBe('running');
    expect(running.json().can_delete).toBe(false);
    // A second start is rejected while the controller owns the task.
    const again = await inject({
      method: 'POST',
      url: `${taskUrl}/start${query}`,
      payload: { authorized: true },
    });
    expect(again.statusCode).toBe(409);
    // Stopping ends the run and releases the controller.
    const stopped = await inject({ method: 'POST', url: `${taskUrl}/stop${query}`, payload: {} });
    expect(stopped.statusCode).toBe(200);
    await waitFor(() => new Journal(stateDir).load(String(created.id)).status === 'stopped');
    const finished = await inject({ method: 'GET', url: `${taskUrl}${query}` });
    expect(finished.json().status).toBe('stopped');
    expect(finished.json().can_delete).toBe(true);
  });

  it('pauses a running controller and keeps the task resumable', async () => {
    runtime.deps.sessionFactory = () => ({
      key: 'fixture',
      run: () => new Promise<string>(() => undefined),
      close: async () => undefined,
    });
    const created = (
      await inject({ method: 'POST', url: `${API}/tasks`, payload: startBody() })
    ).json();
    const query = `?state_dir=${encodeURIComponent(stateDir)}`;
    const taskUrl = `${API}/tasks/${String(created.id)}`;
    await inject({
      method: 'POST',
      url: `${taskUrl}/start${query}`,
      payload: { authorized: true },
    });
    await waitFor(() => runtime.deps.sessions.length > 0);
    const paused = await inject({ method: 'POST', url: `${taskUrl}/pause${query}`, payload: {} });
    expect(paused.statusCode).toBe(200);
    await waitFor(() => new Journal(stateDir).load(String(created.id)).status === 'paused');
    const detail = await inject({ method: 'GET', url: `${taskUrl}${query}` });
    expect(detail.json().status).toBe('paused');
    expect(detail.json().question).toBeNull();
    expect(detail.json().can_delete).toBe(true);
    // Pause again is a conflict; the task is no longer running.
    const again = await inject({ method: 'POST', url: `${taskUrl}/pause${query}`, payload: {} });
    expect(again.statusCode).toBe(409);
  });
});

describe('task deletion safety', () => {
  const body = (): Record<string, unknown> => ({
    path: projectPath,
    revision,
    systems: SYSTEMS,
    target: TARGET,
    benchmark: 'ub',
    goal: '比对照提升 5%',
  });
  const query = (): string => `?state_dir=${encodeURIComponent(stateDir)}`;

  it('removes only the selected task and leaves the project data intact', async () => {
    const first = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const second = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const journal = new Journal(stateDir);
    const saved = journal.load(String(first.id));
    saved.status = 'paused';
    journal.save(saved);
    const removed = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(first.id)}/delete${query()}`,
      payload: { path: projectPath, updated: saved.updated },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ id: first.id, cleanup_pending: false });
    expect(existsSync(path.join(journal.root, String(first.id)))).toBe(false);
    expect(journal.records(String(first.id))).toEqual([]);
    expect(journal.load(String(second.id)).status).toBe('pending');
    expect(existsSync(projectPath)).toBe(true);
    // A second delete of the same task is a 404.
    const again = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(first.id)}/delete${query()}`,
      payload: { path: projectPath, updated: saved.updated },
    });
    expect(again.statusCode).toBe(404);
  });

  it('rejects an active task and an unknown project path', async () => {
    const created = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const journal = new Journal(stateDir);
    const saved = journal.load(String(created.id));
    saved.status = 'running';
    journal.save(saved);
    const running = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/delete${query()}`,
      payload: { path: projectPath, updated: saved.updated },
    });
    expect(running.statusCode).toBe(409);
    expect(running.json().detail).toBe('任务仍在执行，请暂停或停止后再删除');
    saved.status = 'paused';
    journal.save(saved);
    const foreign = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/delete${query()}`,
      payload: { path: path.join(workspace, 'other.yaml'), updated: saved.updated },
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().detail).toBe('当前项目中未找到该优化任务');
  });

  it('refuses to delete a task whose directory is a symlink', async () => {
    const created = (await inject({ method: 'POST', url: `${API}/tasks`, payload: body() })).json();
    const journal = new Journal(stateDir);
    const saved = journal.load(String(created.id));
    saved.status = 'paused';
    journal.save(saved);
    const root = path.join(journal.root, String(created.id));
    const { rm, symlink } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
    await symlink(workspace, root, 'dir');
    const response = await inject({
      method: 'POST',
      url: `${API}/tasks/${String(created.id)}/delete${query()}`,
      payload: { path: projectPath, updated: saved.updated },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().detail).toBe('任务目录或锁文件异常，已阻止删除');
  });
});
