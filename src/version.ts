/** Installed package version, read from package.json at build time. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function loadVersion(): string {
  // dist/version.js -> package root; src/version.ts -> package root as well.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '..', 'package.json'),
    path.join(here, '..', '..', 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: string };
      if (typeof parsed.version === 'string' && parsed.version) return parsed.version;
    } catch {
      // Try the next candidate during development and in the packaged layout.
    }
  }
  return '0.0.0';
}

export const VERSION = loadVersion();
