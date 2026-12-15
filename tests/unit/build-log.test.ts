/**
 * Deterministic behaviour of the build checkpoint writer (`build_log.py`).
 *
 * Mirrors the properties the Python controller relies on: phase filtering,
 * cross-chunk UTF-8 decoding, cross-chunk password redaction, replay semantics,
 * bounded `outputs`, checkpoint suppression for transfer bookkeeping and the
 * terminal `finish()` state.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  LIMIT,
  Journal,
  latest,
  type JournalDetails,
  type JournalRecord,
} from '../../src/server/services/build-log.js';

let root: string;
let directory: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ab-build-log-'));
  directory = path.join(root, 'state', 'build-deploy', 'project');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function details(overrides: Partial<JournalDetails> = {}): JournalDetails {
  return { phase: 'building', outputs: {}, ...overrides };
}

function record(id = 'b'.repeat(32), overrides: Partial<JournalRecord> = {}): JournalRecord {
  return {
    id,
    kind: 'build_deploy',
    run_id: null,
    status: 'running',
    created: 1,
    result: null,
    error: null,
    details: details(),
    ...overrides,
  };
}

async function started(
  secrets: string[] = [],
  overrides: Partial<JournalRecord> = {},
): Promise<{ journal: Journal; live: JournalRecord }> {
  const live = record(undefined, overrides);
  const journal = new Journal(directory, secrets);
  await journal.acquire();
  journal.attach(live);
  return { journal, live };
}

function readLog(directoryPath: string, id: string, phase: string): string {
  return readFileSync(path.join(directoryPath, id, `${phase}.log`), 'utf8');
}

function readLatest(directoryPath: string): JournalRecord {
  return JSON.parse(readFileSync(path.join(directoryPath, 'latest.json'), 'utf8')) as JournalRecord;
}

describe('latest', () => {
  it('returns null when no checkpoint exists', () => {
    expect(latest(directory)).toBeNull();
  });

  it('reports an interrupted running record as stopped with a Chinese notice', async () => {
    const { journal } = await started();
    await journal.finish('running');
    const value = latest(directory);
    expect(value?.status).toBe('stopped');
    expect(value?.error).toBe('控制服务已中断，请核实任务状态');
  });

  it('keeps a terminal record untouched', async () => {
    const { journal } = await started();
    await journal.finish('completed');
    expect(latest(directory)?.status).toBe('completed');
    expect(latest(directory)?.error).toBeNull();
  });

  it('rejects an invalid record id with the Python message', () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(directory, 'latest.json'),
      JSON.stringify(record('not-a-valid-id')),
      'utf8',
    );
    expect(() => latest(directory)).toThrowError('构建记录 ID 无效');
  });

  it('round-trips details through record.json and latest.json', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'building' });
    await journal.finish('failed');
    const value = readLatest(directory);
    expect(value.details.phase).toBe('building');
    expect(value.details.error_stage).toBe('building');
    const perJob = JSON.parse(
      readFileSync(path.join(directory, record().id, 'record.json'), 'utf8'),
    ) as JournalRecord;
    expect(perJob.details).toEqual(value.details);
  });
});

describe('log phases', () => {
  it('ignores chunks outside building/transferring/deploying', async () => {
    const { journal } = await started();
    for (const phase of ['checking', 'syncing', 'connecting', 'switching', 'done']) {
      journal.progress({ phase });
      journal.log(Buffer.from(`ignored ${phase}\n`));
    }
    expect(journal.current.outputs).toEqual({});
  });

  it('appends each phase to its own log and tracks sizes', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'building' });
    journal.log(Buffer.from('one\n'));
    journal.progress({ phase: 'transferring' });
    journal.log(Buffer.from('two\n'));
    journal.progress({ phase: 'deploying' });
    journal.log(Buffer.from('three\n'));
    expect(journal.current.outputs).toEqual({
      building: 'one\n',
      transferring: 'two\n',
      deploying: 'three\n',
    });
    expect(journal.current.log_sizes).toEqual({ building: 4, transferring: 4, deploying: 6 });
    expect(readLog(directory, record().id, 'building')).toBe('one\n');
    expect(readLog(directory, record().id, 'transferring')).toBe('two\n');
    expect(readLog(directory, record().id, 'deploying')).toBe('three\n');
  });
});

describe('incremental decoding and redaction', () => {
  it('keeps a multibyte character split across two reads', async () => {
    const { journal } = await started();
    const bytes = Buffer.from('长文本', 'utf8');
    journal.log(bytes.subarray(0, 2));
    expect(journal.current.outputs['building']).toBe('');
    journal.log(bytes.subarray(2, 4));
    journal.log(bytes.subarray(4));
    expect(journal.current.outputs['building']).toBe('长文本');
    expect(readLog(directory, record().id, 'building')).toBe('长文本');
  });

  it('keeps a password split across two reads out of the log', async () => {
    const { journal } = await started(['secret-password']);
    journal.log(Buffer.from('before secr'));
    expect(journal.current.outputs['building']).toBe('before ');
    journal.log(Buffer.from('et-password after'));
    expect(journal.current.outputs['building']).toBe('before ******** after');
    expect(readLog(directory, record().id, 'building')).not.toContain('secret-password');
  });

  it('redacts a whole password arriving in one chunk', async () => {
    const { journal } = await started(['secret-password']);
    journal.log(Buffer.from('x secret-password y'));
    expect(journal.current.outputs['building']).toBe('x ******** y');
  });

  it('withholds overlapping prefixes of several passwords like Python', async () => {
    const { journal } = await started(['abcd', 'bcde']);
    journal.log(Buffer.from('abc'));
    // Both "abc" (prefix of abcd) and trailing prefixes are withheld.
    expect(journal.current.outputs['building']).toBe('');
    journal.log(Buffer.from('d-tail'));
    expect(journal.current.outputs['building']).toBe('********-tail');
  });

  it('flushes whatever pending fragment remains on final', async () => {
    const { journal } = await started(['secret-password']);
    journal.log(Buffer.from('secr'));
    expect(journal.current.outputs['building']).toBe('');
    journal.progress({ exit_code: 0 });
    // The withheld prefix is not a complete secret, so Python flushes it as-is;
    // the remainder then no longer contains the secret and stays visible.
    expect(journal.current.outputs['building']).toBe('secr');
    journal.log(Buffer.from('et-password'));
    expect(journal.current.outputs['building']).toBe('secret-password');
  });

  it('replaces invalid bytes with U+FFFD', async () => {
    const { journal } = await started();
    journal.log(Buffer.from([0x61, 0xff, 0x62]));
    expect(journal.current.outputs['building']).toBe('a\uFFFDb');
  });
});

describe('outputs bound', () => {
  it('keeps only the trailing LIMIT characters', async () => {
    const { journal } = await started();
    journal.log(Buffer.from('a'.repeat(LIMIT + 10)));
    expect(journal.current.outputs['building']?.length).toBe(LIMIT);
    expect(journal.current.outputs['building']).toBe('a'.repeat(LIMIT));
    journal.log(Buffer.from('b'.repeat(5)));
    const value = journal.current.outputs['building'] ?? '';
    expect(value.length).toBe(LIMIT);
    expect(value.endsWith('a'.repeat(5) + 'bbbbb')).toBe(true);
  });

  it('bounds by characters, not UTF-16 units', async () => {
    const { journal } = await started();
    journal.log(Buffer.from('长'.repeat(LIMIT)));
    expect(Array.from(journal.current.outputs['building'] ?? '')).toHaveLength(LIMIT);
  });
});

describe('progress checkpoints', () => {
  function latestStatus(): string {
    return readLatest(directory).details.phase;
  }

  it('does not rewrite latest.json for transfer bookkeeping only', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'transferring' });
    const before = statSync(path.join(directory, 'latest.json')).mtimeMs;
    const saved = latestStatus();
    journal.progress({ transferred: 10 });
    journal.progress({ transfer_size: 100 });
    journal.progress({ transfer_bytes: 25 });
    expect(statSync(path.join(directory, 'latest.json')).mtimeMs).toBe(before);
    expect(latestStatus()).toBe(saved);
  });

  it('rewrites latest.json when a real field changes', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'transferring' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const before = statSync(path.join(directory, 'latest.json')).mtimeMs;
    journal.progress({ transfer_index: 1 });
    journal.progress({ transfer_count: 3 });
    expect(statSync(path.join(directory, 'latest.json')).mtimeMs).toBeGreaterThan(before);
    expect(readLatest(directory).details.transfer_index).toBe(1);
  });

  it('finalises the transfer log when switching to deploying', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'transferring' });
    // A trailing secret prefix stays pending until the phase switch flushes it.
    journal.log(Buffer.from('files copied'));
    journal.progress({ phase: 'deploying' });
    expect(journal.current.outputs['transferring']).toBe('files copied');
    expect(journal.current.phase).toBe('deploying');
  });

  it('records the exit code, clears recoverable and finalises the log', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'building', submitted: true });
    expect(journal.current.recoverable).toBe(true);
    journal.progress({ exit_code: 7 });
    expect(journal.current.exit_codes).toEqual({ building: 7 });
    expect(journal.current.recoverable).toBe(false);
    expect(readLatest(directory).details.exit_codes).toEqual({ building: 7 });
  });

  it('marks a submitted remote job recoverable even after a phase change', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'building' });
    journal.progress({ submitted: true });
    expect(journal.current.recoverable).toBe(true);
    expect(readLatest(directory).details.recoverable).toBe(true);
  });

  it('checkpoints a changed sync summary object', async () => {
    const { journal } = await started();
    journal.progress({ sync: { files: 1, bytes: 10, removed: 0 } });
    expect(readLatest(directory).details.sync).toEqual({ files: 1, bytes: 10, removed: 0 });
    journal.progress({ sync: { files: 1, bytes: 10, removed: 0 } });
    expect(journal.current.sync).toEqual({ files: 1, bytes: 10, removed: 0 });
    journal.progress({ sync: { files: 2, bytes: 10, removed: 1 } });
    expect(readLatest(directory).details.sync).toEqual({ files: 2, bytes: 10, removed: 1 });
  });
});

describe('replay', () => {
  it('keeps the previous attempt log until real output arrives', async () => {
    const first = await started();
    first.journal.log(Buffer.from('old output\n'));
    await first.journal.finish('failed');
    const id = record().id;

    const live = record(id, {
      details: details({
        phase: 'reconnecting',
        recoverable: true,
        outputs: { building: 'old output\n' },
      }),
    });
    const journal = new Journal(directory, []);
    await journal.acquire();
    journal.replay = true;
    journal.attach(live);
    // A recover that ends before producing output keeps the old log.
    await journal.finish('failed');
    expect(readLog(directory, id, 'building')).toBe('old output\n');
    expect(journal.current.outputs['building']).toBe('old output\n');
  });

  it('clears outputs and truncates the log on the first chunk', async () => {
    const first = await started();
    first.journal.log(Buffer.from('old output\n'));
    await first.journal.finish('failed');
    const id = record().id;

    const live = record(id, {
      details: details({
        phase: 'building',
        recoverable: true,
        outputs: { building: 'old output\n' },
      }),
    });
    const journal = new Journal(directory, []);
    await journal.acquire();
    journal.replay = true;
    journal.attach(live);
    journal.log(Buffer.from('new output\n'));
    expect(journal.replay).toBe(false);
    expect(journal.current.outputs).toEqual({ building: 'new output\n' });
    expect(readLog(directory, id, 'building')).toBe('new output\n');
    await journal.finish('completed');
  });

  it('does not clear the log on an empty non-final call', async () => {
    const first = await started();
    first.journal.log(Buffer.from('old output\n'));
    await first.journal.finish('failed');
    const live = record(undefined, { details: details({ recoverable: true, outputs: {} }) });
    const journal = new Journal(directory, []);
    await journal.acquire();
    journal.replay = true;
    journal.attach(live);
    journal.log(Buffer.alloc(0));
    // An empty, non-final call consumes the replay flag and resets `outputs`,
    // but records the (empty) phase key exactly like the Python writer.
    expect(journal.replay).toBe(false);
    expect(journal.current.outputs).toEqual({ building: '' });
  });
});

describe('finish', () => {
  it('records finished and keeps the phase on failure', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'deploying' });
    await journal.finish('failed');
    const value = readLatest(directory);
    expect(value.status).toBe('failed');
    expect(value.details.error_stage).toBe('deploying');
    expect(typeof value.details.finished).toBe('number');
  });

  it('sets phase done on completion', async () => {
    const { journal } = await started();
    journal.progress({ phase: 'building' });
    await journal.finish('completed');
    expect(readLatest(directory).details.phase).toBe('done');
    expect(readLatest(directory).details.error_stage).toBeUndefined();
  });

  it('refuses to finish before it was started', async () => {
    const journal = new Journal(directory, []);
    await expect(journal.finish('completed')).rejects.toThrowError('构建日志尚未启动');
  });

  it('releases the controller lock so a second journal can attach', async () => {
    const first = await started();
    await expect(new Journal(directory, []).acquire()).rejects.toThrowError(/lock/);
    await first.journal.finish('completed');
    const second = new Journal(directory, []);
    await second.acquire();
    await second.close();
  });

  it('close releases the lock without writing a terminal checkpoint', async () => {
    const journal = new Journal(directory, []);
    await journal.acquire();
    await journal.close();
    const other = new Journal(directory, []);
    await other.acquire();
    await other.close();
  });
});
