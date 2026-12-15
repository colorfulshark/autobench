/**
 * Private controller socket for the AutoBench MCP server.
 *
 * Ported from `harness.py:serve`. One unix-socket server binds the MCP child
 * process to exactly one controller task. Each connection carries one request:
 *
 * 1. the MCP server writes `[tool, params]` as a single JSON line;
 * 2. the controller dispatches the tool;
 * 3. the reply is written back as one JSON line.
 *
 * If the MCP client disconnects while a tool is still running, the reply is
 * dropped and the connection is abandoned: the controller owns the operation,
 * so cancelling the waiter must never cancel work already started. This is what
 * makes `request_id` idempotency and `resume_required` tracking safe.
 */

import { createServer, type Server, type Socket } from 'node:net';
import { unlink } from 'node:fs/promises';
import { LineReader, encodeJsonLine } from './line.js';
import type { JsonObject, JsonValue } from './types.js';

/** Socket read buffer limit; matches the Python server's `limit=4 MiB`. */
export const SOCKET_LIMIT_BYTES = 4 * 1024 * 1024;

export type ControllerDispatcher = (name: string, params: JsonObject) => Promise<unknown>;

interface Connection {
  socket: Socket;
  done: () => void;
}

/**
 * Unix-socket server that hands each MCP request to a dispatcher.
 *
 * `listen()` binds the path; `close()` stops accepting, drops in-flight
 * connections and removes the socket file.
 */
export class PrivateSocketServer {
  private readonly connections = new Set<Connection>();
  private closed = false;

  private constructor(
    private readonly server: Server,
    readonly path: string,
    private readonly dispatch: ControllerDispatcher,
  ) {}

  /** Bind a socket path and start accepting controller calls. */
  static listen(socketPath: string, dispatch: ControllerDispatcher): Promise<PrivateSocketServer> {
    const server: Server = createServer({ allowHalfOpen: true });
    const instance = new PrivateSocketServer(server, socketPath, dispatch);
    server.on('connection', (socket: Socket) => instance.accept(socket));
    return new Promise<PrivateSocketServer>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve(instance);
      });
    });
  }

  /** Stop accepting, drop in-flight replies and unlink the socket file. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const connection of [...this.connections]) connection.socket.destroy();
    this.connections.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    await unlink(this.path).catch(() => undefined);
  }

  private accept(socket: Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    const connection: Connection = { socket, done: () => this.connections.delete(connection) };
    this.connections.add(connection);
    const reader = new LineReader({
      maxLineBytes: SOCKET_LIMIT_BYTES,
      onLine: (line) => {
        void this.serve(socket, line);
      },
      onOverflow: () => {
        socket.destroy();
        connection.done();
      },
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => reader.push(chunk));
    socket.on('end', () => {
      reader.end();
      connection.done();
    });
    socket.on('error', () => connection.done());
    socket.on('close', () => connection.done());
  }

  private async serve(socket: Socket, line: string): Promise<void> {
    // The MCP server sends a positional `[tool, params]` array, not a JSON-RPC
    // object, so this decoder intentionally differs from `parseJsonLine`.
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (!Array.isArray(frame)) return;
    const [name, params] = frame as [unknown, unknown];
    if (typeof name !== 'string') return;
    const request: JsonObject =
      params !== null && typeof params === 'object' && !Array.isArray(params)
        ? (params as JsonObject)
        : {};
    let connected = true;
    socket.once('close', () => {
      connected = false;
    });
    let reply: unknown;
    try {
      reply = await this.dispatch(name, request);
    } catch {
      // A dispatcher that throws leaves the connection without a reply, exactly
      // like the Python server: the MCP client then reports the "operation may
      // already be committed" warning instead of retrying blindly.
      socket.destroy();
      return;
    }
    if (!connected || socket.destroyed) return;
    socket.write(encodeJsonLine(reply as JsonValue));
    socket.end();
  }
}
