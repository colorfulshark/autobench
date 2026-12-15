/**
 * Resolve how the runtime should start the AutoBench MCP server.
 *
 * The `@deepseek-ai/dsh-mcp-client` row launches the MCP server as a child
 * process, so the controller must name an executable and arguments that resolve
 * in every supported layout:
 *
 * - a compiled build: `dist/performance/mcp/main.js` run with plain `node`;
 * - a source checkout: `src/performance/mcp/main.ts` run through `tsx`.
 *
 * Resolution order avoids a subtle failure: the runtime starts the MCP child
 * with the private task workspace as its working directory, so `--import tsx`
 * cannot be resolved there. The compiled build is therefore preferred whenever
 * it exists, and otherwise the `tsx` loader is named by an absolute file URL.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Path of this module's directory (`.../performance/harness`). */
function harnessDirectory(): string {
  return import.meta.dirname;
}

/**
 * Absolute path of the MCP entry point.
 *
 * @param prefer `'compiled'` looks for `dist/performance/mcp/main.js` first,
 * `'source'` looks for the `.ts` sibling first. Both fall back to the other.
 */
export function mcpEntry(prefer: 'compiled' | 'source' = 'compiled'): string {
  const here = harnessDirectory();
  const compiled = path.resolve(here, '..', '..', '..', 'dist', 'performance', 'mcp', 'main.js');
  const source = path.resolve(here, '..', 'mcp', 'main.ts');
  const candidates = prefer === 'compiled' ? [compiled, source] : [source, compiled];
  return candidates.find((candidate) => existsSync(candidate)) ?? compiled;
}

/**
 * Default launch arguments for the Node MCP server bound to `socket`.
 *
 * Returns arguments only; the caller supplies the executable (`process.execPath`).
 */
export function defaultMcpArgs(socket: string): string[] {
  const entry = mcpEntry();
  if (entry.endsWith('.ts')) return ['--import', tsxLoader(), entry, socket];
  return [entry, socket];
}

/** Absolute `tsx` loader URL, independent of the child process working directory. */
function tsxLoader(): string {
  try {
    return pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  } catch {
    // `tsx` is a dev dependency: a production install only ships the build.
    return 'tsx';
  }
}
