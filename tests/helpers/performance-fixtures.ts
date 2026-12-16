/**
 * Shared fixtures for the performance harness and MCP integration tests.
 *
 * The harness talks to the real `dsh` runtime, but tests must never spend money
 * on a model call. The fixture here starts a loopback HTTP endpoint that
 * understands the Anthropic Messages shape the DeepSeek provider posts to and
 * replies with a chosen failure mode (an authentication error by default), so a
 * full initialize → prompt → shutdown cycle runs without any paid request.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export type FakeModelMode =
  | 'auth'
  | 'rate-limit'
  | 'server'
  /** Accept the request but close the stream before `message_stop`. */
  | 'stream-closed'
  /** Reply with an empty assistant message. */
  | 'empty'
  /** Reply with a complete assistant message carrying `text`. */
  | 'success'
  /** Request one final report tool call, then acknowledge the result. */
  | 'report';

export interface CapturedModelRequest {
  url: string;
  body: Record<string, unknown>;
}

export interface FakeModelServer {
  /** Base URL to pass as `settings.base_url`. */
  url: string;
  /** Requests the runtime posted, in arrival order. */
  requests: CapturedModelRequest[];
  close(): Promise<void>;
}

const AUTH_BODY = JSON.stringify({
  error: { type: 'authentication_error', message: 'invalid api key' },
});

/** Start the loopback model endpoint for one failure mode. */
export async function startFakeModel(mode: FakeModelMode = 'auth'): Promise<FakeModelServer> {
  const requests: CapturedModelRequest[] = [];
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response);
  });
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      body = { raw };
    }
    requests.push({ url: request.url ?? '/', body });
    if (mode === 'auth') {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(AUTH_BODY);
      return;
    }
    if (mode === 'rate-limit') {
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }));
      return;
    }
    if (mode === 'server') {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { type: 'server_error', message: 'boom' } }));
      return;
    }
    if (mode === 'empty') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sse(emptyMessage()));
      return;
    }
    const continued =
      mode === 'report' &&
      requests.length === 4 &&
      JSON.stringify(body.messages).includes('请按新配置继续优化');
    if (mode === 'report' && (requests.length === 1 || continued)) {
      const input = continued
        ? { reason: '按新配置继续优化' }
        : {
            run_id: 'official-1',
            summary: '达标',
            changes: '优化查找路径',
            performance: '提高 6%',
            bottleneck: '重复查找',
            iterations: '第一轮达标',
            deliverables: '已部署',
            rollback: '恢复旧版本',
          };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        sse([
          messageStart(),
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: continued ? 'call_continue' : 'call_report',
              name: continued
                ? 'mcp__autobench__continue_optimization'
                : 'mcp__autobench__submit_final_report',
              input: {},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 80 },
          },
          { type: 'message_stop' },
        ]),
      );
      return;
    }
    if (mode === 'success' || mode === 'report') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sse(successMessage('OK')));
      return;
    }
    // stream-closed: a valid start followed by a dropped connection.
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(sse([messageStart()]));
    response.destroy();
  };
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake model listen failed');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sse(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

function messageStart(): Record<string, unknown> {
  return {
    type: 'message_start',
    message: {
      id: 'msg_fixture',
      role: 'assistant',
      type: 'message',
      model: 'deepseek-v4-flash',
      content: [],
      usage: { input_tokens: 8, output_tokens: 0 },
    },
  };
}

/** A complete assistant reply, used to exercise the success path without a model. */
function successMessage(text: string): Array<Record<string, unknown>> {
  return [
    messageStart(),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
}

function emptyMessage(): Array<Record<string, unknown>> {
  return [
    messageStart(),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
    { type: 'message_stop' },
  ];
}

/** Create a temporary task root, cleaned up by the caller. */
export async function taskRoot(
  prefix = 'ab-test-',
): Promise<{ root: string; remove: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  return {
    root,
    remove: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * A scriptable stand-in for the `dsh` runtime.
 *
 * It speaks the same newline-delimited JSON-RPC protocol but reacts according to
 * `FAKE_DSH_MODE`, which lets unit tests drive the real client through scenarios
 * the live runtime cannot be made to produce on demand (reverse questions,
 * malformed command results, timeouts) without a model call.
 *
 * Modes:
 * - `prompt` (default): ordinary prompt run ending at idle;
 * - `command`: native command run ending at `session.query.completed`;
 * - `error`: prompt run whose turn ends with `AUTH`;
 * - `question`: prompt run that asks the host a `user-question/ask`;
 * - `approval`: prompt run that asks the host for `approval/request`;
 * - `bad-command`: `session/query` answers with a malformed command result;
 * - `rpc-error`: `session/query` answers with a JSON-RPC error;
 * - `timeout`: `session/query` never answers.
 *
 * Every received frame is appended to `FAKE_DSH_LOG` as one JSON line so tests
 * can assert on the exact wire payload.
 */
const FAKE_RUNTIME_SOURCE = String.raw`#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_DSH_MODE ?? 'prompt';
const log = process.env.FAKE_DSH_LOG;
const messageId = 'fake-message';
// Use the session id the client names, so the session-tree notification
// filter matches exactly like the real runtime.
let sessionId = 'fake-session';
const pending = new Map();
let nextRequest = 100;

const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const event = (type, data) => notify('session.event', { sessionId, event: { type, data } });
const record = (frame) => {
  if (log) appendFileSync(log, JSON.stringify(frame) + '\n');
};
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextRequest++;
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });

const emitPrompt = (text, finish) => {
  event('agent/inbox/spliced', { target: 'next-turn', inserted: [{ id: messageId }] });
  notify('session.status', { sessionId, status: 'running' });
  event('assistant/message', {
    message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text }] },
  });
  event('turn/end', { reason: finish });
  notify('session.status', { sessionId, status: 'idle' });
};

async function handle(frame) {
  if (typeof frame.method !== 'string') {
    const waiter = pending.get(frame.id);
    if (waiter) {
      pending.delete(frame.id);
      waiter(frame);
    }
    return;
  }
  const reply = (result) => send({ jsonrpc: '2.0', id: frame.id, result });
  const fail = (message, code = -32603) =>
    send({ jsonrpc: '2.0', id: frame.id, error: { code, message } });
  if (frame.method === 'initialize') {
    reply({ serverInfo: { name: 'fake-dsh', version: '0.0.0' } });
    return;
  }
  if (frame.method === 'shutdown') {
    reply({});
    process.exit(0);
  }
  if (frame.method === 'session/working-directory/get') {
    reply({ cwd: '/fake/cwd' });
    return;
  }
  if (frame.method === 'session/working-directory/set') {
    reply({ cwd: '/fake/cwd' });
    return;
  }
  if (frame.method === 'session/resume' || frame.method === 'session/wait') {
    reply({});
    return;
  }
  if (frame.method !== 'session/query') {
    fail('unknown method', -32601);
    return;
  }
  if (typeof frame.params?.sessionId === 'string') sessionId = frame.params.sessionId;
  if (mode === 'timeout') return;
  if (mode === 'rpc-error') {
    fail('fixture failure');
    return;
  }
  if (mode === 'bad-command') {
    reply({ kind: 'command', execution: { commandId: '', result: { kind: 'success' } } });
    return;
  }
  if (mode === 'command') {
    const commandId = 'cmd-fixed';
    event('command/run', { commandId });
    event('command/done', { commandId, kind: 'success', text: 'ok' });
    notify('session.query.completed', {
      sessionId, commandId, finishReason: 'completed', finalResponse: 'native-text',
    });
    reply({ kind: 'command', execution: { commandId, result: { kind: 'success', text: 'native-text' } } });
    return;
  }
  if (mode === 'question') {
    const answered = await ask('user-question/ask', {
      requestId: 'q-req',
      sessionId,
      questions: [{ id: 'q1', question: 'test?' }],
    });
    emitPrompt(JSON.stringify(answered.result), { kind: 'completed' });
    reply({ kind: 'prompt', messageId });
    return;
  }
  if (mode === 'approval') {
    const decision = await ask('approval/request', {
      sessionId, toolName: 'bash', reason: 'fixture reason',
    });
    emitPrompt(JSON.stringify(decision.result), { kind: 'completed' });
    reply({ kind: 'prompt', messageId });
    return;
  }
  if (mode === 'error') {
    emitPrompt('失败', { kind: 'error', error: { code: 'AUTH', message: 'secret' } });
    reply({ kind: 'prompt', messageId });
    return;
  }
  event('agent/inbox/spliced', { target: 'next-turn', inserted: [{ id: messageId }] });
  notify('session.status', { sessionId, status: 'running' });
  event('assistant/message', {
    message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: '完成' }] },
  });
  event('compaction/end', {});
  event('turn/end', { reason: { kind: 'completed' } });
  notify('session.status', { sessionId, status: 'idle' });
  reply({ kind: 'prompt', messageId });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  record(frame);
  void handle(frame);
});
`;

export interface FakeRuntime {
  /** Executable path to pass as `dshBin`. */
  bin: string;
  /** Path of the JSON-lines log of received frames. */
  log: string;
  /** Frames the client sent, in order. */
  frames(): Array<Record<string, unknown>>;
  /** Environment overrides for the client (`FAKE_DSH_MODE`, `FAKE_DSH_LOG`). */
  env: Record<string, string>;
  /** Remove the temporary directory holding the script and log. */
  dispose(): Promise<void>;
}

/** Write the fake runtime script and return a handle for it. */
export async function fakeRuntime(mode: string): Promise<FakeRuntime> {
  const directory = await mkdtemp(path.join(tmpdir(), 'ab-fake-dsh-'));
  const bin = path.join(directory, 'dsh');
  const log = path.join(directory, 'frames.jsonl');
  await writeFile(bin, FAKE_RUNTIME_SOURCE, 'utf8');
  await chmod(bin, 0o755);
  await writeFile(log, '', 'utf8');
  return {
    bin,
    log,
    env: { FAKE_DSH_MODE: mode, FAKE_DSH_LOG: log },
    dispose: async () => {
      await rm(directory, { recursive: true, force: true });
    },
    frames: () => {
      const text = readFileSync(log, 'utf8');
      return text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}
