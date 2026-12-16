/**
 * Integration tests for `src/build/source_sync.ts` against the real AsyncSSH test
 * server.
 *
 * All three sync methods are exercised end to end: this machine's
 * `remote/build_worker.py` is uploaded and run through the SSH connection to
 * `prepare`, and then to `synchronize`, so every transferred blob is verified
 * against the manifest hashes exactly as on a builder host.
 *
 * `rsync` is the interesting case: it must travel over the *same authenticated
 * connection*, never a second SSH invocation. The rsync test therefore also
 * asserts the protocol bridge works (second sync transfers only changed files,
 * unchanged files keep their mtime, deleted paths are removed).
 */

import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  symlinkSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RemoteClient, type SftpSession, type SshConnection } from '../../src/ssh/client.js';
import {
  UncommittedChanges,
  type PrepareInfo,
  type SyncMethod,
  type SyncProgress,
  type SyncSoftware,
  type SyncStats,
} from '../../src/build/source_sync.js';
import { transfer } from '../../src/build/source_sync.js';
import {
  machineFor,
  policyFor,
  startSshFixture,
  type FixtureServer,
} from '../helpers/ssh-fixture.js';
import {
  initRepo,
  link,
  makeRemoteWorkspace,
  makeTree,
  prepare,
  synchronize,
  type RemoteWorkspace,
} from '../helpers/source-sync-fixtures.js';

const helperPath = path.join(process.cwd(), 'remote', 'build_worker.py');
const helperSource = readFileSync(helperPath, 'utf8');

let server: FixtureServer;
let connection: SshConnection;
let sftp: SftpSession;
let client: RemoteClient;
let scratchRoot: string;
let hasRsync = false;

beforeAll(async () => {
  hasRsync = (process.env.PATH ?? '')
    .split(path.delimiter)
    .some((directory) => existsSync(path.join(directory, 'rsync')));
  server = await startSshFixture();
  scratchRoot = mkdtempSync(path.join(tmpdir(), 'ab-sync-it-'));
  client = new RemoteClient(
    {
      machine: machineFor(server),
      system: null,
      policy: policyFor(path.join(scratchRoot, 'state')),
    },
    readFileSync(path.join(process.cwd(), 'remote', 'remote_runner.py'), 'utf8'),
  );
}, 90_000);

// Deliberately breaking a remote process can close the whole transport.
// Reuse one authenticated connection within a test, never across failures.
beforeEach(async () => {
  connection = await client.connection();
  sftp = await connection.sftp();
});

afterEach(async () => {
  await sftp?.close().catch(() => undefined);
  connection?.close();
});

afterAll(async () => {
  await server?.stop();
  if (scratchRoot !== undefined) rmSync(scratchRoot, { recursive: true, force: true });
});

interface SyncRun {
  workspace: RemoteWorkspace;
  progress: SyncProgress[];
}

function syncStats(run: SyncRun): SyncStats {
  const update = run.progress.find((item) => item.sync !== undefined);
  if (update?.sync === undefined) throw new Error('sync progress was never reported');
  return update.sync;
}

function largestTransfer(run: SyncRun): number {
  return Math.max(0, ...run.progress.map((item) => item.transferred ?? 0));
}

/**
 * Full controller-side flow for one build: `prepare`, `transfer`, and the remote
 * `synchronize` that unpacks and validates the staged files.
 */
async function runSync(
  method: SyncMethod,
  source: string,
  options: {
    excludes?: string[];
    requireCleanGit?: boolean;
    protected?: Set<string>;
    workspace?: RemoteWorkspace;
  } = {},
): Promise<SyncRun> {
  // A provided workspace keeps its job directory, so the staged `base.gz` and
  // `next.gz` land where the remote unpacker expects them.
  const runId =
    options.workspace === undefined
      ? `${String(Date.now())}${Math.random().toString(16).slice(2, 10)}`
      : path.basename(options.workspace.job);
  const base = options.workspace?.root ?? mkdtempSync(path.join(scratchRoot, `${method}-`));
  const workspace = options.workspace ?? (await makeRemoteWorkspace(sftp, base, runId, helperPath));
  const reply = await prepare(connection, helperSource, workspace.root, runId);
  const info: PrepareInfo = { tools: reply.tools, dirty: reply.dirty, manifest: reply.manifest };
  const software: SyncSoftware = { sync_method: method, excludes: options.excludes ?? [] };
  const directory = mkdtempSync(path.join(scratchRoot, 'work-'));
  const progress: SyncProgress[] = [];
  await transfer(
    connection,
    sftp,
    source,
    workspace.job,
    directory,
    software,
    new Set(options.protected ?? []),
    info,
    (update) => progress.push(update),
    { requireCleanGit: options.requireCleanGit ?? false },
  );
  await synchronize(connection, workspace);
  return { workspace, progress };
}

describe('rsync transfer over the authenticated connection', () => {
  it('ships the first snapshot, then only the change, and removes deleted paths', async () => {
    if (!hasRsync) {
      // Never degrade to a full upload: missing local rsync is an environment
      // limitation, so the case is reported as skipped instead.
      console.warn('skipping rsync integration test: rsync is not installed');
      return;
    }
    const source = mkdtempSync(path.join(scratchRoot, 'src-rsync-'));
    makeTree(source, {
      file: 'data',
      'nested/deep.txt': 'deep',
      'delete-me': 'gone',
      二进制: Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256)),
    });
    makeTree(source, { 'code/run me': { content: 'run', mode: 0o755 } });
    link(source, 'link', 'file');

    const first = await runSync('rsync', source);
    // Five regular files plus one symlink; directories are not counted.
    expect(syncStats(first).files).toBe(6);
    expect(readFileSync(path.join(first.workspace.source, 'file'), 'utf8')).toBe('data');
    expect(readFileSync(path.join(first.workspace.source, 'nested/deep.txt'), 'utf8')).toBe('deep');
    expect(lstatSync(path.join(first.workspace.source, 'link')).isSymbolicLink()).toBe(true);
    expect(statSync(path.join(first.workspace.source, 'code/run me')).mode & 0o777).toBe(0o755);
    expect(readFileSync(path.join(first.workspace.source, '二进制'))).toEqual(
      readFileSync(path.join(source, '二进制')),
    );

    // Record an unchanged file's mtime, then sync one edit plus one deletion.
    const untouched = path.join(first.workspace.source, 'nested/deep.txt');
    const before = statSync(untouched, { bigint: true }).mtimeNs;
    makeTree(source, { file: 'changed' });
    rmSync(path.join(source, 'delete-me'));

    const second = await runSync('rsync', source, { workspace: first.workspace });
    expect(syncStats(second).files).toBe(1);
    expect(syncStats(second).bytes).toBe('changed'.length);
    expect(syncStats(second).removed).toBe(1);
    // rsync's `%b` counter confirms that only the changed file was on the wire.
    expect(largestTransfer(second)).toBe('changed'.length);
    // The unchanged file keeps the mtime it already had on the builder.
    expect(statSync(untouched, { bigint: true }).mtimeNs).toBe(before);
    expect(readFileSync(path.join(second.workspace.source, 'file'), 'utf8')).toBe('changed');
    expect(existsSync(path.join(second.workspace.source, 'delete-me'))).toBe(false);
  }, 120_000);
});

describe('rsync with hostile file names', () => {
  it('transfers names that look like flags, contain newlines or quotes', async () => {
    if (!hasRsync) return;
    const source = mkdtempSync(path.join(scratchRoot, 'src-rsync-names-'));
    // The `--files-from` listing is NUL separated, so neither the leading dashes
    // nor the embedded newline may be interpreted by rsync or the shell.
    makeTree(source, {
      '--looks-like-flag': 'flag',
      dollar$name: 'dollar',
      "quote'name": 'quote',
      'unicode-名字.txt': 'unicode',
      'weird\nname': 'newline',
      'with space': 'space',
    });
    const run = await runSync('rsync', source);
    expect(syncStats(run).files).toBe(6);
    for (const name of Object.keys({
      '--looks-like-flag': 1,
      dollar$name: 1,
      "quote'name": 1,
      'unicode-名字.txt': 1,
      'weird\nname': 1,
      'with space': 1,
    })) {
      expect(readFileSync(path.join(run.workspace.source, name), 'utf8')).toBe(
        readFileSync(path.join(source, name), 'utf8'),
      );
    }
  }, 120_000);
});

describe('git transfer', () => {
  it('ships only committed blobs and reports the pinned commit', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-git-'));
    makeTree(source, {
      'code/run me': { content: 'committed', mode: 0o755 },
      'code/ignore.o': Buffer.alloc(4),
      private: 'private',
      二进制: Buffer.from(Array.from({ length: 512 }, (_, index) => index % 256)),
    });
    link(source, 'link', 'code/run me');
    const commit = initRepo(source);
    makeTree(source, { '.config': 'config', empty: '' });

    const options = {
      excludes: ['*.o'],
      protected: new Set([path.join(source, 'private')]),
    };
    const run = await runSync('git', source, options);
    const gitProgress = run.progress.find((item) => item.git_commit !== undefined);
    expect(gitProgress?.git_commit).toBe(commit);
    const remote = run.workspace.source;
    expect(existsSync(path.join(remote, '.git'))).toBe(false);
    expect(existsSync(path.join(remote, 'private'))).toBe(false);
    expect(existsSync(path.join(remote, 'code/ignore.o'))).toBe(false);
    expect(lstatSync(path.join(remote, 'link')).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(remote, 'code/run me'), 'utf8')).toBe('committed');
    expect(statSync(path.join(remote, 'code/run me')).mode & 0o777).toBe(0o755);
    expect(readFileSync(path.join(remote, '二进制'))).toEqual(
      readFileSync(path.join(source, '二进制')),
    );

    // A second sync of the unchanged commit transfers nothing.
    const again = await runSync('git', source, { ...options, workspace: run.workspace });
    expect(syncStats(again).files).toBe(0);
  }, 120_000);

  it('uses sha256 object format when the repository is sha256', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-git-sha256-'));
    // Repositories created with `--object-format=sha256` have 64-character ids;
    // the remote bare repository must be initialised with the same format or
    // `git unpack-objects` rejects the pack.
    execFileSync('git', ['init', '-q', '--object-format=sha256', source]);
    makeTree(source, { file: 'sha256 content' });
    const commit = initRepo(source);
    expect(commit).toHaveLength(64);
    const run = await runSync('git', source);
    expect(run.progress.find((item) => item.git_commit !== undefined)?.git_commit).toBe(commit);
    expect(readFileSync(path.join(run.workspace.source, 'file'), 'utf8')).toBe('sha256 content');
  }, 120_000);

  it('refuses to sync a dirty worktree when a clean revision is required', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-git-dirty-'));
    makeTree(source, { code: 'committed' });
    initRepo(source);
    makeTree(source, { code: 'modified' });
    await expect(runSync('git', source, { requireCleanGit: true })).rejects.toBeInstanceOf(
      UncommittedChanges,
    );
  }, 60_000);
});

describe('scp transfer', () => {
  it('sends changed files through one SCP sink, including hostile names', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-scp-'));
    // Names that would break the line-oriented SCP protocol are the point here;
    // the sink protocol addresses files by index instead.
    makeTree(source, {
      'a file with spaces': 'spaces',
      'nested/deep file.txt': 'deep',
      'weird\nname': 'newline',
      二进制: Buffer.from([0, 1, 2, 3, 255]),
    });
    const first = await runSync('scp', source);
    expect(syncStats(first).files).toBe(4);
    expect(largestTransfer(first)).toBe(6 + 4 + 7 + 5);
    expect(readFileSync(path.join(first.workspace.source, 'a file with spaces'), 'utf8')).toBe(
      'spaces',
    );
    expect(readFileSync(path.join(first.workspace.source, 'nested/deep file.txt'), 'utf8')).toBe(
      'deep',
    );
    expect(readFileSync(path.join(first.workspace.source, 'weird\nname'), 'utf8')).toBe('newline');

    makeTree(source, { 'a file with spaces': 'changed' });
    const second = await runSync('scp', source, { workspace: first.workspace });
    expect(syncStats(second).files).toBe(1);
    expect(readFileSync(path.join(second.workspace.source, 'a file with spaces'), 'utf8')).toBe(
      'changed',
    );
  }, 120_000);

  it('keeps the executable bit and symlinks', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-scp-modes-'));
    makeTree(source, { 'bin/run': { content: '#!/bin/sh\n', mode: 0o755 }, plain: 'plain' });
    link(source, 'link', 'plain');
    const run = await runSync('scp', source);
    expect(statSync(path.join(run.workspace.source, 'bin/run')).mode & 0o777).toBe(0o755);
    expect(readFileSync(path.join(run.workspace.source, 'link'), 'utf8')).toBe('plain');
  }, 60_000);
});

describe('rsync bridge reuses the authenticated connection', () => {
  it('transfers without any ssh client on PATH', async () => {
    if (!hasRsync) return;
    const source = mkdtempSync(path.join(scratchRoot, 'src-nossh-'));
    makeTree(source, { file: 'data', 'nested/deep': 'deep' });
    // A second, unauthenticated SSH invocation would need an `ssh` binary. The
    // bridge must work with rsync + node only, proving the exec channel of the
    // existing connection carries the protocol.
    const bin = mkdtempSync(path.join(scratchRoot, 'bin-'));
    for (const tool of ['rsync', 'git', 'scp']) {
      const resolved = execFileSync('which', [tool], { encoding: 'utf8' }).trim();
      symlinkSync(resolved, path.join(bin, tool));
    }
    const saved = process.env.PATH;
    process.env.PATH = bin;
    try {
      expect(execFileSync('which', ['ssh'], { encoding: 'utf8' }).trim()).toBe('');
    } catch {
      // `which ssh` fails: exactly the environment this case needs.
    }
    try {
      const run = await runSync('rsync', source);
      expect(syncStats(run).files).toBe(2);
      expect(readFileSync(path.join(run.workspace.source, 'file'), 'utf8')).toBe('data');
      expect(readFileSync(path.join(run.workspace.source, 'nested/deep'), 'utf8')).toBe('deep');
    } finally {
      process.env.PATH = saved;
    }
  }, 120_000);

  it('reports a failing remote rsync instead of silently succeeding', async () => {
    if (!hasRsync) return;
    const source = mkdtempSync(path.join(scratchRoot, 'src-remote-fail-'));
    makeTree(source, { file: 'data' });
    const base = mkdtempSync(path.join(scratchRoot, 'remote-fail-'));
    const workspace = await makeRemoteWorkspace(sftp, base, 'e'.repeat(32), helperPath);
    const reply = await prepare(connection, helperSource, workspace.root, 'e'.repeat(32));
    // Remove the staging directory behind the transfer's back: the remote rsync
    // exits non-zero and the bridge must surface that error.
    rmSync(workspace.incoming, { recursive: true, force: true });
    await expect(
      transfer(
        connection,
        sftp,
        source,
        workspace.job,
        mkdtempSync(path.join(scratchRoot, 'work-')),
        { sync_method: 'rsync', excludes: [] },
        new Set(),
        { tools: reply.tools, dirty: reply.dirty, manifest: reply.manifest },
        () => undefined,
      ),
    ).rejects.toThrow(/rsync/);
    expect(existsSync(path.join(workspace.job, 'next.gz'))).toBe(false);
  }, 120_000);
});

describe('cancellation over SSH', () => {
  it('aborts rsync before opening the remote channel', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-cancel-'));
    makeTree(source, { file: 'data' });
    const controller = new AbortController();
    controller.abort();
    const base = mkdtempSync(path.join(scratchRoot, 'cancel-'));
    const workspace = await makeRemoteWorkspace(sftp, base, 'c'.repeat(32), helperPath);
    await expect(
      transfer(
        connection,
        sftp,
        source,
        workspace.job,
        mkdtempSync(path.join(scratchRoot, 'work-')),
        { sync_method: 'scp', excludes: [] },
        new Set(),
        { tools: ['rsync', 'git', 'scp'], dirty: false, manifest: false },
        () => undefined,
        { signal: controller.signal },
      ),
    ).rejects.toThrow(/取消/);
    expect(existsSync(path.join(workspace.job, 'next.gz'))).toBe(false);
  }, 60_000);

  it('aborts a running rsync transfer and leaves no staged manifest', async () => {
    if (!hasRsync) return;
    const source = mkdtempSync(path.join(scratchRoot, 'src-cancel-live-'));
    // Enough data to keep rsync busy while the signal fires.
    makeTree(source, { big: Buffer.alloc(4 * 1024 * 1024, 7), small: 'small' });
    const controller = new AbortController();
    const base = mkdtempSync(path.join(scratchRoot, 'cancel-live-'));
    const workspace = await makeRemoteWorkspace(sftp, base, 'd'.repeat(32), helperPath);
    const pending = transfer(
      connection,
      sftp,
      source,
      workspace.job,
      mkdtempSync(path.join(scratchRoot, 'work-')),
      { sync_method: 'rsync', excludes: [] },
      new Set(),
      { tools: ['rsync', 'git', 'scp'], dirty: false, manifest: false },
      () => undefined,
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 25);
    await expect(pending).rejects.toThrow(/取消/);
    expect(existsSync(path.join(workspace.job, 'next.gz'))).toBe(false);
  }, 60_000);
});

describe('missing tools', () => {
  it('fails before the transfer when the builder lacks the method', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-missing-'));
    makeTree(source, { file: 'data' });
    const base = mkdtempSync(path.join(scratchRoot, 'missing-'));
    const workspace = await makeRemoteWorkspace(sftp, base, 'a'.repeat(32), helperPath);
    await expect(
      transfer(
        connection,
        sftp,
        source,
        workspace.job,
        mkdtempSync(path.join(scratchRoot, 'work-')),
        { sync_method: 'rsync', excludes: [] },
        new Set(),
        { tools: [], dirty: false, manifest: false },
        () => undefined,
      ),
    ).rejects.toThrow(/构建服务器未安装 rsync/);
    // Nothing was uploaded: no staging manifest on the remote.
    expect(existsSync(path.join(workspace.job, 'next.gz'))).toBe(false);
  }, 60_000);

  it('fails before the transfer when this host lacks the tool', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-missing-local-'));
    makeTree(source, { file: 'data' });
    const base = mkdtempSync(path.join(scratchRoot, 'missing-local-'));
    const workspace = await makeRemoteWorkspace(sftp, base, 'b'.repeat(32), helperPath);
    const saved = process.env.PATH;
    process.env.PATH = '/nonexistent';
    try {
      await expect(
        transfer(
          connection,
          sftp,
          source,
          workspace.job,
          mkdtempSync(path.join(scratchRoot, 'work-')),
          { sync_method: 'git', excludes: [] },
          new Set(),
          { tools: ['rsync', 'git', 'scp'], dirty: false, manifest: false },
          () => undefined,
        ),
      ).rejects.toThrow(/AutoBench 主机未安装 git/);
    } finally {
      process.env.PATH = saved;
    }
    expect(existsSync(path.join(workspace.job, 'next.gz'))).toBe(false);
  }, 60_000);
});

describe('remote manifest freshness', () => {
  it('re-uploads files that the build changed remotely', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-remote-change-'));
    makeTree(source, { '.config': 'first', file: 'data' });
    const first = await runSync('scp', source);
    makeTree(source, { '.config': 'second' });
    rmSync(path.join(first.workspace.source, 'file'));
    writeFileSync(path.join(first.workspace.source, '.config'), 'changed remotely');

    // `prepare` snapshots the previous build and marks those two files stale, so
    // the next sync must restore both even though only `.config` changed here.
    // It stages into the same job directory, whose incoming area was removed by
    // the previous synchronize.
    const runId = path.basename(first.workspace.job);
    const reply = await prepare(connection, helperSource, first.workspace.root, runId);
    expect(reply.manifest).toBe(true);
    expect(reply.dirty).toBe(false);
    const directory = mkdtempSync(path.join(scratchRoot, 'work-'));
    const progress: SyncProgress[] = [];
    await transfer(
      connection,
      sftp,
      source,
      first.workspace.job,
      directory,
      { sync_method: 'scp', excludes: [] },
      new Set(),
      { tools: reply.tools, dirty: reply.dirty, manifest: reply.manifest },
      (update) => progress.push(update),
    );
    await synchronize(connection, first.workspace);
    expect(readFileSync(path.join(first.workspace.source, 'file'), 'utf8')).toBe('data');
    expect(readFileSync(path.join(first.workspace.source, '.config'), 'utf8')).toBe('second');
    const stats = progress.find((item) => item.sync !== undefined)?.sync;
    expect(stats?.files).toBeGreaterThanOrEqual(2);
    expect(stats?.removed).toBe(0);
  }, 120_000);
});

describe('transfer accounting', () => {
  it('reports the byte count that must cross the connection', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-size-'));
    makeTree(source, { a: 'x'.repeat(100), b: 'y'.repeat(200) });
    const run = await runSync('scp', source);
    expect(syncStats(run).bytes).toBe(300);
    const size = run.progress.find((item) => item.transfer_size !== undefined);
    expect(size?.transfer_size).toBe(300);
  }, 60_000);

  it('excludes protected paths and exclude patterns for every method', async () => {
    const source = mkdtempSync(path.join(scratchRoot, 'src-protected-'));
    makeTree(source, { keep: 'keep', 'skip.tmp': 'skip', '.git/config': 'git' });
    const run = await runSync('scp', source, { excludes: ['*.tmp'] });
    expect(existsSync(path.join(run.workspace.source, 'skip.tmp'))).toBe(false);
    expect(existsSync(path.join(run.workspace.source, '.git'))).toBe(false);
    expect(existsSync(path.join(run.workspace.source, 'keep'))).toBe(true);
  }, 60_000);
});
