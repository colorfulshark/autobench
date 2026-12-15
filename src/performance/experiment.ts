/**
 * Paired, reversible diagnostics on the already verified and locked target.
 *
 * Port of `src/autobench/performance/experiment.py`: validate the payload, then
 * run a read → control → write → read-back → measure → restore sequence and
 * report whether the result is usable as evidence. Every step is recorded so a
 * failed experiment still shows where it stopped.
 */

export interface ExperimentParams {
  comparison: string;
  evidence: string;
  hypothesis: string;
  expected_effect: string;
  inspect_command: string;
  write_command: string;
  measure_command: string;
  original_value: string;
  trial_value: string;
  [key: string]: unknown;
}

export interface ExperimentStepResult {
  exit_code: number;
  output: string;
  truncated: boolean;
}

export interface ExperimentResult {
  verified: boolean;
  restored: boolean | null;
  before?: ExperimentStepResult;
  control?: ExperimentStepResult;
  control_check?: ExperimentStepResult;
  apply?: ExperimentStepResult;
  after?: ExperimentStepResult;
  trial?: ExperimentStepResult;
  trial_check?: ExperimentStepResult;
  restore?: ExperimentStepResult;
  restore_check?: ExperimentStepResult;
  error?: string;
  [key: string]: unknown;
}

/** Command runner injected by `Actions` (it already holds the target client). */
export type ExperimentRun = (
  command: string,
  env?: Record<string, string>,
  timeout?: number,
) => Promise<ExperimentStepResult>;

const REQUIRED_FIELDS = [
  'comparison',
  'evidence',
  'hypothesis',
  'expected_effect',
  'inspect_command',
  'write_command',
  'measure_command',
  'original_value',
  'trial_value',
] as const;

/** Reject incomplete, multi-line or non-discriminating experiment payloads. */
export function validateExperiment(params: Record<string, unknown>): void {
  for (const key of REQUIRED_FIELDS) {
    const value = params[key];
    if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
      throw new Error(`配置实验请完整填写 ${key}`);
    }
  }
  for (const key of ['original_value', 'trial_value'] as const) {
    const value = params[key] as string;
    if (value.split('\n').length !== 1 || value !== value.trim()) {
      throw new Error(`${key} 必须是规范化后的单行值`);
    }
  }
  if (params.original_value === params.trial_value) {
    throw new Error('实验值与原值相同，无法做对照');
  }
  if (!(params.write_command as string).includes('AUTOBENCH_VALUE')) {
    throw new Error('写入和恢复必须共用读取 AUTOBENCH_VALUE 的命令');
  }
}

/**
 * A successful final command can mask a failed write in a plain Bash script.
 * This is advisory for `ssh_exec`; actual experiments use strict shells and
 * read back the value.
 */
export const WRITE_ERROR =
  /^(?:.*: )?(?:echo|printf): (?:write error|写入错误)|^(?:sysctl: (?:setting key|permission denied on key)|tee: \/(?:proc|sys)\/)/m;

/**
 * Run one paired experiment and restore the original value.
 *
 * Ordering is deliberate: the control measurement happens before any write, and
 * the restore runs in a `finally` block so an interrupted or failed trial never
 * leaves the remotely mutated value behind unrecorded.
 */
export async function runExperiment(
  params: ExperimentParams,
  run: ExperimentRun,
): Promise<ExperimentResult> {
  const original = params.original_value;
  const trial = params.trial_value;
  const inspect = params.inspect_command;
  const write = params.write_command;
  const measure = params.measure_command;
  const result: ExperimentResult = { verified: false, restored: null };
  const errors: string[] = [];

  const step = async (
    key: string,
    title: string,
    command: string,
    options: { value?: string; expected?: string } = {},
  ): Promise<boolean> => {
    const env: Record<string, string> =
      options.value !== undefined ? { AUTOBENCH_VALUE: options.value } : {};
    const data = await run(command, env);
    (result as Record<string, unknown>)[key] = data;
    const output = data.output;
    if (data.exit_code !== 0) {
      errors.push(`${title}失败（退出码 ${data.exit_code}）`);
    } else if (data.truncated) {
      errors.push(`${title}输出被截断`);
    } else if (options.expected !== undefined && output.replace(/\n$/, '') !== options.expected) {
      errors.push(`${title}与预期值不符`);
    } else if ((key === 'control' || key === 'trial') && output.trim() === '') {
      errors.push(`${title}没有测量数据`);
    } else if (WRITE_ERROR.test(output)) {
      errors.push(`${title}输出包含写入错误`);
    } else {
      return true;
    }
    return false;
  };

  if (
    (await step('before', '原值预检', inspect, { expected: original })) &&
    (await step('control', '对照组测量', measure)) &&
    (await step('control_check', '对照组回读', inspect, { expected: original }))
  ) {
    // Even a nonzero write can have changed the setting before failing.
    try {
      if (
        (await step('apply', '实验值写入', write, { value: trial })) &&
        (await step('after', '实验值回读', inspect, { expected: trial })) &&
        (await step('trial', '实验组测量', measure))
      ) {
        await step('trial_check', '实验组回读', inspect, { expected: trial });
      }
    } finally {
      const wrote = await step('restore', '恢复原值', write, { value: original });
      const checked = await step('restore_check', '恢复后回读', inspect, { expected: original });
      result.restored = wrote && checked;
    }
  }

  result.verified = errors.length === 0 && result.restored === true;
  if (errors.length > 0) {
    let message = `${errors.join('、')}。本组实验无效。`;
    if (result.restored === false) {
      message += '未确认恢复原值，继续前先核对并恢复现场。';
    }
    result.error = message;
  }
  return result;
}
