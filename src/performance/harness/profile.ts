/**
 * Generate the `--patch` overlay the runtime composes over `sdk-preset`.
 *
 * Ported from `harness.py:profile()`. The overlay has two jobs:
 *
 * 1. always extend the DeepSeek provider's retry policy at the provider level,
 *    never at the agent level, because replaying `agent.run()` could repeat MCP
 *    operations already completed in the same turn;
 * 2. when the controller serves an MCP socket, insert the AutoBench MCP client
 *    into the Host rows of `sdk-preset`.
 *
 * The isolated connection probe (`ask()`) has no socket. For that case only, the
 * preset declaration is replaced with a tool-free persona that always answers
 * "OK", so the probe cannot touch the machine. Agent tools are children of the
 * preset, not patchable Host rows, which is why the preset row must be restated
 * completely.
 */

import { writeFileSync } from 'node:fs';
import YAML from 'yaml';
import { defaultMcpArgs } from './launcher.js';
import { RETRY_POLICY } from './messages.js';

/** Persona prefix used by the isolated model-connection probe. */
export const PROBE_PREFIX = '只回答 OK。';

/** The MCP client row injected when a controller socket exists. */
export interface McpClientOptions {
  /** Executable that starts the MCP server (`node` for the TypeScript build). */
  command: string;
  /** Arguments; the last element is the controller socket path. */
  args: string[];
  serverName?: string;
}

export interface ProfileOptions {
  /** Controller socket path; `null`/omitted means no MCP tools are mounted. */
  socket?: string | null;
  /** Command/args override; defaults to the current Node process and built entry. */
  mcp?: McpClientOptions;
}

/** One patch row: either a row override or an `insert` list. */
export type ProfileRow =
  | { id: string; config: Record<string, unknown> }
  | { insert: Record<string, unknown>[] };

/** Build the patch document in `sort_keys=false` order, as PyYAML emits it. */
export function profileRows(options: ProfileOptions = {}): ProfileRow[] {
  const rows: ProfileRow[] = [
    { id: 'agent-preset-registry', config: { default: 'standard' } },
  ];
  if (!options.socket) {
    // Only the isolated connection probe gets a tool-free declaration.
    rows.push({
      id: 'preset-standard',
      config: {
        id: 'standard',
        order: 1,
        plugins: [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { prefix: PROBE_PREFIX, complete: true, includeRuntimeContext: false },
          },
        ],
      },
    });
  }
  rows.push({ id: 'llm-deepseek', config: { retryPolicy: RETRY_POLICY } });
  if (options.socket) {
    const mcp = options.mcp ?? {
      command: process.execPath,
      args: defaultMcpArgs(options.socket),
    };
    rows.push({
      insert: [
        {
          id: 'autobench-mcp',
          name: '@deepseek-ai/dsh-mcp-client',
          config: {
            serverName: mcp.serverName ?? 'autobench',
            transport: 'stdio',
            command: mcp.command,
            args: mcp.args,
            // Include queue time and multi-day runs. Node timers overflow to
            // 1 ms above the signed 32-bit limit, so the maximum is the cap.
            toolCallTimeoutMs: 2_147_483_647,
            failOnStartupError: true,
          },
        },
      ],
    });
  }
  return rows;
}

/** Render the patch YAML, preserving key order. */
export function profileText(options: ProfileOptions = {}): string {
  return YAML.stringify(profileRows(options), {
    sortMapEntries: false,
    lineWidth: 0,
    aliasDuplicateObjects: false,
  });
}

/** Write the patch overlay and return its path. */
export function profile(file: string, options: ProfileOptions = {}): string {
  writeFileSync(file, profileText(options), 'utf8');
  return file;
}
