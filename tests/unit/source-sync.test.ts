/**
 * Unit tests for the source-sync port.
 *
 * These mirror `tests/test_ssh.py` (inventory behaviour, link rejection, Git
 * rules) plus the manifest precision regression that motivates the lossless JSON
 * handling: an mtime of 1750000000123456789 must survive a write/read round trip
 * unchanged, otherwise every sync re-uploads every file.
 */

import { describe, expect, it } from 'vitest';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  UncommittedChanges,
  cleanHead,
  fnmatchCase,
  git,
  gitEntries,
  inventory,
  posixNormpath,
  readManifest,
  syncTransfer,
  validateLink,
  whichTool,
  worktreeEntries,
} from '../../src/build/source_sync.js';
import { Cancelled, RemoteError } from '../../src/shared/errors.js';
import {
  git as runGit,
  initRepo,
  link,
  makeTree,
  manifestText,
  readManifestFile,
  scratch,
  setMtimeNs,
  writeManifestFile,
} from '../helpers/source-sync-fixtures.js';
import type { SyncEntry } from '../../src/build/source_sync.js';

function directory(): string {
  return mkdtempSync(path.join(tmpdir(), 'ab-inv-'));
}

async function entries(
  source: string,
  ignored: (relative: string) => boolean = () => false,
): Promise<Array<[string, SyncEntry]>> {
  const out: Array<[string, SyncEntry]> = [];
  for await (const [name, entry] of worktreeEntries(source, ignored, () => undefined)) {
    out.push([name, entry]);
  }
  return out;
}

/** Promote `next.gz` to `manifest.gz`, as the remote builder would. */
function promote(directoryPath: string): void {
  copyFileSync(path.join(directoryPath, 'next.gz'), path.join(directoryPath, 'manifest.gz'));
}

describe('fnmatch semantics', () => {
  it('agrees with Python fnmatch.fnmatchcase for a matrix of patterns', () => {
    const patterns = [
      '*.tmp',
      '*.o',
      'a/*',
      'a*',
      '?',
      '[!b]',
      '[!a-z]',
      '[a-z]',
      '[-a]',
      '[a-]',
      '[.]',
      '[^a]',
      '[]a]',
      '[]]',
      '[!]]',
      'x[!]]',
      '**/x',
      'a?c',
      '',
      '[a-c-e]',
      '[--0]',
      '[^]a]',
      '[[]',
      '[\\\\]]',
      '***',
      'a**b',
      '[a-',
      '*[a]*',
      '[!-]',
      '[!-a]',
      '[!a-]',
    ];
    const names = [
      'a/b.tmp',
      'a.tmp',
      'x',
      'b',
      'c',
      'cc',
      '-',
      'a',
      '/',
      'ab',
      '.',
      'a]',
      'x]',
      'aXc',
      'a/c',
      '',
      ']',
      '[',
      '\\',
      'abc',
      'a-c',
      '0',
      'aa',
    ];
    const script = [
      'import fnmatch, json, sys',
      'data = json.load(sys.stdin)',
      'print(json.dumps([[fnmatch.fnmatchcase(n, p) for p in data["patterns"]] for n in data["names"]]))',
    ].join('\n');
    const result = spawnSync('python3', ['-c', script], {
      input: JSON.stringify({ patterns, names }),
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    const expected = JSON.parse(result.stdout) as boolean[][];
    const actual = names.map((name) => patterns.map((pattern) => fnmatchCase(name, pattern)));
    expect(actual).toEqual(expected);
  });

  it('matches Python fnmatchcase including path separators', () => {
    // `*` also crosses `/`, exactly like Python's fnmatch.
    expect(fnmatchCase('a/b.tmp', '*.tmp')).toBe(true);
    expect(fnmatchCase('a/b/o', 'a/*')).toBe(true);
    expect(fnmatchCase('a', '[!b]')).toBe(true);
    expect(fnmatchCase('b', '[!b]')).toBe(false);
    expect(fnmatchCase('x', '?')).toBe(true);
    expect(fnmatchCase('ab', '?')).toBe(false);
    expect(fnmatchCase('A.TMP', '*.tmp')).toBe(false);
  });
});

describe('posix path helpers', () => {
  it('normalises like os.path.normpath', () => {
    expect(posixNormpath('some/../../other')).toBe('../other');
    expect(posixNormpath('/a/./b/../c')).toBe('/a/c');
    expect(posixNormpath('')).toBe('.');
    expect(posixNormpath('a//b/')).toBe('a/b');
  });

  it('rejects escaping link targets', () => {
    expect(() => validateLink('escape', '../other')).toThrow(/目录外/);
    expect(() => validateLink('escape', '/etc/passwd')).toThrow(/目录外/);
    expect(() => validateLink('a/escape', '../../other')).toThrow(/目录外/);
    expect(() => validateLink('link', 'code/run me')).not.toThrow();
    expect(() => validateLink('a/link', '../b')).not.toThrow();
  });
});

describe('worktree inventory', () => {
  it('skips .git, excludes and protected paths, and follows the fnmatch rule', async () => {
    const root = directory();
    makeTree(root, {
      '.git/config': 'ignored',
      'test.tmp': 'ignored',
      'code/ignore.o': 'ignored',
      'code/run me': 'run',
      private: 'secret',
      '\u4e8c\u8fdb\u5236': Buffer.from([0, 1, 2, 3]),
    });
    const result = await inventory(
      root,
      directory(),
      'run1',
      ['*.tmp', '*.o'],
      new Set([path.join(root, 'private')]),
      false,
      'rsync',
    );
    expect([...result.changed.keys()].sort()).toEqual(['code/run me', '\u4e8c\u8fdb\u5236'].sort());
    expect(result.stats.files).toBe(2);
    // 3 bytes for "run", 4 bytes for the binary file.
    expect(result.stats.bytes).toBe(7);
    expect(result.stats.removed).toBe(0);
  });

  it('rejects a symlink pointing outside the source tree', async () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    link(root, 'escape', '../other');
    await expect(
      inventory(root, directory(), 'run', [], new Set(), false, 'rsync'),
    ).rejects.toThrow(/目录外/);
  });

  it('rejects unsupported file types such as fifos', async () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    spawnSync('mkfifo', [path.join(root, 'pipe')]);
    await expect(
      inventory(root, directory(), 'run', [], new Set(), false, 'rsync'),
    ).rejects.toThrow(/不支持此文件类型/);
  });

  it('reuses a manifest entry whose mtime the builder invalidated', async () => {
    const root = directory();
    const work = directory();
    makeTree(root, { file: 'data' });
    setMtimeNs(path.join(root, 'file'), 1_750_000_000_123_456_789n);
    await inventory(root, work, 'run1', [], new Set(), false, 'rsync');
    const manifest = readManifestFile(path.join(work, 'next.gz'));
    // `snapshot` sets mtime to None when the preceding build touched the file.
    manifest.files['file'] = ['file', 0o644, null, manifest.files['file']?.[3] ?? ''];
    writeManifestFile(path.join(work, 'manifest.gz'), { id: 'run1', files: manifest.files });
    const result = await inventory(root, work, 'run2', [], new Set(), false, 'rsync');
    expect(result.stats.files).toBe(1);
    expect(result.changed.size).toBe(1);
  });

  it('accepts in-tree symlinks and records their target', async () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    link(root, 'link', 'file');
    const listed = await entries(root);
    const target = listed.find(([name]) => name === 'link');
    expect(target?.[1][0]).toBe('link');
    expect(target?.[1][3]).toBe('file');
  });

  it('records nanosecond mtimes exactly', async () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    setMtimeNs(path.join(root, 'file'), 1_750_000_000_123_456_789n);
    const listed = await entries(root);
    const entry = listed.find(([name]) => name === 'file');
    expect(entry?.[1][2]).toBe(1_750_000_000_123_456_789n);
  });

  it('reuses unchanged entries and reports removals', async () => {
    const root = directory();
    const work = directory();
    makeTree(root, { keep: 'same', drop: 'gone', change: 'first' });

    const first = await inventory(root, work, 'run1', [], new Set(), false, 'rsync');
    expect(first.stats).toEqual({ files: 3, bytes: 13, removed: 0 });
    promote(work);
    expect(readManifestFile(path.join(work, 'manifest.gz')).id).toBe('run1');

    // Unchanged tree: nothing to transfer.
    const second = await inventory(root, work, 'run2', [], new Set(), false, 'rsync');
    expect(second.stats).toEqual({ files: 0, bytes: 0, removed: 0 });
    expect(second.changed.size).toBe(0);
    promote(work);

    // One changed file, one removal.
    makeTree(root, { change: 'second' });
    rmSync(path.join(root, 'drop'));
    const third = await inventory(root, work, 'run3', [], new Set(), false, 'rsync');
    expect(third.stats).toEqual({ files: 1, bytes: 6, removed: 1 });
    expect([...third.changed.keys()]).toEqual(['change']);
  });

  it('treats a dirty build as fully changed', async () => {
    const root = directory();
    const work = directory();
    makeTree(root, { a: 'one', b: 'two' });
    await inventory(root, work, 'run1', [], new Set(), false, 'rsync');
    promote(work);
    const dirty = await inventory(root, work, 'run2', [], new Set(), true, 'rsync');
    expect(dirty.stats.files).toBe(2);
    expect(dirty.changed.size).toBe(2);
  });

  it('stops in the middle of a scan when the signal fires', async () => {
    const root = directory();
    const files: Record<string, string> = {};
    for (let index = 0; index < 400; index += 1)
      files[`file-${String(index).padStart(4, '0')}`] = 'x';
    makeTree(root, files);
    const controller = new AbortController();
    let seen = 0;
    const pending = inventory(root, directory(), 'run', [], new Set(), false, 'rsync', {
      signal: controller.signal,
    });
    // Abort once the scan has started hashing; the implementation must observe
    // the signal between files instead of completing a full upload manifest.
    const watcher = setInterval(() => {
      seen += 1;
      if (seen === 2) controller.abort();
    }, 0);
    try {
      await expect(pending).rejects.toThrow(/取消/);
    } finally {
      clearInterval(watcher);
    }
  });

  it('stops when the abort signal fires', async () => {
    const root = directory();
    makeTree(root, { a: 'one', b: 'two' });
    const controller = new AbortController();
    controller.abort();
    await expect(
      inventory(root, directory(), 'run', [], new Set(), false, 'rsync', {
        signal: controller.signal,
      }),
    ).rejects.toThrow(/取消/);
  });
});

describe('cancellation error type', () => {
  it('throws Cancelled, not a RemoteError, when aborted', async () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    const controller = new AbortController();
    controller.abort();
    await expect(
      inventory(root, path.join(directory()), 'run', [], new Set(), false, 'rsync', {
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(Cancelled);
  });
});

describe('manifest precision', () => {
  it('round-trips 1750000000123456789 without rewriting the JSON number', async () => {
    const root = directory();
    const work = directory();
    makeTree(root, { file: 'data' });
    setMtimeNs(path.join(root, 'file'), 1_750_000_000_123_456_789n);
    await inventory(root, work, 'run1', [], new Set(), false, 'rsync');
    // The raw JSON must contain the exact integer literal, not a rounded double.
    expect(manifestText(path.join(work, 'next.gz'))).toContain('1750000000123456789');
    const parsed = readManifest(path.join(work, 'next.gz'));
    expect(parsed.files['file']?.[2]).toBe(1_750_000_000_123_456_789n);
    expect(parsed.id).toBe('run1');
    expect(parsed.files['file']?.[0]).toBe('file');
    // A plain JSON.parse would have produced 1750000000123456800.
    expect(String(Number(parsed.files['file']?.[2]))).not.toBe('1750000000123456789');
  });

  it('is readable by the Python remote helper', async () => {
    const root = directory();
    const work = directory();
    makeTree(root, { file: 'data', nested: 'n' });
    setMtimeNs(path.join(root, 'file'), 1_750_000_000_123_456_789n);
    await inventory(root, work, 'run1', [], new Set(), false, 'rsync');
    // `build_worker.synchronize` reads the manifest with json.load; BigInt
    // literals must remain plain JSON integers and mtimes must stay ints.
    const script = [
      'import gzip, json, sys',
      'value = json.load(gzip.open(sys.argv[1], "rt"))',
      'print(json.dumps([value["id"], sorted(value["files"]), str(value["files"]["file"][2]),',
      '                  type(value["files"]["file"][2]).__name__, value["changed"], value["method"]]))',
    ].join('\n');
    const result = spawnSync('python3', ['-c', script, path.join(work, 'next.gz')], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      'run1',
      ['file', 'nested'],
      '1750000000123456789',
      'int',
      ['file', 'nested'],
      'rsync',
    ]);
  });

  it('returns an empty manifest for a first build', () => {
    expect(readManifest(path.join(directory(), 'missing.gz'))).toEqual({ id: null, files: {} });
  });

  it('rejects a malformed manifest', () => {
    const bad = path.join(directory(), 'bad.gz');
    writeFileSync(bad, gzipSync(Buffer.from('[1,2]', 'utf8')));
    expect(() => readManifest(bad)).toThrow(RemoteError);
  });
});

describe('differential comparison with the Python implementation', () => {
  it('produces the same manifest and stats as autobench.source_sync.inventory', async () => {
    const root = directory();
    makeTree(root, {
      '.git/config': 'ignored',
      'test.tmp': 'ignored',
      'code/run me': { content: 'run', mode: 0o755 },
      'code/ignore.o': 'ignored',
      'nested/deep/二进制': Buffer.from([0, 1, 2, 255]),
      private: 'secret',
      empty: '',
    });
    link(root, 'link', 'code/run me');
    setMtimeNs(path.join(root, 'code/run me'), 1_750_000_000_123_456_789n);

    const work = directory();
    const tsResult = await inventory(
      root,
      work,
      'run1',
      ['*.tmp', '*.o'],
      new Set([path.join(root, 'private')]),
      false,
      'rsync',
    );

    const pyWork = directory();
    const script = [
      'import json, sys',
      "sys.path.insert(0, '/home/rwang/upstream/autobench/src')",
      'from pathlib import Path',
      'from autobench.source_sync import inventory',
      'changed, stats, commit = inventory(',
      '    Path(sys.argv[1]), Path(sys.argv[2]), "run1", ["*.tmp", "*.o"],',
      '    {Path(sys.argv[1]) / "private"}, False, "rsync",',
      ')',
      'print(json.dumps({"changed": changed, "stats": stats, "commit": commit}))',
    ].join('\n');
    const result = spawnSync(
      '/home/rwang/upstream/autobench/.venv/bin/python',
      ['-c', script, root, pyWork],
      {
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      throw new Error(`python inventory failed: ${result.stderr}`);
    }
    const expected = JSON.parse(result.stdout) as {
      changed: Record<string, [number, string]>;
      stats: { files: number; bytes: number; removed: number };
      commit: string | null;
    };
    expect(tsResult.stats).toEqual(expected.stats);
    expect(Object.fromEntries(tsResult.changed)).toEqual(expected.changed);
    expect(tsResult.commit).toBe(expected.commit);

    // Both implementations must also agree byte-for-byte on the manifest content
    // (ignoring gzip framing): same files, modes, mtimes and hashes.
    const tsManifest = JSON.parse(manifestText(path.join(work, 'next.gz'))) as {
      files: Record<string, [string, number, number, string]>;
      changed: string[];
    };
    const pyManifest = JSON.parse(manifestText(path.join(pyWork, 'next.gz'))) as {
      files: Record<string, [string, number, number, string]>;
      changed: string[];
    };
    expect(tsManifest.files).toEqual(pyManifest.files);
    expect(tsManifest.changed.sort()).toEqual(pyManifest.changed.sort());
    // Both manifests must store the exact integer literal; JSON.parse above
    // rounds it, so check the raw text instead.
    for (const file of [path.join(work, 'next.gz'), path.join(pyWork, 'next.gz')]) {
      expect(manifestText(file)).toContain('1750000000123456789');
    }
  }, 60_000);
});

describe('git inventory', () => {
  it('lists committed blobs, honours excludes and detects uncommitted changes', async () => {
    const root = directory();
    makeTree(root, {
      'code/run me': { content: 'committed', mode: 0o755 },
      'code/ignore.o': Buffer.alloc(4),
      private: 'private',
    });
    link(root, 'link', 'code/run me');
    initRepo(root);
    makeTree(root, { 'code/run me': 'modified', '.config': 'config' });

    const commit = runGit(root, ['rev-parse', 'HEAD']).trim();
    const ignored = (relative: string): boolean =>
      relative === '.config' || path.posix.basename(relative) === 'ignore.o';
    const listed: Array<[string, SyncEntry]> = [];
    for await (const item of gitEntries(root, ignored, {}, commit)) {
      listed.push([item[0], item[1]]);
    }
    const byName = new Map(listed);
    // Untracked `.config` is not part of the tree; committed content is used.
    expect(byName.has('.config')).toBe(false);
    expect(byName.get('code/run me')?.[3]).toBe(
      runGit(root, ['rev-parse', 'HEAD:./code/run me']).trim(),
    );
    expect(byName.get('code')?.[0]).toBe('dir');
    expect(byName.get('link')?.[0]).toBe('link');
    expect(byName.get('link')?.[3]).toBe('code/run me');
    expect(byName.get('link')?.[1]).toBe(0o777);

    expect(() => cleanHead(root, ignored)).toThrow(UncommittedChanges);
    expect(() => cleanHead(root, ignored)).toThrow(/未提交的修改/);
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-qm', 'candidate']);
    expect(cleanHead(root, ignored)).toBe(runGit(root, ['rev-parse', 'HEAD']).trim());
  });

  it('reports a missing HEAD with the documented message', () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    expect(() => cleanHead(root, () => false)).toThrow(UncommittedChanges);
    expect(() => cleanHead(root, () => false)).toThrow(/有效的 HEAD/);
  });

  it('rejects submodules', async () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    initRepo(root);
    const inner = directory();
    makeTree(inner, { inner: 'data' });
    initRepo(inner);
    runGit(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'mod']);
    runGit(root, ['commit', '-qm', 'with submodule']);
    const commit = runGit(root, ['rev-parse', 'HEAD']).trim();
    await expect(async () => {
      // Drain: the submodule record must abort the scan.
      for await (const item of gitEntries(root, () => false, {}, commit)) {
        void item;
      }
    }).rejects.toThrow(/子模块/);
  });

  it('handles a source directory that is a repository subdirectory', async () => {
    const repo = directory();
    makeTree(repo, { 'pkg/deep/f': 'x', other: 'y' });
    initRepo(repo);
    const source = path.join(repo, 'pkg');
    const commit = runGit(source, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    const listed: Array<[string, SyncEntry]> = [];
    for await (const item of gitEntries(source, () => false, {}, commit)) {
      listed.push([item[0], item[1]]);
    }
    // Paths are relative to `source`, not to the repository root.
    expect(listed.map(([name]) => name).sort()).toEqual(['deep', 'deep/f']);
    // A dirty file outside the source subdirectory is not in the sync scope.
    makeTree(repo, { other: 'dirty' });
    expect(cleanHead(source, () => false)).toBe(commit);
    // A dirty file inside it is.
    makeTree(source, { 'deep/f': 'modified' });
    expect(() => cleanHead(source, () => false)).toThrow(/未提交的修改（deep\/f）/);
  });

  it('reuses the previous mtime when the blob did not change', async () => {
    const root = directory();
    makeTree(root, { file: 'data' });
    const commit = initRepo(root);
    const oid = runGit(root, ['rev-parse', 'HEAD:./file']).trim();
    const previous: Record<string, SyncEntry> = {
      file: ['file', 0o644, 1_750_000_000_123_456_789n, oid],
    };
    const listed: Array<[string, SyncEntry]> = [];
    for await (const item of gitEntries(root, () => false, previous, commit)) {
      listed.push([item[0], item[1]]);
    }
    expect(listed.find(([name]) => name === 'file')?.[1][2]).toBe(1_750_000_000_123_456_789n);
  });
});

describe('RemoteBuild adapter', () => {
  it('rejects an incomplete prepare reply before touching the source', async () => {
    await expect(
      syncTransfer({
        connection: null as never,
        sftp: null as never,
        source: '/nonexistent',
        job: '/remote/jobs/run',
        directory: directory(),
        software: { sync_method: 'scp', excludes: [] },
        protected: new Set(),
        info: { tools: 'rsync' },
        progress: () => undefined,
        requireCleanGit: false,
      }),
    ).rejects.toThrow(/无效的同步信息/);
  });
});

describe('tool detection', () => {
  it('finds rsync and git on PATH and nothing for a bogus tool', () => {
    expect(whichTool('rsync')).toMatch(/rsync$/);
    expect(whichTool('git')).toMatch(/git$/);
    expect(whichTool('definitely-not-a-tool-xyz')).toBeNull();
  });
});

describe('scratch helpers', () => {
  it('creates and cleans scratch directories', () => {
    const value = scratch();
    expect(existsSync(value.root)).toBe(true);
    value.cleanup();
    expect(existsSync(value.root)).toBe(false);
  });

  it('leaves the source tree untouched', async () => {
    const root = directory();
    makeTree(root, { a: 'one' });
    chmodSync(path.join(root, 'a'), 0o640);
    await inventory(root, directory(), 'run', [], new Set(), false, 'rsync');
    expect(readdirSync(root)).toEqual(['a']);
    expect(readFileSync(path.join(root, 'a'), 'utf8')).toBe('one');
    // `git` is only invoked by the git method.
    expect(() => git(root, ['rev-parse'])).toThrow(RemoteError);
  });
});
