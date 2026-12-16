import { describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HistoryConflict, UnsafeArtifactPath } from '../../src/shared/errors.js';
import { Store } from '../../src/core/storage/store.js';
import { acquireFileLock } from '../../src/core/storage/locks.js';
import {
  allowed,
  publicSources,
  groupFingerprints,
  groupKeyId,
  merge,
  planChange,
  recover,
  deleteRun,
  type FileChange,
} from '../../src/core/history/index.js';
import { PyFloat, encodePyJson, pyStrip } from '../../src/core/history/pyjson.js';
import { connectionFor, mergedEnv } from '../../src/core/config/index.js';
import {
  completedRun,
  historyConfig,
  secretScrubber,
  unixbenchText,
  type HistoryConfigOptions,
} from '../helpers/history-fixtures.js';

interface Fixture {
  base: string;
  store: Store;
  config: ReturnType<typeof historyConfig>;
  clean: (value: string) => string;
}

const clean = secretScrubber(['secret-history-password']);

/** Create a state directory plus store using the shared history configuration. */
function fixture(options: Omit<HistoryConfigOptions, 'baseDir'> = {}): Fixture {
  const base = mkdtempSync(path.join(tmpdir(), 'history-'));
  writeFileSync(path.join(base, 'known_hosts'), '');
  const config = historyConfig({ baseDir: base, ...options });
  return { base, store: new Store(config.policy.state_dir), config, clean };
}

/** chmod an entire tree writable so the fixture can always be removed. */
function restoreWritable(directory: string): void {
  try {
    chmodSync(directory, 0o700);
  } catch {
    // The path may already be gone.
  }
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const child = path.join(directory, name);
    try {
      if (lstatSync(child).isDirectory()) restoreWritable(child);
    } catch {
      // Ignore entries that disappeared.
    }
  }
}

function closeQuietly(fix: Fixture): void {
  try {
    fix.store.close();
  } catch {
    // The store may already be closed by the test.
  }
  restoreWritable(fix.base);
  rmSync(fix.base, { recursive: true, force: true });
}

function stagingDirectories(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.startsWith('.autobench-'));
}

function changeRows(store: Store): FileChange[] {
  return store.db.prepare('SELECT * FROM run_file_changes').all() as unknown as FileChange[];
}

function sortedRunIds(store: Store): string[] {
  return store
    .runs()
    .map((row) => row.id)
    .sort();
}

/* ------------------------------------------------------------------ delete */

describe('delete', () => {
  it('removes only the selected record and its files, preserving external symlink targets', async () => {
    const fix = fixture();
    try {
      const first = completedRun(fix.store, fix.config);
      const second = completedRun(fix.store, fix.config);
      const outside = path.join(fix.base, 'outside.txt');
      writeFileSync(outside, 'preserved');
      symlinkSync(outside, path.join(first.root, 'link'));

      const result = await deleteRun(fix.store, first.runId);
      expect(result).toEqual({ run_id: first.runId, cleanup_pending: false });
      expect(fix.store.jobs(first.runId)).toEqual([]);
      expect(fix.store.events(first.runId)).toEqual([]);
      expect(existsSync(first.root)).toBe(false);
      expect(readFileSync(outside, 'utf8')).toBe('preserved');
      expect(statSync(second.root).isDirectory()).toBe(true);
      expect(fix.store.jobs(second.runId).length).toBeGreaterThan(0);
      expect(fix.store.events(second.runId).length).toBeGreaterThan(0);
      expect(changeRows(fix.store)).toEqual([]);
      expect(stagingDirectories(path.dirname(first.root))).toEqual([]);

      // A record whose files were already moved away is still removable.
      renameSync(second.root, path.join(fix.base, 'already-moved'));
      expect(await deleteRun(fix.store, second.runId)).toEqual({
        run_id: second.runId,
        cleanup_pending: false,
      });
      expect(fix.store.runs()).toEqual([]);
    } finally {
      closeQuietly(fix);
    }
  });

  it('retires deleted run ids so a later run never reuses them', async () => {
    const fix = fixture();
    try {
      const first = completedRun(fix.store, fix.config);
      await deleteRun(fix.store, first.runId);
      const retired = fix.store.db
        .prepare('SELECT id FROM retired_run_ids')
        .all() as unknown as Array<{
        id: string;
      }>;
      expect(retired.map((row) => row.id)).toEqual([first.runId]);

      // The next allocation in the same second must pick the "-02" suffix.
      const next = completedRun(fix.store, fix.config);
      expect(next.runId).toBe(`${first.runId}-02`);
      await expect(deleteRun(fix.store, first.runId)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(fix.store.runs()[0]?.id).toBe(next.runId);
    } finally {
      closeQuietly(fix);
    }
  });

  it('rejects unsealed runs, busy runs and symlinked result directories', async () => {
    const fix = fixture();
    try {
      const sealed = completedRun(fix.store, fix.config);
      const pending = fix.store.create(fix.config);
      await expect(deleteRun(fix.store, pending)).rejects.toBeInstanceOf(HistoryConflict);

      const mutationLock = await acquireFileLock(
        path.join(fix.store.directory, 'locks', `run-${sealed.runId}.lock`),
      );
      try {
        await expect(deleteRun(fix.store, sealed.runId)).rejects.toBeInstanceOf(HistoryConflict);
      } finally {
        await mutationLock.release();
      }

      const job = fix.store.jobs(sealed.runId)[0];
      if (job === undefined) throw new Error('expected a job');
      fix.store.update(job.id, 'failed', { remote_dir: 'test/job', archived: false });
      fix.store.setRunStatus(sealed.runId, 'failed');
      expect(allowed(fix.store, sealed.runId, 'failed')).toBe(false);
      await expect(deleteRun(fix.store, sealed.runId)).rejects.toBeInstanceOf(HistoryConflict);

      fix.store.update(job.id, undefined, { archived: true });
      const moved = path.join(fix.base, 'moved');
      renameSync(sealed.root, moved);
      symlinkSync(moved, sealed.root);
      expect(allowed(fix.store, sealed.runId, 'failed')).toBe(true);
      await expect(deleteRun(fix.store, sealed.runId)).rejects.toBeInstanceOf(UnsafeArtifactPath);
      expect(statSync(moved).isDirectory()).toBe(true);
      expect(lstatSync(sealed.root).isSymbolicLink()).toBe(true);
      expect(fix.store.runs()).toHaveLength(2);
    } finally {
      closeQuietly(fix);
    }
  });

  it('rejects result directories that overlap another run or the state directory', async () => {
    const fix = fixture();
    try {
      const outer = completedRun(fix.store, fix.config);
      const nestedConfig = structuredClone(fix.config);
      nestedConfig.policy.output_dir = path.join(outer.root, 'nested');
      const nested = completedRun(fix.store, nestedConfig);

      await expect(deleteRun(fix.store, outer.runId)).rejects.toBeInstanceOf(UnsafeArtifactPath);
      expect(statSync(nested.root).isDirectory()).toBe(true);
      await expect(deleteRun(fix.store, nested.runId)).rejects.toBeInstanceOf(UnsafeArtifactPath);
      expect(sortedRunIds(fix.store)).toEqual([nested.runId, outer.runId].sort());
    } finally {
      closeQuietly(fix);
    }
  });

  it('replays a planned delete whose database commit never happened', async () => {
    const fix = fixture();
    try {
      const run = completedRun(fix.store, fix.config);
      let change: FileChange;
      fix.store.db.exec('BEGIN IMMEDIATE');
      try {
        change = planChange(fix.store, run.runId, 'delete', run.root);
        fix.store.db.exec('COMMIT');
      } catch (error) {
        fix.store.db.exec('ROLLBACK');
        throw error;
      }

      // A run whose files are staged for deletion blocks a nested output dir.
      const nestedConfig = structuredClone(fix.config);
      nestedConfig.policy.output_dir = path.join(run.root, 'nested');
      expect(() => fix.store.create(nestedConfig)).toThrow(/待清理/);

      renameSync(run.root, path.join(run.root, '..', change.stage));
      expect(fix.store.runs()[0]?.id).toBe(run.runId);
      await recover(fix.store);
      expect(statSync(run.root).isDirectory()).toBe(true);
      expect(existsSync(path.join(fix.base, 'output', change.stage))).toBe(false);
      expect(changeRows(fix.store)).toEqual([]);
    } finally {
      closeQuietly(fix);
    }
  });

  it('rolls back when the delete transaction fails, and keeps the staged directory on cleanup failure', async () => {
    const fix = fixture();
    try {
      const run = completedRun(fix.store, fix.config);
      fix.store.db.exec(`
        CREATE TRIGGER interrupt_delete BEFORE DELETE ON runs
        BEGIN SELECT RAISE(ABORT, 'test failure'); END
      `);
      await expect(deleteRun(fix.store, run.runId)).rejects.toThrow(/test failure/);
      expect(statSync(run.root).isDirectory()).toBe(true);
      expect(fix.store.jobs(run.runId).length).toBeGreaterThan(0);
      expect(fix.store.events(run.runId).length).toBeGreaterThan(0);
      expect(changeRows(fix.store)).toEqual([]);
      fix.store.db.exec('DROP TRIGGER interrupt_delete');

      // An unwritable output directory makes the directory rename fail.
      const output = path.dirname(run.root);
      chmodSync(output, 0o500);
      try {
        await expect(deleteRun(fix.store, run.runId)).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        chmodSync(output, 0o700);
      }
      expect(statSync(run.root).isDirectory()).toBe(true);
      expect(fix.store.jobs(run.runId).length).toBeGreaterThan(0);
      expect(changeRows(fix.store)).toEqual([]);

      // An unreadable directory inside the result tree blocks the final rmtree
      // after the directory rename and the database commit both succeeded.
      const nested = path.join(run.root, 'host1', 'os1', 'ub');
      chmodSync(nested, 0o500);
      let pending;
      try {
        pending = await deleteRun(fix.store, run.runId);
      } finally {
        restoreWritable(output);
      }
      expect(pending?.cleanup_pending).toBe(true);
      expect(stagingDirectories(output)).toHaveLength(1);
      expect(fix.store.runs()).toEqual([]);
      await recover(fix.store);
      expect(stagingDirectories(output)).toEqual([]);
      expect(changeRows(fix.store)).toEqual([]);
    } finally {
      closeQuietly(fix);
    }
  });

  it('cascades plan names and merged provenance rows', async () => {
    const fix = fixture();
    try {
      const run = completedRun(fix.store, fix.config);
      fix.store.renameRun(run.runId, '计划 A');
      expect(fix.store.runPlanName(run.runId)).toBe('计划 A');
      await deleteRun(fix.store, run.runId);
      const planNames = fix.store.db.prepare('SELECT * FROM run_plan_names').all();
      expect(planNames).toEqual([]);
    } finally {
      closeQuietly(fix);
    }
  });
});

/* ----------------------------------------------------------------- recover */

describe('recover', () => {
  it('is a no-op without pending changes', async () => {
    const fix = fixture();
    try {
      const run = completedRun(fix.store, fix.config);
      await recover(fix.store);
      expect(statSync(run.root).isDirectory()).toBe(true);
    } finally {
      closeQuietly(fix);
    }
  });

  it('removes a published but uncommitted merge output', async () => {
    const fix = fixture();
    try {
      const output = path.join(fix.store.directory, 'merged-results');
      const runId = '2030-01-01_00-00-00';
      const root = path.join(output, runId);
      mkdirSync(path.join(root, 'sources'), { recursive: true });
      fix.store.db.exec('BEGIN IMMEDIATE');
      const change = planChange(fix.store, runId, 'merge', root);
      fix.store.db.exec('COMMIT');
      // The published snapshot is identifiable by a file named after its stage.
      writeFileSync(path.join(root, change.stage), JSON.stringify(runId));

      await recover(fix.store);
      expect(existsSync(root)).toBe(false);
      expect(readdirSync(output)).toEqual([]);
      expect(changeRows(fix.store)).toEqual([]);
    } finally {
      closeQuietly(fix);
    }
  });

  it('only discards the staging directory when the merged record was committed', async () => {
    const fix = fixture();
    try {
      const run = completedRun(fix.store, fix.config);
      const output = path.join(fix.store.directory, 'merged-results');
      const runId = '2030-01-01_00-00-01';
      mkdirSync(output, { recursive: true });
      // The run exists but its change record is stale (already published).
      fix.store.db
        .prepare("INSERT INTO runs VALUES (?, '{}', 'merged', 0, ?, ?)")
        .run(runId, 1.5, 1.5);
      fix.store.db.exec('BEGIN IMMEDIATE');
      const change = planChange(fix.store, runId, 'merge', path.join(output, runId));
      fix.store.db.exec('COMMIT');
      mkdirSync(path.join(output, change.stage));
      writeFileSync(path.join(output, change.stage, 'sources.json'), '[]');

      await recover(fix.store);
      expect(existsSync(path.join(output, change.stage))).toBe(false);
      expect(existsSync(path.join(output, runId))).toBe(false);
      expect(fix.store.run(runId).status).toBe('merged');
      expect(changeRows(fix.store)).toEqual([]);
      void run;
    } finally {
      closeQuietly(fix);
    }
  });

  it('keeps a pending change that cannot be replayed yet', async () => {
    const fix = fixture();
    try {
      const run = completedRun(fix.store, fix.config);
      const parent = path.dirname(run.root);
      // Plan the delete, then simulate a crash right after the staging rename.
      fix.store.db.exec('BEGIN IMMEDIATE');
      const change = planChange(fix.store, run.runId, 'delete', run.root);
      fix.store.db.exec('COMMIT');
      renameSync(run.root, path.join(parent, change.stage));
      // Something else now occupies the original path, so the replay must
      // refuse to restore the staged files and keep the record.
      mkdirSync(run.root);
      await recover(fix.store);
      expect(changeRows(fix.store).map((row) => row.stage)).toEqual([change.stage]);
      expect(existsSync(path.join(parent, change.stage))).toBe(true);
    } finally {
      closeQuietly(fix);
    }
  });
});

/* ------------------------------------------------------------------- merge */

describe('merge', () => {
  it('rejects unsealed sources and duplicate selections', async () => {
    const fix = fixture();
    try {
      const first = completedRun(fix.store, fix.config);
      const second = completedRun(fix.store, fix.config);
      const pending = fix.store.create(fix.config);
      await expect(merge(fix.store, [first.runId, pending], clean)).rejects.toBeInstanceOf(
        HistoryConflict,
      );
      // The same run twice cannot yield two distinct origins.
      await expect(merge(fix.store, [first.runId, first.runId], clean)).rejects.toBeInstanceOf(
        HistoryConflict,
      );
      // A busy source run conflicts instead of racing the other controller.
      const lock = await acquireFileLock(
        path.join(fix.store.directory, 'locks', `run-${second.runId}.lock`),
      );
      try {
        await expect(merge(fix.store, [first.runId, second.runId], clean)).rejects.toBeInstanceOf(
          HistoryConflict,
        );
      } finally {
        await lock.release();
      }
    } finally {
      closeQuietly(fix);
    }
  });

  it('replaces job reasons with the group fingerprint and redacts secrets', async () => {
    const fix = fixture();
    try {
      const first = completedRun(fix.store, fix.config);
      const second = completedRun(fix.store, fix.config);
      const failing = fix.store.jobs(second.runId)[0];
      if (failing === undefined) throw new Error('expected a job');
      fix.store.update(failing.id, 'failed', {
        reason: 'auth failed with secret-history-password',
      });
      fix.store.setRunStatus(second.runId, 'failed');

      const merged = await merge(fix.store, [first.runId, second.runId], clean);
      const jobs = fix.store.jobs(merged);
      expect(jobs).toHaveLength(2);
      const failed = jobs.find((job) => job.status === 'failed');
      expect(failed?.details.reason).toBe('auth failed with ********');
      expect(failed?.details.group_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      // The fingerprint is the one the frozen configuration produces.
      const fingerprints = groupFingerprints(
        fix.store.config(second.runId),
        fix.store.jobs(second.runId)[0]?.id ?? '',
      );
      expect(failed?.details.group_fingerprint).toBe(
        fingerprints.get(groupKeyId(['host1', 'os1', 'ub'])),
      );
      // Re-merging a snapshot keeps the frozen reason and fingerprint verbatim.
      const again = await merge(fix.store, [merged, first.runId], clean);
      const carried = fix.store.jobs(again).find((job) => job.status === 'failed');
      expect(carried?.details.reason).toBe('auth failed with ********');
      expect(carried?.details.group_fingerprint).toBe(failed?.details.group_fingerprint);
    } finally {
      closeQuietly(fix);
    }
  });

  it('deduplicates origins, copies artifacts and rebuilds provenance', async () => {
    const fix = fixture();
    try {
      const withSecret = structuredClone(fix.config);
      withSecret.machines[0]!.ssh.password = 'secret-history-password';
      withSecret.benchmarks[0]!.source_sha256 = 'a'.repeat(64);
      const a = completedRun(fix.store, withSecret, { scores: [10] });

      const otherOutput = structuredClone(withSecret);
      otherOutput.policy.output_dir = path.join(fix.base, 'another-directory');
      const b = completedRun(fix.store, otherOutput, {
        scores: [20, 60, null],
        status: 'failed',
      });

      const changed = structuredClone(withSecret);
      changed.benchmarks[0]!.args = ['-c', '1'];
      const c = completedRun(fix.store, changed, { scores: [80] });

      writeFileSync(path.join(a.root, 'config.json'), JSON.stringify(withSecret));
      writeFileSync(path.join(a.root, 'same-name.log'), 'from A');
      writeFileSync(path.join(b.root, 'same-name.log'), 'from B');
      symlinkSync(path.join(a.root, 'same-name.log'), path.join(c.root, 'hidden-link'));
      const warmup = path.join(a.root, 'host1', 'os1', 'ub', 'round-001', 'warmup', 'results');
      mkdirSync(warmup, { recursive: true });
      writeFileSync(path.join(warmup, 'report'), unixbenchText(999, 999));

      const ab = await merge(fix.store, [a.runId, b.runId], clean);
      const bc = await merge(fix.store, [b.runId, c.runId], clean);
      expect(sortedRunIds(fix.store)).toEqual([a.runId, b.runId, c.runId, ab, bc].sort());
      expect(fix.store.runPlanName(ab)).toBe(null);
      fix.store.renameRun(ab, '合并基准');
      expect(fix.store.runPlanName(ab)).toBe('合并基准');
      expect(fix.store.run(ab).config).toBe('{}');
      expect(fix.store.run(ab).status).toBe('merged');

      for (const original of [a.runId, b.runId, c.runId]) {
        expect((await deleteRun(fix.store, original)).cleanup_pending).toBe(false);
      }

      const merged = await merge(fix.store, [ab, bc], clean);
      expect(fix.store.run(merged).status).toBe('merged');
      expect(publicSources(fix.store, merged).map((source) => source.run_id)).toEqual([
        a.runId,
        b.runId,
        c.runId,
      ]);
      expect(publicSources(fix.store, merged).map((source) => source.folder)).toEqual([
        a.runId,
        b.runId,
        c.runId,
      ]);
      const jobs = fix.store.jobs(merged);
      expect(jobs).toHaveLength(5);
      expect(new Set(jobs.map((job) => job.details.source_run_id))).toEqual(
        new Set([a.runId, b.runId, c.runId]),
      );
      expect(jobs.map((job) => job.details.result_relative)).toEqual([
        `sources/${String(a.runId)}/host1/os1/ub/round-001`,
        `sources/${String(b.runId)}/host1/os1/ub/round-001`,
        `sources/${String(b.runId)}/host1/os1/ub/round-002`,
        `sources/${String(b.runId)}/host1/os1/ub/round-003`,
        `sources/${String(c.runId)}/host1/os1/ub/round-001`,
      ]);
      const fingerprints = jobs.map((job) => job.details.group_fingerprint);
      // A, B and the A/B merge share one identity; C differs only by args.
      expect(fingerprints.slice(0, 4)).toEqual([
        fingerprints[0],
        fingerprints[0],
        fingerprints[0],
        fingerprints[0],
      ]);
      expect(fingerprints[4]).not.toBe(fingerprints[0]);
      expect(jobs[0]?.details.reason).toBe(null);

      const events = fix.store.events(merged, 0, undefined, { withSource: true });
      expect(new Set(events.map((event) => event.source_key))).toEqual(
        new Set([
          jobs[0]?.details.source_key,
          jobs[1]?.details.source_key,
          jobs[4]?.details.source_key,
        ]),
      );
      expect(new Set(events.map((event) => event.message))).toEqual(
        new Set(['recorded test event ********']),
      );
      const jobIds = new Set(jobs.map((job) => job.id));
      for (const event of events) expect(jobIds.has(event.job_id ?? '')).toBe(true);
      // The merged event order follows the (time, sequence) pair of the sources.
      expect(events.map((event) => event.sequence)).toEqual(
        [...events.map((event) => event.sequence)].sort((left, right) => left - right),
      );

      const snapshot = path.join(fix.store.directory, 'merged-results', merged);
      expect(readFileSync(path.join(snapshot, 'sources', a.runId, 'same-name.log'), 'utf8')).toBe(
        'from A',
      );
      expect(readFileSync(path.join(snapshot, 'sources', b.runId, 'same-name.log'), 'utf8')).toBe(
        'from B',
      );
      expect(existsSync(path.join(snapshot, 'sources', a.runId, 'config.json'))).toBe(false);
      expect(existsSync(path.join(snapshot, 'sources', c.runId, 'hidden-link'))).toBe(false);
      expect(
        existsSync(
          path.join(snapshot, 'sources', a.runId, 'host1', 'os1', 'ub', 'round-001', 'warmup'),
        ),
      ).toBe(true);
      const eventsFile = readFileSync(
        path.join(snapshot, 'sources', a.runId, 'events.json'),
        'utf8',
      );
      expect(eventsFile).not.toContain('secret-history-password');
      expect(eventsFile).toContain('recorded test event ********');
      const sourcesFile = JSON.parse(
        readFileSync(path.join(snapshot, 'sources.json'), 'utf8'),
      ) as Array<Record<string, unknown>>;
      expect(sourcesFile.map((source) => source.run_id)).toEqual([a.runId, b.runId, c.runId]);
      expect(statSync(path.join(snapshot, 'sources.json')).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(snapshot, 'sources', a.runId, 'same-name.log')).mode & 0o777).toBe(
        0o600,
      );
      expect(statSync(path.join(snapshot, 'sources', a.runId)).mode & 0o777).toBe(0o700);

      // The merged run must not shadow the source rows it was built from.
      expect(jobs.map((job) => job.details.source_run_id)).not.toContain(merged);
      const retired = fix.store.db
        .prepare('SELECT id FROM retired_run_ids')
        .all() as unknown as Array<{
        id: string;
      }>;
      expect(new Set(retired.map((row) => row.id))).toEqual(new Set([a.runId, b.runId, c.runId]));
      await expect(deleteRun(fix.store, merged)).resolves.toEqual({
        run_id: merged,
        cleanup_pending: false,
      });
      expect(sortedRunIds(fix.store)).toEqual([ab, bc].sort());
    } finally {
      closeQuietly(fix);
    }
  });

  it('cleans staging and published output when a merge step fails', async () => {
    const fix = fixture();
    try {
      const a = completedRun(fix.store, fix.config);
      const b = completedRun(fix.store, fix.config);
      const output = path.join(fix.store.directory, 'merged-results');

      // 1. Fail while copying: an unreadable source artifact aborts the copy.
      const unreadable = path.join(a.root, 'host1', 'os1', 'ub', 'round-001', 'results', 'report');
      chmodSync(unreadable, 0o000);
      try {
        await expect(merge(fix.store, [a.runId, b.runId], clean)).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        chmodSync(unreadable, 0o600);
      }
      expect(readdirSync(output)).toEqual([]);
      expect(sortedRunIds(fix.store)).toEqual([a.runId, b.runId].sort());

      // 2. Fail while inserting the snapshot: a trigger aborts the transaction
      // after the directory was already renamed into place.
      fix.store.db.exec(`
        CREATE TRIGGER interrupt_merge BEFORE INSERT ON runs
        BEGIN SELECT RAISE(ABORT, 'test merge write failure'); END
      `);
      try {
        await expect(merge(fix.store, [a.runId, b.runId], clean)).rejects.toThrow(
          /test merge write failure/,
        );
      } finally {
        fix.store.db.exec('DROP TRIGGER interrupt_merge');
      }
      expect(readdirSync(output)).toEqual([]);
      expect(sortedRunIds(fix.store)).toEqual([a.runId, b.runId].sort());
      expect(changeRows(fix.store)).toEqual([]);
    } finally {
      closeQuietly(fix);
    }
  });

  it('skips hidden directories and files nested below the result root', async () => {
    const fix = fixture();
    try {
      const a = completedRun(fix.store, fix.config);
      const b = completedRun(fix.store, fix.config);
      const nested = path.join(a.root, 'host1', 'os1', 'ub', 'round-001', 'results', '.cache');
      mkdirSync(nested, { recursive: true });
      writeFileSync(path.join(nested, 'ignored.dat'), 'secret');
      writeFileSync(
        path.join(a.root, 'host1', 'os1', 'ub', 'round-001', 'results', 'visible.dat'),
        'kept',
      );
      writeFileSync(
        path.join(a.root, 'host1', 'os1', 'ub', 'round-001', 'results', 'windows\\name'),
        'skipped',
      );

      const merged = await merge(fix.store, [a.runId, b.runId], clean);
      const snapshot = path.join(fix.store.directory, 'merged-results', merged, 'sources', a.runId);
      const results = path.join(snapshot, 'host1', 'os1', 'ub', 'round-001', 'results');
      expect(existsSync(path.join(results, 'visible.dat'))).toBe(true);
      expect(existsSync(path.join(results, 'report'))).toBe(true);
      expect(existsSync(path.join(results, '.cache'))).toBe(false);
      expect(existsSync(path.join(results, 'windows\\name'))).toBe(false);
    } finally {
      closeQuietly(fix);
    }
  });

  it('reports sources without jobs and missing merged snapshots', async () => {
    const fix = fixture();
    try {
      const empty = fix.store.create(fix.config);
      const jobs = fix.store.jobs(empty);
      for (const job of jobs) {
        fix.store.db.prepare('DELETE FROM jobs WHERE id=?').run(job.id);
      }
      fix.store.setRunStatus(empty, 'succeeded');
      const other = completedRun(fix.store, fix.config);
      await expect(merge(fix.store, [empty, other.runId], clean)).rejects.toThrow(
        /来源记录没有任务/,
      );

      const a = completedRun(fix.store, fix.config);
      const b = completedRun(fix.store, fix.config);
      const merged = await merge(fix.store, [a.runId, b.runId], clean);
      rmSync(path.join(fix.store.directory, 'merged-results', merged, 'sources'), {
        recursive: true,
        force: true,
      });
      const c = completedRun(fix.store, fix.config);
      await expect(merge(fix.store, [merged, c.runId], clean)).rejects.toThrow(
        /合并记录的本地快照缺失/,
      );
      // The failed merge must not leave staged or published directories behind.
      const output = path.join(fix.store.directory, 'merged-results');
      expect(readdirSync(output).filter((name) => name.startsWith('.autobench-'))).toEqual([]);
      expect(changeRows(fix.store)).toEqual([]);
    } finally {
      closeQuietly(fix);
    }
  });

  it('skips over a result directory that already occupies the next run id', async () => {
    const fix = fixture();
    try {
      const a = completedRun(fix.store, fix.config);
      const b = completedRun(fix.store, fix.config);
      const output = path.join(fix.store.directory, 'merged-results');
      // The first id available to the allocator is taken on disk but is not a
      // database row, which is exactly the race the allocator must skip.
      const available = fix.store.availableRunIds(Date.now() / 1000);
      const first = available.next();
      if (first.done) throw new Error('no candidate run id');
      const candidate = first.value;
      mkdirSync(path.join(output, candidate), { recursive: true });
      const merged = await merge(fix.store, [a.runId, b.runId], clean);
      expect(merged).not.toBe(candidate);
      expect(existsSync(path.join(output, candidate))).toBe(true);
      expect(fix.store.run(merged).status).toBe('merged');
    } finally {
      closeQuietly(fix);
    }
  });
});

/* ------------------------------------------------------------ fingerprints */

describe('group fingerprints', () => {
  it('covers every machine, system and benchmark combination', () => {
    const fix = fixture();
    try {
      const multi = structuredClone(fix.config);
      multi.machines.push({
        ...structuredClone(multi.machines[0]!),
        id: 'host2',
        ssh: { ...multi.machines[0]!.ssh, host: 'second' },
      });
      multi.benchmarks.push({ ...structuredClone(multi.benchmarks[0]!), id: 'ub2' });
      const fingerprints = groupFingerprints(multi, 'source');
      expect([...fingerprints.keys()]).toEqual([
        groupKeyId(['host1', 'os1', 'ub']),
        groupKeyId(['host1', 'os1', 'ub2']),
        groupKeyId(['host1', 'os2', 'ub']),
        groupKeyId(['host1', 'os2', 'ub2']),
        groupKeyId(['host2', 'os1', 'ub']),
        groupKeyId(['host2', 'os1', 'ub2']),
        groupKeyId(['host2', 'os2', 'ub']),
        groupKeyId(['host2', 'os2', 'ub2']),
      ]);
      // Changing one field of one group must leave the other fingerprints intact.
      const changed = structuredClone(multi);
      changed.machines[0]!.systems[1]!.boot_entry = '0003';
      const updated = groupFingerprints(changed, 'source');
      const changedGroups = [...fingerprints].filter(([key, value]) => updated.get(key) !== value);
      expect(changedGroups.map(([key]) => key)).toEqual([
        groupKeyId(['host1', 'os2', 'ub']),
        groupKeyId(['host1', 'os2', 'ub2']),
      ]);
    } finally {
      closeQuietly(fix);
    }
  });

  it('includes initialization only when the configured system has a command', () => {
    const fix = fixture();
    try {
      const previous = groupFingerprints(fix.config, 'source');
      fix.config.machines[0]!.systems[0]!.init_command = ' \n';
      expect(groupFingerprints(fix.config, 'source')).toEqual(previous);
      fix.config.machines[0]!.systems[0]!.init_command = 'echo "$SHARED"';
      const current = groupFingerprints(fix.config, 'source');
      const changed = [...previous]
        .filter(([key, value]) => current.get(key) !== value)
        .map(([key]) => key);
      expect(changed).toEqual([groupKeyId(['host1', 'os1', 'ub'])]);
      // Initialization sees system variables even if the benchmark overrides them.
      fix.config.machines[0]!.systems[0]!.env.SHARED = 'changed';
      expect(groupFingerprints(fix.config, 'source')).not.toEqual(current);
    } finally {
      closeQuietly(fix);
    }
  });

  it('honours source flags, SSH overrides and proxy settings', () => {
    const fix = fixture();
    try {
      const base = groupFingerprints(fix.config, 'source');
      const key = groupKeyId(['host1', 'os1', 'ub']);

      const withDigest = structuredClone(fix.config);
      withDigest.benchmarks[0]!.source_sha256 = 'b'.repeat(64);
      expect(groupFingerprints(withDigest, 'source').get(key)).not.toBe(base.get(key));

      const withSubdir = structuredClone(fix.config);
      withSubdir.benchmarks[0]!.source_subdir = 'UnixBench';
      expect(groupFingerprints(withSubdir, 'source').get(key)).not.toBe(base.get(key));

      const withProxy = structuredClone(fix.config);
      withProxy.machines[0]!.systems[0]!.ssh.proxy = {
        host: 'proxy',
        port: 1080,
        username: null,
        password: null,
      };
      expect(groupFingerprints(withProxy, 'source').get(key)).not.toBe(base.get(key));

      const withAlias = structuredClone(fix.config);
      withAlias.machines[0]!.ssh.host_key_alias = 'alias';
      expect(groupFingerprints(withAlias, 'source').get(key)).not.toBe(base.get(key));

      const withWarmup = structuredClone(fix.config);
      withWarmup.benchmarks[0]!.warmup = false;
      expect(groupFingerprints(withWarmup, 'source').get(key)).not.toBe(base.get(key));

      const withEpoch = structuredClone(fix.config);
      withEpoch.policy.settle_seconds = 0.5;
      expect(groupFingerprints(withEpoch, 'source').get(key)).not.toBe(base.get(key));
    } finally {
      closeQuietly(fix);
    }
  });

  it('encodes the identity array exactly like Python json.dumps', () => {
    const fix = fixture();
    try {
      const benchmark = fix.config.benchmarks[0]!;
      const machine = fix.config.machines[0]!;
      const system = machine.systems[0]!;
      const ssh = connectionFor(machine, system);
      const identity = [
        [machine.id, system.id, benchmark.id],
        [ssh.host, ssh.port, ssh.username, ssh.host_key_alias],
        ssh.proxy ? [ssh.proxy.host, ssh.proxy.port] : null,
        system.boot_entry,
        system.grub_entry,
        mergedEnv({}, system.env, benchmark.env),
        benchmark.source_sha256 || 'source',
        benchmark.source_subdir,
        benchmark.type,
        benchmark.make_args,
        benchmark.args,
        benchmark.tests,
        benchmark.warmup,
        new PyFloat(fix.config.policy.settle_seconds),
      ];
      const expected = [
        '[["host1", "os1", "ub"], ["localhost", 22, "bench", null], null, ',
        '"0001", null, {"BENCHMARK_ONLY": "yes", "SHARED": "benchmark", ',
        '"SYSTEM_ONLY": "yes"}, "source", null, "unixbench", [], [], [], true, 60.0]',
      ].join('');
      expect(encodePyJson(identity as never)).toBe(expected);
      // Leading/trailing Unicode whitespace is stripped like Python's str.strip().
      expect(pyStrip('\u3000\u001c \nABC\t\u0085')).toBe('ABC');
      expect(pyStrip('\u001c')).toBe('');
    } finally {
      closeQuietly(fix);
    }
  });
});

/* --------------------------------------------------------------- read APIs */

describe('read helpers', () => {
  it('reports eligibility and public sources', async () => {
    const fix = fixture();
    try {
      const run = completedRun(fix.store, fix.config);
      expect(allowed(fix.store, run.runId, 'succeeded')).toBe(true);
      expect(allowed(fix.store, run.runId, 'running')).toBe(false);
      expect(allowed(fix.store, run.runId, 'merged')).toBe(true);
      expect(publicSources(fix.store, run.runId)).toEqual([]);

      fix.store.db.exec('BEGIN IMMEDIATE');
      planChange(fix.store, run.runId, 'delete', run.root);
      fix.store.db.exec('COMMIT');
      expect(allowed(fix.store, run.runId, 'succeeded')).toBe(false);
    } finally {
      closeQuietly(fix);
    }
  });

  it('reads back a merged snapshot through the store types', async () => {
    const fix = fixture();
    try {
      const a = completedRun(fix.store, fix.config);
      const b = completedRun(fix.store, fix.config);
      const merged = await merge(fix.store, [a.runId, b.runId], clean);
      const sources = publicSources(fix.store, merged);
      expect(sources).toHaveLength(2);
      for (const source of sources) {
        expect(typeof source.created).toBe('number');
        expect(source.status).toBe('succeeded');
      }
      const database = new DatabaseSync(path.join(fix.store.directory, 'state.sqlite3'));
      try {
        const row = database
          .prepare('SELECT sources FROM run_merges WHERE run_id=?')
          .get(merged) as { sources: string };
        const stored = JSON.parse(row.sources) as Array<Record<string, unknown>>;
        expect(stored).toHaveLength(sources.length);
        for (const [index, source] of sources.entries()) {
          expect(stored[index]).toMatchObject(source);
        }
        // The Python column kept insertion order and float-typed creation stamps.
        expect(row.sources.startsWith('[{"key": ')).toBe(true);
        expect(row.sources).toContain('"created": ');
      } finally {
        database.close();
      }
    } finally {
      closeQuietly(fix);
    }
  });
});
