/** Locate and read the bundled remote helper without assuming a directory. */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let cached: string | null = null;

/**
 * The helper ships inside the package (`remote/remote_runner.py`). It is found
 * relative to the module file for both `src/` and `dist/` layouts.
 */
export function remoteRunnerSource(): string {
  if (cached !== null) return cached;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', '..', 'remote', 'remote_runner.py'),
    path.resolve(here, '..', '..', 'remote', 'remote_runner.py'),
    path.resolve(process.cwd(), 'remote', 'remote_runner.py'),
  ];
  for (const candidate of candidates) {
    try {
      cached = readFileSync(candidate, 'utf8');
      return cached;
    } catch {
      // Try the next layout.
    }
  }
  throw new Error('bundled remote runner not found');
}

/** Warm the cache at startup so the scheduler never fails mid-run. */
export function resetRunnerSourceCache(): void {
  cached = null;
}
