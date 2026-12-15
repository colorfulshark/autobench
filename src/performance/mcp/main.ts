/**
 * Node MCP stdio server bridging AutoBench tools to the controller.
 *
 * Ported from `src/autobench/performance/mcp.py`. The server is started by the
 * runtime's `mcp-client` row as `node dist/performance/mcp/main.js <socket>` and
 * is bound to exactly one controller through that private unix socket:
 *
 * 1. the MCP client (the model) calls one tool;
 * 2. this process writes `[tool, params]` as one JSON line to the socket;
 * 3. the controller dispatches the tool and answers with one JSON line;
 * 4. the reply text becomes the tool result the model sees.
 *
 * A disconnect is reported with the Python server's exact Chinese text: the
 * operation may already be committed, so the model must verify with
 * `get_task_context` instead of retrying blindly.
 */

import { connect, type Socket } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LineReader, encodeJsonLine } from '../harness/line.js';
import { TOOL_DECLARATIONS, type ToolDeclaration } from './tools.js';

/** Socket read limit; matches the Python MCP client's `limit=4 MiB`. */
export const SOCKET_LIMIT_BYTES = 4 * 1024 * 1024;

/** Reply text returned when the controller is unreachable or hung up. */
export const DISCONNECT_ERROR =
  'AutoBench 连接中断，操作可能已提交。先用 get_task_context 核对操作。' +
  '作业重试须复用原 request_id，其他操作先只读核实现场，勿直接重放。';

/** Raised when the controller connection closes without a reply. */
export class ConnectionInterrupted extends Error {
  constructor() {
    super(DISCONNECT_ERROR);
    this.name = 'ConnectionInterrupted';
  }
}

/**
 * Send one `[tool, params]` line and return the controller's raw reply text.
 *
 * Each call opens its own connection, exactly like the Python server: the
 * controller treats every connection as one request, so no request ids are
 * needed and a stale reply can never be paired with a later call. The reply
 * keeps the controller's trailing newline, matching `reader.readline()` in
 * Python.
 */
export async function call(
  socketPath: string,
  tool: string,
  params: Record<string, unknown>,
): Promise<string> {
  const socket: Socket = connect(socketPath);
  try {
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('error', reject);
      });
    } catch (error) {
      // The controller is not reachable at all: nothing was submitted, so the
      // operation-safety guidance would be misleading. Surface the OS error the
      // way FastMCP reports a failed `open_unix_connection` instead.
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    const line = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const reader = new LineReader({
        maxLineBytes: SOCKET_LIMIT_BYTES,
        onLine: (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
      });
      const decoder = new TextDecoder('utf-8');
      socket.on('data', (chunk: Buffer) => reader.push(decoder.decode(chunk, { stream: true })));
      socket.once('end', () => {
        reader.end();
        if (!settled) {
          settled = true;
          reject(new ConnectionInterrupted());
        }
      });
      socket.once('error', (error) => {
        if (settled) return;
        settled = true;
        reject(new ConnectionInterrupted());
        void error;
      });
      socket.write(encodeJsonLine([tool, params]));
    });
    return `${line}\n`;
  } finally {
    socket.destroy();
  }
}

/**
 * Wrap a declaration as an MCP tool returning the controller's reply text.
 *
 * `structuredContent` mirrors FastMCP's conversion of a `str` return value, so
 * clients that read structured results see the same shape as before.
 */
function handler(declaration: ToolDeclaration, socketPath: string) {
  return async (
    args: Record<string, unknown>,
  ): Promise<{
    content: Array<{ type: 'text'; text: string }>;
    structuredContent: { result: string };
  }> => {
    const text = await call(socketPath, declaration.name, declaration.params(args));
    return { content: [{ type: 'text', text }], structuredContent: declaration.result(text) };
  };
}

/** Build the MCP server with all 17 AutoBench tools registered. */
export function buildServer(socketPath: string): McpServer {
  const server = new McpServer({ name: 'AutoBench', version: '1.0.0' });
  for (const declaration of TOOL_DECLARATIONS) {
    server.registerTool(
      declaration.name,
      {
        description: declaration.description,
        inputSchema: declaration.schema,
        outputSchema: declaration.outputSchema,
      },
      handler(declaration, socketPath),
    );
  }
  return server;
}

/**
 * Run the stdio server until stdin closes.
 *
 * `argv[0]` is the controller socket path; a missing argument exits non-zero so
 * the runtime's `failOnStartupError` surfaces a clear startup failure instead of
 * a server that fails every call.
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const socketPath = argv[0];
  if (!socketPath) {
    process.stderr.write('AutoBench MCP server requires the controller socket path\n');
    process.exit(2);
    return;
  }
  const server = buildServer(socketPath);
  await server.connect(new StdioServerTransport());
}

/** True when this module is the process entry point. */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === new URL(`file://${entry}`).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
