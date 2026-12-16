import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DEPENDENCY_ERROR } from './messages.js';
import { HarnessError } from './errors.js';

export interface RuntimeSearchOptions {
  /** Overrides `process.env` for tests. */
  env?: NodeJS.ProcessEnv;
  /** Override the AutoBench installation root for dependency resolution in tests. */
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

/** Expand a leading `~` in an explicit runtime path. */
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

/** Resolve the exported CLI from AutoBench's module tree, including hoisted installs. */
function installedRuntime(projectRoot?: string): string | undefined {
  const require = createRequire(
    projectRoot ? path.resolve(projectRoot, 'package.json') : import.meta.url,
  );
  try {
    const bin = require.resolve('@deepseek-ai/dsh/lib/bin.js');
    return executable(bin) ? bin : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return undefined;
    throw error;
  }
}

/** An explicit override takes precedence over the pinned dependency and PATH. */
export function runtimePath(options: RuntimeSearchOptions = {}): string {
  const env = options.env ?? process.env;
  const configured = env.AUTOBENCH_DSH_BIN?.trim();
  if (configured) {
    const resolved = path.resolve(expandHome(configured, env.HOME));
    if (!executable(resolved)) {
      throw new HarnessError(`${DEPENDENCY_ERROR}：AUTOBENCH_DSH_BIN 不可执行（${resolved}）`);
    }
    return resolved;
  }
  const installed = installedRuntime(options.projectRoot);
  if (installed) return installed;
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
