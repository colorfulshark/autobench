/**
 * Fixtures for the source-sync port: local working trees, Git repositories,
 * gzip build manifests and the remote driver used by the integration test.
 *
 * The SSH test server executes commands on this machine, so the "remote" side of
 * an integration test is an ordinary directory tree. The driver functions below
 * invoke the *real* `remote/build_worker.py` actions (`prepare`/`synchronize`), so
 * every transferred blob is verified and unpacked exactly as on a builder host.
 */

import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stringifyJsonLossless } from '../../src/shared/json.js';
import { shellJoin } from '../../src/shared/shell.js';
import type { SftpSession, SshConnection } from '../../src/ssh/client.js';
import type { Manifest, SyncEntry } from '../../src/build/source_sync.js';

export interface Scratch {
  root: string;
  cleanup: () => void;
}

export function scratch(prefix = 'ab-sync-'): Scratch {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export interface TreeFile {
  content: string | Buffer;
  mode?: number;
}

/** Materialise a small source tree. */
export function makeTree(
  root: string,
  files: Record<string, TreeFile | string | Buffer>,
): void {
  for (const [name, value] of Object.entries(files)) {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    const file: TreeFile =
      typeof value === 'string' || Buffer.isBuffer(value) ? { content: value } : value;
    writeFileSync(target, file.content);
    if (file.mode !== undefined) chmodSync(target, file.mode);
  }
}

export function link(root: string, name: string, target: string): void {
  const destination = path.join(root, name);
  mkdirSync(path.dirname(destination), { recursive: true });
  symlinkSync(target, destination);
}

/** Set a file's mtime with full nanosecond precision (`touch -d @s.ns`). */
export function setMtimeNs(file: string, nanoseconds: bigint): void {
  const seconds = nanoseconds / 1_000_000_000n;
  const fraction = (nanoseconds % 1_000_000_000n).toString().padStart(9, '0');
  const result = spawnSync('touch', ['-d', `@${seconds.toString()}.${fraction}`, file], {
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`touch failed: ${result.stderr}`);
}

/** Run `git` with a fixed identity, as the pytest fixtures do. */
export function git(root: string, args: string[]): string {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=example', '-c', 'user.email=test@example.org', ...args],
    { cwd: root, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

/** Initialise a repository with one commit containing the current tree. */
export function initRepo(root: string): string {
  git(root, ['init', '-q']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'initial']);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

/** Write a gzip manifest the way the remote build worker does. */
export function writeManifestFile(
  file: string,
  manifest: { id: string | null; files: Record<string, SyncEntry> },
): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(Buffer.from(stringifyJsonLossless(manifest), 'utf8'), { level: 1 }));
}

/** Decode a gzip manifest with the system gzip, exactly as the remote helper. */
export function manifestText(file: string): string {
  const result = spawnSync(
    'python3',
    ['-c', 'import gzip,sys; sys.stdout.write(gzip.open(sys.argv[1],"rt").read())', file],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`gzip decode failed: ${result.stderr}`);
  return result.stdout;
}

/** Decode a gzip manifest into plain JS (mtimes stay strings, see caller). */
export function readManifestFile(file: string): Manifest {
  const parsed = JSON.parse(manifestText(file)) as {
    id: string | null;
    files: Record<string, [string, number, number | string | null, string]>;
  };
  const files: Record<string, SyncEntry> = {};
  for (const [name, [kind, mode, mtime, value]] of Object.entries(parsed.files)) {
    files[name] = [
      kind as SyncEntry[0],
      mode,
      mtime === null ? null : BigInt(String(mtime)),
      value,
    ];
  }
  return { id: parsed.id, files };
}

const SYNCHRONIZE_DRIVER = `import importlib.util
import sys
from pathlib import Path

helper = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("build_worker", helper)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
worker.synchronize(Path(sys.argv[1]), Path(sys.argv[2]), lambda: None)
`;

export interface RemoteWorkspace {
  root: string;
  job: string;
  incoming: string;
  source: string;
  driver: string;
}

/**
 * Create the remote side of a build: the workspace root, one job directory with
 * an `incoming` staging area, and the synchronize driver.
 */
export async function makeRemoteWorkspace(
  sftp: SftpSession,
  root: string,
  runId: string,
  helper: string,
): Promise<RemoteWorkspace> {
  const job = path.join(root, 'jobs', runId);
  // `prepare` creates `incoming` itself (mkdir parents=True, no exist_ok) exactly
  // like the real build worker; the worker removes it again when the build ends.
  const incoming = path.join(job, 'incoming');
  const source = path.join(root, 'src');
  mkdirSync(job, { recursive: true });
  mkdirSync(source, { recursive: true });
  const driver = path.join(job, 'synchronize.py');
  const script = SYNCHRONIZE_DRIVER.replace(
    'helper = Path(sys.argv[1])',
    `helper = Path(${JSON.stringify(helper)})`,
  );
  await sftp.writeFile(driver, Buffer.from(script, 'utf8'), 0o600);
  return { root, job, incoming, source, driver };
}

export interface PrepareReply {
  root: string;
  tools: string[];
  dirty: boolean;
  manifest: boolean;
}

/** Run the real remote `prepare` action (snapshot + base.gz) over SSH. */
export async function prepare(
  connection: SshConnection,
  helperSource: string,
  root: string,
  runId: string,
): Promise<PrepareReply> {
  const command = shellJoin(['python3', '-c', helperSource, 'prepare', root, runId, '60']);
  const result = await connection.exec(command, { timeoutMs: 60_000 });
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`prepare reply was not JSON: ${result.stdout}${result.stderr}`);
  }
  const reply = parsed as { error?: string } & Partial<PrepareReply>;
  if (reply.error !== undefined) throw new Error(`prepare failed: ${reply.error}`);
  if (
    typeof reply.root !== 'string' ||
    !Array.isArray(reply.tools) ||
    typeof reply.dirty !== 'boolean' ||
    typeof reply.manifest !== 'boolean'
  ) {
    throw new Error('prepare reply is incomplete');
  }
  return reply as PrepareReply;
}

/** Apply the staged next.gz with the real unpacker (build_worker.synchronize). */
export async function synchronize(
  connection: SshConnection,
  workspace: RemoteWorkspace,
): Promise<void> {
  const command = shellJoin([
    'python3',
    workspace.driver,
    workspace.root,
    workspace.job,
  ]);
  const result = await connection.exec(command, { timeoutMs: 60_000 });
  if (result.code !== 0) {
    throw new Error(`synchronize failed (${String(result.code)}): ${result.stderr}`);
  }
  // The real worker removes its staging area after unpacking; a second build in
  // the same workspace must find a clean `incoming` directory.
  rmSync(workspace.incoming, { recursive: true, force: true });
}

/** Read a remote file's bytes (the "remote" is this machine in the fixture). */
export function remoteFile(file: string): Buffer {
  return readFileSync(file);
}
