/**
 * Project-local task snapshots and append-only work records.
 *
 * Keep the schema, indexes and permissions of existing task databases
 * (`<state_dir>/performance/tasks.sqlite3`) compatible. Every write
 * runs inside an explicit `BEGIN IMMEDIATE` transaction and the task id is the
 * optimistic-concurrency token (`updated` is a compare-and-set precondition).
 */

import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { AutoBenchError, ConfigFileConflict, ConfigurationFieldError } from '../shared/errors.js';
import { acquireFileLock, privateDir, type FileLock } from '../core/storage/locks.js';
import type { ConfigurationSummary } from './configuration.js';
import { Memory, type MemoryRecord } from './memory.js';

/** Controller work in progress, excluding idle conversations. */
export const ACTIVE = new Set(['running', 'pausing', 'stopping']);

/** No automatic work remains. A succeeded task still accepts user feedback. */
export const CLOSED = new Set(['succeeded', 'stopped', 'failed']);

/** Statuses in which the task's local data may be removed. */
export const DELETABLE = new Set([...CLOSED, 'pending', 'paused', 'blocked']);

const TASK_ID_PATTERN = /^[a-f0-9]{32}$/;
const MAX_SQLITE_INTEGER = 9223372036854775807n;

export type ReasoningEffort = 'off' | 'low' | 'high' | 'max';

export interface SettingsData {
  base_url: string;
  model: string;
  reasoning_effort: ReasoningEffort | null;
  api_key: string;
}

export const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic';
export const DEFAULT_MODEL = 'deepseek-v4-flash';

/* ------------------------------------------------------------------ errors */

/**
 * Task state changed underneath the caller or the directory is in use; the Web
 * layer answers 409 (Python raised `ConflictError(ValueError)`). Extending
 * `ConfigFileConflict` reuses the existing status mapping.
 */
export class JournalConflictError extends ConfigFileConflict {}

/** The task id is unknown or belongs to another project (HTTP 404). */
export class JournalNotFoundError extends AutoBenchError {
  readonly code = 'ENOENT';
}

/** The task directory or its lock file is unsafe to delete (HTTP 403). */
export class JournalPermissionError extends AutoBenchError {
  readonly code = 'EACCES';
}

/* ---------------------------------------------------------------- settings */

function settingsFailure(
  pathSegments: Array<string | number>,
  message: string,
  code = 'value_error',
): never {
  throw new ConfigurationFieldError(message, pathSegments, code);
}

function settingsText(
  value: unknown,
  field: string,
  options: { minLength?: number; maxLength?: number } = {},
): string {
  if (typeof value !== 'string') {
    settingsFailure([field], 'Input should be a valid string', 'string_type');
  }
  const length = [...value].length;
  if (options.minLength !== undefined && length < options.minLength) {
    settingsFailure(
      [field],
      `String should have at least ${options.minLength} characters`,
      'string_too_short',
    );
  }
  if (options.maxLength !== undefined && length > options.maxLength) {
    settingsFailure(
      [field],
      `String should have at most ${options.maxLength} characters`,
      'string_too_long',
    );
  }
  return value;
}

interface SplitUrl {
  scheme: string;
  netloc: string;
  hostname: string | null;
  username: string | null;
  query: string;
  fragment: string;
}

/** A close port of `urllib.parse.urlsplit` for the fields the validator reads. */
function splitUrl(value: string): SplitUrl {
  const match = /^(?:([^:/?#]+):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(value);
  if (match === null)
    return { scheme: '', netloc: '', hostname: null, username: null, query: '', fragment: '' };
  const scheme = (match[1] ?? '').toLowerCase();
  const netloc = match[2] ?? '';
  const query = match[4] ?? '';
  const fragment = match[5] ?? '';
  let hostinfo = netloc;
  let username: string | null = null;
  const at = netloc.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = netloc.slice(0, at);
    hostinfo = netloc.slice(at + 1);
    username = userinfo.split(':')[0] ?? '';
  }
  let hostname: string | null = hostinfo === '' ? null : hostinfo;
  if (hostname !== null && hostname.startsWith('[')) {
    const end = hostname.indexOf(']');
    if (end < 0) throw new Error('Invalid IPv6 URL');
    hostname = hostname.slice(1, end);
  } else if (hostname !== null) {
    const colon = hostname.lastIndexOf(':');
    if (colon >= 0 && /^[0-9]+$/.test(hostname.slice(colon + 1))) {
      hostname = hostname.slice(0, colon);
    }
  }
  if (hostname === '') hostname = null;
  return {
    scheme,
    netloc,
    hostname: hostname === null ? null : hostname.toLowerCase(),
    username,
    query,
    fragment,
  };
}

/** Validated model settings; mirrors the Pydantic `Settings` model. */
export class Settings {
  readonly base_url: string;
  readonly model: string;
  readonly reasoning_effort: ReasoningEffort | null;
  readonly api_key: string;

  constructor(data: Partial<SettingsData> = {}) {
    const merged: Record<string, unknown> = {
      base_url: data.base_url ?? DEFAULT_BASE_URL,
      model: data.model ?? DEFAULT_MODEL,
      reasoning_effort: data.reasoning_effort ?? null,
      api_key: data.api_key ?? '',
    };
    const extra = Object.keys(data).filter(
      (key) => !['base_url', 'model', 'reasoning_effort', 'api_key'].includes(key),
    );
    if (extra.length > 0) {
      settingsFailure([], `Extra inputs are not permitted: ${extra.join(', ')}`, 'extra_forbidden');
    }
    this.base_url = Settings.endpoint(settingsText(merged.base_url, 'base_url'));
    this.model = settingsText(merged.model, 'model', { minLength: 1, maxLength: 128 });
    const effort = merged.reasoning_effort;
    if (effort !== null && effort !== undefined) {
      if (typeof effort !== 'string' || !['off', 'low', 'high', 'max'].includes(effort)) {
        settingsFailure(
          ['reasoning_effort'],
          "Input should be 'off', 'low', 'high' or 'max'",
          'literal_error',
        );
      }
    }
    this.reasoning_effort = (effort ?? null) as ReasoningEffort | null;
    this.api_key = settingsText(merged.api_key, 'api_key', { maxLength: 4096 });
  }

  /** Parse a `Settings.model_validate_json` payload (extra keys forbidden). */
  static fromJSON(text: string): Settings {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      settingsFailure([], 'Invalid JSON', 'json_invalid');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      settingsFailure([], 'Input should be a valid dictionary or instance', 'model_type');
    }
    return new Settings(parsed as Partial<SettingsData>);
  }

  private static endpoint(value: string): string {
    let url: SplitUrl;
    try {
      url = splitUrl(value);
    } catch {
      settingsFailure(['base_url'], '请填写不含凭据或查询参数的 HTTP(S) 服务地址');
    }
    if (
      (url.scheme !== 'http' && url.scheme !== 'https') ||
      url.hostname === null ||
      url.username !== null ||
      url.query !== '' ||
      url.fragment !== ''
    ) {
      settingsFailure(['base_url'], '请填写不含凭据或查询参数的 HTTP(S) 服务地址');
    }
    return value.replace(/\/+$/, '');
  }

  toJSON(): SettingsData {
    return {
      base_url: this.base_url,
      model: this.model,
      reasoning_effort: this.reasoning_effort,
      api_key: this.api_key,
    };
  }

  /** Public form: never includes the API key. */
  public(): {
    base_url: string;
    model: string;
    reasoning_effort: ReasoningEffort | null;
    configured: boolean;
  } {
    return {
      base_url: this.base_url,
      model: this.model,
      reasoning_effort: this.reasoning_effort,
      configured: Boolean(this.api_key),
    };
  }
}

/* ------------------------------------------------------------------ scrub */

/**
 * Redact credentials from any value before it reaches a log, prompt or record.
 *
 * Deliberately not type-narrowed in the Python original: dicts and lists are
 * walked recursively and every other type passes through unchanged.
 */
export function scrub(value: string, secrets?: Iterable<string>): string;
export function scrub(value: unknown, secrets?: Iterable<string>): unknown;
export function scrub(value: unknown, secrets: Iterable<string> = []): unknown {
  if (Array.isArray(value)) return value.map((item) => scrub(item, secrets));
  if (typeof value === 'object' && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) output[key] = scrub(item, secrets);
    return output;
  }
  if (typeof value !== 'string') return value;
  let text = value;
  const ordered = [...new Set(secrets)].filter((secret) => Boolean(secret));
  // Longest first so a secret containing another one is removed whole.
  ordered.sort((left, right) => right.length - left.length);
  for (const secret of ordered) text = text.split(secret).join('[已隐藏]');
  text = text.replace(
    /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g,
    '[已隐藏]',
  );
  return text.replace(
    /(\b(?:[\p{L}\p{N}_-]*(?:password|token|secret|api[_-]?key)|authorization)\b["']?\s*[:=]\s*|bearer\s+)[^\n]+/gimu,
    '$1[已隐藏]',
  );
}

/**
 * Keep credential-bearing overrides out of method descriptions and agent logs.
 * A value is sensitive when its *name* looks like a credential, when the value
 * itself embeds credentials, or when `scrub` would rewrite it.
 */
export function sensitiveEnv(name: string, value: string): boolean {
  return (
    /key|pass|secret|token|auth|credential|cookie|private|pwd/i.test(name) ||
    /:\/\/[^/\s]+@|[?&](?:token|password|signature|key)=/i.test(value) ||
    scrub(value) !== value
  );
}

/* ------------------------------------------------------------------ journal */

export interface TaskSpecLike {
  path: string;
  revision: string;
  systems: string[];
  target: string;
  benchmark: string;
  initial?: string | null;
  software?: string[];
  software_revision?: string | null;
  goal: string;
  context?: string;
  name?: string;
}

export interface TaskRecord {
  id: string;
  spec: Record<string, unknown>;
  digest: string;
  created: number;
  updated?: number;
  status: string;
  phase: string;
  iteration: number;
  baseline: Record<string, unknown>;
  handled: number;
  operation: Record<string, unknown> | null;
  pending_assessment: string | null;
  assessment: Record<string, unknown> | null;
  configuration?: ConfigurationSummary;
  final_report?: string;
  /** Last guidance covered by the current assessment, report or completed reply. */
  review_after?: number;
  report_revision?: number;
  proposal: Record<string, unknown> | null;
  changes: Array<Record<string, unknown>>;
  harness_profile?: string;
  deployed: string[];
  error: string;
  elapsed: number;
  started: number | null;
  [key: string]: unknown;
}

export interface RecordRow {
  seq: number;
  task: string;
  at: number;
  kind: string;
  body: unknown;
  iteration: number;
}

export interface RecordQuery {
  kind?: string | null;
  after?: number;
  limit?: number;
  latest?: boolean;
  before?: number | null;
  prompt_summary?: boolean;
}

export interface OperationQuery {
  request_id?: string | null;
  operation_id?: string | null;
}

export interface JournalOptions {
  /** Create the database and its tables when missing (default true). */
  create?: boolean;
}

/**
 * Wall-clock seconds with sub-millisecond resolution.
 *
 * `task.updated` is the optimistic-concurrency token, so two saves inside one
 * millisecond must not share a value; `Date.now()` alone can repeat.
 */
function nowSeconds(): number {
  return performance.timeOrigin / 1000 + performance.now() / 1000;
}

/** Task-spec field order used when snapshotting, matching `model_dump()`. */
function taskSpecDump(spec: TaskSpecLike): Record<string, unknown> {
  return {
    path: spec.path,
    revision: spec.revision,
    systems: [...spec.systems],
    target: spec.target,
    benchmark: spec.benchmark,
    initial: spec.initial ?? null,
    software: [...(spec.software ?? [])],
    software_revision: spec.software_revision ?? null,
    goal: spec.goal,
    context: spec.context ?? '',
    name: spec.name ?? '',
  };
}

/** `json.dumps(value, allow_nan=False)`: non-finite numbers are an error. */
function jsonDumpsStrict(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'number' && !Number.isFinite(item)) {
      throw new Error('Out of range float values are not JSON compliant');
    }
    return item;
  });
}

function lstatOrNull(target: string): import('node:fs').Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

function statOrNull(target: string): import('node:fs').Stats | null {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

export class Journal {
  readonly state: string;
  readonly root: string;
  readonly path: string;

  constructor(state: string, options: JournalOptions = {}) {
    const create = options.create ?? true;
    this.state = path.resolve(state);
    this.root = path.join(this.state, 'performance');
    this.path = path.join(this.root, 'tasks.sqlite3');
    // `Path.is_file()` follows symlinks, and the symlink check below runs after
    // it in the Python constructor; keep that order.
    if (!create && !statOrNull(this.path)?.isFile()) {
      throw new JournalNotFoundError('未找到性能工程数据库');
    }
    const rootInfo = lstatOrNull(this.root);
    const pathInfo = lstatOrNull(this.path);
    if (rootInfo?.isSymbolicLink() || pathInfo?.isSymbolicLink()) {
      throw new AutoBenchError('性能工程目录不能使用符号链接');
    }
    if (create) {
      privateDir(this.root);
      const db = this.open();
      try {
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
      } finally {
        db.close();
      }
      chmodSync(this.path, 0o600);
    }
  }

  private open(): DatabaseSync {
    return new DatabaseSync(this.path);
  }

  /**
   * Open a short-lived connection, mirroring `with self.connect() as db`.
   * Write operations pass `begin: true` so they run in one `BEGIN IMMEDIATE`
   * transaction and are either fully committed or fully rolled back.
   */
  withConnection<T>(operation: (db: DatabaseSync) => T, options: { begin?: boolean } = {}): T {
    const db = this.open();
    try {
      if (options.begin) db.exec('BEGIN IMMEDIATE');
      const result = operation(db);
      if (options.begin) db.exec('COMMIT');
      return result;
    } catch (error) {
      if (options.begin) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // SQLite may already have rolled the transaction back.
        }
      }
      throw error;
    } finally {
      db.close();
    }
  }

  settings(): Settings;
  settings(update: Settings, options: { save?: boolean }): Settings;
  settings(update?: Settings, options: { save?: boolean } = {}): Settings {
    const save = options.save ?? false;
    return this.withConnection(
      (db) => {
        const row = db.prepare('SELECT data FROM settings WHERE id=1').get() as
          { data: string } | undefined;
        const current = row ? Settings.fromJSON(row.data) : new Settings();
        if (update === undefined) return current;
        let value = update;
        if (!value.api_key) {
          if (value.base_url !== current.base_url || !current.api_key) {
            throw new AutoBenchError('首次配置或更换服务地址时，请填写 API Key');
          }
          value = new Settings({ ...value.toJSON(), api_key: current.api_key });
        }
        if (save) {
          db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(
            JSON.stringify(value.toJSON()),
          );
        }
        return value;
      },
      { begin: save },
    );
  }

  new(spec: TaskSpecLike, digest: string, configuration?: ConfigurationSummary): TaskRecord {
    const task: TaskRecord = {
      id: randomUUID().replace(/-/g, ''),
      spec: taskSpecDump(spec),
      digest,
      ...(configuration ? { configuration } : {}),
      created: nowSeconds(),
      status: 'pending',
      phase: 'collection',
      iteration: 0,
      baseline: {},
      handled: 0,
      operation: null,
      pending_assessment: null,
      assessment: null,
      proposal: null,
      changes: [],
      harness_profile: 'sdk-preset',
      deployed: [],
      error: '',
      elapsed: 0,
      started: null,
    };
    this.save(task, 'state', '等待确认目标及授权');
    this.record(task, 'memory', { category: '目标与约束', text: spec.goal });
    if (spec.context) this.record(task, 'memory', { category: '补充资料', text: spec.context });
    return task;
  }

  load(key: string): TaskRecord {
    if (!TASK_ID_PATTERN.test(key)) throw new JournalNotFoundError('无效的优化任务 ID');
    const row = this.withConnection((db) =>
      db.prepare('SELECT data FROM tasks WHERE id=?').get(key),
    ) as { data: string } | undefined;
    if (row === undefined) throw new JournalNotFoundError('未找到优化任务');
    const task = JSON.parse(row.data) as TaskRecord;
    // Treat an existing unversioned report as the first edition, even if the
    // next user request returns to analysis and clears the current report.
    if (task.final_report) task.report_revision ??= 1;
    // Previous versions stored parsed conditions and automatically scored each run.
    if ('conditions' in task.spec) {
      delete task.spec.conditions;
      delete task.latest;
      const operation = task.operation as Record<string, unknown> | null;
      const current = task.current as Record<string, unknown> | undefined;
      if (
        task.phase === 'validation' &&
        !CLOSED.has(task.status) &&
        operation &&
        operation.tool === 'start_benchmark' &&
        operation.status === 'completed' &&
        (operation.result as Record<string, unknown> | undefined)?.passed &&
        current &&
        operation.run_id === current.run_id
      ) {
        task.pending_assessment = operation.run_id as string;
      }
    }
    return task;
  }

  tasks(project: string): TaskRecord[] {
    const rows = this.withConnection((db) =>
      db.prepare('SELECT data FROM tasks WHERE project=? ORDER BY updated DESC').all(project),
    ) as Array<{ data: string }>;
    return rows.map((row) => JSON.parse(row.data) as TaskRecord);
  }

  /**
   * Remove one task and its records, then its local directory.
   *
   * The transaction commits before the (potentially multi-GiB) directory is
   * deleted so a failed filesystem cleanup leaves a resumable, consistent row
   * set. The task ID is the only path component used; nothing from the task
   * body is ever joined to the data root.
   */
  async delete(
    key: string,
    project: string,
    updated: number,
  ): Promise<{ id: string; cleanup_pending: boolean }> {
    const task = this.load(key);
    const spec = task.spec as { path?: unknown };
    if (spec.path !== project) throw new JournalNotFoundError('当前项目中未找到该优化任务');
    if (!DELETABLE.has(task.status)) {
      throw new JournalConflictError('任务仍在执行，请暂停或停止后再删除');
    }
    if (task.updated !== updated) {
      throw new JournalConflictError('任务已更新，请刷新后重新确认删除');
    }
    const root = path.join(this.root, key);
    const lockPath = path.join(root, 'controller.lock');
    const rootInfo = lstatOrNull(root);
    const lockInfo = lstatOrNull(lockPath);
    if (
      rootInfo?.isSymbolicLink() ||
      lockInfo?.isSymbolicLink() ||
      (rootInfo !== null && !rootInfo.isDirectory())
    ) {
      throw new JournalPermissionError('任务目录或锁文件异常，已阻止删除');
    }
    let lock: FileLock | null = null;
    if (rootInfo !== null) {
      try {
        lock = await acquireFileLock(lockPath);
      } catch (error) {
        if (error instanceof AutoBenchError) {
          throw new JournalConflictError('任务仍被控制器占用，请稍后刷新重试');
        }
        throw error;
      }
    }
    try {
      this.withConnection(
        (db) => {
          const deleted = db
            .prepare('DELETE FROM tasks WHERE id=? AND project=? AND updated=?')
            .run(key, project, updated);
          if (Number(deleted.changes) === 0) {
            throw new JournalConflictError('任务已更新，请刷新后重新确认删除');
          }
          db.prepare('DELETE FROM records WHERE task=?').run(key);
        },
        { begin: true },
      );
      // Commit before touching files so a failed transaction leaves a resumable
      // task intact. A source snapshot can be many GiB.
      if (rootInfo !== null) {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          return { id: key, cleanup_pending: true };
        }
      }
    } finally {
      if (lock) await lock.release();
    }
    return { id: key, cleanup_pending: false };
  }

  /** Persist a task snapshot; `updated` is the compare-and-set precondition. */
  save(task: TaskRecord, kind: string | null = null, body: unknown = null): void {
    const previous = task.updated;
    task.updated = nowSeconds();
    const data = jsonDumpsStrict(task);
    this.withConnection(
      (db) => {
        if (previous === undefined || previous === null) {
          const project = (task.spec as { path?: unknown }).path;
          if (typeof project !== 'string') {
            throw new AutoBenchError('任务快照缺少项目路径');
          }
          db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run(
            task.id,
            project,
            task.updated as number,
            data,
          );
        } else {
          const updated = db
            .prepare('UPDATE tasks SET data=?,updated=? WHERE id=? AND updated=?')
            .run(data, task.updated as number, task.id, previous);
          if (Number(updated.changes) === 0) {
            task.updated = previous;
            throw new JournalConflictError('任务已更新，请刷新');
          }
        }
        if (kind) this.record(task, kind, body, db);
      },
      { begin: true },
    );
  }

  record(task: TaskRecord, kind: string, body: unknown, db?: DatabaseSync): number {
    if (db === undefined)
      return this.withConnection((inner) => this.record(task, kind, body, inner), { begin: true });
    const result = db
      .prepare(
        'INSERT INTO records(task,at,kind,body,iteration) ' +
          'SELECT id,?,?,?,? FROM tasks WHERE id=?',
      )
      .run(nowSeconds(), kind, jsonDumpsStrict(body), task.iteration, task.id);
    if (Number(result.changes) === 0) throw new JournalNotFoundError('未找到优化任务');
    return Number(result.lastInsertRowid);
  }

  /** Find the last snapshot, including the intent saved before submission. */
  operation(key: string, query: OperationQuery): Record<string, unknown> | null {
    const byRequest = query.request_id !== undefined && query.request_id !== null;
    const match = byRequest
      ? "json_extract(body, '$.params.request_id')"
      : "json_extract(body, '$.id')";
    const value: SQLInputValue = byRequest
      ? (query.request_id as string)
      : (query.operation_id ?? null);
    const row = this.withConnection((db) =>
      db
        .prepare(
          "SELECT body FROM records WHERE task=? AND kind IN ('tool','result') " +
            `AND ${match}=? AND json_extract(body, '$.origin') IS NULL ` +
            'ORDER BY seq DESC LIMIT 1',
        )
        .get(key, value),
    ) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as Record<string, unknown>) : null;
  }

  /** Only read this task's notes, never tool logs, sessions or prompt bodies. */
  memory(key: string): Memory {
    return new Memory(
      this.records(key, { kind: 'memory', limit: -1 }) as unknown as MemoryRecord[],
    );
  }

  recentMemory(key: string): Array<Record<string, unknown>> {
    return this.memory(key).recovery().memory;
  }

  /**
   * Page through the append-only record log.
   *
   * `prompt_summary` drops the prompt body (`$.text`) so polling the timeline
   * never decodes whole source contexts.
   */
  records(key: string, query: RecordQuery = {}): RecordRow[] {
    const kind = query.kind ?? null;
    const after = query.after ?? 0;
    const limit = query.limit ?? 100;
    const latest = query.latest ?? false;
    const before = query.before ?? null;
    const body = query.prompt_summary
      ? "CASE WHEN kind='prompt' THEN json_remove(body, '$.text') ELSE body END AS body"
      : 'body';
    const clauses = ['task=?', 'seq>?', 'seq<?'];
    const args: SQLInputValue[] = [
      key,
      after,
      // Python: `before or 2**63 - 1`, so an unset or zero bound means "no upper
      // bound" and must be a BigInt (the value exceeds Number.MAX_SAFE_INTEGER).
      before === null || before === 0 ? MAX_SQLITE_INTEGER : before,
    ];
    if (kind !== null) {
      clauses.push('kind=?');
      args.push(kind);
    }
    args.push(limit);
    const rows = this.withConnection((db) =>
      db
        .prepare(
          `SELECT seq,task,at,kind,${body},iteration FROM records ` +
            `WHERE ${clauses.join(' AND ')} ORDER BY seq ${latest ? 'DESC' : 'ASC'} LIMIT ?`,
        )
        .all(...args),
    ) as unknown as Array<Omit<RecordRow, 'body'> & { body: string }>;
    const result = rows.map((row) => ({ ...row, body: JSON.parse(row.body) as unknown }));
    return latest ? result.reverse() : result;
  }
}
