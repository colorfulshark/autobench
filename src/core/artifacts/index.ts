/** Path checks shared by raw artifact downloads and generated reports. */

import { lstatSync } from 'node:fs';
import path from 'node:path';
import { UnsafeArtifactPath } from '../../shared/errors.js';

/**
 * Resolve an artifact below `root`, refusing absolute paths, `..` traversal,
 * backslashes and symlinks anywhere on the way to the target.
 */
export function resultPath(root: string, name: string): string {
  if (!name || name.includes('\\') || name.startsWith('/')) {
    throw new UnsafeArtifactPath('无效的产物路径');
  }
  const parts = name.split('/').filter((part) => part !== '');
  if (parts.some((part) => part === '..' || part === '.')) {
    throw new UnsafeArtifactPath('无效的产物路径');
  }
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch {
      // A missing component is not a symlink; the caller reports the miss.
      continue;
    }
    if (info.isSymbolicLink()) throw new UnsafeArtifactPath('不允许访问符号链接产物');
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(current);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new UnsafeArtifactPath('产物路径越界');
  }
  return current;
}
