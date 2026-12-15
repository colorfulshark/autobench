/**
 * Locate and describe the official `dsh` runtime the harness client launches.
 *
 * The Python implementation resolved `sys.prefix/share/autobench/node_modules/.bin/dsh`
 * and honoured `AUTOBENCH_DSH_BIN`. A Node installation has no `sys.prefix`, so
 * the resolver searches, in order (see docs/nodejs-migration-plan.md):
 *
 * 1. `AUTOBENCH_DSH_BIN` (explicit override, same variable name as Python);
 * 2. the Python deployment's bundled runtime under `$VIRTUAL_ENV` or a sibling
 *    `autobench` checkout's `.venv` (the legacy controller's location, and the
 *    only layout known to ship a `sdk-preset`-capable runtime);
 * 3. the local project's `node_modules/.bin/dsh`;
 * 4. `dsh` on `PATH`.
 *
 * There is no fallback profile: a runtime without `sdk-preset` support fails the
 * session start instead of silently composing a different agent.
 */

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { DEPENDENCY_ERROR } from './messages.js';
import { HarnessError } from './errors.js';

export interface RuntimeSearchOptions {
  /** Overrides `process.env` for tests. */
  env?: NodeJS.ProcessEnv;
  /** Project root used for the local `node_modules/.bin/dsh` candidate. */
  projectRoot?: string;
}

function executable(candidate: string): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Expand a leading `~` the way the Python resolver's `.expanduser()` does. */
export function expandHome(value: string, home = process.env.HOME): string {
  if (value === '~') return home ?? value;
  if (value.startsWith('~/')) return path.join(home ?? '', value.slice(2));
  return value;
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.PATH ?? '';
  for (const directory of raw.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

function pythonVenvRuntime(env: NodeJS.ProcessEnv, projectRoot: string): string | undefined {
  const candidates: string[] = [];
  const virtualEnv = env.VIRTUAL_ENV;
  if (virtualEnv) {
    candidates.push(path.join(virtualEnv, 'share', 'autobench', 'node_modules', '.bin', 'dsh'));
  }
  // The migration's reference deployment keeps the Python venv next to this
  // checkout (`<upstream>/autobench/.venv`) while this project lives in a
  // sibling directory; probe that layout without requiring it to exist.
  const parent = path.dirname(projectRoot);
  candidates.push(
    path.join(parent, 'autobench', '.venv', 'share', 'autobench', 'node_modules', '.bin', 'dsh'),
  );
  const home = env.HOME;
  if (home) {
    candidates.push(
      path.join(
        home,
        'upstream',
        'autobench',
        '.venv',
        'share',
        'autobench',
        'node_modules',
        '.bin',
        'dsh',
      ),
    );
  }
  return candidates.find(executable);
}

/**
 * Resolve the runtime binary path.
 *
 * Throws a `HarnessError` carrying the Python dependency message when nothing is
 * executable, so the API layer can surface the same text as before.
 */
export function runtimePath(options: RuntimeSearchOptions = {}): string {
  const env = options.env ?? process.env;
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const configured = env.AUTOBENCH_DSH_BIN?.trim();
  if (configured) {
    const resolved = path.resolve(expandHome(configured, env.HOME));
    if (!executable(resolved)) {
      throw new HarnessError(`${DEPENDENCY_ERROR}：AUTOBENCH_DSH_BIN 不可执行（${resolved}）`);
    }
    return resolved;
  }
  const venv = pythonVenvRuntime(env, projectRoot);
  if (venv) return path.resolve(venv);
  const local = path.join(projectRoot, 'node_modules', '.bin', 'dsh');
  if (executable(local)) return local;
  const onPath = findOnPath('dsh', env);
  if (onPath) return path.resolve(onPath);
  throw new HarnessError(DEPENDENCY_ERROR);
}

/** True when a usable runtime and the Node child-process APIs are present. */
export function available(options: RuntimeSearchOptions = {}): boolean {
  try {
    runtimePath(options);
    return true;
  } catch {
    return false;
  }
}

/** Check that a path exists without throwing, for diagnostics. */
export function existingRuntime(options: RuntimeSearchOptions = {}): string | undefined {
  try {
    return runtimePath(options);
  } catch {
    return undefined;
  }
}

/** Report the bound `dsh --version`; `undefined` when the runtime is missing. */
export function runtimeVersion(
  bin: string,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): string | undefined {
  if (!existsSync(bin)) return undefined;
  const result = spawnSync(bin, ['--version'], {
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 10_000,
  });
  if (result.status !== 0) return undefined;
  return result.stdout.trim();
}
