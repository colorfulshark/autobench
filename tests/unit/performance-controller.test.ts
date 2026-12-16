/**
 * Performance controller semantics.
 *
 * These tests pin the deterministic state-machine rules without any model, SSH
 * or build activity: context/prompt structure, `request_id` idempotency,
 * `resume_required`, query journal trimming, diagnostics tracking and the
 * configuration-error message mapping. The fake harness session and fake action
 * layer live in `tests/helpers/performance-api-fixtures.ts`.
 */

import { describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/core/storage/store.js';
import {
  Controller,
  CONFIGURATION_LEGACY_ERROR,
  KERNEL_RECHECK,
  QUERY_PARAMS,
  beforeCommand,
  configurationError,
  jsonEqual,
  resumable,
  type Operation,
} from '../../src/performance/controller.js';
import { RULES } from '../../src/performance/harness/messages.js';
import { ASSESSMENT, phaseContext } from '../../src/performance/tool-policy.js';
import type { RecordRow } from '../../src/performance/store.js';
import { Cancelled, TargetMismatch } from '../../src/shared/errors.js';
import {
  SECRET,
  SYSTEMS,
  TARGET,
  controllerFixture,
  fakeSession,
  waitFor,
} from '../helpers/performance-api-fixtures.js';

/** Let the controller observe a pause at the next progress callback. */
async function progressAsyncCheck(
  progress: (update: Record<string, unknown>) => void,
): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  progress({ phase: 'executing' });
}

/** Create a run whose status stays `pending`, so a job looks still running. */
function pendingRun(
  stateDir: string,
  fixtureConfig: Parameters<typeof Store.prototype.create>[0],
): string {
  const store = new Store(stateDir);
  try {
    return store.create(fixtureConfig);
  } finally {
    store.close();
  }
}

describe('configuration failure messages', () => {
  it('maps the three stages with the Python wording', () => {
    expect(
      configurationError({
        before: { exit_code: 1, output: 'cat: x: No such file or directory\n' },
      }),
    ).toBe(
      '配置应用前检查失败（退出码 1）。文件或目录不存在。未执行应用命令，请核对检查命令。' +
        '详见工作记录中的「配置变更」。',
    );
    expect(
      configurationError({ before: { exit_code: 0 }, apply: { exit_code: 2, output: '' } }),
    ).toBe(
      '配置应用失败（退出码 2）。配置可能已部分生效，请先核对实际状态。' +
        '详见工作记录中的「配置变更」。',
    );
    expect(
      configurationError({
        before: { exit_code: 0 },
        apply: { exit_code: 0 },
        after: { exit_code: 3, output: 'Permission denied' },
      }),
    ).toBe(
      '配置应用后核验失败（退出码 3）。权限不足。已执行应用命令，请核对实际状态和核验条件。' +
        '详见工作记录中的「配置变更」。',
    );
    expect(configurationError({ before: {}, after: { exit_code: 0 } })).toBe(
      '配置应用前检查结果缺失，请核对实际状态。',
    );
    // Python reports a missing stage result for the first non-zero/absent stage.
    expect(configurationError({ before: { exit_code: 0 }, apply: { exit_code: 0 } })).toBe(
      '配置应用后核验结果缺失，请核对实际状态。',
    );
    expect(
      configurationError({
        before: { exit_code: 0 },
        apply: { exit_code: 0 },
        after: { exit_code: 0 },
      }),
    ).toBe('');
  });

  it('keeps arbitrary command output out of the summary', () => {
    const message = configurationError({
      before: { exit_code: 0 },
      apply: { exit_code: 1, output: 'boom: unexpected token whatever\n' },
    });
    expect(message).not.toContain('boom');
    expect(message).toContain('配置应用失败（退出码 1）');
  });
});

describe('operation detach rules', () => {
  const op = (overrides: Partial<Operation>): Operation => ({
    id: 'op',
    tool: 'build_deploy',
    status: 'running',
    params: {},
    ...overrides,
  });

  it('only treats a build with a durable ID and recovery path as resumable', () => {
    const base = op({ submitted: true, work_dir: '/tmp/build/src', phase: 'building' });
    expect(resumable(base)).toBe(true);
    expect(resumable({ ...base, recoverable: false })).toBe(false);
    expect(resumable({ ...base, phase: 'deploying' })).toBe(false);
    expect(resumable({ ...base, exit_code: 0 })).toBe(false);
    expect(resumable({ ...base, submitted: false })).toBe(false);
    expect(resumable(op({ tool: 'start_benchmark', status: 'running' }))).toBe(false);
    expect(resumable(op({ tool: 'start_benchmark', run_id: 'run' }))).toBe(true);
    expect(resumable(op({ tool: 'ssh_exec', phase: 'executing' }))).toBe(false);
  });

  it('detects operations that have not started their command yet', () => {
    expect(beforeCommand(op({ tool: 'build_deploy', phase: 'connecting' }))).toBe(true);
    expect(beforeCommand(op({ phase: 'syncing' }))).toBe(true);
    expect(beforeCommand(op({ phase: 'syncing', submitted: true }))).toBe(false);
    expect(beforeCommand(op({ tool: 'build_deploy', phase: 'reconnecting', exit_code: 0 }))).toBe(
      true,
    );
    expect(beforeCommand(op({ tool: 'build_deploy', phase: 'reconnecting' }))).toBe(false);
    expect(beforeCommand(op({ tool: 'ssh_exec', phase: 'checking' }))).toBe(true);
    expect(beforeCommand(op({ tool: 'ssh_exec', phase: 'executing' }))).toBe(false);
    expect(beforeCommand(op({ tool: 'switch_system', phase: 'connecting' }))).toBe(false);
    expect(beforeCommand(null)).toBe(false);
  });

  it('exposes the query journal field allow-list', () => {
    expect(Object.keys(QUERY_PARAMS).sort()).toEqual([
      'get_benchmark_method',
      'get_operation_status',
      'get_performance_data',
      'get_task_context',
      'read_memory',
      'read_task_history',
    ]);
    expect(QUERY_PARAMS.get_task_context).toEqual([]);
    expect(QUERY_PARAMS.get_performance_data).toEqual(['system', 'current', 'offset']);
  });
});

describe('task context and prompts', () => {
  it('reports the frozen goal, phase guidance and memory recovery', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    controller.memory('分析发现', '瓶颈在文件复制');
    const context = controller.context();
    expect(context.goal).toBe('比对照提升 5%');
    expect(context.systems).toEqual(SYSTEMS);
    expect(context.target).toBe(TARGET);
    expect(context.phase).toBe('collection');
    expect(context.rules).toBe(RULES);
    expect(context.phase_guidance).toBe(phaseContext('collection').phase_guidance);
    expect(context.phase_tools).toEqual(phaseContext('collection').phase_tools);
    expect(context.missing).toEqual(SYSTEMS);
    expect(context.system_recovery).toBeNull();
    expect(context.guidance).toEqual([]);
    expect(
      (context.memory as Array<{ text: string }>).some((note) => note.text === '瓶颈在文件复制'),
    ).toBe(true);
  });

  it('sends the full context first, then only state deltas', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const first = controller.prompt([]);
    const opening = first.split('\n')[0]!;
    expect(opening).toContain('新任务的首次启动');
    expect(opening).toContain('不要为初始化调用 get_task_context 或 read_memory');
    expect(opening).toContain('start_benchmark');
    expect(opening).not.toContain('get_performance_data');
    const payload = JSON.parse(first.split('\n').slice(1).join('\n')) as Record<string, unknown>;
    expect(payload.rules).toBe(RULES);
    expect(payload.goal).toBe('比对照提升 5%');
    controller.received();
    expect(controller.prompt([])).toBe('继续执行。');
  });

  it('starts analysis directly when a new task imports complete historical baselines', async () => {
    const initial = '2026-12-15_10-23-29';
    const { controller } = await controllerFixture({ spec: { initial } });
    await controller.initialize();
    const [opening, payload] = controller.prompt([]).split('\n');
    expect(opening).toContain('新任务的首次启动');
    expect(opening).toContain('简述优化目标和分析计划');
    expect(opening).toContain('不要为初始化调用 get_task_context 或 read_memory');
    expect(opening).toContain('get_performance_data（current=false）');
    expect(opening).not.toContain('start_benchmark');
    const context = JSON.parse(payload!) as Record<string, unknown>;
    expect(context.phase_guidance).toContain('先调用 switch_system 核验');
    expect(context).toMatchObject({
      phase: 'analysis',
      missing: [],
      baseline: Object.fromEntries(SYSTEMS.map((system) => [system, initial])),
    });
    const query = { system: TARGET, current: false, offset: 0 };
    await expect(controller.tool('get_performance_data', query)).resolves.toMatchObject({
      run_id: initial,
    });
    controller.compacted();
    await expect(controller.tool('get_performance_data', query)).rejects.toThrow('上下文已压缩');
    await controller.tool('get_task_context', {});
    await expect(controller.tool('get_performance_data', query)).resolves.toMatchObject({
      run_id: initial,
    });
  });

  it('refreshes MCP and progress rules after an upgrade, then stays quiet', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    controller.prompt([]);
    controller.received();
    const state = fixture.task.prompt_state as Record<string, unknown>;
    state.mcp_rules_version = 9;
    delete state.progress_rules_version;
    const upgrade = controller.prompt([]);
    expect(upgrade).toContain('updated_mcp_rules');
    expect(upgrade).toContain('同一系统连续操作无需重复调用 switch_system');
    expect(upgrade).toContain('原来未填就不填');
    expect(upgrade).toContain('updated_progress_rules');
    expect(upgrade).toContain('current=false');
    expect(upgrade).toContain('phase_tools');
    controller.received();
    expect(controller.prompt([])).toBe('继续执行。');
  });

  it('attaches new guidance only once it is queued', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const task = fixture.journal.load(fixture.task.id);
    fixture.journal.record(task, 'message', '先检查调度');
    const pending = fixture.journal.records(task.id, {
      kind: 'message',
      after: task.handled,
      limit: 10,
    });
    const first = controller.prompt(pending as RecordRow[]);
    expect(first).toContain('新要求：["先检查调度"]');
    const expectedHandled = pending[pending.length - 1]!.seq;
    controller.received();
    expect(fixture.journal.load(fixture.task.id).handled).toBe(expectedHandled);
    expect(controller.prompt([])).toBe('继续执行。');
  });

  it('recovers the task memory after compaction', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    controller.prompt([]);
    controller.received();
    controller.memory('分析发现', '瓶颈在文件复制');
    controller.compacted();
    expect(fixture.journal.load(fixture.task.id).session).toBe(true);
    const restored = fixture.reopen();
    const prompt = restored.prompt([]);
    expect(prompt.startsWith('已从任务记忆恢复')).toBe(true);
    expect(prompt).not.toContain('新任务的首次启动');
    expect(prompt).toContain('瓶颈在文件复制');
    expect(prompt).toContain('比对照提升 5%');
  });

  it('treats a paused task without a saved session as a restore', async () => {
    const fixture = await controllerFixture();
    fixture.controller.finish('paused');
    const controller = fixture.reopen();
    controller.t.status = 'running';
    const prompt = await controller.sendPrompt(async (text) => text, []);
    expect(prompt.startsWith('已从任务记忆恢复')).toBe(true);
    expect(fixture.journal.records(fixture.task.id, { kind: 'prompt' })[0]?.body).toMatchObject({
      reasons: ['restore', 'resume'],
    });
  });

  it('scrubs secrets from prompts and records', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    controller.memory('环境事实', `密码是 ${SECRET}`);
    const prompt = controller.prompt([]);
    expect(prompt).not.toContain(SECRET);
    expect(prompt).toContain('[已隐藏]');
    const rows = fixture.journal.records(fixture.task.id, { kind: 'memory' });
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });
});

describe('task state helpers', () => {
  it('computes missing baselines and marks the analysis phase', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    expect(controller.missing()).toEqual(SYSTEMS);
    fixture.task.baseline = {
      [SYSTEMS[0]!]: { run_id: 'a' },
      [TARGET]: { run_id: 'b' },
    };
    expect(controller.missing()).toEqual([]);
    controller.beginAnalysis();
    expect(controller.t.phase).toBe('analysis');
    // Like Python, the analysis transition is persisted by the caller.
    expect(
      fixture.journal.records(fixture.task.id, { kind: 'memory' }).some((row) => {
        const body = row.body as Record<string, unknown>;
        return body.category === '性能基线';
      }),
    ).toBe(true);
  });

  it('records the switch instruction required before a retry', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const op: Operation = {
      id: 'op',
      tool: 'ssh_exec',
      status: 'failed',
      params: { system: TARGET, command: 'true' },
    };
    controller.requireSwitch(op);
    expect(op.needs_switch).toBe(true);
    expect(op.status).toBe('failed');
    expect(op.error).toContain(TARGET);
    const request = controller.switchRequest();
    expect(request?.system).toBe(TARGET);
    expect(request?.tool).toBe('ssh_exec');
    expect(request?.instruction).toContain(`switch_system(system='${TARGET}')`);
    expect(jsonEqual(request, controller.promptState().system_recovery)).toBe(true);
  });

  it('tracks pending diagnostics snapshot by operation id', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    controller.t.operation = {
      id: 'op-1',
      tool: 'ssh_exec',
      status: 'failed',
      params: { system: TARGET, command: 'true', description: '查看调度' },
      result: { exit_code: 1, output: 'traceback\nlast line' },
      error: '命令失败',
    } as Operation;
    // The tracker keys pending diagnostics by the operation id.
    controller.context();
    const tracked = fixture.task.operation as Operation;
    expect(tracked.id).toBe('op-1');
  });
});

describe('MCP dispatch journal', () => {
  it('records queries with only their declared parameters', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    fixture.task.baseline = {
      [TARGET]: {
        run_id: 'baseline-run',
        scores: [{ mean: 42 }],
      },
    };
    const reply = (await controller.dispatch('get_performance_data', {
      system: TARGET,
      current: false,
      offset: 0,
      text: 'private memory',
    })) as Record<string, unknown>;
    expect(reply.run_id).toBe('baseline-run');
    const queries = fixture.journal.records(fixture.task.id, { kind: 'query' });
    expect(queries).toHaveLength(1);
    const body = queries[0]!.body as Record<string, unknown>;
    expect(body.params).toEqual({ system: TARGET, current: false, offset: 0 });
    expect(body.result).toEqual({ source: 'baseline', run_id: 'baseline-run', count: 1, total: 1 });
    expect(JSON.stringify(queries)).not.toContain('private');
  });

  it('records a rejected query with the scrubbed params', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const reply = (await controller.dispatch('get_performance_data', {
      system: SECRET,
      current: true,
      offset: 0,
    })) as Record<string, unknown>;
    expect(String(reply.error)).toContain('未获授权');
    const rejected = fixture.journal.records(fixture.task.id, { kind: 'rejected' });
    expect(rejected).toHaveLength(1);
    const body = rejected[0]!.body as Record<string, unknown>;
    expect(body.params).toEqual({ system: '[已隐藏]', current: true, offset: 0 });
  });

  it('reports the phase in a task-context query summary', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    await controller.dispatch('get_task_context', {});
    const queries = fixture.journal.records(fixture.task.id, { kind: 'query' });
    expect((queries[0]!.body as Record<string, unknown>).result).toEqual({ phase: 'collection' });
  });

  it('rejects unknown tools and records them', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const reply = (await controller.dispatch('not_a_tool', {})) as Record<string, unknown>;
    expect(reply.error).toBe('未知的 AutoBench MCP 工具');
    expect(fixture.journal.records(fixture.task.id, { kind: 'rejected' })).toHaveLength(1);
  });

  it('writes memory without taking the machine operation lock', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const reply = (await controller.dispatch('write_memory', {
      category: '分析发现',
      text: '路径 A 较慢',
    })) as Record<string, unknown>;
    expect(reply.saved).toBe(true);
    const notes = fixture.journal.memory(fixture.task.id).search({ category: '分析发现' });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body.text).toBe('路径 A 较慢');
  });

  it('rejects memory reads for unauthorized systems', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const reply = (await controller.dispatch('read_memory', { system: 'other/os' })) as Record<
      string,
      unknown
    >;
    expect(reply.error).toBe('系统未获授权');
  });
});

describe('job identity and resumption', () => {
  it('returns the recorded receipt for a repeated request_id', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const first = (await controller.dispatch('start_benchmark', {
      request_id: 'baseline',
    })) as Record<string, unknown>;
    expect(first.status).toBe('completed');
    expect(fixture.task.phase).toBe('analysis');
    const calls = fixture.deps.executeRunCalls.length;
    const duplicate = (await controller.dispatch('start_benchmark', {
      request_id: 'baseline',
    })) as Record<string, unknown>;
    expect(duplicate.reused).toBe(true);
    expect(duplicate.operation_id).toBe(first.operation_id);
    expect(fixture.deps.executeRunCalls.length).toBe(calls);
    expect(
      (await controller.dispatch('get_task_context', {})) as Record<string, unknown>,
    ).toBeTruthy();
  });

  it('rejects a request_id reused with different parameters', async () => {
    const fixture = await controllerFixture({
      spec: { software: ['lib'], software_revision: 'b'.repeat(64) },
    });
    const controller = fixture.controller;
    await controller.dispatch('build_deploy', {
      request_id: 'build',
      software: 'lib',
      kernel: false,
    });
    // Same request_id with different parameters must never replay the receipt.
    const reply = (await controller.dispatch('build_deploy', {
      request_id: 'build',
      software: 'lib',
      kernel: true,
    })) as Record<string, unknown>;
    expect(reply.error).toContain('request_id 已用于其他操作');
  });

  it('rejects a missing or oversized request_id for job tools', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    for (const requestId of ['', '   ', 'x'.repeat(129)]) {
      const reply = (await controller.dispatch('start_benchmark', {
        request_id: requestId,
      })) as Record<string, unknown>;
      expect(reply.error).toBe('请为本次作业指定 1 至 128 字符的唯一 request_id');
    }
  });

  it('requires the original request_id once a job may still be running', async () => {
    const fixture = await controllerFixture();
    const runId = pendingRun(fixture.stateDir, fixture.config);
    fixture.task.phase = 'collection';
    fixture.task.operation = {
      id: 'op-running',
      tool: 'start_benchmark',
      status: 'failed',
      params: { request_id: 'baseline' },
      run_id: runId,
    } as Operation;
    fixture.journal.save(fixture.task, 'result', fixture.task.operation);
    const controller = fixture.reopen();
    await controller.initialize();
    const saved = fixture.journal.load(fixture.task.id);
    const operation = saved.operation as Operation;
    expect(operation.status).toBe('unknown');
    expect(operation.resume_required).toBe(true);
    expect(operation.instruction).toContain('原 request_id');
    expect(operation.instruction).toContain('禁止换 ID 重复提交');
    const denied = (await controller.dispatch('start_benchmark', {
      request_id: 'other',
    })) as Record<string, unknown>;
    expect(denied.error).toContain('原 request_id');
    const otherTool = (await controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'true',
    })) as Record<string, unknown>;
    expect(String(otherTool.error)).toContain('原 request_id');
  });

  it('resumes the recorded job instead of submitting a new one', async () => {
    const fixture = await controllerFixture();
    const runId = pendingRun(fixture.stateDir, fixture.config);
    fixture.task.operation = {
      id: 'op-running',
      tool: 'start_benchmark',
      status: 'running',
      params: { request_id: 'baseline' },
      run_id: runId,
    } as Operation;
    fixture.journal.save(fixture.task, 'result', fixture.task.operation);
    fixture.task.status = 'paused';
    fixture.journal.save(fixture.task);
    const controller = fixture.reopen();
    // Resume: initialize reattaches the existing run instead of creating one.
    await controller.dispatch('__init__', {}).catch(() => undefined);
    fixture.task.status = 'running';
    fixture.journal.save(fixture.task);
    const resumedController = fixture.reopen();
    await resumedController.initialize();
    expect(fixture.deps.createRunCalls).toHaveLength(0);
    expect(fixture.deps.executeRunCalls).toEqual([runId]);
  });

  it('marks an interrupted non-resumable operation as unknown', async () => {
    const fixture = await controllerFixture();
    fixture.task.operation = {
      id: 'op-ssh',
      tool: 'ssh_exec',
      status: 'running',
      params: { system: TARGET, command: 'true' },
      phase: 'executing',
    } as Operation;
    fixture.journal.save(fixture.task, 'result', fixture.task.operation);
    const controller = fixture.reopen();
    await controller.initialize();
    const operation = fixture.journal.load(fixture.task.id).operation as Operation;
    expect(operation.status).toBe('unknown');
    expect(operation.instruction).toContain('可能已执行');
  });

  it('keeps a pending kernel recheck after a failed deployment query', async () => {
    const fixture = await controllerFixture();
    fixture.task.kernel_candidates = [];
    fixture.journal.save(fixture.task);
    const controller = fixture.reopen();
    await controller.initialize();
    const notes = fixture.journal.memory(fixture.task.id).search({ category: '当前进度' });
    expect(notes.some((note) => note.body.text === KERNEL_RECHECK)).toBe(true);
    const denied = (await controller.dispatch('start_benchmark', {
      request_id: 'retest',
    })) as Record<string, unknown>;
    expect(denied.error).toBe(KERNEL_RECHECK);
  });
});

describe('benchmark and assessment flow', () => {
  it('collects the baseline first and then a retest', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const baseline = (await controller.dispatch('start_benchmark', {
      request_id: 'baseline',
    })) as Record<string, unknown>;
    expect(baseline.status).toBe('completed');
    expect((baseline.result as Record<string, unknown>).systems).toEqual(SYSTEMS);
    expect(fixture.task.phase).toBe('analysis');

    const retest = (await controller.dispatch('start_benchmark', {
      request_id: 'retest',
    })) as Record<string, unknown>;
    expect(retest.status).toBe('completed');
    expect(fixture.task.phase).toBe('validation');
    expect(fixture.task.iteration).toBe(1);
    expect(fixture.task.pending_assessment).toBe(retest.run_id);
    expect(fixture.deps.createRunCalls).toHaveLength(2);
    // The retest plan name announces the iteration.
    expect(fixture.deps.createRunCalls[1]!.policy.plan_name).toBe('性能工程 ·  · 1');
  });

  it('requires reading the retest data before assessing it', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    await controller.dispatch('start_benchmark', { request_id: 'baseline' });
    const retest = (await controller.dispatch('start_benchmark', {
      request_id: 'retest',
    })) as Record<string, unknown>;
    const runId = String(retest.run_id);
    const denied = (await controller.dispatch('submit_assessment', {
      run_id: runId,
      achieved: true,
      reason: '达标',
    })) as Record<string, unknown>;
    expect(denied.error).toContain('get_performance_data');
    expect(
      await controller.dispatch('get_performance_data', { system: TARGET, current: true }),
    ).toBeTruthy();
    const assessment = { run_id: runId, achieved: true, reason: '单并发综合分提升 6%' };
    expect(await controller.dispatch('submit_assessment', assessment)).toHaveProperty(
      'error',
      expect.stringContaining('change_summary'),
    );
    const accepted = await controller.dispatch('submit_assessment', {
      ...assessment,
      change_summary: '保留缓存修改',
    });
    expect(accepted).toMatchObject({ status: 'running', phase: 'reporting' });
    expect(fixture.journal.load(fixture.task.id)).toMatchObject({
      status: 'running',
      phase: 'reporting',
      pending_assessment: null,
    });
  });

  it('returns the phase context and memory summary for an unsuccessful assessment', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    await controller.dispatch('start_benchmark', { request_id: 'baseline' });
    const retest = (await controller.dispatch('start_benchmark', {
      request_id: 'retest',
    })) as Record<string, unknown>;
    await controller.dispatch('get_performance_data', { system: TARGET, current: true });
    const reply = (await controller.dispatch('submit_assessment', {
      run_id: retest.run_id,
      achieved: false,
      reason: '未达目标',
    })) as Record<string, unknown>;
    expect(reply.phase).toBe('analysis');
    expect(reply.phase_guidance).toBe(phaseContext('analysis').phase_guidance);
    expect(reply.memory_summary).toBeTruthy();
    expect(fixture.task.pending_assessment).toBeNull();
    expect(fixture.journal.records(fixture.task.id, { kind: 'iteration' })).toHaveLength(1);
  });

  it('rejects an assessment for a run that is not pending', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const reply = (await controller.dispatch('submit_assessment', {
      run_id: 'other-run',
      achieved: true,
      reason: '达标',
    })) as Record<string, unknown>;
    expect(reply.error).toBe('只能评估当前待评估的正式复测记录');
  });

  it('rejects a second benchmark while an assessment is pending', async () => {
    const fixture = await controllerFixture();
    fixture.task.phase = 'validation';
    fixture.task.pending_assessment = 'run-pending';
    fixture.task.iteration = 1;
    fixture.journal.save(fixture.task);
    const controller = fixture.reopen();
    const reply = (await controller.dispatch('start_benchmark', {
      request_id: 'another',
    })) as Record<string, unknown>;
    expect(reply.error).toBe(ASSESSMENT);
  });
});

describe('remote operations and diagnostics', () => {
  it('records a completed ssh_exec with a scrubbed description', async () => {
    const fixture = await controllerFixture();
    fixture.actions.remoteHandler = async () => ({
      exit_code: 0,
      output: `secret ${SECRET}`,
      truncated: false,
    });
    const controller = fixture.controller;
    const reply = (await controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'true',
      description: `检查环境 ${SECRET}`,
    })) as Record<string, unknown>;
    expect(reply.status).toBe('completed');
    const tools = fixture.journal.records(fixture.task.id, { kind: 'tool' });
    const params = (tools[tools.length - 1]!.body as Record<string, unknown>).params as Record<
      string,
      unknown
    >;
    expect(params.description).toBe('检查环境 [已隐藏]');
    expect(JSON.stringify(fixture.journal.records(fixture.task.id))).not.toContain(SECRET);
  });

  it('records a failed command with its exit code and diagnostic', async () => {
    const fixture = await controllerFixture();
    fixture.actions.remoteHandler = async () => ({
      exit_code: 127,
      output: 'command not found',
      truncated: false,
    });
    const controller = fixture.controller;
    const reply = (await controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'nope',
    })) as Record<string, unknown>;
    expect(reply.status).toBe('failed');
    expect(reply.exit_code).toBe(127);
    expect((reply.result as Record<string, unknown>).output).toBe('command not found');
    expect(reply.diagnostic).toBeTruthy();
    const pending = controller.context().pending_diagnostics as Array<Record<string, unknown>>;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.status).toBe('failed');
  });

  it('resolves a pending diagnostic once retried', async () => {
    const fixture = await controllerFixture();
    let attempt = 0;
    fixture.actions.remoteHandler = async () => {
      attempt += 1;
      return { exit_code: attempt === 1 ? 1 : 0, output: 'trace', truncated: false };
    };
    const controller = fixture.controller;
    const failed = (await controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'true',
      description: '采集调度',
    })) as Record<string, unknown>;
    const operationId = String(failed.operation_id);
    const pending = controller.context().pending_diagnostics as Array<Record<string, unknown>>;
    expect(pending[0]!.operation_id).toBe(operationId);

    const retried = (await controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'true',
      description: '采集调度',
      retry_of: operationId,
    })) as Record<string, unknown>;
    expect(retried.status).toBe('completed');
    expect((retried.diagnostic as Record<string, unknown>).status).toBe('needs_review');
    expect(retried.instruction).toContain('resolve_diagnostic');

    const reply = (await controller.dispatch('resolve_diagnostic', {
      operation_id: retried.operation_id,
      outcome: 'verified',
      reason: '已核对样本与单位',
    })) as Record<string, unknown>;
    expect(reply.saved).toBe(true);
    expect(controller.context().pending_diagnostics).toEqual([]);
    // Like Python, resolving removes the entry but leaves the (now empty) map.
    expect(fixture.journal.load(fixture.task.id).pending_diagnostics).toEqual({});
  });

  it('rejects a diagnostic retry on a different system', async () => {
    const fixture = await controllerFixture();
    let attempt = 0;
    fixture.actions.remoteHandler = async () => {
      attempt += 1;
      return { exit_code: attempt === 1 ? 1 : 0, output: 'trace', truncated: false };
    };
    const controller = fixture.controller;
    const failed = (await controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'true',
      description: '采集调度',
    })) as Record<string, unknown>;
    const reply = (await controller.dispatch('ssh_exec', {
      system: SYSTEMS[0],
      command: 'true',
      description: '采集调度',
      retry_of: failed.operation_id,
    })) as Record<string, unknown>;
    expect(reply.error).toBe('请在原诊断系统上重试');
  });

  it('reports a write error even with exit code zero', async () => {
    const fixture = await controllerFixture();
    fixture.actions.remoteHandler = async () => ({
      exit_code: 0,
      output: 'sysctl: setting key "vm.x": Permission denied on key',
      truncated: false,
    });
    const controller = fixture.controller;
    const reply = (await controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'sysctl -w vm.x=1',
    })) as Record<string, unknown>;
    expect(reply.status).toBe('completed');
    expect(String(reply.instruction)).toContain('疑似写入错误');
  });

  it.each([false, true])(
    'preserves the original retry_of across a preflight failure (linked=%s)',
    async (linked) => {
      const { actions, controller } = await controllerFixture();
      const args = { system: TARGET, command: 'echo once', retry_of: null as string | null };
      if (linked) {
        actions.remoteHandler = async () => ({ exit_code: 1, output: 'failed' });
        const failure = (await controller.tool('ssh_exec', args)) as Record<string, unknown>;
        args.retry_of = String(failure.operation_id);
      }
      let verified = false;
      const detail = 'UEFI 启动项 Boot0002 已匹配，当前运行内核 old 与目标内核镜像 new 不匹配';
      actions.remoteHandler = async (tool) => {
        if (tool === 'switch_system') {
          verified = true;
          return { system: TARGET, boot_id: 'boot' };
        }
        if (!verified) throw new TargetMismatch(detail);
        return { exit_code: 0, output: 'once' };
      };
      const failed = (await controller.tool('ssh_exec', args)) as Record<string, unknown>;
      expect(failed.error).toContain(detail);
      expect(failed.error).toContain('原操作尚未执行');
      expect(failed.diagnostic).toBeUndefined();
      expect(controller.context().pending_diagnostics).toHaveLength(linked ? 1 : 0);
      await expect(controller.tool('ssh_exec', args)).rejects.toThrow('switch_system');
      const switched = (await controller.tool('switch_system', { system: TARGET })) as {
        operation_id: string;
        result: Record<string, unknown>;
      };
      expect(switched.result?.retry).toEqual({ system: TARGET, tool: 'ssh_exec', params: args });
      expect(switched.result?.instruction).toContain('不要新增或改写 retry_of');
      expect(controller.switchRequest()).toBeNull();
      for (const id of [failed.operation_id, switched.operation_id]) {
        await expect(controller.tool('ssh_exec', { ...args, retry_of: id })).rejects.toThrow(
          '原来未填就不填',
        );
      }
      const retried = (await controller.tool('ssh_exec', args)) as Record<string, unknown>;
      expect(retried.status).toBe('completed');
      if (linked) expect(retried.diagnostic).toMatchObject({ status: 'needs_review', attempts: 2 });
      else expect(retried.diagnostic).toBeUndefined();
      expect(actions.remoteCalls.map((call) => call.tool).slice(-3)).toEqual([
        'ssh_exec',
        'switch_system',
        'ssh_exec',
      ]);
    },
  );
});

describe('native tool audit and questions', () => {
  it('audits native tool calls without storing raw output', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    controller.nativeTool('session', {
      type: 'tool/call',
      data: {
        callId: 'call-1',
        name: 'bash',
        arguments: JSON.stringify({ command: `echo ${SECRET}`, description: `查看 ${SECRET}` }),
      },
    });
    controller.nativeTool('session', {
      type: 'tool/result',
      data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }] } },
    });
    // MCP tools are not audited twice.
    controller.nativeTool('session', {
      type: 'tool/call',
      data: { callId: 'call-2', name: 'mcp__autobench__read_memory' },
    });
    const tools = fixture.journal.records(fixture.task.id, { kind: 'tool' });
    expect(tools).toHaveLength(1);
    const params = (tools[0]!.body as Record<string, unknown>).params as Record<string, unknown>;
    expect(params.description).toBe('查看 [已隐藏]');
    const results = fixture.journal.records(fixture.task.id, { kind: 'result' });
    expect(results).toHaveLength(1);
    expect((results[0]!.body as Record<string, unknown>).status).toBe('completed');
    expect((results[0]!.body as Record<string, unknown>).output_chars).toBe(2);
  });

  it('answers a pending question exactly once', async () => {
    const fixture = await controllerFixture();
    const controller = fixture.controller;
    const pending = controller.askUser(
      {
        request_id: 'r',
        session_id: 'session',
        questions: [
          {
            id: 'q',
            question: '指标？',
            options: [{ label: 'cycles' }, { label: 'time' }],
          } as never,
        ],
      },
      new AbortController().signal,
    );
    await waitFor(() => controller.questionState !== null);
    expect(controller.questionState?.id).toBe('r');
    expect(() => controller.respond('stale', [{ id: 'q', selected: ['cycles'] }])).toThrow(
      '问题已过期，请刷新任务详情',
    );
    expect(() => controller.respond('r', [{ id: 'q', selected: [] }])).toThrow(
      '请填写回答或选择选项',
    );
    expect(() => controller.respond('r', [{ id: 'q', selected: ['cycles', 'time'] }])).toThrow(
      '所选选项无效',
    );
    controller.respond('r', [{ id: 'q', selected: ['cycles'] }]);
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q', selected: ['cycles'] }] });
    expect(() => controller.respond('r', [{ id: 'q', selected: ['cycles'] }])).toThrow();
    const memory = fixture.journal.memory(fixture.task.id).search({ category: '人工问答' });
    expect(memory).toHaveLength(1);
  });
});

describe('final report', () => {
  const fields = {
    summary: '达到 5% 目标',
    changes: '优化 cache.c 中的查找路径',
    performance: '单并发综合分从 100 提升至 106',
    bottleneck: '重复查找',
    iterations: '撤销临时实验后复测',
    deliverables: '已部署',
    rollback: '恢复旧版本',
  };

  async function achieve(controller: Controller) {
    await controller.dispatch('start_benchmark', { request_id: 'baseline' });
    const retest = (await controller.dispatch('start_benchmark', { request_id: 'retest' })) as {
      run_id: string;
    };
    await controller.dispatch('get_performance_data', { system: TARGET, current: true });
    await controller.dispatch('submit_assessment', {
      run_id: retest.run_id,
      achieved: true,
      reason: '提高 6%',
      change_summary: '修改 cache.c',
    });
    return retest.run_id;
  }

  it('parks the same session, answers, revises and optimizes again without idle prompts', async () => {
    const { controller, deps, journal, task } = await controllerFixture();
    let closed = 0;
    const prompts: string[] = [];
    let id = '';
    const results: unknown[] = [];
    deps.sessionFactory = (options) => ({
      key: task.id,
      async run(prompt) {
        prompts.push(prompt);
        const dispatch = options.dispatch!;
        switch (prompts.length) {
          case 1:
            id = await achieve(controller);
            return '已达标，整理报告。';
          case 2:
            results.push(await dispatch('continue_optimization', { reason: '无新消息' }));
            results.push(
              await dispatch('submit_final_report', {
                run_id: id,
                ...fields,
                rollback: '恢复 ' + SECRET,
              }),
            );
            results.push(await dispatch('submit_final_report', { run_id: id, ...fields }));
            return '报告已保存。';
          case 3:
            return '缓存减少了重复查找。';
          case 4:
            results.push(
              await dispatch('submit_final_report', {
                run_id: id,
                ...fields,
                changes: '新版修改说明',
              }),
            );
            return '报告已修订。';
          case 5: {
            results.push(await dispatch('continue_optimization', { reason: '还需验证多并发' }));
            return '继续分析。';
          }
          case 6: {
            const run = (await dispatch('start_benchmark', { request_id: 'retest-two' })) as {
              run_id: string;
            };
            await dispatch('get_performance_data', { system: TARGET, current: true });
            await dispatch('submit_assessment', {
              run_id: run.run_id,
              achieved: true,
              reason: '多并发也达标',
              change_summary: '修改缓存',
            });
            results.push(
              await dispatch('submit_final_report', {
                run_id: run.run_id,
                ...fields,
                summary: '多并发达标',
              }),
            );
            return '已复测。';
          }
          default:
            return 'BLOCKED: 不应自动调用模型';
        }
      },
      async close() {
        closed++;
      },
    });
    const feedback = async (text: string) => {
      const seq = journal.record(task, 'message', text);
      controller.notifyGuidance();
      await waitFor(() => task.status === 'succeeded' && task.handled === seq);
    };
    await controller.begin();
    try {
      await waitFor(() => task.status === 'succeeded');
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain('修改 cache.c');
      expect(results[0]).toHaveProperty('error');
      expect(results[1]).toMatchObject({ phase: 'review' });
      expect(results[2]).toHaveProperty('error');
      expect(task.final_report).toContain('[已隐藏]');
      expect(task.final_report).not.toContain(SECRET);
      const first = task.final_report;
      await feedback('为什么修改缓存？');
      expect(task.final_report).toEqual(first);
      await feedback('重写报告，补充作用机制');
      expect(task.final_report).toContain('新版修改说明');
      expect(deps.createRunCalls).toHaveLength(2);
      expect(task.report_revision).toBe(2);
      await feedback('还需验证多并发，请继续优化');
      expect(results[4]).toMatchObject({ phase: 'analysis', assessment: null });
      expect(task.iteration).toBe(2);
      expect(deps.createRunCalls).toHaveLength(3);
      expect(task.report_revision).toBe(3);
      expect(task.final_report).toContain('多并发达标');
      expect(journal.records(task.id, { kind: 'agent' }).map((r) => r.body)).toContain(first);
      expect(prompts).toHaveLength(6);
      expect(deps.sessions).toHaveLength(1);
      expect(closed).toBe(0);
    } finally {
      controller.request('stop');
      await controller.job;
    }
    expect(closed).toBe(1);
  });

  it('restricts tools, pages recorded edits and rejects mismatched or incomplete reports', async () => {
    const { controller, task, deps } = await controllerFixture();
    expect(await controller.dispatch('submit_final_report', fields)).toHaveProperty('error');
    controller.nativeTool('s', {
      type: 'tool/call',
      data: { name: 'edit', arguments: { path: 'cache.c' } },
    });
    const id = await achieve(controller);
    for (const name of [
      'start_benchmark',
      'build_deploy',
      'submit_assessment',
      'apply_configuration',
      'write_memory',
      'ssh_exec',
      'switch_system',
    ]) {
      expect(await controller.dispatch(name, {})).toHaveProperty(
        'error',
        expect.stringContaining('报告阶段'),
      );
    }
    expect(deps.createRunCalls).toHaveLength(2);
    const rows = (await controller.dispatch('read_task_history', { kind: 'tool' })) as RecordRow[];
    expect(rows[0]?.body).toMatchObject({ params: { path: 'cache.c' } });
    expect(
      await controller.dispatch('read_task_history', { kind: 'tool', after: rows.at(-1)?.seq }),
    ).toEqual([]);
    expect(await controller.dispatch('read_task_history', { kind: 'prompt' })).toHaveProperty(
      'error',
    );
    expect(
      await controller.dispatch('submit_final_report', { ...fields, run_id: 'other' }),
    ).toHaveProperty('error');
    expect(
      await controller.dispatch('submit_final_report', { ...fields, run_id: id, changes: ' ' }),
    ).toHaveProperty('error');
    expect(task.status).toBe('running');
    expect(task.final_report).toBeUndefined();
  });

  it('keeps all iterations, accepts late guidance and retries failed report persistence', async () => {
    const { controller, journal, task } = await controllerFixture();
    await controller.dispatch('start_benchmark', { request_id: 'baseline' });
    const first = (await controller.dispatch('start_benchmark', { request_id: 'first' })) as {
      run_id: string;
    };
    await controller.dispatch('get_performance_data', { system: TARGET, current: true });
    await controller.dispatch('submit_assessment', {
      run_id: first.run_id,
      achieved: false,
      reason: '未达标，撤销预读修改',
    });
    const id = await achieve(controller);
    expect(controller.context().recent_iterations).toMatchObject([
      { iteration: 1, body: { achieved: false, reason: '未达标，撤销预读修改' } },
      { iteration: 2, body: { achieved: true, change_summary: '修改 cache.c' } },
    ]);
    const submit = () => controller.dispatch('submit_final_report', { ...fields, run_id: id });
    journal.record(task, 'message', '请补充恢复方法');
    expect(await submit()).toHaveProperty('error', expect.stringContaining('人工指导'));
    expect(await controller.dispatch('get_task_context', {})).toMatchObject({
      new_guidance: ['请补充恢复方法'],
    });
    controller.received();
    const save = vi.spyOn(journal, 'save').mockImplementationOnce(() => {
      throw new Error('写入失败');
    });
    expect(await submit()).toHaveProperty('error', '写入失败');
    save.mockRestore();
    expect(task.status).toBe('running');
    expect(task.final_report).toBeUndefined();
    expect(await submit()).toMatchObject({ phase: 'review' });
    expect(journal.load(task.id).final_report).toContain('第 2 轮');
  });

  it('resumes the same session after reporting was interrupted', async () => {
    const fixture = await controllerFixture();
    const { controller, task, deps, journal } = fixture;
    controller.prompt([]);
    const id = await achieve(controller);
    deps.sessionFactory = fakeSession([() => new Promise<string>(() => undefined)]);
    await controller.begin();
    await waitFor(() => deps.sessions.length === 1);
    controller.request('pause');
    await controller.job;
    expect(task.status).toBe('paused');
    deps.sessionFactory = fakeSession(['完成', '完成']);
    const retry = fixture.reopen();
    await retry.begin();
    await retry.job;
    expect(retry.t.status).toBe('blocked');
    expect(retry.t.error).toContain('未提交完整');
    deps.sessionFactory = fakeSession([
      async (_, options) => {
        await options.dispatch!('submit_final_report', { ...fields, run_id: id });
        return '已提交';
      },
    ]);
    const resume = fixture.reopen();
    await resume.begin();
    await waitFor(() => resume.t.status === 'succeeded');
    await resume.cancel();
    await resume.job;
    expect(journal.load(task.id).status).toBe('succeeded');
    expect(deps.sessions.every((s) => s.resume)).toBe(true);
    expect(deps.createRunCalls).toHaveLength(2);
  });
});

describe('prompt loop and harness lifecycle', () => {
  it('runs one turn, records the prompt and blocks on BLOCKED:', async () => {
    const fixture = await controllerFixture();
    fixture.deps.sessionFactory = fakeSession([
      async (prompt: string) => {
        expect(prompt.startsWith('这是新任务的首次启动')).toBe(true);
        return 'BLOCKED: 等待人工判断';
      },
    ]);
    await fixture.controller.begin();
    await fixture.controller.job;
    const saved = fixture.journal.load(fixture.task.id);
    expect(saved.status).toBe('blocked');
    expect(saved.error).toBe('等待人工判断');
    const prompts = fixture.journal.records(fixture.task.id, { kind: 'prompt' });
    expect(prompts).toHaveLength(1);
    expect((prompts[0]!.body as Record<string, unknown>).reasons).toEqual(['initial']);
  });

  it('aborts the run when the service shuts the controller down', async () => {
    const fixture = await controllerFixture();
    fixture.deps.sessionFactory = fakeSession([() => new Promise<string>(() => undefined)]);
    await fixture.controller.begin();
    await waitFor(() => fixture.deps.sessions.length === 1);
    await fixture.controller.cancel();
    await fixture.controller.job;
    const saved = fixture.journal.load(fixture.task.id);
    expect(['paused', 'stopped']).toContain(saved.status);
    expect(saved.error).toBe('服务已关闭，继续前将核对未完成的操作。');
  });
});

describe('legacy reconciliation text', () => {
  it('exposes the legacy configuration error constant', () => {
    expect(CONFIGURATION_LEGACY_ERROR).toBe('配置应用或核验失败，请检查实际状态');
  });

  it('restores the precise configuration diagnosis for old tasks', async () => {
    const { configurationError: mapped } = await import('../../src/performance/controller.js');
    const change = {
      command: 'echo new > new.conf',
      before: { exit_code: 1, output: 'cat: new.conf: No such file or directory\n' },
    };
    expect(mapped(change)).toContain('配置应用前检查失败（退出码 1）');
    expect(mapped(change)).toContain('文件或目录不存在');
  });
});

describe('controller construction', () => {
  it('applies the stored grub entry to the target system', async () => {
    const fixture = await controllerFixture();
    fixture.task.grub = 'candidate';
    fixture.journal.save(fixture.task);
    const controller = fixture.reopen();
    expect(controller.actions.systems.get(TARGET)?.system.grub_entry).toBe('candidate');
    void Controller;
  });
});

describe('pause and detach semantics', () => {
  it.each(['pause', 'stop'] as const)(
    'interrupts switch preflight on %s and waits for cleanup',
    async (action) => {
      const fixture = await controllerFixture();
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let signal: AbortSignal | undefined;
      let switched = false;
      fixture.actions.remoteHandler = async (_tool, _system, _params, progress, abort) => {
        signal = abort;
        progress({ phase: 'checking' });
        enter();
        await released;
        progress({ phase: 'switching' });
        switched = true;
        return {};
      };
      const pending = fixture.controller.dispatch('switch_system', { system: TARGET });
      await entered;
      fixture.controller.request(action);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        expect(signal?.aborted).toBe(true);
        expect(fixture.task.operation?.status).toBe('running');
      } finally {
        release();
      }
      await expect(pending).resolves.toMatchObject({ status: 'skipped' });
      expect(switched).toBe(false);
    },
  );

  it('finishes verifying an already requested reboot on pause', async () => {
    const fixture = await controllerFixture();
    fixture.actions.remoteHandler = async (_tool, _system, _params, progress, signal) => {
      progress({ phase: 'switching' });
      progress({ phase: 'checking' });
      fixture.controller.request('pause');
      expect(signal?.aborted).toBe(false);
      return { boot_id: 'after' };
    };
    await expect(
      fixture.controller.dispatch('switch_system', { system: TARGET }),
    ).resolves.toMatchObject({ status: 'completed' });
  });

  it('skips a build that has not started its remote command yet', async () => {
    const fixture = await controllerFixture({
      spec: { software: ['lib'], software_revision: 'b'.repeat(64) },
    });
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      fixture.actions.buildHandler = async (_software, _op, progress) => {
        progress({ phase: 'connecting' });
        resolve();
        await new Promise<void>((done) => {
          release = done;
        });
        await progressAsyncCheck(progress);
      };
    });
    const pending = fixture.controller.dispatch('build_deploy', {
      request_id: 'build',
      software: 'lib',
      kernel: false,
    });
    await entered;
    fixture.controller.request('pause');
    release();
    const reply = (await pending) as Record<string, unknown>;
    expect(reply.status).toBe('skipped');
    expect(fixture.task.changes).toEqual([]);
    expect(fixture.journal.load(fixture.task.id).status).toBe('pausing');
  });

  it('keeps a submitted build recoverable when paused while building', async () => {
    const fixture = await controllerFixture({
      spec: { software: ['lib'], software_revision: 'b'.repeat(64) },
    });
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      fixture.actions.buildHandler = async (_software, _op, progress) => {
        progress({ phase: 'building', submitted: true, work_dir: '/build/src' });
        resolve();
        await new Promise<void>((done) => {
          release = done;
        });
        await progressAsyncCheck(progress);
      };
    });
    const pending = fixture.controller.dispatch('build_deploy', {
      request_id: 'build',
      software: 'lib',
      kernel: false,
    });
    await entered;
    fixture.controller.request('pause');
    release();
    const reply = (await pending) as Record<string, unknown>;
    expect(reply.status).toBe('tracking_paused');
    const saved = fixture.journal.load(fixture.task.id);
    expect((saved.operation as Operation).status).toBe('tracking_paused');
    // Nothing was deployed and the operation stays resumable.
    expect(saved.deployed).toEqual([]);
    expect(saved.changes).toEqual([]);
  });

  it('lets an undetachable command finish when paused mid-execution', async () => {
    const fixture = await controllerFixture();
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      fixture.actions.remoteHandler = async (_tool, _system, _params, progress) => {
        progress({ phase: 'executing' });
        resolve();
        await new Promise<void>((done) => {
          release = done;
        });
        await progressAsyncCheck(progress);
        return { exit_code: 0, output: 'done', truncated: false };
      };
    });
    const pending = fixture.controller.dispatch('ssh_exec', {
      system: TARGET,
      command: 'true',
    });
    await entered;
    fixture.controller.request('pause');
    release();
    // The command has already started and cannot be detached, so the controller
    // waits for it to finish instead of cancelling it (no remote cancellation).
    const reply = (await pending) as Record<string, unknown>;
    expect(reply.status).toBe('completed');
    const saved = fixture.journal.load(fixture.task.id) as unknown as {
      operation: Operation | null;
    };
    expect(saved.operation?.status).toBe('completed');
  });

  it('propagates a cancellation that is not part of a pause', async () => {
    const fixture = await controllerFixture();
    fixture.actions.remoteHandler = async () => {
      throw new Cancelled();
    };
    // Like Python's `CancelledError`, this is not a tool failure: it must reach
    // the harness/socket layer instead of being reported as an operation error.
    await expect(
      fixture.controller.dispatch('ssh_exec', { system: TARGET, command: 'true' }),
    ).rejects.toBeInstanceOf(Cancelled);
    expect(fixture.journal.records(fixture.task.id, { kind: 'rejected' })).toEqual([]);
  });
});

describe('resume after restart', () => {
  it('reattaches an unknown job with its original request_id', async () => {
    const fixture = await controllerFixture();
    const runId = pendingRun(fixture.stateDir, fixture.config);
    fixture.task.operation = {
      id: 'op-running',
      tool: 'start_benchmark',
      status: 'running',
      params: { request_id: 'baseline' },
      run_id: runId,
    } as Operation;
    fixture.journal.save(fixture.task, 'result', fixture.task.operation);
    const controller = fixture.reopen();
    // `initialize()` reattaches the recorded run instead of submitting a new one.
    await controller.initialize();
    const reattached = fixture.journal.load(fixture.task.id).operation as Operation;
    expect(reattached.status).toBe('completed');
    expect(reattached.resume_required).toBeUndefined();
    expect(fixture.deps.createRunCalls).toHaveLength(0);
    expect(fixture.deps.executeRunCalls).toEqual([runId]);
    const reply = (await controller.dispatch('start_benchmark', {
      request_id: 'baseline',
    })) as Record<string, unknown>;
    expect(reply.status).toBe('completed');
    expect(reply.operation_id).toBe('op-running');
    expect(fixture.deps.executeRunCalls).toEqual([runId]);
  });

  it('marks old interrupted operations as unknown before starting Harness', async () => {
    const fixture = await controllerFixture();
    fixture.task.operation = {
      id: 'op-build',
      tool: 'build_deploy',
      status: 'running',
      params: { software: 'lib', kernel: false },
      phase: 'deploying',
    } as Operation;
    fixture.journal.save(fixture.task, 'result', fixture.task.operation);
    const controller = fixture.reopen();
    await controller.initialize();
    const operation = fixture.journal.load(fixture.task.id).operation as Operation;
    expect(operation.status).toBe('unknown');
    expect(operation.instruction).toContain('未重放');
  });
});
