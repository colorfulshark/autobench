/**
 * Cross-process file locks.
 *
 * The Python controller guarded state with `fcntl.flock`, so a Node process must
 * take the *same* advisory lock to stay mutually exclusive with an older
 * controller. `fs` exposes no flock, and a native addon would add a build
 * dependency, so the lock is held by a small `flock(1)` child process that
 * keeps the descriptor open until it is released. util-linux `flock` is present
 * on every supported control host (it shipped with the Python deployment too).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, openSync, closeSync, writeSync } from 'node:fs';
import path from 'node:path';
import { AutoBenchError } from '../../shared/errors.js';

/** Create a directory with 0700 permissions, matching the Python helper. */
export function privateDir(directory: string): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  return directory;
}

export interface FileLock {
  readonly path: string;
  release(): Promise<void>;
}

interface HeldLock {
  child: ChildProcess;
  path: string;
}

const held = new Map<string, HeldLock>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const lock of held.values()) {
      try {
        lock.child.stdin?.end();
      } catch {
        // The child is already gone; nothing to release.
      }
    }
  });
}

/**
 * Acquire an exclusive non-blocking lock. Resolves with a release handle, or
 * throws `AutoBenchError` when another controller already holds the lock.
 */
export async function acquireFileLock(lockPath: string): Promise<FileLock> {
  privateDir(path.dirname(lockPath));
  // Ensure the file exists so the descriptor can be chmod-ed before locking.
  if (!held.has(lockPath)) {
    try {
      const fd = openSync(lockPath, 'a');
      try {
        writeSync(fd, '');
        chmodSync(lockPath, 0o600);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      throw new AutoBenchError(`cannot prepare lock file ${lockPath}: ${(error as Error).message}`);
    }
  }
  installExitHook();
  const child = spawn(
    'flock',
    ['-n', '--', lockPath, 'sh', '-c', 'echo AUTOBENCH-LOCKED; exec cat'],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const acquired = await new Promise<boolean>((resolve, reject) => {
    let output = '';
    child.on('error', reject);
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.includes('AUTOBENCH-LOCKED')) resolve(true);
    });
    child.on('exit', (code) => {
      if (!output.includes('AUTOBENCH-LOCKED')) resolve(false);
      void code;
    });
  }).catch((error: unknown) => {
    child.kill('SIGKILL');
    throw new AutoBenchError(`cannot start flock: ${(error as Error).message}`);
  });
  if (!acquired) {
    child.kill('SIGKILL');
    throw new AutoBenchError(`another controller holds lock ${path.basename(lockPath)}`);
  }
  held.set(lockPath, { child, path: lockPath });
  let released = false;
  return {
    path: lockPath,
    release: async (): Promise<void> => {
      if (released) return;
      released = true;
      held.delete(lockPath);
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

/** Run `operation` while holding an exclusive cross-process lock. */
export async function withFileLock<T>(lockPath: string, operation: () => Promise<T>): Promise<T> {
  const lock = await acquireFileLock(lockPath);
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}

/** Lock a physical machine, keyed by its configured identifier. */
export function machineLockPath(stateDir: string, machineName: string): string {
  const key = createHashHex(machineName);
  return path.join(stateDir, 'locks', `machine-${key}.lock`);
}

function createHashHex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
