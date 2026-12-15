/**
 * UnixBench final-table parsing and comparison report building.
 *
 * Mirrors `src/autobench/reports.py`: only the final System Benchmarks tables are
 * read, complementary reports for the same round are merged, and conflicts are
 * rejected instead of silently counting one profile twice.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resultPath } from '../core/artifacts/index.js';
import type { Config } from '../core/config/index.js';
import type {
  ParsedRound,
  Profile,
  Report,
  ReportGroup,
  ReportJob,
  ReportMetric,
  ProfileReport,
  ProfileTest,
  ScoreAggregation,
  ScoreCell,
} from './types.js';

/** Stable display order for the twelve System Benchmarks entries. */
export const TEST_ORDER = [
  'Dhrystone 2 using register variables',
  'Double-Precision Whetstone',
  'Execl Throughput',
  'File Copy 1024 bufsize 2000 maxblocks',
  'File Copy 256 bufsize 500 maxblocks',
  'File Copy 4096 bufsize 8000 maxblocks',
  'Pipe Throughput',
  'Pipe-based Context Switching',
  'Process Creation',
  'Shell Scripts (1 concurrent)',
  'Shell Scripts (8 concurrent)',
  'System Call Overhead',
] as const;

const PROFILE = /\brunning\s+(\d+)\s+parallel\s+cop(?:y|ies)\s+of tests\b/i;
const HEADER = /^System Benchmarks\s+(Index Values|Partial Index)\s+BASELINE\s+RESULT\s+INDEX$/;
const TOTAL = /^System Benchmarks Index Score\s*(\(Partial Only\))?\s+(\S+)\s*$/;
const ROW = /^(.*?)\s+(\S+)\s+(\S+)\s+(\S+)\s*$/;

const SKIPPED_SUFFIXES = new Set(['.html', '.htm', '.csv', '.log', '.json']);

/** Raised when two reports of the same round disagree. */
export class ConflictingResults extends Error {}

/**
 * Count a UnixBench number: finite and non-negative values only.
 * Python uses `float()`, which accepts leading/trailing whitespace and
 * exponents; numbers that are `nan`/`inf`/negative are treated as missing.
 */
export function number(value: string): number | null {
  const trimmed = value.trim();
  // `float('')` raises in Python, so an empty or blank field is not zero.
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  if (Number.isNaN(parsed)) return null;
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/** Combine complementary sources without counting a profile twice. */
export function mergeProfiles(
  target: Map<number, Profile>,
  source: Map<number, Profile>,
  metric: ReportMetric,
): void {
  for (const [copies, profile] of source) {
    const current = target.get(copies);
    if (current === undefined) {
      target.set(copies, profile);
      continue;
    }
    for (const [name, value] of Object.entries(profile.tests)) {
      const previous = current.tests[name];
      if (previous !== undefined && previous !== null && value !== null && previous !== value) {
        throw new ConflictingResults(
          `同一轮的报告包含冲突的 ${metric.toUpperCase()} 结果，该轮已排除`,
        );
      }
      current.tests[name] = previous !== undefined && previous !== null ? previous : value;
    }
    if (current.total !== null && profile.total !== null && current.total !== profile.total) {
      throw new ConflictingResults('同一轮的报告包含冲突的总分，该轮已排除');
    }
    if (current.total === null) current.total = profile.total;
    current.partial = current.partial || profile.partial;
  }
}

/** Read the selected column of every final System Benchmarks table. */
export function parseUnixbench(
  text: string,
  options: { metric?: ReportMetric } = {},
): Map<number, Profile> {
  const metric = options.metric ?? 'index';
  const profiles = new Map<number, Profile>();
  let copies: number | null = null;
  let current: Profile | null = null;
  let inTable = false;

  const finish = (): void => {
    if (current === null) return;
    const anyTest = Object.values(current.tests).some((value) => value !== null);
    if (!anyTest && current.total === null) return;
    if (copies === null) return;
    mergeProfiles(profiles, new Map([[copies, current]]), metric);
  };

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const profile = PROFILE.exec(line);
    if (profile) {
      finish();
      copies = Number(profile[1]);
      current = null;
      inTable = false;
      continue;
    }
    const header = HEADER.exec(line);
    if (header && copies !== null && copies > 0 && current === null) {
      current = { tests: {}, total: null, partial: header[1] === 'Partial Index' };
      inTable = true;
      continue;
    }
    if (current === null) continue;
    const total = TOTAL.exec(line);
    if (total) {
      if (metric === 'index') current.total = number(total[2] ?? '');
      current.partial = current.partial || Boolean(total[1]);
      inTable = false;
      continue;
    }
    if (!inTable || !line || line.startsWith('=')) continue;
    const row = ROW.exec(line);
    if (row === null) continue;
    const indexValue = number(row[2] ?? '');
    if (indexValue === null && row[2] !== '---') continue;
    const result = number(row[3] ?? '');
    if (result === null) continue;
    const name = (row[1] ?? '').split(/\s+/).filter(Boolean).join(' ');
    const value = metric === 'result' ? result : number(row[4] ?? '');
    const previous = current.tests[name];
    if (previous !== undefined && previous !== value) {
      throw new ConflictingResults('同一轮包含冲突的测试项结果');
    }
    current.tests[name] = value;
  }
  finish();
  return profiles;
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * Prefer text reports; stdout is a fallback, not another observation.
 * Every path goes through `resultPath`, so escaping the run directory fails.
 */
export function readRound(
  root: string,
  relative: string,
  options: { metric?: ReportMetric } = {},
): Map<number, Profile> {
  const metric = options.metric ?? 'index';
  const results = resultPath(root, `${relative}/results`);
  const parsed = new Map<number, Profile>();
  if (isDirectory(results)) {
    const entries = readdirSync(results).sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const suffix = entry.slice(entry.lastIndexOf('.')).toLowerCase();
      if (SKIPPED_SUFFIXES.has(suffix) && entry.includes('.')) continue;
      const path = resultPath(root, `${relative}/results/${entry}`);
      if (!isFile(path)) continue;
      const value = parseUnixbench(decodeUtf8(readFileSync(path)), { metric });
      if (value.size > 0) mergeProfiles(parsed, value, metric);
    }
  }
  if (parsed.size > 0) return parsed;
  const stdout = resultPath(root, `${relative}/run.stdout`);
  if (isFile(stdout)) return parseUnixbench(decodeUtf8(readFileSync(stdout)), { metric });
  return new Map();
}

/** Decode bytes like Python's `read_text(errors="replace")`. */
export function decodeUtf8(data: Buffer): string {
  return data.toString('utf8');
}

export function profileName(copies: number): string {
  return `${copies} parallel ${copies === 1 ? 'copy' : 'copies'}`;
}

export interface ReportGroupEntry {
  key: string;
  label: string;
  group: Array<[ReportJob, string]>;
}

/** Group jobs by machine/system/benchmark, or by frozen fingerprint for merged runs. */
export function reportGroups(config: Config | null, jobs: ReportJob[]): ReportGroupEntry[] {
  if (config === null) {
    const variants = new Map<string, Map<string, Array<[ReportJob, string]>>>();
    for (const job of jobs) {
      const key = [job.machine, job.system, job.benchmark].join('/');
      const fingerprint = String(job.details.group_fingerprint ?? '');
      const relative = String(job.details.result_relative ?? '');
      let configurations = variants.get(key);
      if (configurations === undefined) {
        configurations = new Map();
        variants.set(key, configurations);
      }
      const samples = configurations.get(fingerprint);
      if (samples === undefined) configurations.set(fingerprint, [[job, relative]]);
      else samples.push([job, relative]);
    }
    const result: ReportGroupEntry[] = [];
    for (const [key, configurations] of variants) {
      const label = key.split('/').join(' / ');
      let index = 0;
      for (const samples of configurations.values()) {
        index += 1;
        if (configurations.size === 1) result.push({ key, label, group: samples });
        else
          result.push({
            key: `${key}@${index}`,
            label: `${label}（配置 ${index}）`,
            group: samples,
          });
      }
    }
    return result;
  }
  const byGroup = new Map<string, Array<[ReportJob, string]>>();
  for (const job of jobs) {
    const key = [job.machine, job.system, job.benchmark].join('/');
    const relative = `${key}/round-${String(job.repetition).padStart(3, '0')}`;
    const entries = byGroup.get(key);
    if (entries === undefined) byGroup.set(key, [[job, relative]]);
    else entries.push([job, relative]);
  }
  const result: ReportGroupEntry[] = [];
  for (const machine of config.machines) {
    for (const system of machine.systems) {
      for (const benchmark of config.benchmarks) {
        const parts = [machine.id, system.id, benchmark.id];
        const key = parts.join('/');
        result.push({
          key,
          label: parts.join(' / '),
          group: byGroup.get(key) ?? [],
        });
      }
    }
  }
  return result;
}

/** `math.fsum` semantics: accurate summation, with a plain mean fallback. */
export function meanScore(values: number[]): number {
  if (values.length === 0) throw new Error('mean of empty values');
  try {
    return fsum(values.map((value) => value / values.length));
  } catch {
    return values.reduce((total, value) => total + value, 0) / values.length;
  }
}

/** Accurately sum a list of doubles like Python's `math.fsum`. */
export function fsum(values: number[]): number {
  let partials: number[] = [];
  for (const value of values) {
    let x = value;
    let index = 0;
    for (let position = 0; position < partials.length; position += 1) {
      let y = partials[position]!;
      if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
      const high = x + y;
      if (!Number.isFinite(high)) throw new RangeError('intermediate overflow in fsum');
      const low = y - (high - x);
      if (low !== 0) {
        partials[index] = low;
        index += 1;
      }
      x = high;
    }
    if (!Number.isFinite(x)) throw new RangeError('intermediate overflow in fsum');
    partials = partials.slice(0, index);
    partials.push(x);
  }
  if (partials.length === 0) return 0;
  let total = 0;
  for (let index = partials.length - 1; index >= 0; index -= 1) total += partials[index]!;
  return total;
}

/** Median with an overflow-safe midpoint, as in the Python implementation. */
export function medianScore(values: number[]): number {
  if (values.length === 0) throw new Error('median of empty values');
  const ordered = [...values].sort((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length % 2 === 1) return ordered[middle]!;
  const lower = ordered[middle - 1]!;
  const upper = ordered[middle]!;
  const pairSum = lower + upper;
  return Number.isFinite(pairSum) ? pairSum / 2 : lower / 2 + upper / 2;
}

/** Format one comparison cell as `score (change%) [Partial]`. */
export function formatCell(cell: ScoreCell): string {
  if (cell.score === null) return 'N/A';
  const change = cell.change_percent;
  const delta =
    change === null ? 'N/A' : Math.abs(change) < 0.005 ? '0.00%' : `${formatSigned(change)}%`;
  const suffix = cell.partial ? ' [Partial]' : '';
  return `${cell.score.toFixed(2)} (${delta})${suffix}`;
}

function formatSigned(value: number): string {
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}`;
}

/** Build the complete comparison report structure. */
export function buildReport(
  runId: string,
  config: Config | null,
  jobs: ReportJob[],
  root: string,
  baseline: string | null = null,
  options: { aggregation?: ScoreAggregation; metric?: ReportMetric } = {},
): Report {
  const aggregation = options.aggregation ?? 'mean';
  const metric = options.metric ?? 'index';
  const groups: ReportGroup[] = [];
  const samples = new Map<string, ParsedRound[]>();
  const warnings: string[] = [];

  for (const entry of reportGroups(config, jobs)) {
    const group: ReportGroup = {
      id: entry.key,
      label: entry.label,
      planned_runs: entry.group.length,
      discovered_runs: 0,
      parsed_runs: 0,
    };
    groups.push(group);
    samples.set(entry.key, []);
    for (const [job, relative] of entry.group) {
      const directory = resultPath(root, relative);
      if (!isDirectory(directory)) {
        warnings.push(`${relative}：结果未回收，未计入统计。`);
        continue;
      }
      group.discovered_runs += 1;
      let parsed: ParsedRound;
      try {
        parsed = readRound(root, relative, { metric });
      } catch (error) {
        if (error instanceof ConflictingResults) {
          warnings.push(`${relative}：${error.message}`);
          continue;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== undefined || error instanceof Error) {
          warnings.push(`${relative}：结果文件读取失败，未计入统计。`);
          continue;
        }
        throw error;
      }
      if (parsed.size === 0) {
        warnings.push(`${relative}：没有可解析的 ${metric.toUpperCase()} 结果。`);
        continue;
      }
      group.parsed_runs += 1;
      samples.get(entry.key)!.push(parsed);
      if (job.status !== 'succeeded') {
        warnings.push(
          `${relative}：轮次状态为 ${job.status}，仅计入有效 ${metric.toUpperCase()} 值。`,
        );
      }
    }
  }

  const keys = new Set(groups.map((group) => group.id));
  if (baseline !== null && !keys.has(baseline)) throw new Error('未知基线组');
  const fallback = [...samples.entries()].find(([, values]) => values.length > 0)?.[0];
  const baselineKey = baseline ?? fallback ?? groups[0]?.id;
  if (baselineKey === undefined) throw new Error('没有可用的测试组');

  const copiesSet = [
    ...new Set([...samples.values()].flatMap((values) => values.flatMap((run) => [...run.keys()]))),
  ].sort((left, right) => left - right);

  const profiles: ProfileReport[] = [];
  for (const copies of copiesSet) {
    const names = new Set<string>();
    for (const values of samples.values()) {
      for (const run of values) {
        for (const name of Object.keys(run.get(copies)?.tests ?? {})) names.add(name);
      }
    }
    const anyComplete = [...samples.values()].some((values) =>
      values.some((run) => {
        const profile = run.get(copies);
        return profile !== undefined && !profile.partial;
      }),
    );
    if (anyComplete) for (const name of TEST_ORDER) names.add(name);
    const ordered = [
      ...TEST_ORDER.filter((name) => names.has(name)),
      ...[...names].filter((name) => !(TEST_ORDER as readonly string[]).includes(name)).sort(),
    ];

    const aggregate = (name: string | null): Record<string, ScoreCell> => {
      const cells: Record<string, ScoreCell> = {};
      for (const group of groups) {
        const values: number[] = [];
        let partial = false;
        for (const run of samples.get(group.id) ?? []) {
          const profile = run.get(copies);
          if (profile === undefined) continue;
          const value = name === null ? profile.total : (profile.tests[name] ?? null);
          if (value !== null && value !== undefined) {
            values.push(value);
            partial = partial || (metric === 'index' && profile.partial);
          }
        }
        const mean = values.length > 0 ? meanScore(values) : null;
        const score = aggregation === 'median' && values.length > 0 ? medianScore(values) : mean;
        cells[group.id] = {
          mean,
          score,
          valid_runs: values.length,
          planned_runs: group.planned_runs,
          partial,
          change_percent: null,
          display: 'N/A',
        };
        if (values.length < group.planned_runs) {
          warnings.push(
            `${group.label} · ${profileName(copies)} · ${name ?? 'Overall Score'}：` +
              `有效轮次 ${values.length}/${group.planned_runs}，仅纳入有效 ${metric.toUpperCase()} 值。`,
          );
        }
      }
      const base = cells[baselineKey]?.score ?? null;
      if (base === null || base === 0) {
        warnings.push(
          `${profileName(copies)} · ${name ?? 'Overall Score'}：基线缺失或为零，变化率为 N/A。`,
        );
      }
      for (const cell of Object.values(cells)) {
        const score = cell.score;
        const delta =
          base !== null && base !== 0 && score !== null ? (score / base - 1) * 100 : null;
        cell.change_percent = delta !== null && Number.isFinite(delta) ? delta : null;
        cell.display = formatCell(cell);
      }
      return cells;
    };

    const overall = metric === 'index' ? aggregate(null) : {};
    if (Object.values(overall).some((cell) => cell.partial)) {
      warnings.push(`${profileName(copies)}：标记 Partial 的总分为部分总分，测试范围可能不同。`);
    }
    const tests: ProfileTest[] = ordered.map((name) => ({ name, values: aggregate(name) }));
    profiles.push({ copies, label: profileName(copies), overall, tests });
  }

  return {
    run_id: runId,
    data_directory: root,
    generated_at: Date.now() / 1000,
    baseline: baselineKey,
    aggregation,
    metric,
    groups,
    profiles,
    warnings,
  };
}

export { resultPath };

/** Structural alias used by callers that only need job fields. */
export type ReportJobLike = ReportJob;

export { reportWorkbook } from './workbook.js';
