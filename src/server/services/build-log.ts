/**
 * Local build checkpoints and bounded live views of the private command logs.
 *
 * This is a line-by-line port of `src/autobench/web/build_log.py`. Two
 * properties are load-bearing:
 *
 *  - The record (`record.json`/`latest.json`) is the only durable state of a
 *    build operation. It is rewritten at every checkpoint (phase change, exit
 *    code, submission) so a restarted Web process can tell a live job from an
 *    interrupted one and offer `recover` again.
 *  - Passwords and multibyte characters can straddle two SSH reads, so the
 *    incremental decoder keeps incomplete UTF-8 bytes and the redactor keeps a
 *    trailing secret prefix until the next chunk arrives.
 *
 * The `controller.lock` flock is held from `attach()` until `finish()` exactly
 * like the Python controller, so a second Web process cannot replace a live
 * checkpoint or replay its log.
 */

import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { acquireFileLock, privateDir, type FileLock } from '../../core/storage/locks.js';

/** Maximum number of characters kept per phase for live views and the record. */
export const LIMIT = 32768;

const LOG_PHASES = new Set(['building', 'transferring', 'deploying']);
const RECORD_ID = /^[0-9a-f]{32}$/;
/** Bookkeeping fields that must not force a disk checkpoint. */
const NON_CHECKPOINT_FIELDS = new Set(['transferred', 'transfer_size', 'transfer_bytes']);
const EMPTY = Buffer.alloc(0);

/** Progress payload accepted by {@link Journal.progress}. */
export interface JournalProgress {
  chunk?: Buffer | null;
  exit_code?: number | null;
  phase?: string;
  submitted?: boolean;
  recoverable?: boolean;
  [key: string]: unknown;
}

/** Mutable details object shared with the operation record. */
export interface JournalDetails {
  phase: string;
  outputs: Record<string, string>;
  log_sizes?: Record<string, number>;
  exit_codes?: Record<string, number>;
  recoverable?: boolean;
  cancel_requested?: boolean;
  cancel_stage?: string;
  finished?: number;
  error_stage?: string;
  [key: string]: unknown;
}

/** The durable part of an operation record; the Web routes serialise it. */
export interface JournalRecord {
  id: string;
  kind?: string;
  run_id?: string | null;
  status: string;
  created: number;
  result: unknown;
  error: string | null;
  details: JournalDetails;
}

/**
 * Read the latest checkpoint of one build directory.
 *
 * A record still marked `running` belongs to a controller that exited without
 * finishing; it is reported as `stopped` so the UI offers a probe instead of
 * pretending the job is still tracked by this process.
 */
export function latest(directory: string): JournalRecord | null {
  let text: string;
  try {
    text = readFileSync(path.join(directory, 'latest.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = JSON.parse(text) as JournalRecord;
  if (record === null || typeof record !== 'object' || !RECORD_ID.test(String(record.id))) {
    throw new Error('构建记录 ID 无效');
  }
  if (record.status === 'running') {
    record.status = 'stopped';
    record.error = '控制服务已中断，请核实任务状态';
  }
  return record;
}

/**
 * Incremental UTF-8 decoder with `errors="replace"` semantics.
 *
 * `TextDecoder` with `stream: true` buffers an incomplete trailing sequence and
 * emits U+FFFD for genuinely invalid bytes, matching Python's incremental
 * decoder. `ignoreBOM` keeps a leading BOM instead of silently stripping it
 * (`utf-8` and `utf-8-sig` are different codecs).
 */
class IncrementalUtf8 {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

  decode(chunk: Buffer, final: boolean): string {
    return this.decoder.decode(chunk, { stream: !final });
  }

  reset(): void {
    void this.decoder.decode();
  }
}

/** Code-point length, matching Python's `len(str)` for strings. */
function charLength(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index) ?? 0;
    if (code > 0xffff) index += 1;
    count += 1;
  }
  return count;
}

/**
 * Split off a trailing prefix of any secret so the next chunk can complete it.
 *
 * Mirrors the Python loop: only prefixes shorter than the whole secret are
 * withheld, longest secret first.
 */
function splitAtSecretPrefix(
  text: string,
  secrets: string[][],
): {
  head: string;
  pending: string;
} {
  const chars = Array.from(text);
  let split = chars.length;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    const max = Math.min(secret.length - 1, chars.length);
    for (let n = max; n > 0; n -= 1) {
      if (endsWith(chars, secret, n)) {
        split = Math.min(split, chars.length - n);
        break;
      }
    }
  }
  return { head: chars.slice(0, split).join(''), pending: chars.slice(split).join('') };
}

function endsWith(chars: string[], pattern: string[], length: number): boolean {
  if (length <= 0 || length > chars.length || length > pattern.length) return false;
  const offset = chars.length - length;
  for (let index = 0; index < length; index += 1) {
    if (chars[offset + index] !== pattern[index]) return false;
  }
  return true;
}

/** Keep at most {@link LIMIT} characters of a phase log, counting code points. */
function appendTail(current: string, text: string): string {
  const combined = current + text;
  const chars = Array.from(combined);
  return chars.length <= LIMIT ? combined : chars.slice(-LIMIT).join('');
}

/** Structural equality, so `progress(sync={...})` checkpoints like Python's `!=`. */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (
    typeof left === 'object' &&
    left !== null &&
    !Array.isArray(left) &&
    typeof right === 'object' &&
    right !== null &&
    !Array.isArray(right)
  ) {
    const leftEntries = Object.entries(left);
    const rightRecord = right as Record<string, unknown>;
    if (leftEntries.length !== Object.keys(rightRecord).length) return false;
    return leftEntries.every(
      ([key, value]) => key in rightRecord && deepEqual(value, rightRecord[key]),
    );
  }
  return false;
}

/**
 * One build operation's checkpoint writer and live-log redactor.
 *
 * The lifecycle mirrors the Python controller:
 *
 *   const journal = new Journal(directory, secrets);
 *   await journal.acquire();          // exclusive controller.lock
 *   journal.attach(record);           // create the job directory + checkpoint
 *   ... progress()/log() calls ...
 *   await journal.finish();           // terminal checkpoint, release the lock
 */
export class Journal {
  /** When set, the first real output replaces the previous attempt's log. */
  replay = false;
  readonly directory: string;
  readonly secrets: string[];
  private readonly secretChars: string[][];
  private readonly decoder = new IncrementalUtf8();
  private pending = '';
  private record: JournalRecord | null = null;
  private details: JournalDetails | null = null;
  private job = '';
  private lock: FileLock | null = null;

  constructor(directory: string, secrets: Iterable<string>) {
    this.directory = privateDir(directory);
    const unique: string[] = [];
    for (const secret of secrets) {
      if (secret !== '' && !unique.includes(secret)) unique.push(secret);
    }
    unique.sort((left, right) => charLength(right) - charLength(left));
    this.secrets = unique;
    this.secretChars = unique.map((secret) => Array.from(secret));
  }

  /** True once the job directory and record exist. */
  get started(): boolean {
    return this.record !== null;
  }

  /** Acquire the cross-process controller lock; fails when another controls it. */
  async acquire(): Promise<void> {
    if (this.lock !== null) throw new Error('构建日志已启动');
    this.lock = await acquireFileLock(path.join(this.directory, 'controller.lock'));
  }

  /** Bind the live operation record, create the job directory and checkpoint. */
  attach(record: JournalRecord): void {
    if (this.lock === null) throw new Error('构建日志尚未启动');
    if (this.record !== null) throw new Error('构建日志已启动');
    this.record = record;
    this.details = record.details;
    this.job = privateDir(path.join(this.directory, record.id));
    this.save();
  }

  /** Details of the running record; throws before `attach()`. */
  get current(): JournalDetails {
    return this.requireDetails();
  }

  /**
   * Append one decoded chunk (or flush the pending character) to the phase log.
   *
   * The replay path exists for `recover`: the previous attempt's final output is
   * kept until real output arrives, at which point it is replaced wholesale.
   */
  log(chunk: Buffer = EMPTY, final = false): void {
    const details = this.requireDetails();
    const phase = String(details.phase);
    if (!LOG_PHASES.has(phase)) return;
    let text = this.pending + this.decoder.decode(chunk, final);
    this.pending = '';
    // A password or multibyte character can straddle two SSH reads.
    for (const secret of this.secrets) text = text.split(secret).join('********');
    if (!final) {
      const split = splitAtSecretPrefix(text, this.secretChars);
      text = split.head;
      this.pending = split.pending;
    }
    if (final) this.decoder.reset();
    const file = path.join(this.job, `${phase}.log`);
    const outputs = details.outputs;
    if (this.replay) {
      if (
        chunk.length === 0 &&
        final &&
        (details.recoverable === true || details.cancel_requested === true)
      ) {
        return;
      }
      this.replay = false;
      for (const key of Object.keys(outputs)) delete outputs[key];
      try {
        unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const fd = openSync(file, 'a', 0o600);
    let size: number;
    try {
      writeSync(fd, Buffer.from(text, 'utf8'));
      size = fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
    outputs[phase] = appendTail(outputs[phase] ?? '', text);
    details.log_sizes ??= {};
    details.log_sizes[phase] = size;
  }

  /**
   * Apply one progress update.
   *
   * `chunk` appends output. `exit_code` finalises the phase log and clears
   * `recoverable`; `submitted` marks the remote job recoverable; a phase switch
   * from transferring to deploying finalises the transfer log. Everything else
   * only reaches disk when a value actually changes, and transfer bookkeeping
   * never forces a checkpoint.
   */
  progress(update: JournalProgress): void {
    const details = this.requireDetails();
    const changes: Record<string, unknown> = { ...update };
    const chunk = changes['chunk'];
    delete changes['chunk'];
    const exitCode = changes['exit_code'];
    delete changes['exit_code'];
    if (chunk !== null && chunk !== undefined) {
      this.log(chunk as Buffer, false);
      return;
    }
    const phase = String(details.phase);
    if (phase === 'transferring' && changes['phase'] === 'deploying') this.log(EMPTY, true);
    if (exitCode !== null && exitCode !== undefined) {
      this.log(EMPTY, true);
      details.exit_codes ??= {};
      details.exit_codes[phase] = exitCode as number;
      changes['recoverable'] = false;
    }
    if (changes['submitted'] === true) changes['recoverable'] = true;
    const checkpoint =
      (exitCode !== null && exitCode !== undefined) ||
      Object.entries(changes).some(
        ([key, value]) => !NON_CHECKPOINT_FIELDS.has(key) && !deepEqual(value, details[key]),
      );
    Object.assign(details, changes);
    if (checkpoint) this.save();
  }

  /**
   * Flush the last output, record the terminal status and release the lock.
   *
   * The terminal status is supplied by the caller because the live operation
   * record is owned by the operation registry; the journal stores the same value
   * in its checkpoint so `latest()` reports the right state after a restart.
   */
  async finish(
    status: string,
    fields: { result?: unknown; error?: string | null } = {},
  ): Promise<void> {
    const lock = this.lock;
    if (lock === null) throw new Error('构建日志尚未启动');
    const record = this.record;
    if (record === null) {
      this.lock = null;
      await lock.release();
      throw new Error('构建日志尚未启动');
    }
    this.lock = null;
    const details = this.requireDetails();
    try {
      this.log(EMPTY, true);
      details.finished = Date.now() / 1000;
      record.status = status;
      record.result = fields.result ?? null;
      record.error = fields.error ?? null;
      if (status === 'failed') details.error_stage = String(details.phase);
      if (status === 'completed') details.phase = 'done';
      this.save();
    } finally {
      await lock.release();
    }
  }

  /** Release the controller lock without writing a terminal checkpoint. */
  async close(): Promise<void> {
    const lock = this.lock;
    this.lock = null;
    if (lock !== null) await lock.release();
  }

  private requireDetails(): JournalDetails {
    if (this.details === null) throw new Error('构建日志尚未启动');
    return this.details;
  }

  private save(): void {
    const record = this.record;
    if (record === null || this.job === '') throw new Error('构建日志尚未启动');
    // 原子替换：崩溃时旧记录保持完整，绝不会留下被截断的 checkpoint。
    const temporary = path.join(this.job, 'record.tmp');
    const text = JSON.stringify(record);
    for (const target of [
      path.join(this.job, 'record.json'),
      path.join(this.directory, 'latest.json'),
    ]) {
      writeFileSync(temporary, text);
      renameSync(temporary, target);
    }
  }
}
