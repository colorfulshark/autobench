/**
 * Local history mutations and self-contained snapshots of completed runs.
 *
 * Port of `src/autobench/history.py`. The database protocol is shared with the
 * Python controller, so every write stays inside the same transactions and the
 * on-disk layout is unchanged:
 *
 *   - result roots live at `<output_dir>/<run_id>`
 *   - merged snapshots live at `<state_dir>/merged-results/<run_id>`
 *   - an in-flight rename is recorded in `run_file_changes` so a crash between
 *     the directory rename and the database commit can be rolled back by
 *     {@link recover}.
 *
 * The Python implementation anchored filesystem work to directory file
 * descriptors (`os.open(..., O_NOFOLLOW)` plus `dir_fd=`). Node exposes no
 * `*at` syscalls, so each traversal re-opens every component with
 * `O_NOFOLLOW|O_DIRECTORY` and compares the opened descriptor's `dev`/`ino`
 * against an `lstat` of the path. That keeps the same guarantees: symlinked
 * components (and files that change type mid-copy) are rejected or skipped
 * instead of being followed.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { AutoBenchError, HistoryConflict, UnsafeArtifactPath } from '../../shared/errors.js';
import type { Config } from '../config/index.js';
import { connectionFor, mergedEnv } from '../config/index.js';
import type { EventRow, Job, RunRow, Store } from '../storage/store.js';
import { HISTORY_TERMINAL, TERMINAL, isInside } from '../storage/store.js';
import { acquireFileLock, type FileLock } from '../storage/locks.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  PyFloat,
  compareCodePoints,
  encodePyJson,
  pyJsonCompactOrdered,
  pyJsonIndent2,
  pyStrip,
  type PyValue,
} from './pyjson.js';

const UNSAFE_TRAVERSAL_MESSAGE = '结果目录不允许经过符号链接或非目录文件';
const UNSAFE_ENTRY_MESSAGE = '结果目录不允许使用符号链接或非目录文件';
const BUSY_MESSAGE = '此运行或历史目录正在使用，请稍后重试';

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const READ_FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/* ------------------------------------------------------------ file errors */

const ERRNO_CODE = /^E[A-Z0-9]+$/;

/** True for the Node.js equivalent of a Python `OSError` (an errno failure). */
function isIoError(error: unknown): boolean {
  if (error instanceof AutoBenchError) return false;
  const code = errnoCode(error);
  return typeof code === 'string' && ERRNO_CODE.test(code);
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function isFileNotFound(error: unknown): boolean {
  return errnoCode(error) === 'ENOENT';
}

function isFileExists(error: unknown): boolean {
  return errnoCode(error) === 'EEXIST';
}

/** Failures that {@link recoverChange} is allowed to suppress (Python `suppress(FileNotFoundError)`). */
function isMissingPath(error: unknown): boolean {
  return isFileNotFound(error);
}

/** Failures that abort a cleanup without reporting it as an error. */
function isRecoverableError(error: unknown): boolean {
  return error instanceof UnsafeArtifactPath || isIoError(error);
}

/** Failures a pending change record may tolerate while being replayed. */
function isPendingChangeError(error: unknown): boolean {
  return isRecoverableError(error) || error instanceof HistoryConflict;
}

/* ------------------------------------------------------- safe directories */

interface SafeDirectory {
  path: string;
  fd: number;
}

function closeDirectory(directory: SafeDirectory): void {
  closeSync(directory.fd);
}

function fsyncDirectory(directory: SafeDirectory): void {
  fsyncSync(directory.fd);
}

/**
 * Open a directory without traversing any symlinked component.
 *
 * Mirrors `history._open_directory`: anchors at the filesystem root and walks
 * one component at a time. Missing components surface as `ENOENT` errors (the
 * Python `FileNotFoundError` contract used by recovery); symlinks and non
 * directories surface as {@link UnsafeArtifactPath}.
 */
function openDirectory(target: string): SafeDirectory {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  const parts = absolute
    .slice(root.length)
    .split(path.sep)
    .filter((part) => part.length > 0);
  let current = root;
  let fd = openSync(current, DIRECTORY_FLAGS);
  try {
    for (const part of parts) {
      if (part === '..' || part === '.') {
        throw new UnsafeArtifactPath('无效的结果目录');
      }
      const next = path.join(current, part);
      let observed: Stats;
      try {
        observed = lstatSync(next);
      } catch (error) {
        throw classifyTraversalError(error);
      }
      let child: number;
      try {
        child = openSync(next, DIRECTORY_FLAGS);
      } catch (error) {
        throw classifyTraversalError(error);
      }
      const actual = fstatSync(child);
      if (!actual.isDirectory() || actual.dev !== observed.dev || actual.ino !== observed.ino) {
        closeSync(child);
        throw new UnsafeArtifactPath(UNSAFE_TRAVERSAL_MESSAGE);
      }
      closeSync(fd);
      fd = child;
      current = next;
    }
    return { path: current, fd };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function classifyTraversalError(error: unknown): unknown {
  const code = errnoCode(error);
  if (code === 'ENOTDIR' || code === 'ELOOP') {
    return new UnsafeArtifactPath(UNSAFE_TRAVERSAL_MESSAGE, { cause: error });
  }
  return error;
}

function childPath(parent: SafeDirectory, name: string): string {
  return path.join(parent.path, name);
}

/**
 * `history._directory_exists`: a missing name is not an error, anything that is
 * not a real directory (file, symlink, fifo) is unsafe.
 */
function directoryExists(parent: SafeDirectory, name: string): boolean {
  let info: Stats;
  try {
    info = lstatSync(childPath(parent, name));
  } catch (error) {
    if (isFileNotFound(error)) return false;
    throw error;
  }
  if (!info.isDirectory()) throw new UnsafeArtifactPath(UNSAFE_ENTRY_MESSAGE);
  return true;
}

/** `history._remove`: remove a directory tree without following symlinks. */
function removeDirectory(parent: SafeDirectory, name: string): void {
  if (!directoryExists(parent, name)) return;
  rmSync(childPath(parent, name), { recursive: true, force: false, maxRetries: 0 });
}

/** Rename inside one already-verified parent directory. */
function renameWithin(parent: SafeDirectory, from: string, to: string): void {
  renameSync(childPath(parent, from), childPath(parent, to));
}

/** `os.path.lexists` for an absolute path. */
function pathExistsNoFollow(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if (isFileNotFound(error)) return false;
    throw error;
  }
}

/* -------------------------------------------------------------- database */

type TransactionMode = 'IMMEDIATE' | 'DEFERRED';

/** Run `operation` in one SQLite transaction, rolling back on any failure. */
function transaction<T>(db: DatabaseSync, mode: TransactionMode, operation: () => T): T {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite may already have rolled the transaction back (for example a
      // RAISE(ABORT) trigger aborts the statement but leaves ROLLBACK valid);
      // either way there is nothing left to undo.
    }
    throw error;
  }
}

function hasRow(db: DatabaseSync, sql: string, ...values: string[]): boolean {
  return db.prepare(sql).get(...values) !== undefined;
}

/* ----------------------------------------------------------------- locks */

/** Python `_lock`: turn "another controller holds this lock" into a conflict. */
async function acquireLock(lock: Promise<FileLock>): Promise<FileLock> {
  try {
    return await lock;
  } catch (error) {
    if (error instanceof AutoBenchError) {
      throw new HistoryConflict(BUSY_MESSAGE, { cause: error });
    }
    throw error;
  }
}

function historyLockPath(store: Store): string {
  return path.join(store.directory, 'locks', 'history.lock');
}

/* ----------------------------------------------------------- change plans */

export interface FileChange {
  run_id: string;
  action: 'delete' | 'merge';
  root: string;
  stage: string;
}

/**
 * Record an in-flight directory rename. Exported so crash-recovery tests can
 * simulate a controller that died between planning and committing, matching
 * the pytest suite's use of `history._plan_change`.
 */
export function planChange(
  store: Store,
  runId: string,
  action: FileChange['action'],
  root: string,
): FileChange {
  const change: FileChange = {
    run_id: runId,
    action,
    root,
    stage: `.autobench-${action}-${randomUUID().replace(/-/g, '')}`,
  };
  store.db
    .prepare('INSERT INTO run_file_changes VALUES (?, ?, ?, ?)')
    .run(change.run_id, change.action, change.root, change.stage);
  return change;
}

function clearChange(store: Store, runId: string): void {
  transaction(store.db, 'DEFERRED', () => {
    store.db.prepare('DELETE FROM run_file_changes WHERE run_id=?').run(runId);
  });
}

function rowExists(db: DatabaseSync, runId: string): boolean {
  return hasRow(db, 'SELECT 1 FROM runs WHERE id=?', runId);
}

/**
 * Replay (or roll back) one planned directory rename.
 *
 * A delete that lost its database commit is reversed by renaming the staging
 * directory back. A merge that already deleted its source runs keeps the old
 * snapshot, while an unpublished merge output is removed, either by deleting
 * the staging directory or by removing the published directory whose marker
 * file proves it was never committed.
 */
function recoverChange(store: Store, change: FileChange): void {
  try {
    applyRecovery(store, change);
  } catch (error) {
    if (!isMissingPath(error)) throw error;
  }
  clearChange(store, change.run_id);
}

function applyRecovery(store: Store, change: FileChange): void {
  const root = change.root;
  const stage = change.stage;
  const exists = rowExists(store.db, change.run_id);
  const parent = openDirectory(path.dirname(root));
  try {
    if (change.action === 'delete' && exists) {
      if (directoryExists(parent, stage)) {
        if (directoryExists(parent, path.basename(root))) {
          throw new HistoryConflict('结果目录已被占用，无法恢复待删除的文件');
        }
        renameWithin(parent, stage, path.basename(root));
      }
    } else {
      removeDirectory(parent, stage);
      if (change.action === 'merge' && !exists && directoryExists(parent, path.basename(root))) {
        // A published merge output carries the run-id marker inside it; only a
        // snapshot that was never committed is safe to delete here.
        const published = openDirectory(root);
        try {
          let marker: Stats | null = null;
          try {
            marker = lstatSync(childPath(published, stage));
          } catch (error) {
            if (!isFileNotFound(error)) throw error;
          }
          if (marker !== null && marker.isFile()) removeDirectory(parent, path.basename(root));
        } finally {
          closeDirectory(published);
        }
      }
    }
    fsyncDirectory(parent);
  } finally {
    closeDirectory(parent);
  }
}

async function recoverPending(store: Store): Promise<void> {
  const rows = store.db.prepare('SELECT * FROM run_file_changes').all() as unknown as FileChange[];
  for (const row of rows) {
    // A failed or externally moved directory must not block unrelated records.
    try {
      const lock = await acquireLock(store.runLock(row.run_id));
      try {
        recoverChange(store, row);
      } finally {
        await lock.release();
      }
    } catch (error) {
      if (!isPendingChangeError(error)) throw error;
    }
  }
}

/** Replay pending history changes; safe to call on every history read. */
export async function recover(store: Store): Promise<void> {
  if (!hasRow(store.db, 'SELECT 1 FROM run_file_changes LIMIT 1')) return;
  try {
    const lock = await acquireLock(acquireFileLock(historyLockPath(store)));
    try {
      await recoverPending(store);
    } finally {
      await lock.release();
    }
  } catch (error) {
    if (!(error instanceof HistoryConflict)) throw error;
  }
}

/* ------------------------------------------------------------- eligibility */

/**
 * `history.allowed`: a run is history-eligible when it is sealed (or already a
 * merged snapshot), has no pending file change and no job whose remote output
 * was not archived yet.
 */
export function allowed(store: Store, runId: string, status: string): boolean {
  if (status !== 'merged' && !HISTORY_TERMINAL.has(status)) return false;
  if (hasRow(store.db, 'SELECT 1 FROM run_file_changes WHERE run_id=?', runId)) return false;
  const terminal = [...TERMINAL].sort(compareCodePoints);
  const placeholders = terminal.map(() => '?').join(',');
  const pending = store.db
    .prepare(
      'SELECT 1 FROM jobs WHERE run_id=? AND (' +
        `status NOT IN (${placeholders}, 'blocked') ` +
        "OR (json_extract(details, '$.remote_dir') " +
        "IS NOT NULL AND NOT COALESCE(json_extract(details, '$.archived'), 0))) LIMIT 1",
    )
    .get(runId, ...terminal);
  return pending === undefined;
}

function requireClosed(store: Store, runId: string): RunRow {
  let run: RunRow;
  try {
    run = store.run(runId);
  } catch (error) {
    if (error instanceof AutoBenchError) {
      throw Object.assign(new Error(`运行记录不存在：${runId}`), {
        code: 'ENOENT',
        cause: error,
      });
    }
    throw error;
  }
  if (!allowed(store, runId, run.status)) {
    throw new HistoryConflict(`运行尚未封存或仍有待处理的任务：${runId}`);
  }
  return run;
}

/**
 * `history._ensure_dedicated_root`: deleting or merging a run renames its whole
 * result directory, so that directory must not contain the state database or
 * overlap another run's results.
 */
function ensureDedicatedRoot(store: Store, runId: string, root: string): void {
  if (isInside(store.directory, root)) {
    throw new UnsafeArtifactPath('结果目录与状态目录重叠');
  }
  for (const row of store.runs()) {
    if (row.id === runId) continue;
    let other: string;
    try {
      other = store.resultDirectory(row.id);
    } catch (error) {
      if (error instanceof AutoBenchError) {
        if (rowExists(store.db, row.id)) throw error;
        continue;
      }
      throw error;
    }
    if (isInside(other, root) || isInside(root, other)) {
      throw new UnsafeArtifactPath('结果目录与其他运行的结果目录重叠');
    }
  }
}

/* ---------------------------------------------------------------- delete */

export interface DeleteResult {
  run_id: string;
  cleanup_pending: boolean;
}

/**
 * Delete one sealed run: rename its result directory out of the way, drop the
 * database rows in one transaction and then remove the staged files.
 *
 * If the final cleanup fails the run is still gone from the database and the
 * change record stays around, which is reported as `cleanup_pending` so the
 * caller does not claim the files were removed.
 */
export async function deleteRun(store: Store, runId: string): Promise<DeleteResult> {
  const changes = await acquireLock(acquireFileLock(historyLockPath(store)));
  try {
    await recoverPending(store);
    const runLock = await acquireLock(store.runLock(runId));
    try {
      requireClosed(store, runId);
      const root = store.resultDirectory(runId);
      const change = transaction(store.db, 'IMMEDIATE', () => {
        ensureDedicatedRoot(store, runId, root);
        return planChange(store, runId, 'delete', root);
      });
      try {
        try {
          const parent = openDirectory(path.dirname(root));
          try {
            if (directoryExists(parent, path.basename(root))) {
              renameWithin(parent, path.basename(root), change.stage);
              fsyncDirectory(parent);
            }
          } finally {
            closeDirectory(parent);
          }
        } catch (error) {
          if (!isFileNotFound(error)) throw error;
        }
        transaction(store.db, 'DEFERRED', () => {
          store.db.prepare('DELETE FROM events WHERE run_id=?').run(runId);
          store.db.prepare('DELETE FROM jobs WHERE run_id=?').run(runId);
          store.db.prepare('DELETE FROM runs WHERE id=?').run(runId);
          // Stale clients and merged provenance must never refer to a later run.
          store.db.prepare('INSERT INTO retired_run_ids VALUES (?)').run(runId);
        });
      } catch (error) {
        try {
          recoverChange(store, change);
        } catch (inner) {
          if (!isPendingChangeError(inner)) throw inner;
        }
        throw error;
      }
      try {
        recoverChange(store, change);
      } catch (error) {
        if (isRecoverableError(error)) return { run_id: runId, cleanup_pending: true };
        throw error;
      }
      return { run_id: runId, cleanup_pending: false };
    } finally {
      await runLock.release();
    }
  } finally {
    await changes.release();
  }
}

/* ------------------------------------------------------------ fingerprints */

export type GroupKey = readonly [machine: string, system: string, benchmark: string];

/** Stable map key for a `(machine, system, benchmark)` group. */
export function groupKeyId(group: GroupKey): string {
  return group.join('\u0000');
}

/**
 * `history.group_fingerprints`: a digest of everything that decides whether two
 * rounds are comparable. The identity array and its Python `json.dumps` encoding
 * must stay byte-identical to the Python controller or historic runs would no
 * longer group together.
 */
export function groupFingerprints(config: Config, sourceKey: string): Map<string, string> {
  const fingerprints = new Map<string, string>();
  for (const machine of config.machines) {
    for (const system of machine.systems) {
      const ssh = connectionFor(machine, system);
      for (const benchmark of config.benchmarks) {
        const group: GroupKey = [machine.id, system.id, benchmark.id];
        const identity: unknown[] = [
          group,
          [ssh.host, ssh.port, ssh.username, ssh.host_key_alias],
          ssh.proxy ? [ssh.proxy.host, ssh.proxy.port] : null,
          system.boot_entry,
          system.grub_entry,
          mergedEnv({}, system.env, benchmark.env),
          benchmark.source_sha256 || sourceKey,
          benchmark.source_subdir,
          benchmark.type,
          benchmark.make_args,
          benchmark.args,
          benchmark.tests,
          benchmark.warmup,
          // The default may be an int, but frozen runs reload it as a float.
          new PyFloat(config.policy.settle_seconds),
        ];
        // Keep existing fingerprints stable for runs without initialization.
        if (pyStrip(system.init_command)) {
          identity.push(system.init_command, system.env);
        }
        const encoded = Buffer.from(encodePyJson(identity as never), 'utf8');
        fingerprints.set(groupKeyId(group), createHash('sha256').update(encoded).digest('hex'));
      }
    }
  }
  return fingerprints;
}

/* -------------------------------------------------------------- sources */

export interface SourceMetadata {
  key: string;
  run_id: string;
  created: number | null;
  status: string;
  folder?: string;
}

export interface Source {
  metadata: SourceMetadata;
  root: string;
  jobs: Job[];
  events: EventRow[];
}

export type Cleaner = (value: string) => string;

function originalSource(store: Store, run: RunRow, clean: Cleaner): Source {
  const runId = run.id;
  const jobs = store.jobs(runId);
  if (jobs.length === 0) throw new HistoryConflict(`来源记录没有任务：${runId}`);
  const first = jobs[0];
  if (first === undefined) throw new HistoryConflict(`来源记录没有任务：${runId}`);
  const key = first.id;
  const config = store.config(runId);
  const fingerprints = groupFingerprints(config, key);
  for (const job of jobs) {
    const identity: GroupKey = [job.machine, job.system, job.benchmark];
    const fingerprint = fingerprints.get(groupKeyId(identity));
    if (fingerprint === undefined) {
      throw new AutoBenchError(`运行配置缺少分组：${identity.join('/')}`);
    }
    const reason = job.details.reason;
    // Key order matches the Python dict literal so the frozen JSON stays stable.
    job.details = {
      group_fingerprint: fingerprint,
      reason: reason ? clean(reason) : null,
    };
  }
  const events = store.events(runId);
  for (const event of events) event.message = clean(event.message);
  return {
    metadata: { key, run_id: runId, created: run.created, status: run.status },
    root: store.resultDirectory(runId),
    jobs,
    events,
  };
}

function snapshotSources(store: Store, run: RunRow): Source[] {
  const jobsBySource = new Map<string, Job[]>();
  const eventsBySource = new Map<string, EventRow[]>();
  const root = store.resultDirectory(run.id);
  for (const job of store.jobs(run.id)) {
    const sourceKey = job.details.source_key;
    if (typeof sourceKey !== 'string') throw new AutoBenchError(`合并记录缺少来源：${run.id}`);
    const group = jobsBySource.get(sourceKey) ?? [];
    group.push(job);
    jobsBySource.set(sourceKey, group);
  }
  for (const event of store.events(run.id, 0, undefined, { withSource: true })) {
    const sourceKey = event.source_key;
    if (typeof sourceKey !== 'string') throw new AutoBenchError(`合并记录缺少来源：${run.id}`);
    const group = eventsBySource.get(sourceKey) ?? [];
    group.push(event);
    eventsBySource.set(sourceKey, group);
  }
  return store.mergeSources(run.id).map((metadata) => {
    const sourceMetadata = metadata as unknown as SourceMetadata;
    const jobs = jobsBySource.get(sourceMetadata.key);
    if (jobs === undefined) throw new AutoBenchError(`合并记录缺少来源：${sourceMetadata.key}`);
    return {
      metadata: sourceMetadata,
      root: path.join(root, 'sources', String(sourceMetadata.folder)),
      jobs,
      events: eventsBySource.get(sourceMetadata.key) ?? [],
    };
  });
}

/* --------------------------------------------------------------- copying */

const COPY_CHUNK = 1024 * 1024;

function writeFully(fd: number, buffer: Buffer, length: number): void {
  let offset = 0;
  while (offset < length) {
    const written = writeSync(fd, buffer, offset, length - offset);
    if (written <= 0) throw new AutoBenchError('写入产物失败');
    offset += written;
  }
}

function copyFileContents(sourceFd: number, targetFd: number): void {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK);
  for (;;) {
    const read = readSync(sourceFd, buffer, 0, COPY_CHUNK, null);
    if (read === 0) return;
    writeFully(targetFd, buffer, read);
  }
}

function copyOneFile(parent: SafeDirectory, name: string, destination: string): void {
  let observed: Stats;
  try {
    observed = lstatSync(childPath(parent, name));
  } catch (error) {
    if (isFileNotFound(error)) return;
    throw error;
  }
  if (!observed.isFile()) return;
  const sourceFd = openSync(childPath(parent, name), READ_FILE_FLAGS);
  try {
    // Re-check through the descriptor: the type may have changed after lstat.
    if (!fstatSync(sourceFd).isFile()) throw new UnsafeArtifactPath('产物类型发生变化');
    const targetFd = openSync(path.join(destination, name), 'wx', 0o600);
    try {
      copyFileContents(sourceFd, targetFd);
      fsyncSync(targetFd);
    } finally {
      closeSync(targetFd);
    }
  } finally {
    closeSync(sourceFd);
  }
}

function isHiddenName(name: string): boolean {
  return name.startsWith('.') || name.includes('\\');
}

/**
 * Copy the regular files below `sourceRoot` into `target`.
 *
 * Mirrors `history._copy_artifacts`: dot files, backslash names, symlinks and
 * the top-level `config.json`/`events.json` are never copied. A missing source
 * is an error for merged snapshots (their `sources/` tree must exist) and a
 * no-op for original runs whose output directory was already moved away.
 */
function copyArtifacts(sourceRoot: string, target: string, snapshot: boolean): void {
  let source: SafeDirectory;
  try {
    source = openDirectory(sourceRoot);
  } catch (error) {
    if (isFileNotFound(error)) {
      if (snapshot) throw new HistoryConflict('合并记录的本地快照缺失');
      return;
    }
    throw error;
  }
  try {
    copyDirectoryTree(source, target, []);
  } finally {
    closeDirectory(source);
  }
}

function copyDirectoryTree(source: SafeDirectory, target: string, relative: string[]): void {
  const destination = path.join(target, ...relative);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const names = readdirSync(source.path);
  names.sort(compareCodePoints);
  for (const name of names) {
    if (isHiddenName(name)) continue;
    let observed: Stats;
    try {
      observed = lstatSync(childPath(source, name));
    } catch (error) {
      // The entry disappeared while walking; skip it like os.fwalk does.
      if (isFileNotFound(error)) continue;
      throw error;
    }
    if (observed.isDirectory()) {
      let child: SafeDirectory;
      try {
        child = openDirectory(childPath(source, name));
      } catch (error) {
        if (isFileNotFound(error)) continue;
        throw error;
      }
      try {
        copyDirectoryTree(child, target, [...relative, name]);
      } finally {
        closeDirectory(child);
      }
      continue;
    }
    if (relative.length === 0 && (name === 'config.json' || name === 'events.json')) continue;
    copyOneFile(source, name, destination);
  }
}

/* ----------------------------------------------------------- JSON output */

/** Python `history._write_json`: exclusive create, 0600, fsync, no trailing newline. */
function writeJson(file: string, value: unknown): void {
  const text = pyJsonIndent2(value);
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeFully(fd, Buffer.from(text, 'utf8'), Buffer.byteLength(text, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publicSource(metadata: SourceMetadata): Record<string, unknown> {
  return {
    run_id: metadata.run_id,
    status: metadata.status,
    created: metadata.created,
    folder: metadata.folder,
  };
}

/** `history.public_sources`: the provenance rows shown for a merged run. */
export function publicSources(store: Store, runId: string): Array<Record<string, unknown>> {
  return store
    .mergeSources(runId)
    .map((metadata) => publicSource(metadata as unknown as SourceMetadata));
}

function copySources(stage: string, sources: Source[]): void {
  const used = new Set<string>();
  for (const source of sources) {
    const runId = source.metadata.run_id;
    let folder = runId;
    if (used.has(folder)) folder = `${runId}-${source.metadata.key}`;
    used.add(folder);
    const snapshot = source.metadata.folder !== undefined;
    source.metadata.folder = folder;
    const target = path.join(stage, 'sources', folder);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    copyArtifacts(source.root, target, snapshot);
    writeJson(
      path.join(target, 'events.json'),
      source.events.map((event) => ({ time: event.time, message: event.message })),
    );
  }
  writeJson(
    path.join(stage, 'sources.json'),
    sources.map((source) => publicSource(source.metadata)),
  );
  for (const directory of collectDirectories(stage)) {
    const opened = openDirectory(directory);
    try {
      fsyncDirectory(opened);
    } finally {
      closeDirectory(opened);
    }
  }
}

/** Post-order directory list, matching `os.fwalk(stage, topdown=False)`. */
function collectDirectories(root: string): string[] {
  const directories: string[] = [];
  const visit = (current: string): void => {
    for (const name of readdirSync(current)) {
      const child = path.join(current, name);
      let info: Stats;
      try {
        info = lstatSync(child);
      } catch (error) {
        if (isFileNotFound(error)) continue;
        throw error;
      }
      if (info.isDirectory()) visit(child);
    }
    directories.push(current);
  };
  visit(root);
  return directories;
}

function metadataValue(metadata: SourceMetadata): PyValue {
  const value: { [key: string]: PyValue } = {
    key: metadata.key,
    run_id: metadata.run_id,
    created: metadata.created === null ? null : new PyFloat(metadata.created),
    status: metadata.status,
  };
  if (metadata.folder !== undefined) value.folder = metadata.folder;
  return value;
}

interface PendingEvent {
  when: number;
  sequence: number;
  sourceKey: string;
  jobId: string | null;
  message: string;
}

function compareNullableStrings(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return compareCodePoints(left, right);
}

function insertSnapshot(store: Store, runId: string, now: number, sources: Source[]): void {
  store.db.prepare("INSERT INTO runs VALUES (?, '{}', 'merged', 0, ?, ?)").run(runId, now, now);
  // The Python controller stored this column with `json.dumps`, so its floats
  // keep a trailing `.0`; reproduce the byte layout for existing databases.
  store.db
    .prepare('INSERT INTO run_merges VALUES (?, ?)')
    .run(runId, pyJsonCompactOrdered(sources.map((source) => metadataValue(source.metadata))));
  let ordinal = 0;
  const events: PendingEvent[] = [];
  for (const source of sources) {
    const ids = new Map<string, string>();
    const origin = source.metadata;
    for (const job of source.jobs) {
      const jobId = randomUUID().replace(/-/g, '');
      ids.set(job.id, jobId);
      const fields: [string, string, string, number] = [
        job.machine,
        job.system,
        job.benchmark,
        job.repetition,
      ];
      const output = [
        'sources',
        String(origin.folder),
        ...fields.slice(0, 3),
        `round-${String(fields[3]).padStart(3, '0')}`,
      ].join('/');
      const details = {
        ...job.details,
        source_key: origin.key,
        source_run_id: origin.run_id,
        result_relative: output,
      };
      store.db
        .prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(jobId, runId, ...fields, ordinal, job.status, JSON.stringify(details), job.updated);
      ordinal += 1;
    }
    for (const event of source.events) {
      events.push({
        when: event.time,
        sequence: event.sequence,
        sourceKey: origin.key,
        jobId: event.job_id === null ? null : (ids.get(event.job_id) ?? null),
        message: event.message,
      });
    }
  }
  // Python sorts the full `(time, sequence, source_key, job_id, message)` tuple.
  events.sort(
    (left, right) =>
      left.when - right.when ||
      left.sequence - right.sequence ||
      compareCodePoints(left.sourceKey, right.sourceKey) ||
      compareNullableStrings(left.jobId, right.jobId) ||
      compareCodePoints(left.message, right.message),
  );
  for (const event of events) {
    const result = store.db
      .prepare('INSERT INTO events(run_id,job_id,time,message) VALUES(?,?,?,?)')
      .run(runId, event.jobId, event.when, event.message);
    store.db
      .prepare('INSERT INTO merged_event_sources VALUES (?, ?)')
      .run(Number(result.lastInsertRowid), event.sourceKey);
  }
}

/* ---------------------------------------------------------------- merge */

function compareSources(left: Source, right: Source): number {
  const created = (left.metadata.created ?? 0) - (right.metadata.created ?? 0);
  if (created !== 0) return created;
  const runId = compareCodePoints(left.metadata.run_id, right.metadata.run_id);
  if (runId !== 0) return runId;
  return compareCodePoints(left.metadata.key, right.metadata.key);
}

/**
 * Order the selected runs the way Python's
 * `sorted(..., key=(status != "merged", created, id), reverse=True)` does:
 * already-merged snapshots first (so their frozen snapshot sources win the
 * `setdefault` deduplication), then newest first, then by descending id.
 */
function compareRunSelection(left: RunRow, right: RunRow): number {
  const leftMerged = left.status === 'merged' ? 1 : 0;
  const rightMerged = right.status === 'merged' ? 1 : 0;
  if (leftMerged !== rightMerged) return rightMerged - leftMerged;
  const created = (right.created ?? 0) - (left.created ?? 0);
  if (created !== 0) return created;
  return compareCodePoints(right.id, left.id);
}

/**
 * Merge sealed runs into one read-only snapshot.
 *
 * Every source run is deduplicated by its originating job id, so merging two
 * earlier snapshots that share provenance keeps each round exactly once. The
 * snapshot is built in a staging directory, then published by an atomic rename
 * inside the transaction that inserts the merged run, which is what
 * {@link recover} replays if the controller dies in between.
 */
export async function merge(store: Store, runIds: string[], clean: Cleaner): Promise<string> {
  const changes = await acquireLock(acquireFileLock(historyLockPath(store)));
  const runLocks: FileLock[] = [];
  try {
    await recoverPending(store);
    for (const runId of [...runIds].sort(compareCodePoints)) {
      runLocks.push(await acquireLock(store.runLock(runId)));
    }
    try {
      const rows = runIds.map((runId) => requireClosed(store, runId));
      const originals = new Map<string, Source>();
      for (const row of [...rows].sort(compareRunSelection)) {
        const snapshots =
          row.status === 'merged'
            ? snapshotSources(store, row)
            : [originalSource(store, row, clean)];
        for (const source of snapshots) {
          if (!originals.has(source.metadata.key)) originals.set(source.metadata.key, source);
        }
      }
      const sources = [...originals.values()].sort(compareSources);
      if (sources.length < 2) {
        throw new HistoryConflict('请选择至少两条不同的原始运行记录');
      }
      ensureMergedRoot(store);
      const output = path.join(store.directory, 'merged-results');
      const parent = openDirectory(output);
      try {
        const now = Date.now() / 1000;
        const allocated = transaction(store.db, 'IMMEDIATE', () => {
          let candidate = '';
          for (const runId of store.availableRunIds(now)) {
            candidate = runId;
            if (!pathExistsNoFollow(path.join(output, runId))) break;
          }
          return {
            runId: candidate,
            change: planChange(store, candidate, 'merge', path.join(output, candidate)),
          };
        });
        const stage = path.join(output, allocated.change.stage);
        try {
          mkdirSync(stage, { mode: 0o700 });
          writeJson(path.join(stage, allocated.change.stage), allocated.runId);
          copySources(stage, sources);
          transaction(store.db, 'IMMEDIATE', () => {
            if (pathExistsNoFollow(path.join(output, allocated.runId))) {
              throw new HistoryConflict('合并结果目录已被占用');
            }
            renameWithin(parent, allocated.change.stage, allocated.runId);
            fsyncDirectory(parent);
            insertSnapshot(store, allocated.runId, now, sources);
            store.db.prepare('DELETE FROM run_file_changes WHERE run_id=?').run(allocated.runId);
          });
        } catch (error) {
          try {
            recoverChange(store, allocated.change);
          } catch (inner) {
            if (!isPendingChangeError(inner)) throw inner;
          }
          throw error;
        }
        return allocated.runId;
      } finally {
        closeDirectory(parent);
      }
    } finally {
      for (const lock of [...runLocks].reverse()) await lock.release();
    }
  } finally {
    await changes.release();
  }
}

/** Create `<state_dir>/merged-results` (0700) and persist the directory entry. */
function ensureMergedRoot(store: Store): void {
  const state = openDirectory(store.directory);
  try {
    try {
      mkdirSync(path.join(state.path, 'merged-results'), { mode: 0o700 });
    } catch (error) {
      if (!isFileExists(error)) throw error;
    }
    fsyncDirectory(state);
  } finally {
    closeDirectory(state);
  }
}
