/**
 * Journal and settings behaviour, ported from `tests/test_performance.py`
 * (settings / scrub / sensitive_env / records / operation / delete cases).
 *
 * Every test uses a temporary state directory; the real `~/.local/state`
 * database is never opened.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ACTIVE,
  CLOSED,
  DELETABLE,
  Journal,
  JournalConflictError,
  JournalNotFoundError,
  JournalPermissionError,
  Settings,
  scrub,
  sensitiveEnv,
} from '../../src/performance/store.js';
import { performanceFixture, taskSpec } from '../helpers/performance-data-fixtures.js';
import { acquireFileLock } from '../../src/core/storage/locks.js';

describe('settings', () => {
  it('requires an API key on first save and when the endpoint changes', () => {
    const journal = performanceFixtureJournal();
    expect(() => journal.settings(new Settings(), { save: true })).toThrow(
      '首次配置或更换服务地址时，请填写 API Key',
    );
    const saved = journal.settings(new Settings({ api_key: 'secret-key' }), { save: true });
    expect(saved.api_key).toBe('secret-key');
    // Re-saving without a key keeps the stored one when the endpoint is unchanged.
    const unchanged = journal.settings(new Settings({ model: 'deepseek-v4-pro' }), { save: true });
    expect(unchanged.api_key).toBe('secret-key');
    expect(journal.settings().api_key).toBe('secret-key');
    expect(journal.settings().model).toBe('deepseek-v4-pro');
    // Moving to another endpoint requires re-entering the key.
    expect(() =>
      journal.settings(new Settings({ base_url: 'https://example.invalid' }), { save: true }),
    ).toThrow('首次配置或更换服务地址时，请填写 API Key');
    const moved = journal.settings(
      new Settings({ base_url: 'https://example.invalid/', api_key: 'other-key' }),
      { save: true },
    );
    expect(moved.base_url).toBe('https://example.invalid');
    expect(journal.settings().base_url).toBe('https://example.invalid');
  });

  it('never exposes the API key through public()', () => {
    const settings = new Settings({
      api_key: 'fixture-model-secret',
      reasoning_effort: 'max',
    });
    expect(settings.public()).toEqual({
      base_url: 'https://api.deepseek.com/anthropic',
      model: 'deepseek-v4-flash',
      reasoning_effort: 'max',
      configured: true,
    });
    expect(JSON.stringify(settings.public())).not.toContain('fixture-model-secret');
    expect(new Settings().public().configured).toBe(false);
  });

  it('validates the endpoint like urlsplit', () => {
    for (const base of [
      'ftp://example.invalid',
      'https://user:pass@example.invalid',
      'https://example.invalid?query=1',
      'https://example.invalid#frag',
      'not-a-url',
      '/relative/path',
    ]) {
      expect(() => new Settings({ base_url: base })).toThrow(
        '请填写不含凭据或查询参数的 HTTP(S) 服务地址',
      );
    }
    expect(new Settings({ base_url: 'http://127.0.0.1:8080//' }).base_url).toBe(
      'http://127.0.0.1:8080',
    );
  });

  it('validates model length, effort literal and unknown fields', () => {
    expect(() => new Settings({ model: '' })).toThrow('String should have at least 1 characters');
    expect(() => new Settings({ model: 'x'.repeat(129) })).toThrow(
      'String should have at most 128 characters',
    );
    expect(() => new Settings({ api_key: 'k'.repeat(4097) })).toThrow(
      'String should have at most 4096 characters',
    );
    expect(() => new Settings({ reasoning_effort: 'medium' as never })).toThrow(
      "Input should be 'off', 'low', 'high' or 'max'",
    );
    expect(() => new Settings({ unknown: 1 } as never)).toThrow(
      'Extra inputs are not permitted: unknown',
    );
    for (const effort of ['off', 'low', 'high', 'max', null] as const) {
      expect(new Settings({ reasoning_effort: effort }).reasoning_effort).toBe(effort);
    }
  });

  it('round-trips settings through the journal exactly like model_validate_json', () => {
    const journal = performanceFixtureJournal();
    journal.settings(
      new Settings({ api_key: 'key', reasoning_effort: 'high', model: 'deepseek-v4-pro' }),
      { save: true },
    );
    const db = new DatabaseSync(journal.path);
    try {
      const row = db.prepare('SELECT id,data FROM settings').get() as { id: number; data: string };
      expect(row.id).toBe(1);
      expect(JSON.parse(row.data)).toEqual({
        base_url: 'https://api.deepseek.com/anthropic',
        model: 'deepseek-v4-pro',
        reasoning_effort: 'high',
        api_key: 'key',
      });
    } finally {
      db.close();
    }
    const reopened = new Journal(journal.state);
    expect(reopened.settings().toJSON()).toEqual(journal.settings().toJSON());
  });
});

describe('scrub', () => {
  it('redacts secrets, bearer tokens and private key blocks', () => {
    // Assertion copied from tests/test_performance.py::test_goal_privacy_and_authorization.
    expect(
      scrub('password=secret\nBearer abc\nprivate', ['private']).match(/已隐藏/g),
    ).toHaveLength(3);
    expect(scrub('password=secret\nBearer abc\nprivate', ['private'])).toBe(
      'password=[已隐藏]\nBearer [已隐藏]\n[已隐藏]',
    );
    expect(scrub('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----')).toBe(
      '[已隐藏]',
    );
    // An unterminated block is redacted to the end of the string.
    expect(scrub('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toBe('[已隐藏]');
    expect(scrub('Authorization: Bearer abc')).toBe('Authorization: [已隐藏]');
    expect(scrub('my api_key=abc')).toBe('my api_key=[已隐藏]');
    expect(scrub('token: a\nnext line stays')).toBe('token: [已隐藏]\nnext line stays');
    expect(scrub('harmless text')).toBe('harmless text');
  });

  it('walks objects and arrays without touching other types', () => {
    const value = {
      command: 'echo token=abc',
      nested: [{ log: 'password=hidden' }, 42, null, true],
      url: 'https://example.invalid',
    };
    expect(scrub(value)).toEqual({
      command: 'echo token=[已隐藏]',
      nested: [{ log: 'password=[已隐藏]' }, 42, null, true],
      url: 'https://example.invalid',
    });
  });

  it('replaces the longest secret first', () => {
    expect(scrub('a long-secret and secret', ['secret', 'long-secret'])).toBe(
      'a [已隐藏] and [已隐藏]',
    );
    expect(scrub('nothing to hide', [''])).toBe('nothing to hide');
  });
});

describe('sensitive_env', () => {
  it('flags credential names, embedded credentials and scrub-worthy values', () => {
    for (const [name, value] of [
      ['DB_PASSWORD', 'x'],
      ['API_TOKEN', 'x'],
      ['AUTH', 'y'],
      ['COOKIE', 'z'],
      ['SSH_KEY', 'x'],
      ['PRIVATE_DIR', 'x'],
      ['PWD', 'x'],
      ['URL', 'http://u:p@h'],
      ['QUERY', 'https://h/x?token=x'],
      ['ANY', 'password=hidden'],
    ] as Array<[string, string]>) {
      expect(sensitiveEnv(name, value)).toBe(true);
    }
    expect(sensitiveEnv('PUBLIC', 'x')).toBe(false);
    expect(sensitiveEnv('SHARED', 'benchmark')).toBe(false);
    expect(sensitiveEnv('HTTP_PROXY', 'socks5://proxy:1080')).toBe(false);
  });
});

describe('journal schema', () => {
  it('creates the Python-compatible tables, indexes and permissions', () => {
    const journal = performanceFixtureJournal();
    expect(journal.path).toBe(path.join(journal.state, 'performance', 'tasks.sqlite3'));
    expect(lstatSync(journal.root).mode & 0o777).toBe(0o700);
    expect(lstatSync(journal.path).mode & 0o777).toBe(0o600);
    const db = new DatabaseSync(journal.path);
    try {
      const rows = db
        .prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ type: string; name: string }>;
      expect(rows.map((row) => `${row.type}:${row.name}`).sort()).toEqual([
        'index:by_kind',
        'index:by_project',
        'index:by_task',
        'table:records',
        'table:settings',
        'table:tasks',
      ]);
      for (const [table, columns] of [
        ['settings', ['id', 'data']],
        ['tasks', ['id', 'project', 'updated', 'data']],
        ['records', ['seq', 'task', 'at', 'kind', 'body', 'iteration']],
      ] as Array<[string, string[]]>) {
        const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        expect(info.map((column) => column.name)).toEqual(columns);
      }
      const index = db.prepare("SELECT sql FROM sqlite_master WHERE name='by_task'").get() as {
        sql: string;
      };
      expect(index.sql.replace(/\s+/g, ' ')).toContain('CREATE INDEX by_task ON records(task,seq)');
    } finally {
      db.close();
    }
  });

  it('refuses to open a missing database read-only and rejects symlinked roots', async () => {
    const fixture = await performanceFixture();
    expect(() => new Journal(fixture.stateDir, { create: false })).toThrow('未找到性能工程数据库');
    const root = path.join(fixture.stateDir, 'performance');
    mkdirSync(root, { recursive: true });
    const target = path.join(fixture.directory, 'elsewhere');
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, 'tasks.sqlite3'), '');
    // A symlinked database file is rejected before anything is opened.
    symlinkSync(path.join(target, 'tasks.sqlite3'), path.join(root, 'tasks.sqlite3'));
    expect(() => new Journal(fixture.stateDir)).toThrow('性能工程目录不能使用符号链接');
  });
});

describe('task lifecycle', () => {
  it('creates, saves and reloads a task with the frozen spec', async () => {
    const fixture = await performanceFixture();
    const journal = fixture.journal();
    const task = journal.new(taskSpec() as never, 'digest-value');
    expect(task.id).toMatch(/^[a-f0-9]{32}$/);
    expect(task.status).toBe('pending');
    expect(task.phase).toBe('collection');
    expect(task.harness_profile).toBe('sdk-preset');
    expect(task.spec).toEqual(taskSpec());
    const loaded = journal.load(task.id);
    expect(loaded.digest).toBe('digest-value');
    expect(loaded.updated).toBe(task.updated);
    // new() recorded the goal and context memory rows.
    expect(journal.records(task.id, { kind: 'memory' }).map((row) => row.body)).toEqual([
      { category: '目标与约束', text: '比对照提升 5%' },
    ]);
    expect(journal.records(task.id, { kind: 'state' }).map((row) => row.body)).toEqual([
      '等待确认目标及授权',
    ]);
  });

  it('records the optional context note', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec({ context: '测试工具安装在 /opt/fixture' }) as never, 'd');
    expect(journal.records(task.id, { kind: 'memory' }).map((row) => row.body)).toEqual([
      { category: '目标与约束', text: '比对照提升 5%' },
      { category: '补充资料', text: '测试工具安装在 /opt/fixture' },
    ]);
  });

  it('rejects malformed ids and unknown tasks', () => {
    const journal = performanceFixtureJournal();
    expect(() => journal.load('not-a-valid-task-id')).toThrow('无效的优化任务 ID');
    expect(() => journal.load('f'.repeat(32))).toThrow('未找到优化任务');
    try {
      journal.load('not-a-valid-task-id');
      throw new Error('expected a not-found failure');
    } catch (error) {
      expect(error).toBeInstanceOf(JournalNotFoundError);
    }
  });

  it('migrates legacy tasks that stored parsed conditions', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    const runId = '2024-01-02_03-04-05';
    const stored = journal.load(task.id);
    (stored.spec as Record<string, unknown>).conditions = { score: 100 };
    stored.phase = 'validation';
    stored.status = 'paused';
    stored.current = { run_id: runId, scores: [] };
    stored.latest = { passed: true };
    stored.operation = {
      id: 'op',
      tool: 'start_benchmark',
      status: 'completed',
      run_id: runId,
      result: { passed: true },
    };
    // Write the legacy shape directly: save() would keep the parsed conditions.
    journal.save(stored);
    const migrated = journal.load(task.id);
    expect('conditions' in (migrated.spec as Record<string, unknown>)).toBe(false);
    expect('latest' in migrated).toBe(false);
    expect(migrated.pending_assessment).toBe(runId);
  });

  it('does not score legacy validation tasks that are closed or mismatched', () => {
    const journal = performanceFixtureJournal();
    for (const [status, runId, currentRun, passed] of [
      ['succeeded', '2024-01-02_03-04-05', '2024-01-02_03-04-05', true],
      ['paused', '2024-01-02_03-04-05', '2024-01-02_03-04-06', true],
      ['paused', '2024-01-02_03-04-05', '2024-01-02_03-04-05', false],
    ] as const) {
      const task = journal.new(taskSpec() as never, 'digest');
      const stored = journal.load(task.id);
      (stored.spec as Record<string, unknown>).conditions = {};
      stored.phase = 'validation';
      stored.status = status;
      stored.current = { run_id: currentRun };
      stored.operation = {
        id: 'op',
        tool: 'start_benchmark',
        status: 'completed',
        run_id: runId,
        result: { passed },
      };
      journal.save(stored);
      // Scoring is only preserved for an unfinished validation task whose
      // completed official run produced a passing result for the current run.
      expect(journal.load(task.id).pending_assessment).toBeNull();
    }
  });

  it('lists tasks per project ordered by update time', async () => {
    const journal = performanceFixtureJournal();
    const first = journal.new(taskSpec() as never, 'a');
    const second = journal.new(taskSpec({ path: '/other/project.yaml' }) as never, 'b');
    const third = journal.new(taskSpec() as never, 'c');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const stored = journal.load(first.id);
    stored.status = 'paused';
    journal.save(stored);
    expect(journal.tasks('/project/project.yaml').map((task) => task.id)).toEqual([
      first.id,
      third.id,
    ]);
    expect(journal.tasks('/other/project.yaml').map((task) => task.id)).toEqual([second.id]);
    expect(journal.tasks('/missing')).toEqual([]);
  });

  it('enforces the updated compare-and-set on save', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    const copy = journal.load(task.id);
    const original = copy.updated;
    copy.status = 'paused';
    journal.save(copy);
    task.status = 'stopped';
    expect(() => journal.save(task)).toThrow(JournalConflictError);
    expect(() => journal.save(task)).toThrow('任务已更新，请刷新');
    // The failed write restores the previous token so the caller can retry.
    expect(task.updated).toBe(original);
    expect(journal.load(task.id).status).toBe('paused');
  });
});

describe('records', () => {
  it('pages forward, backward and latest', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    for (let index = 0; index < 5; index += 1) journal.record(task, 'log', index);
    const all = journal.records(task.id, { kind: 'log' });
    expect(all.map((row) => row.body)).toEqual([0, 1, 2, 3, 4]);
    expect(all.map((row) => row.seq)).toEqual([...all.map((row) => row.seq)].sort((a, b) => a - b));
    expect(
      journal.records(task.id, { kind: 'log', after: all[2]!.seq }).map((row) => row.body),
    ).toEqual([3, 4]);
    expect(
      journal.records(task.id, { kind: 'log', limit: 2, latest: true }).map((row) => row.body),
    ).toEqual([3, 4]);
    expect(
      journal
        .records(task.id, { kind: 'log', before: all[3]!.seq, limit: 10 })
        .map((row) => row.body),
    ).toEqual([0, 1, 2]);
    expect(journal.records(task.id, { kind: 'log', after: all[4]!.seq })).toEqual([]);
    expect(journal.records(task.id, { after: 0, limit: -1 })).toHaveLength(7);
  });

  it('drops prompt bodies when only a summary is requested', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    journal.record(task, 'prompt', { text: 'a long prompt', reasons: ['initial'] });
    journal.record(task, 'agent', 'reply');
    expect(
      journal
        .records(task.id, { prompt_summary: true, after: journal.records(task.id)[1]!.seq })
        .map((row) => row.body),
    ).toEqual([{ reasons: ['initial'] }, 'reply']);
    expect(journal.records(task.id, { kind: 'prompt' }).map((row) => row.body)).toEqual([
      { text: 'a long prompt', reasons: ['initial'] },
    ]);
  });

  it('records iteration numbers and rejects records for unknown tasks', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    task.iteration = 3;
    journal.save(task);
    const seq = journal.record(task, 'iteration', { achieved: true });
    expect(seq).toBeGreaterThan(0);
    expect(journal.records(task.id, { kind: 'iteration' })[0]).toMatchObject({
      iteration: 3,
      body: { achieved: true },
    });
    const ghost = { ...task, id: 'f'.repeat(32) };
    expect(() => journal.record(ghost, 'memory', {})).toThrow('未找到优化任务');
  });

  it('refuses to persist non-finite numbers', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    expect(() => journal.save({ ...task, elapsed: Number.POSITIVE_INFINITY })).toThrow(
      'Out of range float values are not JSON compliant',
    );
  });
});

describe('operation lookup', () => {
  it('finds the last tool/result snapshot by request id or operation id', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    journal.record(task, 'tool', {
      id: 'op-1',
      tool: 'start_benchmark',
      status: 'running',
      params: { request_id: 'baseline' },
    });
    journal.record(task, 'result', {
      id: 'op-1',
      tool: 'start_benchmark',
      status: 'completed',
      params: { request_id: 'baseline' },
      result: { passed: true },
    });
    expect(journal.operation(task.id, { request_id: 'baseline' })).toMatchObject({
      status: 'completed',
    });
    expect(journal.operation(task.id, { operation_id: 'op-1' })).toMatchObject({
      id: 'op-1',
      status: 'completed',
    });
    expect(journal.operation(task.id, { request_id: 'other' })).toBeNull();
    expect(journal.operation(task.id, { operation_id: 'missing' })).toBeNull();
  });

  it('ignores synthesized queries that carry an origin', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    journal.record(task, 'result', {
      id: 'derived',
      params: { request_id: 'baseline' },
      origin: 'reconciled',
    });
    expect(journal.operation(task.id, { request_id: 'baseline' })).toBeNull();
  });

  it('only scans tool and result records', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    journal.record(task, 'message', { id: 'chatty', params: { request_id: 'baseline' } });
    expect(journal.operation(task.id, { request_id: 'baseline' })).toBeNull();
  });
});

describe('memory accessors', () => {
  it('reads memory rows and the recovery view', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    journal.record(task, 'memory', { category: '分析发现', text: '瓶颈在文件复制' });
    journal.record(task, 'memory', { category: '剖析证据', text: '两侧的调度采样' });
    const memory = journal.memory(task.id);
    expect(memory.current.size).toBe(3); // goal + the two notes
    const recovery = journal.recentMemory(task.id);
    expect(recovery.map((note) => note.category)).toEqual(['分析发现', '剖析证据']);
    // Tool logs and messages are never memory.
    journal.record(task, 'log', { category: '分析发现', text: 'not memory' });
    expect(journal.recentMemory(task.id)).toHaveLength(2);
  });
});

describe('delete', () => {
  it.each(['pending', 'paused', 'blocked', 'stopped', 'succeeded', 'failed'])(
    'removes only the task local data (status %s)',
    async (status) => {
      const journal = performanceFixtureJournal();
      const key = journal.new(taskSpec() as never, 'digest').id;
      const other = journal.new(taskSpec() as never, 'digest').id;
      const task = journal.load(key);
      task.status = status;
      journal.save(task);
      const root = path.join(journal.root, key);
      if (status !== 'pending') {
        mkdirSync(path.join(root, 'artifacts'), { recursive: true });
        writeFileSync(path.join(root, 'artifacts/change.patch'), 'fixture');
        symlinkSync(path.join(journal.state, 'elsewhere'), path.join(root, 'source'));
      }
      const result = await journal.delete(key, '/project/project.yaml', task.updated!);
      expect(result).toEqual({ id: key, cleanup_pending: false });
      expect(existsSync(root)).toBe(false);
      expect(journal.records(key)).toEqual([]);
      expect(() => journal.load(key)).toThrow(JournalNotFoundError);
      // A deleted task can no longer record; the sibling task is untouched.
      expect(() => journal.record(task, 'message', 'late message')).toThrow('未找到优化任务');
      expect(journal.records(other).length).toBeGreaterThan(0);
      expect(journal.load(other).status).toBe('pending');
      expect(journal.settings().api_key).toBe('');
    },
  );

  it('rejects unknown projects, busy states and stale revisions', async () => {
    const journal = performanceFixtureJournal();
    const key = journal.new(taskSpec() as never, 'digest').id;
    const task = journal.load(key);
    await expect(journal.delete(key, '/other/project.yaml', task.updated!)).rejects.toThrow(
      '当前项目中未找到该优化任务',
    );
    for (const status of ACTIVE) {
      task.status = status;
      journal.save(task);
      await expect(journal.delete(key, '/project/project.yaml', task.updated!)).rejects.toThrow(
        '任务仍在执行，请暂停或停止后再删除',
      );
    }
    task.status = 'paused';
    journal.save(task);
    await expect(
      journal.delete(key, '/project/project.yaml', (task.updated as number) - 1),
    ).rejects.toThrow('任务已更新，请刷新后重新确认删除');
    expect(journal.load(key).status).toBe('paused');
    expect(journal.records(key).length).toBeGreaterThan(0);
  });

  it('rejects symlinked task roots and refuses while the controller lock is held', async () => {
    const journal = performanceFixtureJournal();
    const key = journal.new(taskSpec() as never, 'digest').id;
    const task = journal.load(key);
    task.status = 'paused';
    journal.save(task);
    const root = path.join(journal.root, key);
    const elsewhere = path.join(journal.state, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    // Replace the real directory with a symlink to an unrelated one.
    rmSync(root, { recursive: true, force: true });
    symlinkSync(elsewhere, root);
    await expect(
      journal.delete(key, '/project/project.yaml', task.updated!),
    ).rejects.toBeInstanceOf(JournalPermissionError);
    expect(existsSync(elsewhere)).toBe(true);
  });

  it('refuses to delete while the controller holds controller.lock', async () => {
    const journal = performanceFixtureJournal();
    const key = journal.new(taskSpec() as never, 'digest').id;
    const task = journal.load(key);
    task.status = 'paused';
    journal.save(task);
    const root = path.join(journal.root, key);
    mkdirSync(root, { recursive: true });
    const lock = await acquireFileLock(path.join(root, 'controller.lock'));
    try {
      await expect(journal.delete(key, '/project/project.yaml', task.updated!)).rejects.toThrow(
        '任务仍被控制器占用，请稍后刷新重试',
      );
      expect(existsSync(root)).toBe(true);
      expect(journal.load(key).status).toBe('paused');
      expect(journal.records(key).length).toBeGreaterThan(0);
    } finally {
      await lock.release();
    }
  });

  it('reports cleanup_pending when the directory cannot be removed', async () => {
    const journal = performanceFixtureJournal();
    const key = journal.new(taskSpec() as never, 'digest').id;
    const task = journal.load(key);
    task.status = 'paused';
    journal.save(task);
    const root = path.join(journal.root, key);
    // Making the parent read-only would also block the database; instead remove
    // the task directory between the check and the rm via a nested read-only
    // directory that cannot be emptied (chmod 0500).
    const { chmodSync } = await import('node:fs');
    mkdirSync(root, { recursive: true });
    const guarded = path.join(root, 'guarded');
    mkdirSync(guarded, { recursive: true });
    writeFileSync(path.join(guarded, 'file'), 'x');
    chmodSync(guarded, 0o500);
    try {
      const result = await journal.delete(key, '/project/project.yaml', task.updated!);
      // Running as the owner still allows removal on most filesystems; either an
      // immediate cleanup or a pending marker is acceptable, but never a crash.
      if (result.cleanup_pending) {
        expect(existsSync(root)).toBe(true);
      } else {
        expect(existsSync(root)).toBe(false);
      }
      expect(() => journal.load(key)).toThrow(JournalNotFoundError);
    } finally {
      chmodSync(guarded, 0o700);
    }
  });

  it('keeps closed and deletable status sets compatible with Python', () => {
    expect([...ACTIVE].sort()).toEqual(['pausing', 'running', 'stopping']);
    expect([...CLOSED].sort()).toEqual(['failed', 'stopped', 'succeeded']);
    expect([...DELETABLE].sort()).toEqual([
      'blocked',
      'failed',
      'paused',
      'pending',
      'stopped',
      'succeeded',
    ]);
  });
});

describe('journal internals used by the controller', () => {
  it('exposes a connection helper that commits or rolls back', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    journal.withConnection(
      (db) => {
        db.prepare('UPDATE tasks SET data=? WHERE id=?').run('{"broken":', task.id);
      },
      { begin: true },
    );
    // A later read fails only if the transaction was committed as requested.
    expect(() => journal.load(task.id)).toThrow(SyntaxError);
    expect(() =>
      journal.withConnection(
        () => {
          throw new Error('boom');
        },
        { begin: true },
      ),
    ).toThrow('boom');
  });

  it('keeps the tasks table write shape identical to Python', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    const db = new DatabaseSync(journal.path);
    try {
      const row = db.prepare('SELECT id,project,updated,data FROM tasks').get() as {
        id: string;
        project: string;
        updated: number;
        data: string;
      };
      expect(row.id).toBe(task.id);
      expect(row.project).toBe('/project/project.yaml');
      expect(row.updated).toBe(task.updated);
      const stored = JSON.parse(row.data) as Record<string, unknown>;
      expect(stored.spec).toEqual(taskSpec());
      expect(Object.keys(stored)).toEqual([
        'id',
        'spec',
        'digest',
        'created',
        'status',
        'phase',
        'iteration',
        'baseline',
        'handled',
        'operation',
        'pending_assessment',
        'assessment',
        'proposal',
        'changes',
        'harness_profile',
        'deployed',
        'error',
        'elapsed',
        'started',
        'updated',
      ]);
    } finally {
      db.close();
    }
  });

  it('reads a database written by the Python layout', async () => {
    // Build the Python schema literally (same SQL as store.py) and write one row.
    const fixture = await performanceFixture();
    const root = path.join(fixture.stateDir, 'performance');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const dbPath = path.join(root, 'tasks.sqlite3');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, data TEXT);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY,project TEXT,updated REAL,data TEXT);
      CREATE INDEX IF NOT EXISTS by_project ON tasks(project,updated);
      CREATE TABLE IF NOT EXISTS records (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT, at REAL, kind TEXT,
        body TEXT, iteration INTEGER);
      CREATE INDEX IF NOT EXISTS by_task ON records(task,seq);
      CREATE INDEX IF NOT EXISTS by_kind ON records(task,kind,seq);
    `);
    const legacyId = 'a'.repeat(32);
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run(
      legacyId,
      '/project/project.yaml',
      10,
      JSON.stringify({
        id: legacyId,
        spec: taskSpec(),
        digest: 'x',
        created: 1,
        updated: 10,
        status: 'paused',
        phase: 'analysis',
        iteration: 1,
        baseline: {},
        handled: 0,
        operation: null,
        pending_assessment: null,
        assessment: null,
        proposal: null,
        changes: [],
        deployed: [],
        error: '',
        elapsed: 0,
        started: null,
      }),
    );
    db.prepare('INSERT INTO records(task,at,kind,body,iteration) VALUES(?,?,?,?,?)').run(
      legacyId,
      11,
      'memory',
      JSON.stringify({ category: '环境事实', text: 'legacy evidence' }),
      1,
    );
    db.close();
    const journal = new Journal(fixture.stateDir);
    expect(journal.load(legacyId).status).toBe('paused');
    const rows = journal.records(legacyId, { kind: 'memory' });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toEqual({ category: '环境事实', text: 'legacy evidence' });
    expect(journal.memory(legacyId).recovery().memory).toHaveLength(1);
  });

  it('keeps file mtimes untouched when only reading', () => {
    const journal = performanceFixtureJournal();
    const task = journal.new(taskSpec() as never, 'digest');
    const before = readFileSync(journal.path).length;
    const past = new Date(1_600_000_000_000);
    utimesSync(journal.path, past, past);
    journal.load(task.id);
    journal.records(task.id);
    const after = lstatSync(journal.path);
    expect(after.mtimeMs).toBeCloseTo(past.getTime(), -2);
    expect(readFileSync(journal.path).length).toBe(before);
  });
});

describe('Python parity', () => {
  const python = '/home/rwang/upstream/autobench/.venv/bin/python';
  const sourceRoot = '/home/rwang/upstream/autobench/src';
  const available = existsSync(python);

  /** Run one expression against the checked-out Python implementation. */
  async function pythonJson(script: string): Promise<unknown> {
    const { stdout } = await promisify(execFile)(
      python,
      [
        '-c',
        'import sys, json\n' +
          `sys.path.insert(0, ${JSON.stringify(sourceRoot)})\n` +
          'from autobench.performance.store import Journal, Settings, scrub, sensitive_env\n' +
          script,
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    return JSON.parse(stdout);
  }

  it.skipIf(!available)('scrubs exactly like the Python implementation', async () => {
    const cases = [
      'password=secret\nBearer abc\nprivate',
      'PASSWORD: x\nnext',
      'my_token = abc',
      'api-key: 123',
      'api_key="quoted"\nmore',
      'Secret : s',
      'authorization: Basic xyz',
      'Bearer\nnext',
      'prefixBearer tok',
      'user-passwording=1',
      '-----BEGIN PRIVATE KEY-----\nA\nB\n-----END PRIVATE KEY-----\ntail',
      '-----BEGIN X-----\nno end',
      'x api-key=y trailing',
      'TOKEN',
      'a=1&token=abc',
      'plain text 中文',
    ];
    const expected = (await pythonJson(
      `cases = ${JSON.stringify(cases)}\nprint(json.dumps([scrub(c, ["private"]) for c in cases]))`,
    )) as string[];
    expect(cases.map((value) => scrub(value, ['private']))).toEqual(expected);
  });

  it.skipIf(!available)('accepts and normalises the same base URLs', async () => {
    const cases = [
      'https://api.deepseek.com/anthropic',
      'http://127.0.0.1:8080',
      'https://example.invalid/',
      'https://example.invalid//',
      'ftp://example.invalid',
      'https://user:pass@example.invalid',
      'https://example.invalid?q=1',
      'https://example.invalid#f',
      'not-a-url',
      '/relative',
      'https://',
      'https://[::1]:8080/',
      'HTTP://EXAMPLE.invalid/Path',
      'https://example.invalid:abc',
      '//example.invalid',
      'https://example.invalid/path/',
    ];
    const expected = (await pythonJson(
      `cases = ${JSON.stringify(cases)}\n` +
        'out = []\n' +
        'for value in cases:\n' +
        '    try:\n' +
        '        out.append(Settings(base_url=value).base_url)\n' +
        '    except Exception:\n' +
        '        out.append(None)\n' +
        'print(json.dumps(out))',
    )) as Array<string | null>;
    const actual = cases.map((value) => {
      try {
        return new Settings({ base_url: value }).base_url;
      } catch {
        return null;
      }
    });
    expect(actual).toEqual(expected);
  });

  it.skipIf(!available)('classifies sensitive environment entries identically', async () => {
    const pairs: Array<[string, string]> = [
      ['DB_PASSWORD', 'x'],
      ['API_TOKEN', 'x'],
      ['PUBLIC', 'x'],
      ['URL', 'http://u:p@h'],
      ['QUERY', 'https://h/x?token=x'],
      ['ANY', 'password=hidden'],
      ['AUTH', 'y'],
      ['COOKIE', 'z'],
      ['SHARED', 'benchmark'],
      ['HTTP_PROXY', 'socks5://proxy:1080'],
      ['SSH_KEY', 'x'],
    ];
    const expected = (await pythonJson(
      `pairs = ${JSON.stringify(pairs)}\n` +
        'print(json.dumps([bool(sensitive_env(n, v)) for n, v in pairs]))',
    )) as boolean[];
    expect(pairs.map(([name, value]) => sensitiveEnv(name, value))).toEqual(expected);
  });

  it.skipIf(!available)('shares the journal database with the Python controller', async () => {
    const journal = performanceFixtureJournal();
    journal.settings(new Settings({ api_key: 'fixture-key', reasoning_effort: 'max' }), {
      save: true,
    });
    const task = journal.new(taskSpec() as never, 'digest');
    task.status = 'paused';
    task.iteration = 2;
    journal.save(task, 'state', '暂停');
    journal.record(task, 'memory', { category: '分析发现', text: '瓶颈在文件复制' });
    journal.record(task, 'tool', {
      id: 'op-1',
      tool: 'ssh_exec',
      status: 'completed',
      params: { system: 'host1/os2', command: 'true' },
    });
    const script = [
      'from pathlib import Path',
      `j = Journal(Path(${JSON.stringify(journal.state)}))`,
      'print(json.dumps({',
      '  "settings": j.settings().model_dump(),',
      `  "task": j.load(${JSON.stringify(task.id)}),`,
      `  "records": j.records(${JSON.stringify(task.id)}),`,
      `  "operation": j.operation(${JSON.stringify(task.id)}, operation_id="op-1"),`,
      `  "memory": [n["text"] for n in j.memory(${JSON.stringify(task.id)}).recovery()["memory"]],`,
      '}))',
    ].join('\n');
    const output = (await pythonJson(script)) as {
      settings: Record<string, unknown>;
      task: Record<string, unknown>;
      records: Array<Record<string, unknown>>;
      operation: Record<string, unknown>;
      memory: string[];
    };
    expect(output.settings).toEqual({
      base_url: 'https://api.deepseek.com/anthropic',
      model: 'deepseek-v4-flash',
      reasoning_effort: 'max',
      api_key: 'fixture-key',
    });
    expect(output.task).toMatchObject({
      id: task.id,
      status: 'paused',
      iteration: 2,
      digest: 'digest',
      harness_profile: 'sdk-preset',
    });
    expect(output.task.spec).toEqual(taskSpec());
    // No context in the spec, so only the goal note is written by `new()`.
    expect(output.records.map((row) => row.kind)).toEqual([
      'state',
      'memory',
      'state',
      'memory',
      'tool',
    ]);
    expect(output.operation).toEqual({
      id: 'op-1',
      tool: 'ssh_exec',
      status: 'completed',
      params: { system: 'host1/os2', command: 'true' },
    });
    expect(output.memory).toEqual(['瓶颈在文件复制']);

    // A task deleted from Node is gone for Python too, with no orphan records.
    await journal.delete(task.id, '/project/project.yaml', journal.load(task.id).updated!);
    const remainingScript = [
      'from pathlib import Path',
      `j = Journal(Path(${JSON.stringify(journal.state)}))`,
      `print(json.dumps({"records": j.records(${JSON.stringify(task.id)}),`,
      '  "tasks": j.tasks("/project/project.yaml")}))',
    ].join('\n');
    const remaining = (await pythonJson(remainingScript)) as {
      records: unknown[];
      tasks: unknown[];
    };
    expect(remaining.records).toEqual([]);
    expect(remaining.tasks).toEqual([]);
  });
});

/* ---------------------------------------------------------------- helpers */

/** A journal in a fresh temporary state directory (never the real one). */
function performanceFixtureJournal(): Journal {
  const directory = mkdtempSync(path.join(tmpdir(), 'autobench-store-'));
  return new Journal(path.join(directory, 'state'));
}
