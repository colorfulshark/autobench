/**
 * SQLite state store compatible with the Python controller's `state.sqlite3`.
 *
 * The schema, WAL mode, foreign keys, 0600 database permissions and transaction
 * boundaries are preserved byte-for-byte so an existing state directory keeps
 * working and both controllers can share one run history. Row shapes stay
 * snake_case because Web clients, reports and frozen configurations read them.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmdirSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { AutoBenchError } from '../../shared/errors.js';
import { configFromFrozen, forRun, type Config } from '../config/index.js';
import { privateDir, type FileLock, acquireFileLock } from './locks.js';

export const TERMINAL = new Set(['succeeded', 'failed', 'interrupted', 'cancelled']);
export const HISTORY_TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
export const RUN_ID_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}-[0-9]{2}(?:-(?:0[2-9]|[1-9][0-9]+))?$/;

const RUN_SUMMARIES = `
    SELECT runs.id, status, cancel_requested, created, updated,
           CASE WHEN names.run_id IS NULL
                THEN json_extract(config, '$.policy.plan_name')
                ELSE names.plan_name END AS plan_name
    FROM runs LEFT JOIN run_plan_names AS names ON names.run_id = runs.id
`;

export interface RunRow {
  id: string;
  config: string;
  status: string;
  cancel_requested: number;
  created: number | null;
  updated: number | null;
}

export interface RunSummaryRow {
  id: string;
  status: string;
  cancel_requested: number;
  created: number | null;
  updated: number | null;
  plan_name: string | null;
}

export interface JobRow {
  id: string;
  run_id: string;
  machine: string;
  system: string;
  benchmark: string;
  repetition: number;
  ordinal: number;
  status: string;
  details: string;
  updated: number | null;
}

export interface Job {
  id: string;
  run_id: string;
  machine: string;
  system: string;
  benchmark: string;
  repetition: number;
  ordinal: number;
  status: string;
  details: JobDetails;
  updated: number | null;
}

export type JobDetails = Record<string, unknown> & {
  build_id?: string;
  reason?: string | null;
  archived?: boolean;
  remote_dir?: string;
  manifest?: Record<string, unknown>;
  remote_boot_id?: string;
  ready_at?: number;
  output?: string;
};

export interface EventRow {
  sequence: number;
  run_id: string;
  job_id: string | null;
  time: number;
  message: string;
  source_key?: string | null;
}

function sqliteError(error: unknown): never {
  throw error;
}

/** Format a run id the way `time.strftime("%Y-%m-%d_%H-%M-%S")` does (local time). */
export function formatRunId(when: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}` +
    `_${pad(when.getHours())}-${pad(when.getMinutes())}-${pad(when.getSeconds())}`
  );
}

export class Store {
  readonly directory: string;
  readonly db: DatabaseSync;

  constructor(stateDir: string) {
    this.directory = privateDir(path.resolve(stateDir));
    const databasePath = path.join(this.directory, 'state.sqlite3');
    this.db = new DatabaseSync(databasePath);
    chmodSync(databasePath, 0o600);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, config TEXT NOT NULL, status TEXT NOT NULL,
        cancel_requested INTEGER NOT NULL DEFAULT 0, created REAL, updated REAL
      );
      CREATE TABLE IF NOT EXISTS run_plan_names (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        plan_name TEXT
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
        machine TEXT NOT NULL, system TEXT NOT NULL, benchmark TEXT NOT NULL,
        repetition INTEGER NOT NULL, ordinal INTEGER NOT NULL,
        status TEXT NOT NULL, details TEXT NOT NULL, updated REAL
      );
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
        job_id TEXT, time REAL NOT NULL, message TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_merges (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        sources TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS merged_event_sources (
        sequence INTEGER PRIMARY KEY REFERENCES events(sequence) ON DELETE CASCADE,
        source_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_file_changes (
        run_id TEXT PRIMARY KEY, action TEXT NOT NULL,
        root TEXT NOT NULL, stage TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS retired_run_ids (id TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS jobs_run_id ON jobs(run_id);
      CREATE INDEX IF NOT EXISTS events_run_sequence ON events(run_id, sequence);
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Run work inside `BEGIN IMMEDIATE` so run-name allocation is serialized. */
  private immediate<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction may already be rolled back by SQLite.
      }
      throw error;
    }
  }

  create(config: Config): string {
    const selected = forRun(config);
    const now = Date.now() / 1000;
    const frozen = JSON.stringify(selected);
    const output = path.resolve(selected.policy.output_dir);
    let root: string | null = null;
    let runId = '';
    try {
      runId = this.immediate(() => {
        const deleted = this.db
          .prepare("SELECT root FROM run_file_changes WHERE action='delete'")
          .all() as Array<{ root: string }>;
        for (const change of deleted) {
          if (isInside(output, change.root)) {
            throw new AutoBenchError('结果输出目录位于待清理的运行目录中');
          }
        }
        privateDir(output);
        for (const candidateId of this.availableRunIds(now)) {
          const candidate = path.join(output, candidateId);
          try {
            // mode 0700 atomic reservation shared with other controllers.
            mkdirSync(candidate, { mode: 0o700 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
            throw error;
          }
          root = candidate;
          this.insertRun(selected, candidateId, frozen, now);
          return candidateId;
        }
        throw new AutoBenchError('无法分配运行 ID');
      });
    } catch (error) {
      if (root !== null) {
        try {
          rmdirSync(root);
        } catch {
          // The directory may not exist when allocation failed before mkdir.
        }
      }
      sqliteError(error);
    }
    return runId;
  }

  *availableRunIds(now: number): Generator<string> {
    const name = formatRunId(new Date(now * 1000));
    let sequence = 1;
    for (;;) {
      const runId = sequence === 1 ? name : `${name}-${String(sequence).padStart(2, '0')}`;
      const row = this.db
        .prepare(
          'SELECT id FROM runs WHERE id=? ' +
            'UNION ALL SELECT run_id FROM run_file_changes WHERE run_id=? ' +
            'UNION ALL SELECT id FROM retired_run_ids WHERE id=?',
        )
        .get(runId, runId, runId);
      if (row === undefined) yield runId;
      sequence += 1;
    }
  }

  private insertRun(config: Config, runId: string, frozen: string, now: number): void {
    this.db
      .prepare("INSERT INTO runs VALUES (?, ?, 'pending', 0, ?, ?)")
      .run(runId, frozen, now, now);
    let ordinal = 0;
    for (const machine of config.machines) {
      for (const system of machine.systems) {
        for (const benchmark of config.benchmarks) {
          let buildId: string | null = null;
          for (let repetition = 1; repetition <= benchmark.repetitions; repetition += 1) {
            const jobId = randomUUID().replace(/-/g, '');
            buildId ??= jobId;
            this.db
              .prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(
                jobId,
                runId,
                machine.id,
                system.id,
                benchmark.id,
                repetition,
                ordinal,
                'pending',
                JSON.stringify({ build_id: buildId }),
                now,
              );
            ordinal += 1;
          }
        }
      }
    }
  }

  run(runId: string): RunRow {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined;
    if (row === undefined) throw new AutoBenchError(`unknown run: ${runId}`);
    return row;
  }

  config(runId: string): Config {
    const row = this.run(runId);
    if (row.status === 'merged') throw new AutoBenchError('合并记录是只读快照');
    const frozen = JSON.parse(row.config) as {
      benchmarks?: Array<Record<string, unknown>>;
    };
    // New documents default to warmup; existing runs keep their frozen behavior.
    for (const benchmark of frozen.benchmarks ?? []) {
      if (!('warmup' in benchmark)) benchmark.warmup = false;
    }
    return configFromFrozen(frozen);
  }

  runs(): RunSummaryRow[] {
    return this.db
      .prepare(`${RUN_SUMMARIES} ORDER BY created DESC, runs.id`)
      .all() as unknown as RunSummaryRow[];
  }

  runPlanName(runId: string): string | null {
    const row = this.db.prepare(`${RUN_SUMMARIES} WHERE runs.id = ?`).get(runId) as
      RunSummaryRow | undefined;
    return row ? row.plan_name : null;
  }

  renameRun(runId: string, planName: string | null): void {
    this.immediate(() => {
      const result = this.db
        .prepare(
          `INSERT INTO run_plan_names (run_id, plan_name)
           SELECT id, ? FROM runs WHERE id = ?
           ON CONFLICT(run_id) DO UPDATE SET plan_name = excluded.plan_name`,
        )
        .run(planName, runId);
      if (Number(result.changes) === 0)
        throw Object.assign(new Error(`运行记录不存在：${runId}`), { code: 'ENOENT' });
    });
  }

  mergeSources(runId: string): Array<Record<string, unknown>> {
    const row = this.db.prepare('SELECT sources FROM run_merges WHERE run_id=?').get(runId) as
      { sources: string } | undefined;
    return row ? (JSON.parse(row.sources) as Array<Record<string, unknown>>) : [];
  }

  resultDirectory(runId: string): string {
    const run = this.run(runId);
    if (run.status === 'merged') return path.join(this.directory, 'merged-results', runId);
    return path.join(path.resolve(this.config(runId).policy.output_dir), runId);
  }

  requireExecutable(runId: string): void {
    if (this.run(runId).status === 'merged') throw new AutoBenchError('合并记录是只读快照');
    const pending = this.db.prepare('SELECT 1 FROM run_file_changes WHERE run_id=?').get(runId);
    if (pending !== undefined) throw new AutoBenchError('此运行的本地文件正在处理，请稍后重试');
  }

  jobs(runId: string, machine?: string): Job[] {
    let sql = 'SELECT * FROM jobs WHERE run_id = ?';
    const args: string[] = [runId];
    if (machine !== undefined) {
      sql += ' AND machine = ?';
      args.push(machine);
    }
    const rows = this.db.prepare(`${sql} ORDER BY ordinal`).all(...args) as unknown as JobRow[];
    return rows.map((row) => this.jobFromRow(row));
  }

  job(jobId: string): Job {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as JobRow | undefined;
    if (row === undefined) throw new AutoBenchError(`unknown job: ${jobId}`);
    return this.jobFromRow(row);
  }

  initialized(runId: string, machine: string, system: string, bootId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM jobs
         WHERE run_id=? AND machine=? AND system=? AND status='succeeded'
         AND json_extract(details, '$.initialize') = 1
         AND json_extract(details, '$.remote_boot_id') = ? LIMIT 1`,
      )
      .get(runId, machine, system, bootId);
    return row !== undefined;
  }

  private jobFromRow(row: JobRow): Job {
    return { ...row, details: JSON.parse(row.details) as JobDetails };
  }

  update(jobId: string, status?: string | null, details: JobDetails = {}): void {
    const job = this.job(jobId);
    Object.assign(job.details, details);
    this.immediate(() => {
      this.db
        .prepare('UPDATE jobs SET status=?, details=?, updated=? WHERE id=?')
        .run(status ?? job.status, JSON.stringify(job.details), Date.now() / 1000, jobId);
    });
  }

  event(runId: string, jobId: string | null, message: string): void {
    this.immediate(() => {
      this.db
        .prepare('INSERT INTO events(run_id,job_id,time,message) VALUES(?,?,?,?)')
        .run(runId, jobId, Date.now() / 1000, message);
    });
  }

  events(
    runId: string,
    after = 0,
    limit?: number,
    options: { withSource?: boolean } = {},
  ): EventRow[] {
    let sql = 'SELECT events.*';
    if (options.withSource) sql += ', merged_event_sources.source_key';
    sql += ' FROM events';
    if (options.withSource) sql += ' LEFT JOIN merged_event_sources USING(sequence)';
    sql += ' WHERE run_id=? AND sequence>? ORDER BY sequence';
    const args: SQLInputValue[] = [runId, after];
    if (limit !== undefined) {
      sql += ' LIMIT ?';
      args.push(limit);
    }
    return this.db.prepare(sql).all(...args) as unknown as EventRow[];
  }

  requestCancel(runId: string): void {
    this.immediate(() => {
      this.requireExecutable(runId);
      this.db.prepare('UPDATE runs SET cancel_requested=1 WHERE id=?').run(runId);
    });
  }

  setRunStatus(runId: string, status: string): void {
    this.immediate(() => {
      this.db
        .prepare('UPDATE runs SET status=?, updated=? WHERE id=?')
        .run(status, Date.now() / 1000, runId);
    });
  }

  summarize(runId: string): string {
    const jobs = this.jobs(runId);
    let status: string;
    if (jobs.every((job) => job.status === 'succeeded')) status = 'succeeded';
    else if (jobs.every((job) => TERMINAL.has(job.status) || job.status === 'blocked')) {
      status = this.run(runId).cancel_requested ? 'cancelled' : 'failed';
    } else status = 'paused';
    this.immediate(() => {
      this.db
        .prepare('UPDATE runs SET status=?, updated=? WHERE id=?')
        .run(status, Date.now() / 1000, runId);
    });
    return status;
  }

  machineLock(machineName: string): Promise<FileLock> {
    const key = createHash('sha256').update(machineName).digest('hex');
    return acquireFileLock(path.join(this.directory, 'locks', `machine-${key}.lock`));
  }

  runLock(runId: string): Promise<FileLock> {
    return acquireFileLock(path.join(this.directory, 'locks', `run-${runId}.lock`));
  }

  /** Write the redacted configuration and event log next to the results. */
  snapshot(runId: string, root: string): void {
    privateDir(root);
    const config = JSON.parse(this.run(runId).config) as {
      machines?: Array<{
        systems?: Array<{ ssh?: Record<string, unknown>; init_command?: string }>;
        ssh?: Record<string, unknown>;
      }>;
    };
    for (const machine of config.machines ?? []) {
      for (const system of machine.systems ?? []) {
        delete system.init_command;
      }
      const connections = [
        machine.ssh ?? {},
        ...(machine.systems ?? []).map((system) => system.ssh ?? {}),
      ];
      for (const ssh of connections) {
        for (const settings of [ssh, (ssh.proxy as Record<string, unknown> | null) ?? {}]) {
          if (settings.password !== undefined && settings.password !== null) {
            settings.password = '********';
          }
        }
      }
    }
    const contents: Array<[string, unknown]> = [
      ['config.json', config],
      ['events.json', this.events(runId)],
    ];
    for (const [name, value] of contents) {
      const temporary = path.join(root, `${name}.tmp`);
      const data = JSON.stringify(value, null, 2);
      const fd = openSync(temporary, 'w', 0o600);
      try {
        chmodSync(temporary, 0o600);
        writeSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path.join(root, name));
    }
  }
}

/** True when `child` is `parent` or lives below it (both absolute paths). */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function databaseExists(directory: string): boolean {
  return existsSync(path.join(directory, 'state.sqlite3'));
}
