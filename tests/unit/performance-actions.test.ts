/**
 * Behaviour of the performance action layer, diagnostics tracker, experiment
 * runner and tool policy.
 *
 * The heavy controller paths are exercised elsewhere; these tests pin the
 * rules that live in this module: offline method descriptions, secret-free
 * metadata, strict vs. plain Bash, diagnostic retry bookkeeping and the
 * reversible experiment sequence.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  Actions,
  SYSTEM_OPERATIONS,
  methodInfo,
  publicEnv,
  remoteBuildKey,
  type ActionDeps,
  type BuildDeployOptions,
  type DeployCommandOptions,
  type PrepareTargetOptions,
  type RemoteBuildOptions,
} from '../../src/performance/actions.js';
import {
  checkSwitch,
  lookup,
  pending,
  resolve,
  track,
  type DiagnosticOperation,
  type DiagnosticTask,
} from '../../src/performance/diagnostics.js';
import {
  WRITE_ERROR,
  runExperiment,
  validateExperiment,
  type ExperimentStepResult,
} from '../../src/performance/experiment.js';
import { ASSESSMENT, GUIDANCE, TOOLS, phaseContext } from '../../src/performance/tool-policy.js';
import {
  collect,
  groupIdentity,
  subset,
  validateTaskSpec,
  type CollectStore,
  type GoalDeps,
  type ReportGroup,
  type RoundProfile,
} from '../../src/performance/goals.js';
import { scrub } from '../../src/performance/store.js';
import { performanceFixture, SYSTEMS, TARGET } from '../helpers/performance-data-fixtures.js';

const run = promisify(execFile);

describe('tool policy', () => {
  it('exposes the optimization phase tools', () => {
    expect([...TOOLS]).toEqual([
      'get_task_context',
      'get_performance_data',
      'get_operation_status',
      'read_memory',
      'read_task_history',
      'write_memory',
      'start_benchmark',
      'switch_system',
      'get_benchmark_method',
      'prepare_benchmark',
      'ssh_exec',
      'resolve_diagnostic',
      'run_quick_check',
      'run_configuration_experiment',
      'submit_proposal',
      'build_deploy',
      'apply_configuration',
      'submit_assessment',
    ]);
    expect(new Set(TOOLS).size).toBe(18);
  });

  it('returns phase context with the assessment guidance while pending', () => {
    const collection = phaseContext('collection');
    expect(collection.phase).toBe('collection');
    expect(collection.phase_tools).toBe(TOOLS);
    expect(collection.phase_guidance).toBe(GUIDANCE.collection);
    expect(collection.phase_guidance).toContain('start_benchmark');
    expect(phaseContext('analysis', true).phase_guidance).toBe(ASSESSMENT);
    expect(phaseContext('validation').phase_guidance).toContain('apply_configuration');
  });
});

describe('task spec validation', () => {
  const base = {
    path: '/project/project.yaml',
    revision: 'a'.repeat(64),
    systems: SYSTEMS,
    target: TARGET,
    benchmark: 'ub',
    goal: '比对照提升 5%',
  };

  it('accepts a valid spec and fills defaults', () => {
    expect(validateTaskSpec(base)).toMatchObject({
      path: '/project/project.yaml',
      revision: 'a'.repeat(64),
      systems: SYSTEMS,
      target: TARGET,
      benchmark: 'ub',
      initial: null,
      software: [],
      software_revision: null,
      context: '',
      name: '',
    });
  });

  it('rejects unauthorized targets and blank goals', () => {
    expect(() => validateTaskSpec({ ...base, target: 'another' })).toThrow(
      '请选择优化目标系统并填写优化目标',
    );
    expect(() => validateTaskSpec({ ...base, goal: '   ' })).toThrow(
      '请选择优化目标系统并填写优化目标',
    );
    expect(() => validateTaskSpec({ ...base, systems: [] })).toThrow();
  });

  it('rejects duplicates, unknown fields and malformed values', () => {
    expect(() => validateTaskSpec({ ...base, systems: [TARGET, TARGET] })).toThrow(
      '系统或软件重复',
    );
    expect(() => validateTaskSpec({ ...base, extra: 1 })).toThrow(
      'Extra inputs are not permitted: extra',
    );
    expect(() => validateTaskSpec({ ...base, revision: 'xyz' })).toThrow(
      'String should match pattern',
    );
    expect(() => validateTaskSpec({ ...base, initial: 'not-a-run' })).toThrow(
      'String should match pattern',
    );
    expect(() => validateTaskSpec({ ...base, goal: 'x'.repeat(8001) })).toThrow(
      'String should have at most 8000 characters',
    );
    expect(() => validateTaskSpec({ ...base, context: 'x'.repeat(64001) })).toThrow(
      'String should have at most 64000 characters',
    );
  });

  it('requires a software revision when software is selected', () => {
    expect(() => validateTaskSpec({ ...base, software: ['lib'] })).toThrow(
      '请重新加载已保存的软件配置',
    );
    expect(
      validateTaskSpec({
        ...base,
        software: ['lib'],
        software_revision: 'b'.repeat(64),
      }).software_revision,
    ).toBe('b'.repeat(64));
  });
});

describe('goals.subset', () => {
  it('keeps only the selected enabled systems and benchmark', async () => {
    const fixture = await performanceFixture();
    const narrowed = subset(fixture.config, [TARGET], 'ub');
    expect(narrowed.machines).toHaveLength(1);
    expect(narrowed.machines[0]!.systems.map((system) => system.id)).toEqual(['os2']);
    expect(narrowed.benchmarks.map((benchmark) => benchmark.id)).toEqual(['ub']);
    // The editable project is not modified.
    expect(fixture.config.machines[0]!.systems).toHaveLength(2);
  });

  it('rejects disabled, duplicate or unknown selections', async () => {
    const fixture = await performanceFixture();
    const config = structuredClone(fixture.config);
    config.machines[0]!.systems[0]!.enabled = false;
    expect(() => subset(config, [SYSTEMS[0]!], 'ub')).toThrow('所选系统未启用或测试方法不存在');
    expect(() => subset(fixture.config, [TARGET, TARGET], 'ub')).toThrow(
      '所选系统未启用或测试方法不存在',
    );
    expect(() => subset(fixture.config, [TARGET], 'missing')).toThrow(
      '所选系统未启用或测试方法不存在',
    );
    expect(() => subset(fixture.config, [], 'ub')).toThrow('所选系统未启用或测试方法不存在');
  });
});

describe('method descriptions', () => {
  it('quotes build and run argv like shlex.join', async () => {
    const fixture = await performanceFixture();
    const method = fixture.config.benchmarks[0]!;
    method.make_args = ['CC=gcc', 'CFLAGS=-O2 -g'];
    method.args = ['-c', '2'];
    method.tests = ['fstime'];
    const info = methodInfo(method);
    expect(info.build).toBe("make CC=gcc 'CFLAGS=-O2 -g'");
    expect(info.run).toBe('./Run -c 2 fstime');
    expect(info).toMatchObject({
      id: 'ub',
      type: 'unixbench',
      subdir: 'UnixBench',
      warmup: true,
      repetitions: 1,
    });
  });

  it('filters credential-bearing environment entries', () => {
    expect(
      publicEnv({
        PUBLIC: 'x',
        SHARED: 'benchmark',
        API_TOKEN: 'example-token',
        DB_PASSWORD: 'p',
        HTTP_PROXY: 'http://user:pass@proxy',
      }),
    ).toEqual({ PUBLIC: 'x', SHARED: 'benchmark' });
  });
});

describe('Actions metadata', () => {
  it('describes a system offline, without secrets or side effects', async () => {
    const fixture = await performanceFixture();
    const method = fixture.config.benchmarks[0]!;
    method.make_args = ['CC=gcc', 'CFLAGS=-O2 -g'];
    method.args = ['-c', '2'];
    method.tests = ['fstime'];
    method.env = { ...method.env, API_TOKEN: 'example-token', PUBLIC: 'fixture-secret' };
    fixture.config.machines[0]!.systems[0]!.env = {
      ...fixture.config.machines[0]!.systems[0]!.env,
      DB_PASSWORD: 'example-password',
      HTTP_PROXY: 'http://user:example-proxy@proxy',
    };
    const actions = fixtureActions(fixture);
    const target = actions.benchmarkMethod(TARGET);
    const other = actions.benchmarkMethod(SYSTEMS[0]!);
    expect(target).toMatchObject({
      system: TARGET,
      type: 'unixbench',
      build: "make CC=gcc 'CFLAGS=-O2 -g'",
      run: './Run -c 2 fstime',
      source_sha256: method.source_sha256,
      settle_seconds: fixture.config.policy.settle_seconds,
      timeout: method.timeout,
      build_timeout: method.build_timeout,
    });
    const targetEnv = target.system_env as Record<string, string>;
    const otherEnv = other.system_env as Record<string, string>;
    expect(targetEnv.SHARED).toBe('other-system');
    expect(otherEnv.SHARED).toBe('system');
    expect((other.benchmark_env as Record<string, string>).SHARED).toBe('benchmark');
    expect((other.results as Record<string, string>).reports).toContain('run.stdout');
    expect((other.results as Record<string, string>).round_dir).toMatch(
      /host1\/os1\/ub\/round-\{repetition:03d\}$/,
    );
    // Credential *names* are filtered here; values that only look like secrets
    // to `scrub` are removed by the controller's `clean()` before a reply is
    // recorded or returned, which the Python test asserts on the dispatch reply.
    const serialized = JSON.stringify(
      scrub(
        [other, target],
        ['fixture-secret', 'example-token', 'example-password', 'example-proxy'],
      ),
    );
    for (const secret of ['fixture-secret', 'example-token', 'example-password', 'example-proxy']) {
      expect(serialized).not.toContain(secret);
    }
    expect('cwd' in other).toBe(false);
    expect('binary_dir' in target).toBe(false);
    expect(() => actions.benchmarkMethod('unselected')).toThrow('系统未获授权');
  });

  it('lists sources, legacy copies and public connections', async () => {
    const fixture = await performanceFixture();
    const source = path.join(fixture.directory, 'software');
    mkdirSync(source, { recursive: true });
    const legacy = path.join(fixture.stateDir, 'performance', 'task', remoteBuildKey('lib'));
    mkdirSync(legacy, { recursive: true });
    const actions = fixtureActions(fixture, [
      {
        name: 'lib',
        source_dir: source,
        machine: 'host1',
        system: 'os2',
        builder: null,
        sync_method: 'rsync',
        excludes: [],
        build_command: 'make',
        deploy_files: [],
        deploy_command: 'true',
        auto_switch: false,
      },
    ]);
    expect(actions.sources()).toEqual({
      lib: {
        source_dir: source,
        builder: 'local',
        sync_method: null,
        target: TARGET,
        legacy_copy: legacy,
      },
    });
    expect(actions.connections()).toEqual({
      'host1/os1': { host: 'localhost', port: 22, username: 'bench' },
      [TARGET]: { host: 'localhost', port: 22, username: 'bench' },
    });
    expect(remoteBuildKey('lib')).toMatch(/^[a-f0-9]{16}$/);
  });

  it('exposes exactly the Python system operations', () => {
    expect([...SYSTEM_OPERATIONS].sort()).toEqual([
      'apply_configuration',
      'prepare_benchmark',
      'run_configuration_experiment',
      'run_quick_check',
      'ssh_exec',
    ]);
  });

  it('rejects remote operations that are not system tools', async () => {
    const fixture = await performanceFixture();
    const actions = fixtureActions(fixture);
    await expect(actions.remote('start_benchmark', TARGET, {}, () => undefined)).rejects.toThrow(
      '此工具不执行远程操作',
    );
  });
});

describe('Actions.remote command semantics', () => {
  it('reports the verified boot and kernel even when verification needs no reboot', async () => {
    const actions = fixtureActions(await performanceFixture());
    const reply = await actions.remote('switch_system', TARGET, {}, () => undefined);
    expect(reply).toMatchObject({
      system: TARGET,
      boot_entry: '0002',
      boot_id: 'boot-1',
      kernel_release: '6.6-test',
      rebooted: false,
    });
  });

  it('runs ssh_exec without strict bash and reports the exit code', async () => {
    const fixture = await performanceFixture();
    const actions = fixtureActions(fixture);
    const reply = await actions.remote(
      'ssh_exec',
      TARGET,
      { command: 'echo before; false; echo after; false | cat' },
      () => undefined,
    );
    expect(reply).toEqual({ exit_code: 0, output: 'before\nafter\n', truncated: false });
    const failed = await actions.remote(
      'ssh_exec',
      TARGET,
      { command: 'echo diagnostic; exit 23' },
      () => undefined,
    );
    expect(failed).toMatchObject({ exit_code: 23, output: 'diagnostic\n' });
    const strict = await actions.remote(
      'ssh_exec',
      TARGET,
      { command: 'set -eo pipefail; false | cat; echo unreachable' },
      () => undefined,
    );
    expect(strict).toMatchObject({ exit_code: 1, output: '' });
  });

  it('runs apply_configuration strictly and stops after a failed step', async () => {
    const fixture = await performanceFixture();
    const actions = fixtureActions(fixture);
    const reply = await actions.remote(
      'apply_configuration',
      TARGET,
      {
        inspect_command: 'true',
        command: 'false | cat; echo unreachable',
        restore: 'true',
      },
      () => undefined,
    );
    expect(reply.apply).toMatchObject({ exit_code: 1, output: '' });
    expect('after' in reply).toBe(false);
    expect(reply.restore).toBe('true');
  });

  it('truncates large output unless save_as is requested', async () => {
    const fixture = await performanceFixture();
    const actions = fixtureActions(fixture);
    const truncated = await actions.remote(
      'ssh_exec',
      TARGET,
      { command: 'head -c 100000 /dev/zero | tr "\\0" a' },
      () => undefined,
    );
    expect(truncated).toMatchObject({ exit_code: 0, truncated: true });
    expect(String(truncated.output)).toHaveLength(65536);
    const saved = await actions.remote(
      'ssh_exec',
      TARGET,
      { command: 'head -c 100000 /dev/zero | tr "\\0" a', save_as: 'text' },
      () => undefined,
    );
    expect(saved).toMatchObject({ truncated: false });
    expect(String(saved.output)).toHaveLength(100000);
  });

  it('runs the restored experiment sequence and reports verification', async () => {
    const fixture = await performanceFixture();
    const actions = fixtureActions(fixture, [], { cwd: fixture.directory });
    writeFileSync(path.join(fixture.directory, 'setting'), 'original\n');
    const params = {
      comparison: '改值对照',
      evidence: '采样 123',
      hypothesis: '任务放置不均',
      expected_effect: '等待降低',
      inspect_command: 'cat setting',
      original_value: 'original',
      trial_value: 'candidate',
      write_command: 'echo "$AUTOBENCH_VALUE" > setting',
      measure_command: 'cat setting >> samples; cat setting; echo fixture-secret',
    };
    const reply = await actions.remote(
      'run_configuration_experiment',
      TARGET,
      params,
      () => undefined,
    );
    expect(reply.verified).toBe(true);
    expect(reply.restored).toBe(true);
    const control = reply.control as ExperimentStepResult;
    // Raw output; the controller applies scrub when recording.
    expect(control.output).toBe('original\nfixture-secret\n');
    expect(scrub(control.output, ['fixture-secret'])).toBe('original\n[已隐藏]\n');
    expect((reply.trial as ExperimentStepResult).output).toBe('candidate\nfixture-secret\n');
    expect((reply.restore_check as ExperimentStepResult).output).toBe('original\n');
    expect(readFileSync(path.join(fixture.directory, 'setting'), 'utf8')).toBe('original\n');
  });
});

describe('diagnostics tracking', () => {
  function operation(overrides: Partial<DiagnosticOperation> = {}): DiagnosticOperation {
    return {
      id: 'op-1',
      tool: 'ssh_exec',
      status: 'failed',
      params: { system: TARGET, command: 'python3 bad.py', description: '采集调度域计数器' },
      result: { exit_code: 1, output: 'Traceback\nValueError: bad\n', truncated: false },
      error: 'ssh_exec 命令失败，退出码 1',
      ...overrides,
    };
  }

  it('records a failed command with its last output line', () => {
    const task: DiagnosticTask = {};
    const op = operation();
    const item = track(task, op);
    expect(item).toMatchObject({
      operation_id: 'op-1',
      system: TARGET,
      description: '采集调度域计数器',
      attempts: 1,
      status: 'failed',
      detail: 'ValueError: bad',
    });
    expect(op.instruction).toContain('retry_of 填本次 operation_id');
    expect(op.diagnostic).toEqual(item);
    expect(pending(task)).toEqual([item]);
    expect(lookup(task, 'op-1')).toEqual(item);
  });

  it('ignores successful commands and preflight failures', () => {
    const task: DiagnosticTask = {};
    expect(
      track(task, operation({ status: 'completed', result: { exit_code: 0, output: 'ok\n' } })),
    ).toBeUndefined();
    // A failure without an exit code never executed the script.
    expect(
      track(task, operation({ status: 'failed', result: { output: 'connect failed' } })),
    ).toBeUndefined();
    expect(task.pending_diagnostics).toBeUndefined();
  });

  it('replaces a linked retry and increments attempts', () => {
    const task: DiagnosticTask = {};
    track(task, operation());
    const retried = track(
      task,
      operation({
        id: 'op-2',
        params: {
          system: TARGET,
          command: 'python3 fixed.py',
          retry_of: 'op-1',
        },
      }),
    );
    expect(retried).toMatchObject({
      operation_id: 'op-2',
      description: '采集调度域计数器',
      attempts: 2,
      status: 'failed',
    });
    expect(Object.keys(task.pending_diagnostics!)).toEqual(['op-2']);
  });

  it('marks a successful retry as needing review', () => {
    const task: DiagnosticTask = {};
    track(task, operation());
    const op = operation({
      id: 'op-2',
      status: 'completed',
      params: {
        system: TARGET,
        command: 'python3 fixed.py',
        retry_of: 'op-1',
        description: '采集调度域计数器',
      },
      result: { exit_code: 0, output: '[9, 17]\n', truncated: false },
    });
    const item = track(task, op);
    expect(item).toMatchObject({
      status: 'needs_review',
      attempts: 2,
      description: '采集调度域计数器',
    });
    expect(op.instruction).toContain('resolve_diagnostic(verified)');
    expect(pending(task)).toEqual([item]);
  });

  it('flags truncated or warned output as suspect', () => {
    const task: DiagnosticTask = {};
    const truncated = track(
      task,
      operation({
        id: 'op-1',
        status: 'completed',
        params: { system: TARGET, command: 'x', retry_of: 'op-0' },
        result: { exit_code: 0, output: '', truncated: true },
      }),
    );
    expect(truncated).toMatchObject({
      status: 'suspect',
      error: '重试输出被截断，无法确认采集完整',
    });
    const warned = track(
      task,
      operation({
        id: 'op-2',
        status: 'completed',
        instruction: '脚本退出码为 0，但输出包含疑似写入错误。',
        result: { exit_code: 0, output: 'x' },
      }),
    );
    expect(warned).toMatchObject({
      status: 'suspect',
      error: '脚本退出码为 0，但输出包含疑似写入错误。',
    });
  });

  it('requires a successful retry before verified resolution', () => {
    const task: DiagnosticTask = {};
    track(task, operation());
    expect(() => resolve(task, 'op-1', 'verified', '核对了原始字段')).toThrow(
      '须先通过 ssh_exec(retry_of=...) 修正并成功重试，再核验采集结果',
    );
    expect(() => resolve(task, 'op-1', 'bogus', '原因')).toThrow(
      '请填写有效的处理方式及核验依据、延期或放弃原因',
    );
    expect(() => resolve(task, 'op-1', 'deferred', '   ')).toThrow(
      '请填写有效的处理方式及核验依据、延期或放弃原因',
    );
    const deferred = resolve(task, 'op-1', 'deferred', '返回后补采');
    expect(deferred.deferred_reason).toBe('返回后补采');
    expect(pending(task)[0]!.deferred_reason).toBe('返回后补采');
    const abandoned = resolve(task, 'op-1', 'abandoned', '已有等价 trace');
    expect(abandoned.outcome).toBe('abandoned');
    expect(pending(task)).toEqual([]);
    expect(() => resolve(task, 'op-1', 'abandoned', 'again')).toThrow(
      '未知或已处理的诊断，请用 get_task_context 核对 pending_diagnostics 的最新 operation_id',
    );
  });

  it('truncates long descriptions and reasons by code points', () => {
    const task: DiagnosticTask = {};
    const op = operation();
    (op.params as Record<string, unknown>).description = '😀'.repeat(300);
    const item = track(task, op)!;
    expect([...item.description]).toHaveLength(200);
    const resolved = resolve(task, op.id, 'deferred', '😀'.repeat(1500));
    expect([...(resolved.deferred_reason as string)]).toHaveLength(1000);
    expect([...(resolved.reason as string)]).toHaveLength(1000);
  });

  it('blocks switching away from unresolved diagnostics on the same machine', () => {
    const task: DiagnosticTask = {};
    track(task, operation());
    expect(() => checkSwitch(task, [TARGET])).not.toThrow();
    expect(() => checkSwitch(task, [SYSTEMS[0]!])).toThrow(/有未处理诊断/);
    expect(() => checkSwitch(task, [TARGET], true)).toThrow(/operation_id=op-1/);
    expect(() => checkSwitch(task, [SYSTEMS[0]!], true)).toThrow(/operation_id=op-1/);
    // A deferred diagnostic no longer blocks, but still lists in pending().
    resolve(task, 'op-1', 'deferred', '返回后补采');
    expect(() => checkSwitch(task, [SYSTEMS[0]!])).not.toThrow();
    expect(() => checkSwitch(task, [TARGET], true)).not.toThrow();
    expect(pending(task)).toHaveLength(1);
    // Diagnostics on a different machine never block this one.
    const other: DiagnosticTask = {};
    track(other, operation({ id: 'op-9', params: { system: 'host2/os1', command: 'x' } }));
    expect(() => checkSwitch(other, [TARGET])).not.toThrow();
    // Staying on the same system is allowed; leaving it (or rebooting) is not.
    expect(() => checkSwitch(other, ['host2/os1'])).not.toThrow();
    expect(() => checkSwitch(other, ['host2/os2'])).toThrow(/host2\/os1/);
    expect(() => checkSwitch(other, ['host2/os1'], true)).toThrow(/operation_id=op-9/);
  });
});

describe('experiment validation and execution', () => {
  const valid = {
    comparison: '两侧均为 original，临时改值验证假设',
    evidence: 'sched_switch 显示空闲 CPU，参见采样 123',
    hypothesis: '任务放置不均',
    expected_effect: '等待时长降低，否则重新分析',
    inspect_command: 'cat setting',
    original_value: 'original',
    trial_value: 'candidate',
    write_command: 'echo "$AUTOBENCH_VALUE" > setting',
    measure_command: 'cat setting >> samples; cat setting; echo fixture-secret',
  };

  it('rejects incomplete or non-discriminating payloads', () => {
    for (const patch of [
      { comparison: '' },
      { evidence: ' ' },
      { trial_value: 'original' },
      { write_command: 'true' },
      { original_value: 'two\nlines' },
      { original_value: ' padded' },
      { comparison: 'nul\0byte' },
    ]) {
      expect(() => validateExperiment({ ...valid, ...patch })).toThrow();
    }
    expect(() => validateExperiment(valid)).not.toThrow();
  });

  it('detects write errors that a successful exit code masks', () => {
    expect(WRITE_ERROR.test('echo: write error')).toBe(true);
    expect(WRITE_ERROR.test('bash: echo: 写入错误')).toBe(true);
    expect(WRITE_ERROR.test('sysctl: setting key "x": permission denied')).toBe(true);
    expect(WRITE_ERROR.test('tee: /proc/sys/x: no such file')).toBe(true);
    expect(WRITE_ERROR.test('all good')).toBe(false);
  });

  it.each([
    ['原值预检', { original_value: 'stale' }, [], null, 'original'],
    ['对照组测量', { measure_command: 'true' }, [], null, 'original'],
    [
      '实验值写入',
      {
        write_command:
          'echo "$AUTOBENCH_VALUE" > setting; ' +
          'if [ "$AUTOBENCH_VALUE" = candidate ]; then false; echo masked; fi',
      },
      ['original'],
      true,
      'original',
    ],
    [
      '实验值回读',
      { write_command: 'echo "$AUTOBENCH_VALUE" > /dev/null' },
      ['original'],
      true,
      'original',
    ],
    [
      '实验组测量',
      { measure_command: 'cat setting | tee -a samples; grep original setting' },
      ['original', 'candidate'],
      true,
      'original',
    ],
    [
      '实验组回读',
      {
        measure_command:
          'cat setting | tee -a samples; ' +
          'if grep -q candidate setting; then echo drift > setting; fi',
      },
      ['original', 'candidate'],
      true,
      'original',
    ],
    [
      '恢复后回读',
      {
        write_command: 'if [ "$AUTOBENCH_VALUE" = candidate ]; then echo candidate > setting; fi',
      },
      ['original', 'candidate'],
      false,
      'candidate',
    ],
  ])('reports the failing stage %s', async (stage, patch, samples, restored, finalSetting) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'autobench-experiment-'));
    writeFileSync(path.join(directory, 'setting'), 'original\n');
    const params = { ...valid, ...patch };
    const result = await runExperiment(params, fakeRunner(directory));
    expect(result.verified).toBe(false);
    expect(result.restored).toBe(restored);
    expect(String(result.error)).toContain(stage);
    const sampleFile = path.join(directory, 'samples');
    const lines = existsSync(sampleFile)
      ? readFileSync(sampleFile, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
      : [];
    expect(lines).toEqual(samples);
    expect(readFileSync(path.join(directory, 'setting'), 'utf8').trim()).toBe(finalSetting);
  });
});

/* ---------------------------------------------------------------- helpers */

/** Run the experiment's commands with real Bash in a scratch directory. */
function fakeRunner(directory: string) {
  return async (
    command: string,
    env: Record<string, string> = {},
    timeout = 30,
    strict = true,
  ): Promise<ExperimentStepResult> => {
    const options = strict ? ['-e', '-o', 'pipefail', '-c'] : ['-c'];
    try {
      const { stdout } = await run('bash', [...options, command], {
        cwd: directory,
        env: { ...process.env, ...env },
        timeout: timeout * 1000,
      });
      return { exit_code: 0, output: stdout, truncated: false };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return {
        exit_code: typeof failure.code === 'number' ? failure.code : 1,
        // A deployment script merges stderr into stdout.
        output: (failure.stdout ?? '') + (failure.stderr ?? ''),
        truncated: false,
      };
    }
  };
}

function fixtureActions(
  fixture: Awaited<ReturnType<typeof performanceFixture>>,
  software: Array<Record<string, unknown>> = [],
  options: { cwd?: string } = {},
): Actions {
  const directory = options.cwd ?? fixture.directory;
  const deps = fakeDeps(directory);
  return new Actions(
    path.join(fixture.stateDir, 'performance', 'task'),
    fixture.config,
    { software: software as never, builders: [] },
    new Set(),
    deps,
  );
}

/**
 * Test doubles for the build/deploy pipeline. The remote operations are honest:
 * commands really run through Bash in the scratch directory so the assertions
 * observe the same exit codes and output the remote deployment script returns.
 */
function fakeDeps(cwd: string): ActionDeps {
  const runner = fakeRunner(cwd);
  return {
    async prepareTarget(options: PrepareTargetOptions) {
      return {
        client: {
          root: () => '/remote/root',
          runnerSource: 'runner',
        } as never,
        probe: {
          boot_id: 'boot-1',
          kernel_release: '6.6-test',
          home: '/home/bench',
          python: [3, 12],
          systemd_version: 252,
          systemd_available: true,
          disk_free: 1,
          commands: {},
          efi: { current: options.system.boot_entry, entries: {} },
        },
      };
    },
    async retryTargetLock(lockOptions) {
      await lockOptions.operation({} as never);
    },
    async executeBuildDeploy(options: BuildDeployOptions) {
      void options;
    },
    createRemoteBuild(options: RemoteBuildOptions) {
      return { root: options.root, runId: options.runId };
    },
    async runDeployCommand(options: DeployCommandOptions) {
      const result = await runner(options.script, options.env, options.timeout, options.strict);
      if (result.output) options.onChunk(Buffer.from(result.output));
      return result.exit_code;
    },
    async upload() {
      return undefined;
    },
    remoteRunnerPath: path.join(cwd, 'runner.py'),
  };
}

describe('goals.collect', () => {
  interface FakeJob {
    id: string;
    machine: string;
    system: string;
    benchmark: string;
    repetition: number;
    status: string;
    details: Record<string, unknown>;
  }

  function fakeStore(
    status: string,
    jobs: FakeJob[],
    options: { config?: unknown } = {},
  ): CollectStore {
    return {
      run: () => ({ status }),
      config: () => (options.config ?? {}) as never,
      jobs: () => jobs as never,
      resultDirectory: () => '/results/run',
      runLock: async () => ({ release: async () => undefined }),
    };
  }

  function deps(options: {
    expected: Map<string, string>;
    actual?: Map<string, string>;
    groups?: ReportGroup[];
    rounds?: Record<string, Map<number, RoundProfile>>;
  }): GoalDeps {
    return {
      groupFingerprints: (_config, sourceKey) =>
        sourceKey === 'current' ? options.expected : (options.actual ?? options.expected),
      reportGroups: () => options.groups ?? [],
      readRound: (_root, relative, readOptions) => {
        const key = `${relative}:${readOptions.metric}`;
        return options.rounds?.[key] ?? new Map<number, RoundProfile>();
      },
      meanScore: (values) => values.reduce((sum, value) => sum + value, 0) / values.length,
      medianScore: (values) => {
        const ordered = [...values].sort((left, right) => left - right);
        const middle = Math.floor(ordered.length / 2);
        return ordered.length % 2
          ? ordered[middle]!
          : (ordered[middle - 1]! + ordered[middle]!) / 2;
      },
    };
  }

  function job(overrides: Partial<FakeJob> = {}): FakeJob {
    return {
      id: 'job-1',
      machine: 'host1',
      system: 'os2',
      benchmark: 'ub',
      repetition: 1,
      status: 'succeeded',
      details: {},
      ...overrides,
    };
  }

  it('keys groups the same way as the history fingerprint map', async () => {
    // `core/history.groupKeyId` joins with NUL, so its fingerprint map can be
    // passed straight to `GoalDeps.groupFingerprints`.
    expect(groupIdentity('host1', 'os2', 'ub')).toBe('host1\u0000os2\u0000ub');
    const { groupKeyId } = await import('../../src/core/history/index.js');
    expect(groupIdentity('host1', 'os2', 'ub')).toBe(groupKeyId(['host1', 'os2', 'ub']));
  });

  it('rejects runs that have not finished', async () => {
    const fixture = await performanceFixture();
    for (const status of ['pending', 'running', 'paused']) {
      await expect(
        collect(
          fixture.config,
          '2024-01-02_03-04-05',
          fakeStore(status, []),
          deps({ expected: new Map() }),
        ),
      ).rejects.toThrow('请选择已结束的运行记录');
    }
  });

  it('collects index and result scores with mean and median', async () => {
    const fixture = await performanceFixture();
    const identity = groupIdentity('host1', 'os2', 'ub');
    const expected = new Map([[identity, 'fp-current']]);
    const groups: ReportGroup[] = [
      {
        key: 'host1/os2/ub',
        label: 'host1 / os2 / ub',
        group: [[job() as never, 'host1/os2/ub/round-001']],
      },
    ];
    const rounds = {
      'host1/os2/ub/round-001:index': new Map([
        [1, { tests: { fstime: 100, 'system call': 200 }, total: 150, partial: false }],
      ]),
      'host1/os2/ub/round-001:result': new Map([
        [1, { tests: { fstime: 10, 'system call': 20 }, total: 15, partial: false }],
      ]),
    };
    const collected = await collect(
      fixture.config,
      '2024-01-02_03-04-05',
      fakeStore('succeeded', [job() as never], { config: fixture.config as never }),
      deps({ expected, groups, rounds }),
    );
    expect(Object.keys(collected)).toEqual(['host1/os2']);
    const group = collected['host1/os2']!;
    expect(group).toMatchObject({ run_id: '2024-01-02_03-04-05', group: 'host1/os2/ub' });
    // The synthetic `test: null` row carries the total; the others carry each test.
    const total = group.scores.find((score) => score.test === null && score.metric === 'index');
    expect(total).toMatchObject({
      copies: 1,
      partial: false,
      samples: [150],
      mean: 150,
      median: 150,
      scope: ['fstime', 'system call'],
    });
    const single = group.scores.find(
      (score) => score.test === 'fstime' && score.metric === 'result',
    );
    expect(single).toMatchObject({ samples: [10], mean: 10, median: 10, scope: ['fstime'] });
    expect(group.scores).toHaveLength(5);
  });

  it('skips groups whose fingerprints or repetitions do not match', async () => {
    const fixture = await performanceFixture();
    const identity = groupIdentity('host1', 'os2', 'ub');
    const groups: ReportGroup[] = [
      { key: 'host1/os2/ub', label: 'host1 / os2 / ub', group: [[job() as never, 'round']] },
    ];
    const rounds = {
      'round:index': new Map([[1, { tests: {}, total: 100, partial: false }]]),
      'round:result': new Map([[1, { tests: {}, total: 100, partial: false }]]),
    };
    // Unknown identity is never collected.
    expect(
      await collect(
        fixture.config,
        '2024-01-02_03-04-05',
        fakeStore('succeeded', [job() as never], { config: fixture.config as never }),
        deps({ expected: new Map(), groups, rounds }),
      ),
    ).toEqual({});
    // A mismatching frozen fingerprint is excluded.
    expect(
      await collect(
        fixture.config,
        '2024-01-02_03-04-05',
        fakeStore('succeeded', [job() as never], { config: fixture.config as never }),
        deps({
          expected: new Map([[identity, 'expected']]),
          actual: new Map([[identity, 'actual']]),
          groups,
          rounds,
        }),
      ),
    ).toEqual({});
    // A failed job is excluded even when the fingerprint matches.
    expect(
      await collect(
        fixture.config,
        '2024-01-02_03-04-05',
        fakeStore('succeeded', [job({ status: 'failed' }) as never], {
          config: fixture.config as never,
        }),
        deps({
          expected: new Map([[identity, 'expected']]),
          actual: new Map([[identity, 'expected']]),
          groups: [
            {
              key: 'host1/os2/ub',
              label: 'host1 / os2 / ub',
              group: [[job({ status: 'failed' }) as never, 'round']],
            },
          ],
          rounds,
        }),
      ),
    ).toEqual({});
  });

  it('uses the job fingerprint for merged snapshots and enforces repetitions', async () => {
    const fixture = await performanceFixture();
    const identity = groupIdentity('host1', 'os2', 'ub');
    const groups: ReportGroup[] = [
      {
        key: 'host1/os2/ub',
        label: 'host1 / os2 / ub',
        group: [[job({ details: { group_fingerprint: 'fp' } }) as never, 'round']],
      },
    ];
    const rounds = {
      'round:index': new Map([[1, { tests: {}, total: 100, partial: false }]]),
      'round:result': new Map([[1, { tests: {}, total: 100, partial: false }]]),
    };
    // A merged run has no frozen config; the stored job fingerprint is compared.
    const merged = await collect(
      fixture.config,
      '2024-01-02_03-04-05',
      fakeStore('merged', [job({ details: { group_fingerprint: 'fp' } }) as never]),
      deps({ expected: new Map([[identity, 'fp']]), groups, rounds }),
    );
    expect(Object.keys(merged)).toEqual(['host1/os2']);
    expect(merged['host1/os2']!.group).toBe('host1/os2/ub');
    // Requiring more repetitions than the group has excludes it.
    const config = structuredClone(fixture.config);
    config.benchmarks[0]!.repetitions = 2;
    expect(
      await collect(
        config,
        '2024-01-02_03-04-05',
        fakeStore('merged', [job({ details: { group_fingerprint: 'fp' } }) as never]),
        deps({ expected: new Map([[identity, 'fp']]), groups, rounds }),
      ),
    ).toEqual({});
  });

  it('releases the run lock even when collection fails', async () => {
    const fixture = await performanceFixture();
    let released = false;
    const store: CollectStore = {
      run: () => ({ status: 'succeeded' }),
      config: () => fixture.config as never,
      jobs: () => [],
      resultDirectory: () => '/results',
      runLock: async () => ({
        release: async () => {
          released = true;
        },
      }),
    };
    const throwing: GoalDeps = {
      ...deps({ expected: new Map() }),
      groupFingerprints: () => {
        throw new Error('boom');
      },
    };
    await expect(collect(fixture.config, '2024-01-02_03-04-05', store, throwing)).rejects.toThrow(
      'boom',
    );
    expect(released).toBe(true);
  });
});

describe('Actions.build dependency wiring', () => {
  it('forwards the build pipeline contract with auto_switch forced on', async () => {
    const fixture = await performanceFixture();
    const source = path.join(fixture.directory, 'software');
    mkdirSync(source, { recursive: true });
    const seen: {
      remote: RemoteBuildOptions | null;
      built: { root: string; runId: string } | null;
      execute: BuildDeployOptions | null;
    } = { remote: null, built: null, execute: null };
    const deps: ActionDeps = {
      ...fakeDeps(fixture.directory),
      createRemoteBuild(options) {
        seen.remote = options;
        // The returned handle is what `build()` mutates on resume.
        seen.built = { root: '/remote/builds/run', runId: options.runId };
        return seen.built;
      },
      async executeBuildDeploy(options) {
        seen.execute = options;
      },
    };
    const actions = new Actions(
      path.join(fixture.stateDir, 'performance', 'task'),
      fixture.config,
      {
        software: [
          {
            name: 'lib',
            source_dir: source,
            machine: 'host1',
            system: 'os2',
            builder: 'builder1',
            sync_method: 'git',
            excludes: [],
            build_command: 'make',
            deploy_files: [],
            deploy_command: 'true',
            auto_switch: false,
          },
        ],
        builders: [
          {
            name: 'builder1',
            ssh: {
              host: 'builder.example',
              port: 22,
              username: 'bench',
              password: null,
              client_keys: [],
              agent: false,
              verify_host_key: true,
              known_hosts: '/tmp/known_hosts',
              host_key_alias: null,
              proxy: null,
            },
            root: '/builds',
          },
        ],
      },
      new Set(['/protected']),
      deps,
    );
    const op = { id: 'op-1', work_dir: '/remote/builds/run/jobs/x/source' };
    await actions.build('lib', op, () => undefined);
    expect(seen.remote).toMatchObject({
      requireCleanGit: true,
      runId: 'op-1',
      root: actions.root,
      software: { name: 'lib', auto_switch: true },
    });
    expect(seen.remote?.builder.name).toBe('builder1');
    expect(seen.execute).toMatchObject({
      action: 'build_and_deploy',
      source,
      resume: false,
      retryConnections: true,
      protected: new Set(['/protected']),
      remote: { root: '/remote/builds/run', runId: 'op-1' },
    });
    // The saved software keeps auto_switch=false; only the run copy is changed.
    expect(seen.execute?.software.auto_switch).toBe(true);
    // Resuming continues inside the existing remote work directory.
    await actions.build('lib', op, () => undefined, true);
    expect(seen.execute?.resume).toBe(true);
    expect(seen.built?.root).toBe('/remote/builds/run/jobs/x');
    await expect(actions.build('missing', op, () => undefined)).rejects.toThrow(
      '找不到已保存的软件',
    );
  });

  it('builds locally when no builder is configured', async () => {
    const fixture = await performanceFixture();
    const source = path.join(fixture.directory, 'software');
    mkdirSync(source, { recursive: true });
    const captured: { options: BuildDeployOptions | null } = { options: null };
    const deps: ActionDeps = {
      ...fakeDeps(fixture.directory),
      createRemoteBuild() {
        throw new Error('a local software must not create a remote build');
      },
      async executeBuildDeploy(options) {
        captured.options = options;
      },
    };
    const actions = new Actions(
      path.join(fixture.stateDir, 'performance', 'task'),
      fixture.config,
      {
        software: [
          {
            name: 'local',
            source_dir: source,
            machine: '',
            system: '',
            builder: null,
            sync_method: 'rsync',
            excludes: [],
            build_command: 'true',
            deploy_files: [],
            deploy_command: '',
            auto_switch: false,
          },
        ],
        builders: [],
      },
      new Set(),
      deps,
    );
    await actions.build('local', { id: 'op-2' }, () => undefined);
    expect(captured.options?.remote).toBeNull();
  });
});
