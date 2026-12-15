/**
 * Integration tests for the Node AutoBench MCP server.
 *
 * The server is launched exactly as the runtime launches it — `node <entry>
 * <socket>` — and driven through the official MCP client over stdio, so this
 * covers the real transport, tool listing and call path. A fake controller
 * listens on the unix socket and records the `[tool, params]` frames, which is
 * what `mcp.py` produced before the migration.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LineReader } from '../../src/performance/harness/line.js';
import { DISCONNECT_ERROR } from '../../src/performance/mcp/main.js';
import { TOOL_DECLARATIONS, TOOL_NAMES } from '../../src/performance/mcp/tools.js';
import { referencePython, referenceSource } from '../helpers/performance-fixtures.js';
import { spawnSync } from 'node:child_process';

/** Drop the JSON-Schema dialect marker the SDK adds. */
function withoutSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...schema };
  delete copy.$schema;
  return copy;
}

/**
 * Rewrite `type: [X, "null"]` into the `anyOf: [{type: X}, {type: "null"}]`
 * spelling pydantic uses. The two are equivalent drafts of the same constraint.
 */
function normalizeNullable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeNullable(item));
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (Array.isArray(type) && (type as unknown[]).includes('null')) {
    const rest = (type as unknown[]).filter((entry) => entry !== 'null');
    const rewritten: Record<string, unknown> = { ...record };
    delete rewritten.type;
    rewritten.anyOf = [{ type: rest.length === 1 ? rest[0] : rest }, { type: 'null' }];
    return normalizeNullable(rewritten);
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) result[key] = normalizeNullable(entry);
  return result;
}

/** Absolute path of the MCP entry point; tests run through `tsx`, not `dist`. */
const ENTRY = path.resolve(process.cwd(), 'src', 'performance', 'mcp', 'main.ts');

interface RecordedCall {
  tool: string;
  params: Record<string, unknown>;
}

/** A fake controller: answers each connection with one JSON line. */
interface FakeController {
  socketPath: string;
  calls: RecordedCall[];
  /** Replace the reply for the next calls; `null` closes without replying. */
  reply: ((call: RecordedCall) => unknown) | null;
  close(): Promise<void>;
}

async function startController(socketPath: string): Promise<FakeController> {
  const calls: RecordedCall[] = [];
  const controller: FakeController = {
    socketPath,
    calls,
    reply: (call) => ({ ok: true, echo: call.tool }),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  const server: Server = createServer((socket) => {
    const reader = new LineReader({
      onLine: (line) => {
        const frame = JSON.parse(line) as [string, Record<string, unknown>];
        const call = { tool: frame[0], params: frame[1] };
        calls.push(call);
        const reply = controller.reply;
        if (reply === null) {
          socket.destroy();
          return;
        }
        socket.write(`${JSON.stringify(reply(call))}\n`);
        socket.end();
      },
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => reader.push(chunk));
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  void ENTRY;
  return controller;
}

/** Launch the real MCP server over stdio and connect a client to it. */
async function connect(
  socketPath: string,
): Promise<{ client: Client; transport: StdioClientTransport }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', ENTRY, socketPath],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'autobench-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

describe('AutoBench MCP server', () => {
  let work: string;
  let controller: FakeController;

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'ab-mcp-'));
    controller = await startController(path.join(work, 'controller.sock'));
  });

  afterAll(async () => {
    await controller.close();
    await rm(work, { recursive: true, force: true });
  });

  it('lists exactly the 17 Python tools with identical descriptions', async () => {
    const { client, transport } = await connect(controller.socketPath);
    try {
      const listing = await client.listTools();
      expect(listing.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      const descriptions = new Map(
        TOOL_DECLARATIONS.map((entry) => [entry.name, entry.description]),
      );
      for (const tool of listing.tools) {
        expect(tool.description).toBe(descriptions.get(tool.name));
      }
      const startBenchmark = listing.tools.find((tool) => tool.name === 'start_benchmark');
      expect(startBenchmark?.inputSchema.required).toEqual(['request_id']);
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('forwards calls as `[tool, params]` and returns the reply text', async () => {
    const { client, transport } = await connect(controller.socketPath);
    try {
      const result = await client.callTool({
        name: 'get_performance_data',
        arguments: { system: 'target/os' },
      });
      expect(result.structuredContent).toEqual({
        result: `${JSON.stringify({ ok: true, echo: 'get_performance_data' })}\n`,
      });
      // The controller's line terminator is retained, matching `readline()`
      // in the Python server.
      expect(result.content).toEqual([
        {
          type: 'text',
          text: `${JSON.stringify({ ok: true, echo: 'get_performance_data' })}\n`,
        },
      ]);
      expect(controller.calls.at(-1)).toEqual({
        tool: 'get_performance_data',
        params: { system: 'target/os', offset: 0, current: false },
      });

      await client.callTool({ name: 'run_quick_check', arguments: { system: 'target/os' } });
      expect(controller.calls.at(-1)).toEqual({
        tool: 'run_quick_check',
        params: { system: 'target/os', profile_prefix: [] },
      });

      await client.callTool({
        name: 'ssh_exec',
        arguments: { system: 'target/os', command: 'uname -a', description: 'probe' },
      });
      expect(controller.calls.at(-1)).toEqual({
        tool: 'ssh_exec',
        params: {
          system: 'target/os',
          command: 'uname -a',
          save_as: null,
          description: 'probe',
          retry_of: null,
        },
      });
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('reports the Python disconnect text when the controller hangs up', async () => {
    const previous = controller.reply;
    controller.reply = null;
    const { client, transport } = await connect(controller.socketPath);
    try {
      const result = await client.callTool({ name: 'get_task_context', arguments: {} });
      expect(result.isError).toBe(true);
      const [block] = result.content as Array<{ type: string; text: string }>;
      expect(block?.text).toBe(DISCONNECT_ERROR);
      expect(block?.text).toContain('request_id');
      expect(block?.text).toContain('get_task_context');
    } finally {
      controller.reply = previous;
      await client.close();
      await transport.close();
    }
  });

  it('surfaces the connection error when the controller socket is missing', async () => {
    const missing = path.join(work, 'missing.sock');
    expect(existsSync(missing)).toBe(false);
    const { client, transport } = await connect(missing);
    try {
      const result = await client.callTool({ name: 'get_task_context', arguments: {} });
      expect(result.isError).toBe(true);
      const [block] = result.content as Array<{ type: string; text: string }>;
      // Nothing was submitted, so the model gets the OS error rather than the
      // "operation may already be committed" warning.
      expect(block?.text).toContain('ENOENT');
      expect(block?.text).not.toBe(DISCONNECT_ERROR);
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('matches the Python server tool surface exactly', async () => {
    const python = referencePython();
    const source = referenceSource();
    if (!python || !source) {
      expect(TOOL_DECLARATIONS).toHaveLength(17);
      return;
    }
    const script = [
      'import asyncio, json, sys',
      'sys.path.insert(0, sys.argv[1])',
      'import autobench.performance.mcp as mcp',
      'async def main():',
      '    tools = await mcp.server.list_tools()',
      "    print(json.dumps([{'name': t.name, 'description': t.description,",
      "                      'schema': t.inputSchema} for t in tools], ensure_ascii=False))",
      'asyncio.run(main())',
    ].join('\n');
    const result = spawnSync(python, ['-c', script, source], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.status).toBe(0);
    const reference = JSON.parse(result.stdout) as Array<{
      name: string;
      description: string;
      schema: Record<string, unknown>;
    }>;
    const { client, transport } = await connect(controller.socketPath);
    try {
      const listing = await client.listTools();
      expect(listing.tools.map((tool) => tool.name)).toEqual(reference.map((tool) => tool.name));
      for (const [index, tool] of listing.tools.entries()) {
        const expected = reference[index];
        expect(expected).toBeDefined();
        expect(tool.description).toBe(expected?.description);
        // The SDK adds `$schema`; every other member must be identical modulo
        // one equivalent spelling: zod-v4 emits `type: ["string","null"]` where
        // pydantic emits `anyOf: [{type:"string"},{type:"null"}]`. Both accept
        // exactly the same values, so normalize the union spelling.
        const actual = normalizeNullable(
          withoutSchema(tool.inputSchema as Record<string, unknown>),
        );
        expect(actual).toEqual(normalizeNullable(expected?.schema ?? {}));
        // FastMCP wraps `str` returns as `{result}`; the Node server must
        // advertise and return the same structured shape.
        // `additionalProperties: false` is a zod-v4 artifact; the accepted
        // result shape is the same object FastMCP advertises.
        expect(
          normalizeNullable(withoutSchema(tool.outputSchema as Record<string, unknown>)),
        ).toEqual({
          type: 'object',
          properties: { result: { type: 'string', title: 'Result' } },
          required: ['result'],
          additionalProperties: false,
          title: `${tool.name}Output`,
        });
      }
    } finally {
      await client.close();
      await transport.close();
    }
  }, 120_000);

  it('rejects calls with invalid arguments before reaching the controller', async () => {
    const { client, transport } = await connect(controller.socketPath);
    try {
      const before = controller.calls.length;
      const result = await client.callTool({ name: 'start_benchmark', arguments: {} });
      expect(result.isError).toBe(true);
      expect(controller.calls.length).toBe(before);
    } finally {
      await client.close();
      await transport.close();
    }
  });
});
