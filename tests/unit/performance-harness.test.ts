import baseline from '../fixtures/harness.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_MAX_LINE_BYTES,
  DEPENDENCY_ERROR,
  MCP_RULES,
  LineReader,
  LineTooLongError,
  MODEL_ERRORS,
  PROBE_PREFIX,
  PROGRESS_RULES,
  RETRY_POLICY,
  RunActivity,
  SdkProtocolError,
  completedCommand,
  encodeJsonLine,
  finalResponse,
  finishReason,
  parseJsonLine,
  profileRows,
  profileText,
  responseText,
  RULES,
} from '../../src/performance/harness/index.js';
import { TOOL_DECLARATIONS, TOOL_NAMES } from '../../src/performance/mcp/tools.js';
import type { JsonObject, RunResult } from '../../src/performance/harness/index.js';
import { DeepSeekHarness } from '../../src/performance/harness/harness.js';
import { PrivateSocketServer } from '../../src/performance/harness/socket.js';
import { fakeRuntime } from '../helpers/performance-fixtures.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';

/**
 * Drive the real client against the scriptable fake runtime.
 *
 * The fake speaks the same wire protocol, so these tests cover request framing,
 * notification routing, reverse requests and result extraction deterministically
 * and without a model call. The live runtime appears in
 * `tests/integration/performance-harness.test.ts`.
 */
async function withFakeHarness<T>(
  mode: string,
  body: (harness: DeepSeekHarness) => Promise<T>,
): Promise<T> {
  const fake = await fakeRuntime(mode);
  const work = await mkdtemp(path.join(tmpdir(), 'ab-unit-'));
  const harness = new DeepSeekHarness({
    model: 'deepseek-v4-flash',
    apiKey: 'invalid-unit-key',
    cwd: work,
    dshHome: work,
    dshBin: fake.bin,
    env: fake.env,
    initializeTimeoutMs: 10_000,
    requestTimeoutMs: 5_000,
    shutdownTimeoutMs: 2_000,
  });
  try {
    await harness.start();
    return await body(harness);
  } finally {
    await harness.close();
    await fake.dispose();
    await rm(work, { recursive: true, force: true });
  }
}

describe('profile generation', () => {
  it('preserves the probe profile', () => {
    expect(profileRows()).toEqual(baseline.probe);
  });

  it('preserves the MCP profile and launches the Node entry point', () => {
    const ours = profileRows({ socket: '/tmp/agent.sock' });
    const normalise = (rows: unknown[]): unknown =>
      rows.map((row) => {
        if (typeof row !== 'object' || row === null || !('insert' in row)) return row;
        const inserted = (row as { insert: Array<{ config: Record<string, unknown> }> }).insert;
        return {
          insert: inserted.map((entry) => ({
            ...entry,
            config: { ...entry.config, command: '<launcher>', args: ['<launcher-args>'] },
          })),
        };
      });
    expect(normalise(ours)).toEqual(baseline.mcp);
    const mcpRow = (
      ours.find((row) => 'insert' in row) as {
        insert: Array<{ config: { command: string; args: string[] } }>;
      }
    ).insert[0];
    expect(mcpRow?.config.command).toBe(process.execPath);
    expect(mcpRow?.config.args.at(-1)).toBe('/tmp/agent.sock');
    // The entry is the compiled build when it exists, otherwise the TypeScript
    // source started through the tsx loader (whose specifier occupies args[0]).
    const entry = mcpRow?.config.args.find((arg) => /main\.(js|ts)$/.test(arg));
    expect(entry).toBeDefined();
    expect(path.resolve(entry as string)).toMatch(
      new RegExp(`performance[/\\\\]mcp[/\\\\]main\\.(js|ts)$`),
    );
  });

  it('always extends the provider retry policy and never the agent rows', () => {
    for (const rows of [profileRows(), profileRows({ socket: '/tmp/a.sock' })]) {
      const provider = rows.find((row) => 'id' in row && row.id === 'llm-deepseek');
      expect(provider).toBeDefined();
      expect(
        (provider as unknown as { config: { retryPolicy: unknown } }).config.retryPolicy,
      ).toEqual(RETRY_POLICY);
      expect(RETRY_POLICY.mode).toBe('normal');
      expect([...RETRY_POLICY.retryableCodes].sort()).toEqual(
        [
          'EMPTY_RESPONSE',
          'INVALID_TOOL_ARGUMENTS',
          'RATE_LIMIT',
          'SERVER',
          'STREAM_CLOSED',
          'TIMEOUT',
          'TRANSPORT',
        ].sort(),
      );
    }
  });

  it('declares a tool-free probe persona only without a socket', () => {
    const probe = profileRows();
    const preset = probe.find((row) => 'id' in row && row.id === 'preset-standard');
    expect(preset).toEqual({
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
    expect(probe.some((row) => 'insert' in row)).toBe(false);

    const mcp = profileRows({ socket: '/tmp/agent.sock' });
    expect(mcp.some((row) => 'id' in row && row.id.startsWith('preset-'))).toBe(false);
    expect(mcp[0]).toEqual({ id: 'agent-preset-registry', config: { default: 'standard' } });
  });

  it('mounts the MCP client with the full-access timeout ceiling', () => {
    const rows = profileRows({ socket: '/tmp/agent.sock' });
    const inserted = rows.find((row) => 'insert' in row) as {
      insert: Array<{
        id: string;
        name: string;
        config: {
          serverName: string;
          transport: string;
          command: string;
          args: string[];
          toolCallTimeoutMs: number;
          failOnStartupError: boolean;
        };
      }>;
    };
    expect(inserted.insert).toHaveLength(1);
    const row = inserted.insert[0] as (typeof inserted.insert)[number];
    expect(row.id).toBe('autobench-mcp');
    expect(row.name).toBe('@deepseek-ai/dsh-mcp-client');
    expect(row.config).toMatchObject({
      serverName: 'autobench',
      transport: 'stdio',
      toolCallTimeoutMs: 2_147_483_647,
      failOnStartupError: true,
    });
    expect(row.config.args.at(-1)).toBe('/tmp/agent.sock');
    // A full day in milliseconds must fit below the signed 32-bit timer limit.
    expect(row.config.toolCallTimeoutMs).toBeGreaterThanOrEqual(24 * 3600 * 1000);
  });

  it('renders YAML that round-trips through a parser', () => {
    const text = profileText({ socket: null });
    const parsed = parseYaml(text) as Array<Record<string, unknown>>;
    expect(parsed).toEqual(profileRows());
    // Keys keep insertion order: id before config.
    expect(text.indexOf('id: agent-preset-registry')).toBeLessThan(text.indexOf('config:'));
  });
});

describe('message constants', () => {
  it('preserves the controller instructions and model error mapping', () => {
    const reference = baseline.messages;
    expect(MCP_RULES).toBe(reference.MCP_RULES);
    expect(PROGRESS_RULES).toBe(reference.PROGRESS_RULES);
    expect(RULES).toBe(reference.RULES);
    expect(MODEL_ERRORS).toEqual(reference.MODEL_ERRORS);
    expect(RETRY_POLICY).toEqual(reference.RETRY_POLICY);
    expect(DEPENDENCY_ERROR).toContain('@deepseek-ai/dsh');
    expect(DEPENDENCY_ERROR).toContain('AUTOBENCH_DSH_BIN');
  });
});

describe('response text mapping', () => {
  const result = (overrides: Partial<RunResult>): RunResult => ({
    sessionId: 'root',
    finalResponse: '',
    finishReason: 'completed',
    events: [],
    notifications: [],
    ...overrides,
  });

  it.each([
    ['STREAM_CLOSED', '模型响应流中断'],
    ['AUTH', '认证失败'],
    ['QUOTA', '额度不足'],
    ['SERVER', '模型服务返回错误'],
  ])('maps %s to a safe message', (code, expected) => {
    const events: JsonObject[] = [
      {
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'fixture-secret' } } },
      },
      {
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code, message: 'fixture-secret' } } },
      },
    ];
    try {
      responseText(result({ finishReason: 'error', events, finalResponse: 'fixture-secret' }));
      throw new Error('expected failure');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain(expected);
      expect(message).not.toContain('fixture-secret');
    }
  });

  it('reports only the last turn error and falls back for unknown codes', () => {
    const events: JsonObject[] = [
      {
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code: 'STREAM_CLOSED', message: 'secret' } } },
      },
      {
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code: 'fixture-secret', message: 'secret' } } },
      },
    ];
    expect(() =>
      responseText(result({ finishReason: 'error', events, finalResponse: 'secret' })),
    ).toThrow('模型未正常完成');
  });

  it('returns completed text and rejects empty or token-limited runs', () => {
    expect(responseText(result({ finalResponse: 'OK' }))).toBe('OK');
    expect(() => responseText(result({ finalResponse: '' }))).toThrow(
      MODEL_ERRORS.EMPTY_RESPONSE as string,
    );
    expect(() =>
      responseText(result({ finishReason: 'max-tokens', finalResponse: 'partial' })),
    ).toThrow('模型输出达到长度上限');
    expect(() => responseText(result({ finishReason: 'error' }))).toThrow('模型未正常完成');
    expect(() => responseText(result({ finishReason: null }))).toThrow('模型未正常完成');
  });
});

describe('run activity', () => {
  const notification = (sessionId: string, event: JsonObject) => ({
    method: 'session.event',
    payload: { sessionId, event } as JsonObject,
  });

  it('waits for the inbox receipt before collecting root events', () => {
    const activity = new RunActivity('root', 'prompt', 'message-1');
    expect(activity.record(notification('root', { type: 'turn/start', data: { turn: 1 } }))).toBe(
      false,
    );
    expect(
      activity.record({
        method: 'session.event',
        payload: {
          sessionId: 'root',
          event: {
            type: 'agent/inbox/spliced',
            data: { inserted: [{ id: 'message-1' }] },
          } as JsonObject,
        },
      }),
    ).toBe(true);
    // A descendant session's notification is observed but is not a root event:
    // it is retained for observers while `events` (used for the reply) stays root-only.
    expect(activity.record(notification('child', { type: 'assistant/message', data: {} }))).toBe(
      true,
    );
    expect(activity.events).toHaveLength(1);
    expect(activity.notifications).toHaveLength(2);
  });

  it('records command completion only for the matching command id', () => {
    const execution = { commandId: 'cmd-1', result: { kind: 'success' as const } };
    const activity = new RunActivity('root', 'command', 'cmd-1');
    activity.record(notification('root', { type: 'command/run', data: { commandId: 'cmd-1' } }));
    expect(
      completedCommand(
        {
          method: 'session.query.completed',
          payload: {
            sessionId: 'root',
            commandId: 'other',
            finishReason: 'completed',
            finalResponse: 'x',
          },
        },
        'root',
        execution,
      ),
    ).toBeUndefined();
    const completed = completedCommand(
      {
        method: 'session.query.completed',
        payload: {
          sessionId: 'root',
          commandId: 'cmd-1',
          finishReason: 'completed',
          finalResponse: 'done',
        },
      },
      'root',
      execution,
    );
    expect(completed).toEqual({ finalResponse: 'done', finishReason: 'completed' });
    expect(() => activity.result(completed ?? undefined)).toThrow(SdkProtocolError);
  });

  it('extracts only public text blocks as the final response', () => {
    const events: JsonObject[] = [
      {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'reasoning', text: 'private' },
              { type: 'text', text: '正在' },
              { type: 'text', text: '采集' },
              { type: 'tool-call', name: 'bash' },
            ],
          },
        },
      },
    ];
    expect(finalResponse(events)).toBe('正在采集');
    expect(finishReason([{ type: 'turn/end', data: { reason: { kind: 'completed' } } }])).toBe(
      'completed',
    );
    expect(() => finishReason([{ type: 'turn/end', data: { reason: {} } }])).toThrow(
      SdkProtocolError,
    );
  });
});

describe('line framing', () => {
  it('reassembles lines split across arbitrary chunks', () => {
    const lines: string[] = [];
    const reader = new LineReader({ onLine: (line) => lines.push(line) });
    for (const chunk of ['{"a":', '1}\n{"b"', ':2}\n\n', '{"c":3}']) reader.push(chunk);
    reader.end();
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('keeps a trailing partial line until the stream ends', () => {
    const lines: string[] = [];
    const reader = new LineReader({ onLine: (line) => lines.push(line) });
    reader.push('partial');
    expect(lines).toEqual([]);
    reader.end();
    expect(lines).toEqual(['partial']);
  });

  it('reports oversized lines once and resynchronizes', () => {
    const lines: string[] = [];
    const overflows: LineTooLongError[] = [];
    const reader = new LineReader({
      maxLineBytes: 16,
      onLine: (line) => lines.push(line),
      onOverflow: (error) => overflows.push(error),
    });
    reader.push(`${'x'.repeat(40)}\nok-line\n`);
    expect(overflows).toHaveLength(1);
    expect(lines).toEqual(['ok-line']);
    expect(DEFAULT_MAX_LINE_BYTES).toBeGreaterThan(16);
  });

  it('drops invalid JSON without killing the reader', () => {
    expect(parseJsonLine('not json')).toBeUndefined();
    expect(parseJsonLine('[1,2]')).toBeUndefined();
    expect(parseJsonLine('"text"')).toBeUndefined();
    expect(parseJsonLine('{"ok":true}')).toEqual({ ok: true });
    expect(encodeJsonLine({ a: 1 })).toBe('{"a":1}\n');
  });
});

describe('MCP tool declarations', () => {
  it('declares all 20 tools in the published order', () => {
    expect(TOOL_NAMES).toEqual([
      'get_task_context',
      'get_performance_data',
      'start_benchmark',
      'submit_assessment',
      'get_operation_status',
      'switch_system',
      'ssh_exec',
      'resolve_diagnostic',
      'get_benchmark_method',
      'prepare_benchmark',
      'run_quick_check',
      'build_deploy',
      'run_configuration_experiment',
      'apply_configuration',
      'read_memory',
      'write_memory',
      'submit_proposal',
      'read_task_history',
      'submit_final_report',
      'continue_optimization',
    ]);
  });

  it('applies schema defaults in the forwarded params', () => {
    const byName = new Map(TOOL_DECLARATIONS.map((entry) => [entry.name, entry]));
    const params = (name: string, args: Record<string, unknown>): Record<string, unknown> => {
      const declaration = byName.get(name);
      if (!declaration) throw new Error(`missing ${name}`);
      return declaration.params({ ...declaration.schema.parse(args) });
    };
    expect(params('get_task_context', {})).toEqual({});
    expect(params('get_performance_data', { system: 'm/s' })).toEqual({
      system: 'm/s',
      offset: 0,
      current: false,
    });
    expect(params('run_quick_check', { system: 'm/s' })).toEqual({
      system: 'm/s',
      profile_prefix: [],
    });
    expect(params('ssh_exec', { system: 'm/s', command: 'ls' })).toEqual({
      system: 'm/s',
      command: 'ls',
      save_as: null,
      description: '',
      retry_of: null,
    });
    expect(params('read_memory', {})).toEqual({
      after: 0,
      category: null,
      keyword: null,
      system: null,
      status: null,
      hypothesis_id: null,
      include_history: false,
    });
    expect(params('get_benchmark_method', {})).toEqual({ system: null });
  });

  it('preserves the required tool parameters', () => {
    const byName = new Map(TOOL_DECLARATIONS.map((entry) => [entry.name, entry]));
    const required = (name: string): string[] => {
      const schema = byName.get(name)?.schema;
      if (!schema) throw new Error(`missing ${name}`);
      const shape = schema.shape as unknown as Record<
        string,
        { safeParse: (value: unknown) => { success: boolean } }
      >;
      return Object.entries(shape)
        .filter(([, field]) => !field.safeParse(undefined).success)
        .map(([key]) => key)
        .sort();
    };
    expect(required('get_task_context')).toEqual([]);
    expect(required('get_performance_data')).toEqual(['system']);
    expect(required('start_benchmark')).toEqual(['request_id']);
    expect(required('build_deploy')).toEqual(['kernel', 'request_id', 'software']);
    expect(required('submit_assessment')).toEqual(['achieved', 'reason', 'run_id']);
    expect(required('read_memory')).toEqual([]);
    expect(required('write_memory')).toEqual(['category', 'text']);
    expect(required('get_benchmark_method')).toEqual([]);
  });
});

describe('MCP tool descriptions', () => {
  it('keeps the request_id idempotency guidance', () => {
    const byName = new Map(TOOL_DECLARATIONS.map((entry) => [entry.name, entry]));
    for (const name of ['start_benchmark', 'build_deploy']) {
      const description = byName.get(name)?.description ?? '';
      expect(description).toMatch(/request_id/);
      expect(description).toMatch(/SAME request_id/);
    }
    expect(byName.get('get_task_context')?.description).toContain('Call after compaction');
    expect(byName.get('write_memory')?.description).toContain('待验证假设 starts pending');
  });
});

describe('retry policy', () => {
  it('lists seven distinct retryable codes', () => {
    expect(RETRY_POLICY.retryableCodes).toHaveLength(7);
    expect(new Set(RETRY_POLICY.retryableCodes).size).toBe(7);
  });
});

describe('harness client protocol', () => {
  it('sends the handshake payload the runtime expects', async () => {
    const fake = await fakeRuntime('prompt');
    const work = await mkdtemp(path.join(tmpdir(), 'ab-unit-'));
    const harness = new DeepSeekHarness({
      model: 'deepseek-v4-flash',
      apiKey: 'invalid-unit-key',
      baseUrl: 'http://127.0.0.1:9',
      reasoningEffort: 'max',
      maxTokens: 4096,
      cwd: work,
      dshHome: work,
      dshBin: fake.bin,
      env: fake.env,
      approvalRequests: true,
      initializeTimeoutMs: 10_000,
      shutdownTimeoutMs: 2_000,
    });
    try {
      await harness.start();
      const init = fake.frames().find((frame) => frame.method === 'initialize');
      expect(init?.params).toEqual({
        cwd: path.resolve(work),
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'max',
        maxTokens: 4096,
        approvalRequests: true,
      });
    } finally {
      await harness.close();
      await fake.dispose();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('passes DSH_HOME, base URL and API key through the environment', async () => {
    const fake = await fakeRuntime('prompt');
    const work = await mkdtemp(path.join(tmpdir(), 'ab-unit-'));
    const harness = new DeepSeekHarness({
      model: 'deepseek-v4-flash',
      apiKey: 'unit-key-value',
      baseUrl: 'http://127.0.0.1:9',
      cwd: work,
      dshHome: path.join(work, 'home'),
      dshBin: fake.bin,
      env: fake.env,
      initializeTimeoutMs: 10_000,
      shutdownTimeoutMs: 2_000,
    });
    try {
      await harness.start();
      const transport = harness.transport as unknown as {
        config: { env: Record<string, string>; dshHome: string };
      };
      expect(transport.config.env.DEEPSEEK_API_KEY).toBe('unit-key-value');
      expect(transport.config.env.DEEPSEEK_BASE_URL).toBe('http://127.0.0.1:9');
      expect(transport.config.dshHome).toBe(path.join(work, 'home'));
    } finally {
      await harness.close();
      await fake.dispose();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('runs an ordinary prompt to idle and keeps only public text', async () => {
    const observations: JsonObject[] = [];
    await withFakeHarness('prompt', async (harness) => {
      const session = await harness.startSession('unit-prompt');
      const result = await session.run('hello', {
        onNotification: (notification) => observations.push(notification.payload),
      });
      expect(result.finishReason).toBe('completed');
      expect(result.finalResponse).toBe('完成');
      expect(responseText(result)).toBe('完成');
      expect(result.events.map((event) => event.type)).toContain('compaction/end');
      expect(observations.some((payload) => payload.event !== undefined)).toBe(true);
    });
  });

  it('treats a native command as a command run and drains its lifecycle', async () => {
    await withFakeHarness('command', async (harness) => {
      const session = await harness.startSession('unit-command');
      const result = await session.run('/permission danger-full-access');
      expect(result.finishReason).toBe('completed');
      expect(result.finalResponse).toBe('native-text');
      expect(result.events.map((event) => event.type)).toContain('command/done');
    });
  });

  it('maps the runtime error code without leaking provider text', async () => {
    await withFakeHarness('error', async (harness) => {
      const session = await harness.startSession('unit-error');
      const result = await session.run('hello');
      expect(result.finishReason).toBe('error');
      expect(() => responseText(result)).toThrow('认证失败');
      try {
        responseText(result);
      } catch (error) {
        expect((error as Error).message).not.toContain('secret');
      }
    });
  });

  it('answers a reverse user question and returns the answer on the wire', async () => {
    const fake = await fakeRuntime('question');
    const work = await mkdtemp(path.join(tmpdir(), 'ab-unit-'));
    const asked: string[] = [];
    const harness = new DeepSeekHarness({
      model: 'deepseek-v4-flash',
      apiKey: 'invalid-unit-key',
      cwd: work,
      dshHome: work,
      dshBin: fake.bin,
      env: fake.env,
      initializeTimeoutMs: 10_000,
      requestTimeoutMs: 5_000,
      shutdownTimeoutMs: 2_000,
      onUserQuestion: async (request) => {
        asked.push(`${request.requestId}:${JSON.stringify(request.questions[0]?.id ?? null)}`);
        return { answers: [{ id: 'q1', selected: ['a'], custom: 'custom-text' }] };
      },
    });
    try {
      await harness.start();
      const session = await harness.startSession('unit-question');
      await session.run('hello');
      expect(asked).toEqual(['q-req:"q1"']);
      const init = fake.frames().find((frame) => frame.method === 'initialize');
      expect((init?.params as { capabilities?: unknown }).capabilities).toEqual({
        userQuestions: true,
      });
      const answer = fake
        .frames()
        .find((frame) => frame.id !== undefined && frame.method === undefined);
      expect(answer?.result).toEqual({
        answers: [{ id: 'q1', selected: ['a'], custom: 'custom-text' }],
      });
    } finally {
      await harness.close();
      await fake.dispose();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('answers an approval request only after opting in', async () => {
    const fake = await fakeRuntime('approval');
    const work = await mkdtemp(path.join(tmpdir(), 'ab-unit-'));
    const seen: string[] = [];
    const harness = new DeepSeekHarness({
      model: 'deepseek-v4-flash',
      apiKey: 'invalid-unit-key',
      cwd: work,
      dshHome: work,
      dshBin: fake.bin,
      env: fake.env,
      approvalRequests: true,
      initializeTimeoutMs: 10_000,
      requestTimeoutMs: 5_000,
      shutdownTimeoutMs: 2_000,
      onApprovalRequest: async (request) => {
        seen.push(request.toolName);
        return { outcome: 'allowed-once' };
      },
    });
    try {
      await harness.start();
      const session = await harness.startSession('unit-approval');
      await session.run('hello');
      expect(seen).toEqual(['bash']);
      const answer = fake
        .frames()
        .find((frame) => frame.id !== undefined && frame.method === undefined);
      expect(answer?.result).toEqual({ outcome: 'allowed-once' });
    } finally {
      await harness.close();
      await fake.dispose();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('rejects a malformed native command result as a protocol error', async () => {
    await withFakeHarness('bad-command', async (harness) => {
      const session = await harness.startSession('unit-bad-command');
      await expect(session.run('/permission danger-full-access')).rejects.toThrow(
        'session/query returned an invalid command result',
      );
    });
  });

  it('surfaces JSON-RPC errors with their wire code', async () => {
    await withFakeHarness('rpc-error', async (harness) => {
      const session = await harness.startSession('unit-rpc');
      await expect(session.run('hello')).rejects.toMatchObject({ code: -32603 });
    });
  });

  it('fails a request that the runtime never answers', async () => {
    const fake = await fakeRuntime('timeout');
    const work = await mkdtemp(path.join(tmpdir(), 'ab-unit-'));
    const harness = new DeepSeekHarness({
      model: 'deepseek-v4-flash',
      apiKey: 'invalid-unit-key',
      cwd: work,
      dshHome: work,
      dshBin: fake.bin,
      env: fake.env,
      initializeTimeoutMs: 10_000,
      requestTimeoutMs: 300,
      shutdownTimeoutMs: 500,
    });
    try {
      await harness.start();
      const session = await harness.startSession('unit-timeout');
      await expect(session.run('hello')).rejects.toThrow('timed out waiting');
    } finally {
      await harness.close();
      await fake.dispose();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('refuses to start without an API key or without a dsh home', async () => {
    const { openSession } = await import('../../src/performance/harness/session.js');
    await expect(
      openSession({ model: 'deepseek-v4-flash', api_key: '' }, '/tmp/ab-unused', 'k'),
    ).rejects.toThrow('请先在模型设置中保存 API Key');
    const missingHome = new DeepSeekHarness({
      dshBin: process.execPath,
      apiKey: 'k',
      model: 'm',
    });
    await expect(missingHome.start()).rejects.toThrow('explicit dshHome');
  });
});

describe('private controller socket', () => {
  it('forwards one JSON request line and replies with one JSON line', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ab-socket-'));
    const socketPath = path.join(directory, 'controller.sock');
    const server = await PrivateSocketServer.listen(socketPath, async (name, params) => ({
      tool: name,
      params,
      ok: true,
    }));
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(socketPath);
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          buffer += chunk;
          if (buffer.includes('\n')) resolve(buffer.trim());
        });
        socket.on('error', reject);
        socket.write(`${JSON.stringify(['ssh_exec', { system: 'm/s', command: 'ls' }])}\n`);
      });
      expect(JSON.parse(reply)).toEqual({
        tool: 'ssh_exec',
        params: { system: 'm/s', command: 'ls' },
        ok: true,
      });
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps running the dispatch when the MCP client disconnects', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ab-socket-'));
    const socketPath = path.join(directory, 'controller.sock');
    let started = false;
    let finished = false;
    const server = await PrivateSocketServer.listen(socketPath, async () => {
      started = true;
      await new Promise((resolve) => setTimeout(resolve, 100));
      finished = true;
      return { ok: true };
    });
    try {
      const socket = connect(socketPath);
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
      socket.write(`${JSON.stringify(['start_benchmark', { request_id: 'r1' }])}\n`);
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 250));
      // The controller owns the operation; only the abandoned reply is dropped.
      expect(started).toBe(true);
      expect(finished).toBe(true);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('runtime resolution', () => {
  it('prefers the override, then the installed dependency, then PATH', async () => {
    const { runtimePath } = await import('../../src/performance/harness/runtime.js');
    const directory = await mkdtemp(path.join(tmpdir(), 'ab-runtime-'));
    const projectRoot = path.join(directory, 'lib', 'node_modules', 'linux-autobench');
    const fallback = path.join(directory, 'bin', 'dsh');
    const env = { PATH: path.dirname(fallback) };
    const options = { projectRoot, env };
    async function install(file: string) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    try {
      expect(() => runtimePath(options)).toThrow(DEPENDENCY_ERROR);
      await install(fallback);
      expect(runtimePath(options)).toBe(fallback);
      const app = path.join(directory, 'app');
      const hoisted = path.join(app, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
      await install(hoisted);
      expect(
        runtimePath({ env, projectRoot: path.join(app, 'node_modules/linux-autobench') }),
      ).toBe(hoisted);
      const nested = path.join(projectRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
      await install(nested);
      expect(runtimePath(options)).toBe(nested);
      expect(
        runtimePath({ projectRoot, env: { ...env, AUTOBENCH_DSH_BIN: process.execPath } }),
      ).toBe(process.execPath);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('honours AUTOBENCH_DSH_BIN and rejects a missing override', async () => {
    const { available, expandHome, runtimePath } =
      await import('../../src/performance/harness/runtime.js');
    const fake = await fakeRuntime('prompt');
    const directory = await mkdtemp(path.join(tmpdir(), 'ab-runtime-'));
    try {
      expect(runtimePath({ env: { AUTOBENCH_DSH_BIN: fake.bin }, projectRoot: directory })).toBe(
        path.resolve(fake.bin),
      );
      expect(available({ env: { AUTOBENCH_DSH_BIN: fake.bin }, projectRoot: directory })).toBe(
        true,
      );
      expect(() =>
        runtimePath({
          env: { AUTOBENCH_DSH_BIN: path.join(directory, 'missing-dsh') },
          projectRoot: directory,
        }),
      ).toThrow('AUTOBENCH_DSH_BIN 不可执行');
      expect(available({ env: { PATH: '', HOME: directory }, projectRoot: directory })).toBe(false);
      expect(expandHome('~/x', '/home/u')).toBe('/home/u/x');
      expect(expandHome('/abs', '/home/u')).toBe('/abs');
    } finally {
      await fake.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
