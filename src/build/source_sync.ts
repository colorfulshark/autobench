/**
 * Filtered, incremental source transfers over the builder's authenticated SSH
 * connection.
 *
 * This is the TypeScript port of `src/autobench/source_sync.py`. Two details are
 * especially important and easy to get wrong:
 *
 *  - The manifest carries `st_mtime_ns` values. Those are larger than
 *    `Number.MAX_SAFE_INTEGER`, so they are kept as `bigint` and written with
 *    `stringifyJsonLossless`; otherwise every unchanged file looks modified on
 *    the next sync.
 *  - `rsync` must not open a second, unauthenticated SSH connection. The local
 *    rsync process spawns a small Node helper as its "remote shell"; the helper
 *    hands rsync's two pipes to this process over unix sockets, and this process
 *    bridges them onto an exec channel of the already authenticated
 *    `SshConnection`.
 */

import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Cancelled, RemoteError } from '../shared/errors.js';
import { parseJsonLossless, stringifyJsonLossless } from '../shared/json.js';
import { shellJoin, shellQuote } from '../shared/shell.js';
import type { SftpSession, SshConnection } from '../ssh/client.js';

export type SyncMethod = 'rsync' | 'git' | 'scp';
export type SyncEntryKind = 'dir' | 'file' | 'link';

/**
 * One manifest entry: `[kind, mode, mtime_ns, value]`, mirroring the Python
 * tuple. `value` is the blob SHA-256 for files, the link target for links and an
 * empty string for directories. `mtime_ns` is `null` when the remote builder
 * detected that the previous build changed the file.
 */
export type SyncEntry = [SyncEntryKind, number, bigint | null, string];

/** `changed` maps a source-relative path to `[byte length, blob SHA-256]`. */
export type ChangedFile = [length: number, sha256: string];

export interface Manifest {
  id: string | null;
  files: Record<string, SyncEntry>;
}

export interface SyncStats {
  files: number;
  bytes: number;
  removed: number;
}

export interface InventoryResult {
  changed: Map<string, ChangedFile>;
  stats: SyncStats;
  commit: string | null;
}

export interface InventoryOptions {
  signal?: AbortSignal;
  requireCleanGit?: boolean;
}

/** Subset of the Python `Software` model that source sync needs. */
export interface SyncSoftware {
  sync_method: SyncMethod;
  excludes: string[];
}

/** Reply of the remote `prepare` action, see `build_worker.rpc`. */
export interface PrepareInfo {
  tools: string[];
  dirty: boolean;
  manifest: boolean;
}

export interface SyncProgress {
  sync?: SyncStats;
  git_commit?: string | null;
  transfer_size?: number;
  transferred?: number;
}

export type ProgressReporter = (update: SyncProgress) => void;

export interface TransferOptions {
  requireCleanGit?: boolean;
  signal?: AbortSignal;
}

/** The performance agent can commit its edits and request a new build. */
export class UncommittedChanges extends RemoteError {}

const HASH_CHUNK = 262_144;
const RSYNC_HANDSHAKE_TIMEOUT_MS = 15_000;

function posixJoin(...parts: string[]): string {
  return path.posix.join(...parts);
}

function posixDirname(relative: string): string {
  const index = relative.lastIndexOf('/');
  return index < 0 ? '.' : relative.slice(0, index) || '/';
}

/** POSIX `normpath`, matching `os.path.normpath`. */
export function posixNormpath(input: string): string {
  if (input === '') return '.';
  const absolute = input.startsWith('/');
  const out: string[] = [];
  for (const part of input.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      const last = out[out.length - 1];
      if (last !== undefined && last !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(part);
  }
  const joined = out.join('/');
  if (absolute) return `/${joined}`;
  return joined === '' ? '.' : joined;
}

/**
 * Reject link values that escape the source tree. Mirrors
 * `build_worker.validate_link`, which the remote unpacker re-runs.
 */
export function validateLink(name: string, value: string): void {
  const dest = posixNormpath(path.posix.join(posixDirname(name), value));
  if (path.posix.isAbsolute(value) || dest === '..' || dest.startsWith('../')) {
    throw new RemoteError('符号链接指向源码目录外，请排除此路径：' + name);
  }
}

function escapeRegExp(character: string): string {
  return character.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Port of Python 3.12 `fnmatch.translate`, which is what `fnmatch.fnmatchcase`
 * compiles. The bracket-expression handling is subtle (range merging, escaping
 * of set operators, negated classes), so it is copied step by step rather than
 * approximated.
 */
function translatePattern(pattern: string): string {
  let res = '';
  const n = pattern.length;
  let i = 0;
  while (i < n) {
    const c = pattern[i] ?? '';
    i += 1;
    if (c === '*') {
      res += '.*';
    } else if (c === '?') {
      res += '.';
    } else if (c === '[') {
      let j = i;
      if (j < n && pattern[j] === '!') j += 1;
      if (j < n && pattern[j] === ']') j += 1;
      while (j < n && pattern[j] !== ']') j += 1;
      if (j >= n) {
        res += '\\[';
        continue;
      }
      let stuff = pattern.slice(i, j);
      if (!stuff.includes('-')) {
        stuff = stuff.replace(/\\/g, '\\\\');
      } else {
        const chunks: string[] = [];
        let k = pattern[i] === '!' ? i + 2 : i + 1;
        for (;;) {
          const found = pattern.indexOf('-', k);
          if (found < 0 || found >= j) break;
          chunks.push(pattern.slice(i, found));
          i = found + 1;
          k = found + 3;
        }
        const chunk = pattern.slice(i, j);
        if (chunk !== '') chunks.push(chunk);
        else if (chunks.length > 0) chunks[chunks.length - 1] += '-';
        // Remove empty ranges: they are invalid in a regular expression.
        for (let index = chunks.length - 1; index > 0; index -= 1) {
          const previous = chunks[index - 1] ?? '';
          const current = chunks[index] ?? '';
          if ((previous.slice(-1) || '') > (current[0] ?? '')) {
            chunks[index - 1] = previous.slice(0, -1) + current.slice(1);
            chunks.splice(index, 1);
          }
        }
        stuff = chunks.map((piece) => piece.replace(/\\/g, '\\\\').replace(/-/g, '\\-')).join('-');
      }
      // Escape set operations (`&&`, `~~` and `||`).
      stuff = stuff.replace(/([&~|])/g, '\\$1');
      i = j + 1;
      if (stuff === '') {
        res += '(?!)';
      } else if (stuff === '!') {
        res += '.';
      } else {
        if (stuff[0] === '!') {
          // `[!...]` becomes `[^...]`. Python's `re` accepts a leading `]` inside
          // a class, while JavaScript closes the (possibly empty) class there,
          // so escape it for the JS engine.
          stuff = '^' + stuff.slice(1);
          if (stuff[1] === ']') stuff = '^\\' + stuff.slice(1);
        } else if (stuff[0] === '^' || stuff[0] === '[' || stuff[0] === ']') {
          // `^` and `[` are literal characters here, as are leading `]`s.
          stuff = '\\' + stuff;
        }
        res += `[${stuff}]`;
      }
    } else {
      res += escapeRegExp(c);
    }
  }
  return res;
}

/** Python `fnmatch.fnmatchcase`: `*` and `?` also match `/`, no case folding. */
export function fnmatchCase(name: string, pattern: string): boolean {
  // Python wraps the translation in `(?s:...)\Z`, i.e. dot-all and absolute end.
  return new RegExp(`^(?:${translatePattern(pattern)})$`, 's').test(name);
}

/** Python `PurePath.name`: `'a/b'` → `'b'`, `'.'` → `''`, `'/'` → `''`. */
function pyName(relative: string): string {
  const trimmed = relative.replace(/\/+$/, '');
  if (trimmed === '' || trimmed === '.') return '';
  const index = trimmed.lastIndexOf('/');
  return index < 0 ? trimmed : trimmed.slice(index + 1);
}

/** Python's default string order (Unicode code points), not UTF-16 order. */
export function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const ca = (a[index] ?? '').codePointAt(0) ?? 0;
    const cb = (b[index] ?? '').codePointAt(0) ?? 0;
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return a.length - b.length;
}

function splitNul(buffer: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0) {
      out.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  if (start < buffer.length) out.push(buffer.subarray(start));
  return out;
}

function normalizeMtime(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  throw new RemoteError('远端构建清单包含无效的 mtime');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEntry(name: string, raw: unknown): SyncEntry {
  if (!Array.isArray(raw) || raw.length !== 4) {
    throw new RemoteError(`远端构建清单条目无效：${name}`);
  }
  const [kind, mode, mtime, value] = raw as [unknown, unknown, unknown, unknown];
  if (kind !== 'dir' && kind !== 'file' && kind !== 'link') {
    throw new RemoteError(`远端构建清单条目无效：${name}`);
  }
  if (typeof mode !== 'number' || typeof value !== 'string') {
    throw new RemoteError(`远端构建清单条目无效：${name}`);
  }
  return [kind, mode, normalizeMtime(mtime), value];
}

/** Read a gzip-compressed build manifest; a missing file means "first build". */
export function readManifest(file: string): Manifest {
  if (!existsSync(file))
    return { id: null, files: Object.create(null) as Record<string, SyncEntry> };
  let parsed: unknown;
  try {
    parsed = parseJsonLossless(gunzipSync(readFileSync(file)).toString('utf8'));
  } catch (error) {
    throw new RemoteError(`远端构建清单无法解码：${String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new RemoteError('远端构建清单格式无效');
  const id = typeof parsed['id'] === 'string' ? parsed['id'] : null;
  const files: Record<string, SyncEntry> = Object.create(null) as Record<string, SyncEntry>;
  const rawFiles = parsed['files'];
  if (rawFiles !== null && rawFiles !== undefined) {
    if (!isPlainObject(rawFiles)) throw new RemoteError('远端构建清单格式无效');
    for (const [name, entry] of Object.entries(rawFiles)) files[name] = parseEntry(name, entry);
  }
  return { id, files };
}

function writeManifest(
  file: string,
  base: string | null,
  runId: string,
  files: Record<string, SyncEntry>,
  changed: string[],
  method: SyncMethod,
): void {
  const payload = { base, id: runId, files, changed, method };
  writeFileSync(file, gzipSync(Buffer.from(stringifyJsonLossless(payload), 'utf8'), { level: 1 }));
}

function entryEquals(previous: SyncEntry | undefined, current: SyncEntry): boolean {
  if (previous === undefined) return false;
  return (
    previous[0] === current[0] &&
    previous[1] === current[1] &&
    normalizeMtime(previous[2]) === normalizeMtime(current[2]) &&
    previous[3] === current[3]
  );
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (isAborted(signal)) throw new Cancelled('源码同步已取消');
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Git helper mirroring `source_sync.git`; failures become `RemoteError`. */
export function git(source: string, args: string[], data?: Buffer): Buffer {
  const result = spawnSync('git', args, {
    cwd: source,
    ...(data === undefined ? {} : { input: data }),
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error !== undefined && result.error !== null) {
    throw new RemoteError('无法读取本机 Git 提交：' + String(result.error.message).slice(-1024));
  }
  if (result.status !== 0) {
    throw new RemoteError('无法读取本机 Git 提交：' + result.stderr.toString('utf8').slice(-1024));
  }
  return result.stdout;
}

function headOf(source: string): string {
  return git(source, ['rev-parse', '--verify', 'HEAD^{commit}']).toString('utf8').trim();
}

function showPrefix(source: string): string {
  const text = git(source, ['rev-parse', '--show-prefix']).toString('utf8');
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/**
 * Require committed performance edits and pin the revision used by
 * `gitEntries`.
 */
export function cleanHead(source: string, ignored: (relative: string) => boolean): string {
  let commit: string;
  try {
    commit = headOf(source);
  } catch {
    throw new UncommittedChanges('Git 同步需要有效的 HEAD，请检查仓库并提交修改后重试。');
  }
  // Porcelain paths are repository-relative even for a source subdirectory.
  const prefix = showPrefix(source);
  const status = git(source, [
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    '--',
    '.',
  ]);
  for (const record of splitNul(status)) {
    if (record.length === 0) continue;
    const raw = record.subarray(3).toString('utf8');
    const relative = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const name = relative === '' ? '.' : relative;
    if (!ignored(name) && !pathParents(name).some((parent) => ignored(parent))) {
      throw new UncommittedChanges(
        `Git 同步范围内有未提交的修改（${name}）。请核对并提交本次修改后重试，不要代为提交无关改动。`,
      );
    }
  }
  if (headOf(source) !== commit) {
    throw new UncommittedChanges('检查期间 HEAD 已变化，请核对源码后重试。');
  }
  return commit;
}

/** Python `Path.parents`, in pathlib order (`a/b` → `a`, `.`). */
function pathParents(relative: string): string[] {
  const parts = relative.split('/').filter((part) => part !== '');
  if (parts.length === 0) return relative === '.' ? [] : [];
  const out: string[] = [];
  for (let index = parts.length - 1; index >= 1; index -= 1) {
    out.push(parts.slice(0, index).join('/'));
  }
  out.push('.');
  return out;
}

/** Python `list(reversed(path.parents))[1:]`, without the `.` entry. */
function relativeParents(relative: string): string[] {
  const parts = relative.split('/').filter((part) => part !== '');
  const out: string[] = [];
  for (let index = 1; index < parts.length; index += 1) {
    out.push(parts.slice(0, index).join('/'));
  }
  return out;
}

type RawEntry = [name: string, entry: SyncEntry, length: number];

/**
 * Only selected Git blobs cross the connection. Never push repository history,
 * remotes, credentials, untracked files or changes from the index/worktree.
 */
export async function* gitEntries(
  source: string,
  ignored: (relative: string) => boolean,
  previous: Record<string, SyncEntry>,
  commit: string,
): AsyncGenerator<RawEntry> {
  const tree = git(source, ['ls-tree', '-rzl', commit, '--', '.']);
  const directories = new Set<string>();
  const links: Array<[string, string]> = [];
  const now = BigInt(Date.now()) * 1_000_000n;
  for (const record of splitNul(tree)) {
    if (record.length === 0) continue;
    const tab = record.indexOf(9);
    if (tab < 0) throw new RemoteError('无法读取本机 Git 提交：ls-tree 输出无效');
    const header = record.subarray(0, tab).toString('utf8').split(/\s+/);
    const mode = header[0] ?? '';
    const kind = header[1] ?? '';
    const oid = header[2] ?? '';
    const sizeText = header[3] ?? '';
    if (mode === '' || kind === '' || oid === '' || sizeText === '') {
      throw new RemoteError('无法读取本机 Git 提交：ls-tree 输出无效');
    }
    const name = record.subarray(tab + 1).toString('utf8');
    const parents = relativeParents(name);
    if (ignored(name) || parents.some((parent) => ignored(parent))) continue;
    if (kind !== 'blob') {
      throw new RemoteError(`Git 同步不包含子模块，请排除此路径或使用 rsync：${name}`);
    }
    for (const parent of parents) {
      if (directories.has(parent)) continue;
      directories.add(parent);
      yield [parent, ['dir', 0o755, 0n, ''], 0];
    }
    if (mode === '120000') {
      links.push([name, oid]);
      continue;
    }
    const old = previous[name];
    const mtime = old !== undefined && old[3] === oid && old[2] ? old[2] : now;
    yield [name, ['file', Number.parseInt(mode, 8) & 0o777, mtime, oid], Number(sizeText)];
    await yieldToEventLoop();
  }
  if (links.length === 0) return;
  const blobs = git(
    source,
    ['cat-file', '--batch'],
    Buffer.from(links.map(([, oid]) => `${oid}\n`).join(''), 'utf8'),
  );
  let offset = 0;
  for (const [name] of links) {
    const end = blobs.indexOf(10, offset);
    if (end < 0) throw new RemoteError('无法读取本机 Git 提交：cat-file 输出无效');
    const header = blobs.subarray(offset, end).toString('utf8').split(/\s+/);
    const length = Number(header[2]);
    if (!Number.isFinite(length) || length < 0) {
      throw new RemoteError('无法读取本机 Git 提交：cat-file 输出无效');
    }
    const target = blobs.subarray(end + 1, end + 1 + length).toString('utf8');
    offset = end + length + 2;
    const old = previous[name];
    const mtime = old !== undefined && old[3] === target && old[2] ? old[2] : now;
    yield [name, ['link', 0o777, mtime, target], 0];
    await yieldToEventLoop();
  }
}

/**
 * Python's `Path.resolve(strict=False)`: resolve every symlink component even
 * when its target does not exist, then append the remaining components. A plain
 * `realpathSync` cannot do this because a dangling link throws instead of being
 * followed.
 */
function resolveNonStrict(target: string): string {
  let current = path.resolve(target);
  for (let hops = 0; hops < 40; hops += 1) {
    const parts = current.split('/').filter((part) => part !== '');
    const built: string[] = [];
    let followed = false;
    for (let index = 0; index < parts.length; index += 1) {
      const candidate = '/' + [...built, parts[index] ?? ''].join('/');
      let info;
      try {
        info = lstatSync(candidate);
      } catch {
        built.push(parts[index] ?? '');
        continue;
      }
      if (info.isSymbolicLink()) {
        const link = readlinkSync(candidate);
        const base = '/' + built.join('/');
        const rest = parts.slice(index + 1);
        current = rest.length > 0 ? path.resolve(base, link, ...rest) : path.resolve(base, link);
        followed = true;
        break;
      }
      built.push(parts[index] ?? '');
    }
    if (!followed) return current;
  }
  return current;
}

function isWithin(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

async function hashFile(file: string, checkCancel: () => void): Promise<string> {
  const descriptor = openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(HASH_CHUNK);
    for (;;) {
      checkCancel();
      const read = readSync(descriptor, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      await yieldToEventLoop();
    }
    return hash.digest('hex');
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Recursively scan the working tree. `.git`, protected paths and exclude
 * patterns are skipped; links must point inside the source tree.
 */
export async function* worktreeEntries(
  source: string,
  ignored: (relative: string) => boolean,
  checkCancel: () => void,
): AsyncGenerator<RawEntry> {
  const root = path.resolve(source);
  async function* scan(parent: string): AsyncGenerator<RawEntry> {
    const names = readdirSync(parent).sort(compareCodePoints);
    for (const name of names) {
      checkCancel();
      const absolute = path.join(parent, name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (ignored(relative)) continue;
      const info = lstatSync(absolute, { bigint: true });
      let kind: SyncEntryKind;
      let value = '';
      let size = 0;
      if (info.isSymbolicLink()) {
        kind = 'link';
        value = readlinkSync(absolute);
        if (!isWithin(resolveNonStrict(absolute), root)) {
          throw new RemoteError(`符号链接指向源码目录外，请排除此路径：${relative}`);
        }
      } else if (info.isDirectory()) {
        kind = 'dir';
      } else if (info.isFile()) {
        kind = 'file';
        size = Number(info.size);
        value = await hashFile(absolute, checkCancel);
      } else {
        throw new RemoteError(`不支持此文件类型，请排除此路径：${relative}`);
      }
      yield [relative, [kind, Number(info.mode & 0o777n), info.mtimeNs, value], size];
      if (kind === 'dir') {
        await yieldToEventLoop();
        yield* scan(absolute);
      }
    }
  }
  yield* scan(root);
}

/** `shutil.which`: PATH lookup restricted to executable regular files. */
export function whichTool(name: string): string | null {
  const search = process.env.PATH ?? '';
  for (const directory of search.split(path.delimiter)) {
    if (directory === '') continue;
    const candidate = path.join(directory, name);
    try {
      const info = statSync(candidate, { bigint: true });
      if (info.isFile() && Number(info.mode & 0o111n) !== 0) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

/**
 * Build the diff against the previous manifest, then write `next.gz`.
 *
 * Returns the files whose content must cross the connection, the sync stats and
 * the pinned Git commit (git method only).
 */
export async function inventory(
  source: string,
  directory: string,
  runId: string,
  excludes: string[],
  protectedPaths: Iterable<string>,
  dirty: boolean,
  method: SyncMethod,
  options: InventoryOptions = {},
): Promise<InventoryResult> {
  const previous = readManifest(path.join(directory, 'manifest.gz'));
  const old = previous.files;
  const patterns = excludes
    .filter((pattern) => pattern.trim() !== '')
    .map((pattern) => pattern.replace(/\/+$/, ''));
  const protectedSet = new Set(protectedPaths);
  const signal = options.signal;

  const checkCancel = (): void => {
    throwIfAborted(signal);
  };

  const ignored = (relative: string): boolean => {
    checkCancel();
    if (pyName(relative) === '.git') return true;
    if (protectedSet.has(path.join(source, relative))) return true;
    return patterns.some((pattern) =>
      fnmatchCase(pattern.includes('/') ? relative : pyName(relative), pattern),
    );
  };

  let commit: string | null = null;
  let entries: AsyncGenerator<RawEntry>;
  if (method === 'git') {
    commit = options.requireCleanGit ? cleanHead(source, ignored) : headOf(source);
    entries = gitEntries(source, ignored, old, commit);
  } else {
    entries = worktreeEntries(source, ignored, checkCancel);
  }

  const files: Record<string, SyncEntry> = Object.create(null) as Record<string, SyncEntry>;
  const changed = new Map<string, ChangedFile>();
  let size = 0;
  let count = 0;
  for await (const [name, entry, length] of entries) {
    if (entry[0] === 'link') validateLink(name, entry[3]);
    files[name] = entry;
    if (entry[0] !== 'dir' && (dirty || !entryEquals(old[name], entry))) {
      count += 1;
      if (entry[0] === 'file') {
        changed.set(name, [length, entry[3]]);
        size += length;
      }
    }
  }
  checkCancel();
  writeManifest(
    path.join(directory, 'next.gz'),
    previous.id,
    runId,
    files,
    [...changed.keys()],
    method,
  );
  let removed = 0;
  for (const name of Object.keys(old)) if (!(name in files)) removed += 1;
  return { changed, stats: { files: count, bytes: size, removed }, commit };
}

interface LocalChild {
  child: ChildProcess;
  stdout: Readable | null;
  stderr: () => string;
  wait: () => Promise<number | null>;
  kill: () => void;
}

function collectStream(stream: Readable | null): { text: () => string } {
  const chunks: Buffer[] = [];
  stream?.on('data', (chunk: Buffer) => chunks.push(chunk));
  return { text: () => Buffer.concat(chunks).toString('utf8') };
}

/** Spawn a local helper in its own process group so cancellation can kill it. */
function spawnLocalHelper(
  argv: string[],
  options: { cwd: string; stdinFile?: string; pipeStdout?: boolean; signal?: AbortSignal },
): LocalChild {
  throwIfAborted(options.signal);
  // `spawn` accepts an open descriptor (or 'pipe'/'ignore') for a stdio entry;
  // a plain path string is rejected by Node.
  const stdinDescriptor = options.stdinFile === undefined ? null : openSync(options.stdinFile, 'r');
  const child = spawn(argv[0] ?? '', argv.slice(1), {
    cwd: options.cwd,
    detached: true,
    stdio: [
      stdinDescriptor ?? 'ignore',
      options.pipeStdout === true ? 'pipe' : 'ignore',
      'pipe',
    ] as StdioOptions,
  });
  if (stdinDescriptor !== null) closeSync(stdinDescriptor);
  const error = collectStream(child.stderr);
  let killed = false;
  const kill = (): void => {
    if (killed) return;
    killed = true;
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    }
  };
  const onAbort = (): void => {
    kill();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', (cause: Error) => {
      options.signal?.removeEventListener('abort', onAbort);
      kill();
      reject(new RemoteError(`${argv[0] ?? 'process'} 同步失败：${cause.message}`));
    });
    child.once('close', (code: number | null) => {
      options.signal?.removeEventListener('abort', onAbort);
      resolve(code);
    });
  });
  // A rejection is surfaced through `wait()`; never leave it unhandled.
  void exit.catch(() => undefined);
  return {
    child,
    stdout: options.pipeStdout === true ? child.stdout : null,
    stderr: error.text,
    wait: async () => {
      if (isAborted(options.signal)) {
        kill();
        throw new Cancelled('源码同步已取消');
      }
      const code = await exit;
      if (isAborted(options.signal)) {
        kill();
        throw new Cancelled('源码同步已取消');
      }
      return code;
    },
    kill,
  };
}

function processFailure(program: string, stderr: string): RemoteError {
  return new RemoteError(`${program} 同步失败：` + stderr.slice(-2048));
}

const RSYNC_HELPER = `import net from 'node:net';
// rsync remote shell: argv is [node, helper, dataSocket, controlSocket, host, rsync, --server, ...]
const dataPath = process.argv[2];
const controlPath = process.argv[3];
const remoteArgv = process.argv.slice(5);
let status = null;
let dataEnded = false;
let stdoutFlushed = false;
let exiting = false;
function maybeExit() {
  if (exiting) return;
  if (status === null || !dataEnded || !stdoutFlushed) return;
  exiting = true;
  process.exitCode = status === '1' ? 0 : 1;
  control.destroy();
  data.destroy();
  process.stdin.destroy();
}
// The control socket reports the remote exit status once the channel closes.
const control = net.connect({ path: controlPath, allowHalfOpen: true });
control.setEncoding('latin1');
control.on('data', (chunk) => {
  for (const character of chunk) if (character === '1' || character === '0') status = character;
  maybeExit();
});
control.on('end', () => { if (status === null) status = '0'; maybeExit(); });
control.on('error', () => { if (status === null) status = '0'; maybeExit(); });
const data = net.connect({ path: dataPath, allowHalfOpen: true });
data.on('connect', () => {
  data.write(JSON.stringify(remoteArgv) + '\\n');
  process.stdin.pipe(data);
  data.on('data', (chunk) => {
    if (!process.stdout.write(chunk)) {
      data.pause();
      process.stdout.once('drain', () => data.resume());
    }
  });
  data.on('end', () => {
    dataEnded = true;
    process.stdout.end(() => { stdoutFlushed = true; maybeExit(); });
  });
});
data.on('error', () => { process.exitCode = 1; process.exit(1); });
`;

interface RsyncHandshake {
  socket: net.Socket;
  argv: string[];
  remainder: Buffer;
}

function waitForHandshake(
  server: net.Server,
  child: LocalChild,
  signal: AbortSignal | undefined,
): Promise<RsyncHandshake | null> {
  return new Promise<RsyncHandshake | null>((resolve, reject) => {
    let socket: net.Socket | null = null;
    let settled = false;
    const settle = (value: RsyncHandshake | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket?.destroy();
      reject(error);
    };
    const timer = setTimeout(() => settle(null), RSYNC_HANDSHAKE_TIMEOUT_MS);
    const onAbort = (): void => fail(new Cancelled('源码同步已取消'));
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      server.removeListener('connection', onConnection);
      child.child.removeListener('close', onClose);
    };
    const onClose = (): void => settle(null);
    const onConnection = (connection: net.Socket): void => {
      socket = connection;
      const chunks: Buffer[] = [];
      let total = 0;
      const onData = (chunk: Buffer): void => {
        chunks.push(chunk);
        total += chunk.length;
        const buffer = Buffer.concat(chunks, total);
        const newline = buffer.indexOf(10);
        if (newline < 0) return;
        // rsync starts its binary protocol immediately after the helper relays
        // the argv line. Pause before detaching so no protocol byte is lost
        // before the bridge attaches its own listener.
        connection.pause();
        connection.removeListener('data', onData);
        let argv: string[];
        try {
          const parsed: unknown = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
          if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
            throw new Error('invalid argv');
          }
          argv = parsed as string[];
        } catch {
          fail(new RemoteError('rsync 未返回有效的远端命令'));
          return;
        }
        settle({ socket: connection, argv, remainder: buffer.subarray(newline + 1) });
      };
      connection.on('data', onData);
      connection.once('error', () => fail(new RemoteError('rsync 本地桥接连接中断')));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    server.once('connection', onConnection);
    child.child.once('close', onClose);
  });
}

interface ChannelClose {
  code: number | null;
  stderr: string;
}

function channelExit(
  channel: Awaited<ReturnType<SshConnection['openChannel']>>,
  stderr: { text: () => string },
  signal: AbortSignal | undefined,
): Promise<ChannelClose> {
  return new Promise<ChannelClose>((resolve) => {
    let code: number | null = null;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      // Let stderr data events already queued for this tick drain first.
      setImmediate(() => resolve({ code, stderr: stderr.text() }));
    };
    const onAbort = (): void => {
      channel.close();
      finish();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    // SSH sends `exit-status` after the last stdout byte, but the channel
    // `close` event is not guaranteed for every server implementation (the
    // AsyncSSH test fixture closes without it for some helpers). The exit
    // status is therefore the completion signal.
    channel.once('exit', (exitCode: number | null) => {
      code = exitCode;
      finish();
    });
    channel.once('close', () => {
      finish();
    });
    channel.once('error', () => {
      finish();
    });
  });
}

function closeQuietly(value: { destroy?: () => void; close?: () => void } | null): void {
  if (value === null) return;
  try {
    if (typeof value.close === 'function') value.close();
    else if (typeof value.destroy === 'function') value.destroy();
  } catch {
    // Already closed.
  }
}

/**
 * Bridge the local rsync's remote shell onto the authenticated connection.
 *
 * rsync invokes the helper as `node <helper> <dataSocket> <controlSocket> <host>
 * rsync --server ...`; the helper forwards the `rsync --server` argv to us, then
 * relays binary stdin/stdout. We open an exec channel on the existing
 * `SshConnection`, pipe the channel's stdout into the data socket and the data
 * socket into the channel's stdin (Buffer-only, no encoding), and report the
 * remote exit status back through the control socket.
 */
export async function rsyncTransfer(
  connection: SshConnection,
  source: string,
  job: string,
  changed: Map<string, ChangedFile>,
  directory: string,
  progress: ProgressReporter,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const listing = path.join(directory, 'paths');
  const chunks: Buffer[] = [];
  for (const name of changed.keys()) {
    chunks.push(Buffer.from('./', 'utf8'), Buffer.from(name, 'utf8'), Buffer.from([0]));
  }
  writeFileSync(listing, Buffer.concat(chunks));

  const socketDirectory = mkdtempSync(path.join(tmpdir(), 'ab-rsync-'));
  const dataPath = path.join(socketDirectory, 'data.sock');
  const controlPath = path.join(socketDirectory, 'control.sock');
  const helperPath = path.join(socketDirectory, 'rsh.mjs');
  writeFileSync(helperPath, RSYNC_HELPER);

  const controlHolder: { socket: net.Socket | null } = { socket: null };
  let dataSocket: net.Socket | null = null;
  const dataServer = net.createServer();
  const controlServer = net.createServer((socket) => {
    controlHolder.socket = socket;
    socket.on('error', () => undefined);
  });
  let child: LocalChild | null = null;
  let channel: Awaited<ReturnType<SshConnection['openChannel']>> | null = null;
  try {
    await listen(dataServer, dataPath);
    await listen(controlServer, controlPath);

    const remoteShell = shellJoin([process.execPath, helperPath, dataPath, controlPath]);
    const local = spawnLocalHelper(
      [
        'rsync',
        '--from0',
        `--files-from=${listing}`,
        '--out-format=%i %l %b',
        '--outbuf=L',
        '-e',
        remoteShell,
        './',
        'builder:./',
      ],
      { cwd: source, pipeStdout: true, signal },
    );
    child = local;
    if (local.stdout !== null) {
      let pending = '';
      let total = 0;
      local.stdout.on('data', (chunk: Buffer) => {
        if (signal?.aborted) return;
        pending += chunk.toString('utf8');
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const fields = line.trim().split(/\s+/);
          if (
            fields.length === 3 &&
            (fields[0] ?? '')[1] === 'f' &&
            /^\d+$/.test(fields[1] ?? '')
          ) {
            total += Number(fields[1]);
            progress({ transferred: total });
          }
        }
      });
    }

    const handshake = await waitForHandshake(dataServer, local, signal);
    if (handshake === null) {
      throwIfAborted(signal);
      const code = await local.wait();
      if (code !== 0) throw processFailure('rsync', local.stderr());
      throw new RemoteError('rsync 未返回有效的远端命令');
    }
    const { socket, argv, remainder } = handshake;
    dataSocket = socket;
    if (argv[0] !== 'rsync' || argv[1] !== '--server') {
      throw new RemoteError('rsync 未返回有效的远端命令');
    }
    const command = `cd ${shellQuote(posixJoin(job, 'incoming'))} && ${shellJoin(argv)}`;
    throwIfAborted(signal);
    channel = await connection.openChannel(command);
    const remote = channel;
    const remoteExit = channelExit(remote, collectStream(remote.stderr), signal);
    remote.on('error', () => undefined);
    throwIfAborted(signal);

    let remoteEnded = false;
    const endRemote = (): void => {
      if (remoteEnded) return;
      remoteEnded = true;
      remote.end();
    };
    socket.on('data', (chunk: Buffer) => {
      if (!remote.write(chunk)) {
        socket.pause();
        remote.once('drain', () => socket.resume());
      }
    });
    socket.on('end', endRemote);
    socket.on('close', endRemote);
    // The remote rsync half of the protocol is done once its stdout ends. Close
    // our write side of the data socket so the helper can flush rsync's output
    // and exit; otherwise the local rsync waits forever for EOF on its stdin.
    const endData = (): void => {
      if (!socket.writableEnded) socket.end();
    };
    remote.on('end', endData);
    remote.on('close', endData);
    socket.on('error', () => failSocket(remote));
    if (remainder.length > 0) {
      if (!remote.write(remainder)) await once(remote, 'drain');
    }
    // Only now let the buffered rsync protocol bytes flow.
    socket.resume();
    remote.on('data', (chunk: Buffer) => {
      if (!socket.write(chunk)) {
        remote.pause();
        socket.once('drain', () => remote.resume());
      }
    });

    const closed = await remoteExit;
    endData();
    throwIfAborted(signal);
    if (closed.code !== 0) {
      throw new RemoteError('远端 rsync 失败：' + closed.stderr.slice(-2048));
    }
    controlHolder.socket?.write('1');
    const code = await local.wait();
    throwIfAborted(signal);
    if (code !== 0) throw processFailure('rsync', local.stderr());
  } finally {
    closeQuietly(channel);
    child?.kill();
    dataSocket?.destroy();
    controlHolder.socket?.destroy();
    dataServer.close();
    controlServer.close();
    rmSync(socketDirectory, { recursive: true, force: true });
  }
}

function failSocket(remote: Writable): void {
  try {
    (remote as Writable & { end: () => void }).end();
  } catch {
    // The channel may already be gone.
  }
}

function listen(server: net.Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });
}

/** Transfer only the changed blobs as a Git pack, unpacked by the remote. */
export async function gitTransfer(
  connection: SshConnection,
  source: string,
  job: string,
  changed: Map<string, ChangedFile>,
  directory: string,
  commit: string | null,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const ids = path.join(directory, 'objects');
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const [, sha] of changed.values()) {
    if (seen.has(sha)) continue;
    seen.add(sha);
    unique.push(sha);
  }
  writeFileSync(ids, unique.map((oid) => `${oid}\n`).join(''));
  const format = commit !== null && commit.length === 64 ? '--object-format=sha256' : '';
  const command = `cd ${shellQuote(posixJoin(job, 'incoming'))} && git init --quiet --bare ${format} . && git unpack-objects -q`;
  const child = spawnLocalHelper(['git', 'pack-objects', '--stdout', '--quiet'], {
    cwd: source,
    stdinFile: ids,
    pipeStdout: true,
    signal,
  });
  // `pack-objects` writes its pack and exits almost immediately, while opening
  // the SSH channel is asynchronous. Attach a paused relay synchronously so the
  // pack stays buffered until the channel is ready; piping later would miss the
  // bytes a short-lived child already emitted.
  const relay = new PassThrough();
  const packOutput = child.stdout;
  if (packOutput !== null) packOutput.pipe(relay);
  relay.pause();
  let channel: Awaited<ReturnType<SshConnection['openChannel']>> | null = null;
  try {
    throwIfAborted(signal);
    channel = await connection.openChannel(command);
    const remote = channel;
    remote.on('error', () => undefined);
    throwIfAborted(signal);
    const remoteExit = channelExit(remote, collectStream(remote.stderr), signal);
    relay.pipe(remote);
    const closed = await remoteExit;
    throwIfAborted(signal);
    if (closed.code !== 0) {
      throw new RemoteError('远端 Git 接收对象失败：' + closed.stderr.slice(-2048));
    }
    const code = await child.wait();
    throwIfAborted(signal);
    if (code !== 0) throw processFailure('git', child.stderr());
  } finally {
    closeQuietly(channel);
    child.kill();
  }
}

/** Buffered reader for the line/byte oriented SCP sink protocol. */
class ChannelReader {
  private chunks: Buffer[] = [];
  private ended = false;
  private failure: Error | null = null;
  private waiters: Array<() => void> = [];

  constructor(stream: Readable) {
    stream.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.wake();
    });
    stream.on('end', () => {
      this.ended = true;
      this.wake();
    });
    stream.on('error', (error: Error) => {
      this.failure = error;
      this.wake();
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  private available(): Buffer {
    const total = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const joined = Buffer.concat(this.chunks, total);
    this.chunks = joined.length > 0 ? [joined] : [];
    return joined;
  }

  private async waitForData(): Promise<void> {
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  /** Read exactly one byte; `null` means the remote closed the stream. */
  async readByte(): Promise<number | null> {
    for (;;) {
      if (this.failure !== null) throw this.failure;
      const buffer = this.available();
      if (buffer.length > 0) {
        this.chunks = buffer.length > 1 ? [buffer.subarray(1)] : [];
        return buffer[0] ?? null;
      }
      if (this.ended) return null;
      await this.waitForData();
    }
  }

  /** Read one newline-terminated line, without the trailing newline. */
  async readLine(): Promise<string> {
    for (;;) {
      if (this.failure !== null) throw this.failure;
      const buffer = this.available();
      const newline = buffer.indexOf(10);
      if (newline >= 0) {
        this.chunks = newline + 1 < buffer.length ? [buffer.subarray(newline + 1)] : [];
        return buffer.subarray(0, newline).toString('utf8');
      }
      if (this.ended) return buffer.toString('utf8');
      await this.waitForData();
    }
  }
}

/**
 * One SCP sink for the whole transfer. Numeric filenames keep arbitrary source
 * names (including newlines) out of the line-oriented SCP protocol.
 */
export async function scpTransfer(
  connection: SshConnection,
  source: string,
  job: string,
  changed: Map<string, ChangedFile>,
  progress: ProgressReporter,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const command = shellJoin(['scp', '-t', posixJoin(job, 'incoming')]);
  let channel: Awaited<ReturnType<SshConnection['openChannel']>> | null = null;
  try {
    throwIfAborted(signal);
    channel = await connection.openChannel(command);
    const remote = channel;
    remote.on('error', () => undefined);
    throwIfAborted(signal);
    const reader = new ChannelReader(remote.stdout);
    const remoteExit = channelExit(remote, collectStream(remote.stderr), signal);
    const write = async (buffer: Buffer): Promise<void> => {
      if (!remote.write(buffer)) await once(remote, 'drain');
    };
    const check = async (): Promise<void> => {
      const status = await reader.readByte();
      if (status === 0) return;
      let reason: string;
      if (status === null) {
        const closed = await remoteExit;
        reason = closed.stderr;
      } else {
        reason = await reader.readLine();
      }
      throw new RemoteError('SCP 接收失败：' + reason.slice(-1024));
    };

    await check();
    let sent = 0;
    let index = 0;
    for (const [name, [length]] of changed) {
      throwIfAborted(signal);
      await write(Buffer.from(`C0600 ${length} ${index}\n`, 'utf8'));
      await check();
      const descriptor = openSync(
        path.join(source, name),
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
      );
      try {
        let remaining = length;
        const buffer = Buffer.allocUnsafe(HASH_CHUNK);
        while (remaining > 0) {
          throwIfAborted(signal);
          const read = readSync(descriptor, buffer, 0, Math.min(remaining, buffer.length), null);
          if (read === 0) throw new RemoteError(`同步期间文件发生变化：${name}`);
          await write(Buffer.from(buffer.subarray(0, read)));
          remaining -= read;
          sent += read;
          progress({ transferred: sent });
        }
      } finally {
        closeSync(descriptor);
      }
      await write(Buffer.from([0]));
      await check();
      index += 1;
    }
    remote.end();
    const closed = await remoteExit;
    throwIfAborted(signal);
    if (closed.code !== 0) {
      throw new RemoteError('SCP 同步失败：' + closed.stderr.slice(-1024));
    }
  } finally {
    closeQuietly(channel);
  }
}

/** `path.basename` for POSIX remote job paths without a trailing slash. */
function jobName(job: string): string {
  return path.posix.basename(job.replace(/\/+$/, ''));
}

/**
 * Full transfer pipeline: check tools, fetch the previous manifest, scan, ship
 * only the changed files, then upload `next.gz`.
 */
export async function transfer(
  connection: SshConnection,
  sftp: SftpSession,
  source: string,
  job: string,
  directory: string,
  software: SyncSoftware,
  protectedPaths: Iterable<string>,
  info: PrepareInfo,
  progress: ProgressReporter,
  options: TransferOptions = {},
): Promise<void> {
  const method = software.sync_method;
  if (method !== 'scp' && whichTool(method) === null) {
    throw new RemoteError(`AutoBench 主机未安装 ${method}，请安装或更换同步方式`);
  }
  if (!info.tools.includes(method)) {
    throw new RemoteError(`构建服务器未安装 ${method}，请安装或更换同步方式`);
  }
  const signal = options.signal;
  throwIfAborted(signal);
  if (info.manifest) {
    const base = await sftp.readFile(posixJoin(job, 'base.gz'));
    writeFileSync(path.join(directory, 'manifest.gz'), base);
  }
  // The scratch directory itself must never be uploaded, in either spelling.
  const protectedSet = new Set(protectedPaths);
  protectedSet.add(directory);
  protectedSet.add(path.resolve(directory));
  const result = await inventory(
    source,
    directory,
    jobName(job),
    software.excludes,
    protectedSet,
    info.dirty,
    method,
    { signal, requireCleanGit: options.requireCleanGit },
  );
  progress({ sync: result.stats, git_commit: result.commit });
  if (result.changed.size > 0) {
    if (method === 'rsync') {
      progress({ transfer_size: result.stats.bytes });
      await rsyncTransfer(connection, source, job, result.changed, directory, progress, signal);
    } else if (method === 'git') {
      await gitTransfer(connection, source, job, result.changed, directory, result.commit, signal);
    } else {
      progress({ transfer_size: result.stats.bytes });
      await scpTransfer(connection, source, job, result.changed, progress, signal);
    }
  }
  throwIfAborted(signal);
  const next = readFileSync(path.join(directory, 'next.gz'));
  await sftp.writeFile(posixJoin(job, 'next.gz'), next);
}

/** Shape expected by `RemoteBuild`'s injected `SyncTransfer` hook. */
export interface SyncTransferArgs {
  connection: SshConnection;
  sftp: SftpSession;
  source: string;
  job: string;
  directory: string;
  software: SyncSoftware;
  protected: Set<string>;
  info: Record<string, unknown>;
  progress: (update: Record<string, unknown>) => void;
  requireCleanGit: boolean;
  signal?: AbortSignal;
}

function prepareInfo(info: Record<string, unknown>): PrepareInfo {
  const tools = info['tools'];
  const dirty = info['dirty'];
  const manifest = info['manifest'];
  if (
    !Array.isArray(tools) ||
    tools.some((tool) => typeof tool !== 'string') ||
    typeof dirty !== 'boolean' ||
    typeof manifest !== 'boolean'
  ) {
    throw new RemoteError('构建服务器返回了无效的同步信息');
  }
  return { tools: tools as string[], dirty, manifest };
}

/**
 * Adapter for `RemoteBuild`, which takes source synchronisation as a callback.
 * Keeping it here means the caller never has to know the positional signature.
 */
export async function syncTransfer(args: SyncTransferArgs): Promise<void> {
  await transfer(
    args.connection,
    args.sftp,
    args.source,
    args.job,
    args.directory,
    args.software,
    args.protected,
    prepareInfo(args.info),
    (update) => args.progress(update as Record<string, unknown>),
    { requireCleanGit: args.requireCleanGit, signal: args.signal },
  );
}
