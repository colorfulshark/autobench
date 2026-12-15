/**
 * Freeze the test method and collect official measurements for the agent.
 *
 * Port of `src/autobench/performance/goals.py`. `subset` narrows an editable
 * project to the task's selected systems and benchmark; `collect` snapshots only
 * report values (never raw manifests, SSH credentials or run environments) and
 * rejects groups whose frozen configuration no longer matches the live project.
 */

import { ConfigurationFieldError } from '../shared/errors.js';
import type { Config, MachineConfig } from '../core/config/index.js';
import type { Job } from '../core/storage/store.js';

const RUN_ID_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}-[0-9]{2}(?:-(?:0[2-9]|[1-9][0-9]+))?$/;
const SHA256 = /^[0-9a-f]{64}$/;

const SPEC_KEYS = new Set([
  'path',
  'revision',
  'systems',
  'target',
  'benchmark',
  'initial',
  'software',
  'software_revision',
  'goal',
  'context',
  'name',
]);

export interface TaskSpec {
  path: string;
  revision: string;
  systems: string[];
  target: string;
  benchmark: string;
  initial: string | null;
  software: string[];
  software_revision: string | null;
  goal: string;
  context: string;
  name: string;
}

function fail(field: string, message: string, code = 'value_error'): never {
  throw new ConfigurationFieldError(message, field === '' ? [] : [field], code);
}

function requiredText(
  value: unknown,
  field: string,
  options: { maxLength?: number; minLength?: number } = {},
): string {
  if (typeof value !== 'string') fail(field, 'Input should be a valid string', 'string_type');
  const length = [...value].length;
  if (options.minLength !== undefined && length < options.minLength) {
    fail(field, `String should have at least ${options.minLength} characters`, 'string_too_short');
  }
  if (options.maxLength !== undefined && length > options.maxLength) {
    fail(field, `String should have at most ${options.maxLength} characters`, 'string_too_long');
  }
  return value;
}

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) fail(field, 'Input should have a valid list', 'list_type');
  if (value.length < 1) {
    fail(field, 'List should have at least 1 item', 'too_short');
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      throw new ConfigurationFieldError(
        'Input should be a valid string',
        [field, index],
        'string_type',
      );
    }
    return item;
  });
}

/**
 * Validate a task creation payload exactly like the Pydantic model, including
 * cross-field rules. Unknown fields are rejected.
 */
export function validateTaskSpec(value: unknown): TaskSpec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('', 'Input should be a valid dictionary or instance', 'model_type');
  }
  const object = value as Record<string, unknown>;
  const extra = Object.keys(object).filter((key) => !SPEC_KEYS.has(key));
  if (extra.length > 0) {
    fail('', `Extra inputs are not permitted: ${extra.join(', ')}`, 'extra_forbidden');
  }
  if (object.path === undefined) fail('path', 'Field required', 'missing');
  if (object.revision === undefined) fail('revision', 'Field required', 'missing');
  if (object.systems === undefined) fail('systems', 'Field required', 'missing');
  if (object.target === undefined) fail('target', 'Field required', 'missing');
  if (object.benchmark === undefined) fail('benchmark', 'Field required', 'missing');
  if (object.goal === undefined) fail('goal', 'Field required', 'missing');
  const path = requiredText(object.path, 'path', { minLength: 1 });
  const revision = requiredText(object.revision, 'revision');
  if (!SHA256.test(revision))
    fail('revision', 'String should match pattern', 'string_pattern_mismatch');
  const systems = stringList(object.systems, 'systems');
  const target = requiredText(object.target, 'target');
  const benchmark = requiredText(object.benchmark, 'benchmark');
  let initial: string | null = null;
  if (object.initial !== undefined && object.initial !== null) {
    initial = requiredText(object.initial, 'initial');
    if (!RUN_ID_PATTERN.test(initial)) {
      fail('initial', 'String should match pattern', 'string_pattern_mismatch');
    }
  }
  let software: string[] = [];
  if (object.software !== undefined) {
    if (!Array.isArray(object.software))
      fail('software', 'Input should have a valid list', 'list_type');
    software = object.software.map((item, index) => {
      if (typeof item !== 'string') {
        throw new ConfigurationFieldError(
          'Input should be a valid string',
          ['software', index],
          'string_type',
        );
      }
      return item;
    });
  }
  let softwareRevision: string | null = null;
  if (object.software_revision !== undefined && object.software_revision !== null) {
    softwareRevision = requiredText(object.software_revision, 'software_revision');
  }
  const goal = requiredText(object.goal, 'goal', { minLength: 1, maxLength: 8000 });
  const context =
    object.context === undefined
      ? ''
      : requiredText(object.context, 'context', { maxLength: 64000 });
  const name =
    object.name === undefined ? '' : requiredText(object.name, 'name', { maxLength: 128 });
  if (!systems.includes(target) || goal.trim() === '') {
    fail('', '请选择优化目标系统并填写优化目标');
  }
  for (const items of [systems, software]) {
    if (new Set(items).size !== items.length) fail('', '系统或软件重复');
  }
  if (software.length > 0 && !softwareRevision) {
    fail('', '请重新加载已保存的软件配置');
  }
  return {
    path,
    revision,
    systems,
    target,
    benchmark,
    initial,
    software,
    software_revision: softwareRevision,
    goal,
    context,
    name,
  };
}

/**
 * Select the task's systems and benchmark without modifying the editable project.
 * A selected system must exist, be enabled and be selected exactly once.
 */
export function subset(config: Config, systems: string[], benchmark: string): Config {
  const machines: MachineConfig[] = [];
  for (const machine of config.machines) {
    const selected = machine.systems.filter(
      (system) => system.enabled && systems.includes(`${machine.id}/${system.id}`),
    );
    if (selected.length > 0) machines.push({ ...machine, systems: selected });
  }
  const methods = config.benchmarks.filter((item) => item.id === benchmark);
  const total = machines.reduce((count, machine) => count + machine.systems.length, 0);
  if (methods.length === 0 || systems.length === 0 || total !== systems.length) {
    throw new ConfigurationFieldError('所选系统未启用或测试方法不存在', []);
  }
  return { ...config, machines, benchmarks: methods };
}

/* ------------------------------------------------------ report collection */

/**
 * `reports.Profile`: one `N parallel copies` table of a round. Structurally
 * identical to `src/reports/types.ts` so `readRound` can be wired directly.
 */
export interface RoundProfile {
  tests: Record<string, number | null>;
  total: number | null;
  partial: boolean;
}

export interface ReportGroup {
  key: string;
  label: string;
  /** `[job, result_relative]` pairs, exactly as `reports.report_groups` yields. */
  group: Array<[Job, string]>;
}

/**
 * Stable map key for a `(machine, system, benchmark)` group.
 *
 * Deliberately identical to `core/history.groupKeyId` so
 * `history.groupFingerprints(...)` can be passed as `GoalDeps.groupFingerprints`
 * without an adapter (the same role Python's `(machine, system, benchmark)`
 * tuple plays in the fingerprint dict).
 */
export function groupIdentity(machine: string, system: string, benchmark: string): string {
  return [machine, system, benchmark].join('\u0000');
}

/**
 * External report/history functions needed by `collect`.
 *
 * They live in modules owned by other porting tasks; injecting them keeps this
 * module compilable and testable before those land. The lead wires the real
 * implementations (`history.groupFingerprints`, `reports.reportGroups`,
 * `reports.readRound`, `reports._mean_score/_median_score`) here.
 */
export interface GoalDeps {
  /** Map from `groupIdentity(...)` to the frozen group fingerprint. */
  groupFingerprints(config: Config, sourceKey: string): Map<string, string>;
  reportGroups(config: Config | null, jobs: Job[]): ReportGroup[];
  readRound(
    root: string,
    relative: string,
    options: { metric: 'index' | 'result' },
  ): Map<number, RoundProfile>;
  meanScore(values: number[]): number;
  medianScore(values: number[]): number;
}

export interface CollectedScore {
  metric: 'index' | 'result';
  copies: number;
  test: string | null;
  partial: boolean;
  scope: string[];
  samples: number[];
  mean: number;
  median: number;
}

export interface CollectedGroup {
  run_id: string;
  group: string;
  scores: CollectedScore[];
}

export interface CollectStore {
  run(runId: string): { status: string };
  config(runId: string): Config;
  jobs(runId: string): Job[];
  resultDirectory(runId: string): string;
  runLock(runId: string): Promise<{ release(): Promise<void> }>;
}

const ENDED = new Set(['merged', 'succeeded', 'failed', 'cancelled']);

/**
 * Snapshot report values for one finished run.
 *
 * Groups are accepted only when every job succeeded, its frozen fingerprint
 * matches the live project (legacy runs without a fingerprint fall back to the
 * run's own configuration) and at least `repetitions` rounds were recorded.
 */
export async function collect(
  config: Config,
  runId: string,
  store: CollectStore,
  deps: GoalDeps,
): Promise<Record<string, CollectedGroup>> {
  const lock = await store.runLock(runId);
  try {
    const status = store.run(runId).status;
    if (!ENDED.has(status)) throw new ConfigurationFieldError('请选择已结束的运行记录', []);
    const original = status === 'merged' ? null : store.config(runId);
    const jobs = store.jobs(runId);
    const expected = deps.groupFingerprints(config, 'current');
    const actual =
      original === null ? new Map<string, string>() : deps.groupFingerprints(original, 'old');
    const root = store.resultDirectory(runId);
    const method = config.benchmarks[0];
    const result: Record<string, CollectedGroup> = {};
    for (const { key, group } of deps.reportGroups(original, jobs)) {
      if (group.length === 0) continue;
      const first = group[0];
      if (first === undefined) continue;
      const job = first[0];
      const identity = groupIdentity(job.machine, job.system, job.benchmark);
      const system = `${job.machine}/${job.system}`;
      const mismatched = group.some(([item]) => {
        const details = item.details as Record<string, unknown>;
        // Python: `details.get("group_fingerprint", actual.get(identity))`; an
        // explicit null fingerprint is a mismatch rather than a fallback.
        const fingerprint = Object.hasOwn(details, 'group_fingerprint')
          ? details.group_fingerprint
          : actual.get(identity);
        return item.status !== 'succeeded' || fingerprint !== expected.get(identity);
      });
      if (
        !expected.has(identity) ||
        mismatched ||
        (method !== undefined && group.length < method.repetitions)
      ) {
        continue;
      }
      const profiles: CollectedScore[] = [];
      for (const metric of ['index', 'result'] as const) {
        const rounds = group.map(([, relative]) => deps.readRound(root, relative, { metric }));
        for (const copies of intersectKeys(rounds)) {
          const rows = rounds.map((round) => round.get(copies) as RoundProfile);
          const testSets = rows.map((row) => new Set(Object.keys(row.tests)));
          const shared = new Set(intersectSets(testSets));
          const tests = new Set<string | null>(shared);
          if (
            metric === 'index' &&
            rows.every((row) => sameSet(new Set(Object.keys(row.tests)), shared))
          ) {
            tests.add(null);
          }
          const row0 = rows[0];
          if (row0 === undefined) continue;
          for (const test of tests) {
            const values = rows.map((row) =>
              test === null ? row.total : (row.tests[test] ?? null),
            );
            if (values.some((value) => value === null || !Number.isFinite(value))) continue;
            const samples = values as number[];
            const scope = test === null ? Object.keys(row0.tests).sort() : [test];
            if (new Set(rows.map((row) => row.partial)).size !== 1) continue;
            profiles.push({
              metric,
              copies,
              test,
              partial: row0.partial,
              scope,
              samples,
              mean: deps.meanScore(samples),
              median: deps.medianScore(samples),
            });
          }
        }
      }
      if (profiles.length > 0) {
        result[system] = { run_id: runId, group: key, scores: profiles };
      }
    }
    return result;
  } finally {
    await lock.release();
  }
}

function intersectKeys(rounds: Array<Map<number, RoundProfile>>): number[] {
  const first = rounds[0];
  if (first === undefined) return [];
  let keys = [...first.keys()];
  for (const round of rounds.slice(1)) {
    const present = new Set(round.keys());
    keys = keys.filter((key) => present.has(key));
  }
  return keys.sort((left, right) => left - right);
}

function intersectSets(sets: Array<Set<string>>): string[] {
  const first = sets[0];
  if (first === undefined) return [];
  let result = [...first];
  for (const set of sets.slice(1)) result = result.filter((item) => set.has(item));
  return result;
}

function sameSet(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) if (!right.has(item)) return false;
  return true;
}
