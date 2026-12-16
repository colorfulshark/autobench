/**
 * Integration tests against the real `dsh` runtime.
 *
 * These tests must never spend money on a model call, so every scenario points
 * `DEEPSEEK_BASE_URL` at a loopback HTTP endpoint that answers with a chosen
 * failure (HTTP 401 by default). That exercises the whole chain — child process
 * launch, `initialize`, the `/permission` native command, prompt admission,
 * event streaming, error mapping, `shutdown` and cleanup — without contacting a
 * paid model.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DeepSeekHarness,
  PrivateSocketServer,
  ask,
  defaultMcpArgs,
  openSession,
  profile,
  responseText,
  runtimePath,
  runtimeVersion,
} from '../../src/performance/harness/index.js';
import type { RunResult } from '../../src/performance/harness/index.js';
import { TOOL_NAMES } from '../../src/performance/mcp/tools.js';
import packageJson from '../../package.json' with { type: 'json' };
import { startFakeModel, type FakeModelServer } from '../helpers/performance-fixtures.js';

/** Render a run through the same mapping the controller uses. */
function text(run: () => RunResult): { value?: string; error?: string } {
  try {
    return { value: responseText(run()) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

describe('real dsh runtime', () => {
  let model: FakeModelServer;
  let work: string;

  beforeAll(async () => {
    model = await startFakeModel('auth');
    work = await mkdtemp(path.join(tmpdir(), 'ab-real-'));
  });

  afterAll(async () => {
    await model.close();
    await rm(work, { recursive: true, force: true });
  });

  /** Create the private cwd/home pair and the patch file for one runtime. */
  async function runtimeInputs(
    name: string,
    socket: string | null,
  ): Promise<{
    cwd: string;
    home: string;
    patch: string;
  }> {
    const root = path.join(work, name);
    await mkdir(root, { recursive: true });
    const cwd = path.join(root, 'workspace');
    const home = path.join(root, 'sdk-home');
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });
    const patch = path.join(root, 'profile.yml');
    profile(patch, {
      socket,
      mcp:
        socket === null ? undefined : { command: process.execPath, args: defaultMcpArgs(socket) },
    });
    return { cwd, home, patch };
  }

  function harnessFor(inputs: { cwd: string; home: string; patch: string }): DeepSeekHarness {
    return new DeepSeekHarness({
      model: 'deepseek-v4-flash',
      baseUrl: model.url,
      apiKey: 'invalid-test-key',
      cwd: inputs.cwd,
      runtimeCwd: inputs.cwd,
      dshHome: inputs.home,
      dshBin: runtimePath(),
      patches: [inputs.patch],
      shutdownTimeoutMs: 5_000,
    });
  }

  it('resolves the pinned runtime without a dsh on PATH', () => {
    const bin = runtimePath({ env: { PATH: '' } });
    expect(runtimeVersion(bin)).toBe(packageJson.dependencies['@deepseek-ai/dsh']);
  });

  it('initializes, maps the model failure and shuts down cleanly', async () => {
    const inputs = await runtimeInputs('auth', null);
    const harness = harnessFor(inputs);
    try {
      await harness.start();
      expect(harness.initialized).toBe(true);
      expect(harness.transport.stderr().join('\n')).not.toContain('invalid-test-key');
      const session = await harness.startSession('integration-auth');
      const permission = await session.run('/permission danger-full-access');
      expect(permission.finishReason).toBe('completed');
      const result = await session.run('hello');
      const rendered = text(() => result);
      const message = rendered.error ?? rendered.value ?? '';
      expect(message).toContain('认证失败');
      expect(message).not.toContain('invalid-test-key');
    } finally {
      await harness.close();
    }
  }, 120_000);

  it('mounts all MCP tools when a controller socket exists', async () => {
    const socketPath = path.join(work, 'controller.sock');
    const calls: Array<[string, Record<string, unknown>]> = [];
    const server = await PrivateSocketServer.listen(socketPath, async (name, params) => {
      calls.push([name, params]);
      return { goal: 'fixture-goal' };
    });
    const inputs = await runtimeInputs('mcp', socketPath);
    const harness = harnessFor(inputs);
    try {
      await harness.start();
      const session = await harness.startSession('integration-mcp');
      await session.run('/permission danger-full-access');
      const result = await session.run('hello');
      const header = result.events.find((event) => event.type === 'request/header');
      const headerData = (header?.data ?? {}) as {
        header?: { tools?: Array<{ name?: string }> };
      };
      const names = (headerData.header?.tools ?? [])
        .map((entry) => entry.name ?? '')
        .filter((name) => name.startsWith('mcp__autobench__'))
        .map((name) => name.replace('mcp__autobench__', ''))
        .sort();
      expect(names).toEqual([...TOOL_NAMES].sort());
      // The model never ran, so no tool call reached the controller.
      expect(calls).toEqual([]);
      expect(harness.transport.stderr().join('\n')).not.toContain(
        'initial connection or tool synchronization failed',
      );
    } finally {
      await harness.close();
      await server.close();
    }
  }, 120_000);

  it('submits a report and takes another turn in the same full dsh session', async () => {
    const local = await startFakeModel('report');
    const calls: unknown[] = [];
    try {
      const model = {
        model: 'deepseek-v4-flash',
        base_url: local.url,
        api_key: 'fake-test-key',
      };
      const open = (resume: boolean) =>
        openSession(model, work, 'integration-report', {
          resume,
          dispatch: async (name, params) => {
            calls.push({ name, params });
            return { phase: 'review' };
          },
        });
      const session = await open(false);
      try {
        expect(await session.run('撰写报告')).toBe('OK');
        const tools = local.requests[0]!.body.tools as { name: string }[];
        const names = tools.map((tool) => tool.name);
        expect(names).toContain('mcp__autobench__continue_optimization');
        expect(names).toContain('mcp__autobench__start_benchmark');
        expect(names).toContain('bash');
        expect(await session.run('请解释关键修改')).toBe('OK');
        expect(JSON.stringify(local.requests.at(-1)?.body.messages)).toContain('撰写报告');
        expect(calls).toMatchObject([
          {
            name: 'submit_final_report',
            params: { run_id: 'official-1', changes: '优化查找路径' },
          },
        ]);
      } finally {
        await session.close();
      }
      // A Web service restart releases the runtime but preserves its session log.
      const restored = await open(true);
      try {
        expect(await restored.run('再说明一下回退步骤')).toBe('OK');
        const history = JSON.stringify(local.requests.at(-1)?.body.messages);
        expect(history).toContain('优化查找路径');
        expect(history).toContain('请解释关键修改');
      } finally {
        await restored.close();
      }
    } finally {
      await local.close();
    }
  }, 120_000);

  it('classifies a connection failure as a transport error', async () => {
    const inputs = await runtimeInputs('transport', null);
    const harness = new DeepSeekHarness({
      model: 'deepseek-v4-flash',
      // Port 9 (discard) is closed on loopback: the connect fails fast.
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'invalid-test-key',
      cwd: inputs.cwd,
      runtimeCwd: inputs.cwd,
      dshHome: inputs.home,
      dshBin: runtimePath(),
      patches: [inputs.patch],
      shutdownTimeoutMs: 5_000,
    });
    try {
      await harness.start();
      const session = await harness.startSession('integration-transport');
      await session.run('/permission danger-full-access');
      const result = await session.run('hello');
      expect(result.finishReason).toBe('error');
      const rendered = text(() => result);
      expect(rendered.error ?? '').toContain('模型服务连接失败');
    } finally {
      await harness.close();
    }
  }, 120_000);

  it('translates a resume failure into one actionable message', async () => {
    const inputs = await runtimeInputs('resume', null);
    const harness = harnessFor(inputs);
    try {
      await harness.start();
      await expect(
        harness.resumeSession('missing-session-id', { permission_mode: 'danger-full-access' }),
      ).rejects.toThrow('not found');
    } finally {
      await harness.close();
    }
    // The session wrapper must not leak that raw runtime text to the controller.
    const root = path.join(work, 'resume-wrapper');
    await mkdir(path.join(root, 'workspace'), { recursive: true });
    await mkdir(path.join(root, 'sdk-home'), { recursive: true });
    await expect(
      openSession(
        { model: 'deepseek-v4-flash', base_url: model.url, api_key: 'invalid-test-key' },
        root,
        'missing-session-id',
        { resume: true },
      ),
    ).rejects.toThrow('无法启动或恢复 Harness 会话');
  }, 120_000);

  it('removes its temporary directories after a failed probe', async () => {
    const before = new Set(await readdir(tmpdir()));
    let failure: string | undefined;
    try {
      await ask(
        { model: 'deepseek-v4-flash', base_url: model.url, api_key: 'invalid-test-key' },
        '只回答 OK。',
      );
    } catch (error) {
      failure = (error as Error).message;
    }
    expect(failure).toBeTruthy();
    expect(failure).not.toContain('invalid-test-key');
    const after = await readdir(tmpdir());
    expect(after.filter((name) => name.startsWith('ab-model-') && !before.has(name))).toEqual([]);
  }, 180_000);

  it('probes the model connection with a tool-free session and cleans up', async () => {
    // A loopback 200 stream proves the whole `ask()` path — temp dir, probe
    // persona, initialize, prompt, shutdown, cleanup — without any paid model.
    const success = await startFakeModel('success');
    const before = new Set(await readdir(tmpdir()));
    try {
      const answer = await ask(
        { model: 'deepseek-v4-flash', base_url: success.url, api_key: 'fixture-key' },
        '只回答 OK。',
      );
      expect(answer).toBe('OK');
      // The probe persona removes every tool and the system prompt prefix, so
      // the request carries no tools at all.
      expect(success.requests.length).toBeGreaterThan(0);
      expect(success.requests[0]?.body.tools).toBeUndefined();
    } finally {
      await success.close();
    }
    const after = await readdir(tmpdir());
    expect(after.filter((name) => name.startsWith('ab-model-') && !before.has(name))).toEqual([]);
  }, 180_000);
});
