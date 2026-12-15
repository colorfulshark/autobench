/**
 * Registry of runs whose local files are being mutated (delete/merge).
 *
 * History mutations must not overlap with a controller writing the same run, so
 * the Web layer reserves the (state dir, run id) keys before touching files.
 */

import { HistoryConflict } from '../../shared/errors.js';

const active = new Set<string>();

export function keyFor(stateDir: string, runId: string): string {
  return `${stateDir}\u0000${runId}`;
}

export function isBusy(key: string): boolean {
  return active.has(key);
}

/** Reserve every key or throw before any file is touched. */
export async function reserve(
  keys: string[],
  operations: { hasActiveKey(key: string): boolean },
): Promise<void> {
  for (const key of keys) {
    if (active.has(key) || operations.hasActiveKey(key)) {
      throw new HistoryConflict('部分运行正在使用，请稍后重试');
    }
  }
  for (const key of keys) active.add(key);
}

export function unreserve(keys: string[]): void {
  for (const key of keys) active.delete(key);
}
