#!/usr/bin/env node
// Build the TypeScript controller and make the CLI entry executable.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const result = spawnSync(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.build.json')], {
  stdio: 'inherit',
  cwd: root,
});
if (result.status !== 0) process.exit(result.status ?? 1);
const entry = path.join(root, 'dist', 'cli', 'entry.js');
if (!existsSync(entry)) {
  console.error(`build: missing ${entry}`);
  process.exit(1);
}
chmodSync(entry, 0o755);
