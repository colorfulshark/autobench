/**
 * UnixBench report parsing and aggregation tests.
 *
 * The fixtures are the same textual reports the Python suite used, so every
 * assertion here can be compared one-to-one with `tests/test_reports.py`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ConflictingResults,
  TEST_ORDER,
  buildReport,
  formatCell,
  medianScore,
  meanScore,
  mergeProfiles,
  number,
  parseUnixbench,
  profileName,
  readRound,
  reportGroups,
  type ReportJobLike,
} from '../../src/reports/index.js';
import type { Config } from '../../src/core/config/index.js';
import { UnsafeArtifactPath } from '../../src/shared/errors.js';

/** One complete System Benchmarks table for a given parallel copy count. */
function table(
  copies: number,
  options: { partial?: boolean; total?: number; index?: number } = {},
): string {
  const partial = options.partial ?? false;
  const total = options.total ?? 1000;
  const base = options.index ?? 1;
  return [
    `========================================================================`,
    ` BYTE UNIX Benchmarks (Version 5.1.3)`,
    `========================================================================`,
    `   System: fixture`,
    `   OS: Linux`,
    `   1 CPU in system; running ${copies} parallel copy of tests`,
    ``,
    `   System Benchmarks ${partial ? 'Partial Index' : 'Index Values'}   BASELINE       RESULT      INDEX`,
    ``,
    `   Test                          BASELINE       RESULT      INDEX`,
    ``,
    `Dhrystone 2 using register variables       11670000.0   ${(20000000 * base).toFixed(1)}  ${(20000 * base).toFixed(1)}`,
    `Double-Precision Whetstone                     5500.0   ${(6000 * base).toFixed(1)}  ${(10909 * base).toFixed(1)}`,
    `Execl Throughput                               1800.0   ${(2000 * base).toFixed(1)}  ${(11111 * base).toFixed(1)}`,
    `File Copy 1024 bufsize 2000 maxblocks         330000.0   ${(400000 * base).toFixed(1)}  ${(12121 * base).toFixed(1)}`,
    `File Copy 256 bufsize 500 maxblocks            85000.0   ${(100000 * base).toFixed(1)}  ${(11764 * base).toFixed(1)}`,
    `File Copy 4096 bufsize 8000 maxblocks         900000.0   ${(1200000 * base).toFixed(1)}  ${(13333 * base).toFixed(1)}`,
    `Pipe Throughput                              1250000.0   ${(1500000 * base).toFixed(1)}  ${(12000 * base).toFixed(1)}`,
    `Pipe-based Context Switching                  250000.0   ${(300000 * base).toFixed(1)}  ${(12000 * base).toFixed(1)}`,
    `Process Creation                               5000.0   ${(6000 * base).toFixed(1)}  ${(12000 * base).toFixed(1)}`,
    `Shell Scripts (1 concurrent)                   3000.0   ${(3600 * base).toFixed(1)}  ${(12000 * base).toFixed(1)}`,
    `Shell Scripts (8 concurrent)                    500.0   ${(600 * base).toFixed(1)}  ${(12000 * base).toFixed(1)}`,
    `System Call Overhead                         2500000.0   ${(3000000 * base).toFixed(1)}  ${(12000 * base).toFixed(1)}`,
    ``,
    `   System Benchmarks Index Score                 ${total.toFixed(1)}${partial ? '  (Partial Only)' : ''}`,
    ``,
  ].join('\n');
}

/** A four-copy report, used to prove multiple profiles parse independently. */
function multiTable(): string {
  return [
    `========================================================================`,
    ` BYTE UNIX Benchmarks (Version 5.1.3)`,
    `========================================================================`,
    `   System: fixture`,
    `   4 CPUs in system; running 1 parallel copy of tests`,
    ``,
    `   System Benchmarks Index Values               BASELINE       RESULT      INDEX`,
    ``,
    `Dhrystone 2 using register variables       11670000.0   30000000.0  25706.9`,
    `System Call Overhead                         2500000.0   3000000.0   12000.0`,
    `   System Benchmarks Index Score                 5000.0`,
    ``,
    `   1 CPU in system; running 4 parallel copies of tests`,
    ``,
    `   System Benchmarks Index Values               BASELINE       RESULT      INDEX`,
    ``,
    `Dhrystone 2 using register variables       11670000.0   40000000.0  34276.0`,
    `System Call Overhead                         2500000.0   4000000.0   16000.0`,
    `   System Benchmarks Index Score                 8000.0`,
  ].join('\n');
}

describe('number', () => {
  it('accepts finite non-negative values only', () => {
    expect(number('12.5')).toBe(12.5);
    expect(number('1e3')).toBe(1000);
    expect(number('-1')).toBeNull();
    expect(number('nan')).toBeNull();
    expect(number('inf')).toBeNull();
    expect(number('---')).toBeNull();
    expect(number('')).toBeNull();
  });
});

describe('parseUnixbench', () => {
  it('reads every ordered test and the total score', () => {
    const profiles = parseUnixbench(table(1));
    const profile = profiles.get(1);
    expect(profile).toBeDefined();
    expect(Object.keys(profile!.tests).length).toBe(12);
    expect(profile!.total).toBe(1000);
    expect(profile!.partial).toBe(false);
    expect(profile!.tests['Process Creation']).toBe(12000);
  });

  it('marks partial index tables', () => {
    const profiles = parseUnixbench(table(1, { partial: true, total: 500 }));
    expect(profiles.get(1)!.partial).toBe(true);
  });

  it('reads the RESULT column for metric=result', () => {
    const profiles = parseUnixbench(table(1), { metric: 'result' });
    const profile = profiles.get(1)!;
    expect(profile.total).toBeNull();
    expect(profile.tests['Process Creation']).toBe(6000);
  });

  it('keeps both parallel-copy profiles of one report', () => {
    const profiles = parseUnixbench(multiTable());
    expect([...profiles.keys()]).toEqual([1, 4]);
    expect(profiles.get(1)!.total).toBe(5000);
    expect(profiles.get(4)!.total).toBe(8000);
    expect(profiles.get(4)!.tests['Dhrystone 2 using register variables']).toBe(34276);
  });

  it('ignores unrelated output and report without a profile', () => {
    expect(parseUnixbench('plain text\nno tables here\n').size).toBe(0);
  });

  it('rejects conflicting rows inside one round', () => {
    const text = [
      '  1 CPU in system; running 1 parallel copy of tests',
      '   System Benchmarks Index Values               BASELINE       RESULT      INDEX',
      'Dhrystone 2 using register variables       11670000.0   30000000.0  25706.9',
      'Dhrystone 2 using register variables       11670000.0   30000000.0  25700.0',
    ].join('\n');
    expect(() => parseUnixbench(text)).toThrow(ConflictingResults);
  });
});

describe('mergeProfiles', () => {
  it('combines complementary profiles and deduplicates values', () => {
    const target = new Map([[1, { tests: { A: 1 }, total: 10, partial: false }]]);
    mergeProfiles(target, new Map([[1, { tests: { B: 2 }, total: 10, partial: false }]]), 'index');
    expect(target.get(1)!.tests).toEqual({ A: 1, B: 2 });
  });

  it('rejects conflicting totals', () => {
    const target = new Map([[1, { tests: {}, total: 10, partial: false }]]);
    expect(() =>
      mergeProfiles(target, new Map([[1, { tests: {}, total: 11, partial: false }]]), 'index'),
    ).toThrow(ConflictingResults);
  });

  it('keeps a non-null value when the other side is missing', () => {
    const target = new Map([[1, { tests: { A: null }, total: null, partial: false }]]);
    mergeProfiles(target, new Map([[1, { tests: { A: 5 }, total: 3, partial: true }]]), 'index');
    expect(target.get(1)!.tests.A).toBe(5);
    expect(target.get(1)!.total).toBe(3);
    expect(target.get(1)!.partial).toBe(true);
  });
});

let root = '';

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ab-reports-'));
});

afterAll(() => {
  void root;
});

function writeReport(relative: string, name: string, text: string): void {
  const directory = path.join(root, relative, 'results');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, name), text);
}

describe('readRound', () => {
  it('prefers text reports in results/ and skips non-text files', () => {
    writeReport('round-a', 'unixbench.log.html', '<html>ignored</html>');
    writeReport('round-a', 'report.txt', table(1));
    const parsed = readRound(root, 'round-a');
    expect(parsed.get(1)!.total).toBe(1000);
  });

  it('falls back to run.stdout when no text report exists', () => {
    const directory = path.join(root, 'round-b');
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'run.stdout'), table(2));
    expect(readRound(root, 'round-b').get(2)!.total).toBe(1000);
  });

  it('returns nothing when neither report nor stdout exists', () => {
    expect(readRound(root, 'round-missing').size).toBe(0);
  });

  it('refuses paths escaping the run directory', () => {
    expect(() => readRound(root, '../outside')).toThrow(UnsafeArtifactPath);
  });
});

describe('profile naming and grouping', () => {
  it('uses singular and plural labels', () => {
    expect(profileName(1)).toBe('1 parallel copy');
    expect(profileName(4)).toBe('4 parallel copies');
  });

  it('expands the configured matrix in order', () => {
    const config = {
      machines: [
        { id: 'host1', systems: [{ id: 'os1' }, { id: 'os2' }] },
        { id: 'host2', systems: [{ id: 'os1' }] },
      ],
      benchmarks: [{ id: 'ub' }],
    } as unknown as Config;
    const groups = reportGroups(config, []);
    expect(groups.map((group) => group.key)).toEqual([
      'host1/os1/ub',
      'host1/os2/ub',
      'host2/os1/ub',
    ]);
    expect(groups[0]!.label).toBe('host1 / os1 / ub');
    expect(groups[0]!.group).toEqual([]);
  });
});

describe('statistics', () => {
  it('computes exact means', () => {
    expect(meanScore([1, 2, 3])).toBe(2);
    expect(meanScore([0.1, 0.2, 0.3])).toBeCloseTo(0.2, 15);
  });

  it('computes medians for odd and even lengths', () => {
    expect(medianScore([3, 1, 2])).toBe(2);
    expect(medianScore([1, 2, 3, 4])).toBe(2.5);
    expect(medianScore([1e308, 1e308, 1e308, 1e308])).toBe(1e308);
  });
});

describe('formatCell', () => {
  it('formats scores, deltas and partial markers', () => {
    expect(
      formatCell({
        mean: 100,
        score: 100,
        valid_runs: 1,
        planned_runs: 1,
        partial: false,
        change_percent: 0,
        display: '',
      }),
    ).toBe('100.00 (0.00%)');
    expect(
      formatCell({
        mean: 100,
        score: 100,
        valid_runs: 1,
        planned_runs: 1,
        partial: true,
        change_percent: 1.234,
        display: '',
      }),
    ).toBe('100.00 (+1.23%) [Partial]');
    expect(
      formatCell({
        mean: null,
        score: null,
        valid_runs: 0,
        planned_runs: 1,
        partial: false,
        change_percent: null,
        display: '',
      }),
    ).toBe('N/A');
  });
});

describe('buildReport', () => {
  const config = {
    machines: [{ id: 'host1', systems: [{ id: 'os1' }] }],
    benchmarks: [{ id: 'ub' }],
  } as unknown as Config;

  function jobs(statuses: string[]): ReportJobLike[] {
    return statuses.map((status, index) => ({
      machine: 'host1',
      system: 'os1',
      benchmark: 'ub',
      repetition: index + 1,
      status,
      details: {
        result_relative: `host1/os1/ub/round-${String(index + 1).padStart(3, '0')}`,
      },
    })) as unknown as ReportJobLike[];
  }

  it('aggregates valid rounds and flags missing ones', () => {
    for (let index = 1; index <= 2; index += 1) {
      writeReport(`host1/os1/ub/round-00${index}`, 'report.txt', table(1, { total: 1000 * index }));
    }
    const report = buildReport('run-1', config, jobs(['succeeded', 'succeeded', 'failed']), root);
    expect(report.groups).toHaveLength(1);
    const group = report.groups[0]!;
    expect(group.planned_runs).toBe(3);
    expect(group.discovered_runs).toBe(2);
    expect(group.parsed_runs).toBe(2);
    expect(report.profiles).toHaveLength(1);
    const overall = report.profiles[0]!.overall['host1/os1/ub']!;
    expect(overall.score).toBe(1500);
    expect(overall.partial).toBe(false);
    expect(overall.display).toBe('1500.00 (0.00%)');
    expect(report.warnings.some((warning) => warning.includes('结果未回收'))).toBe(true);
    expect(report.warnings.some((warning) => warning.includes('有效轮次 2/3'))).toBe(true);
  });

  it('uses the median when requested', () => {
    const report = buildReport('run-2', config, jobs(['succeeded', 'succeeded']), root, null, {
      aggregation: 'median',
    });
    expect(report.aggregation).toBe('median');
    expect(report.profiles[0]!.overall['host1/os1/ub']!.score).toBe(1500);
  });

  it('emits no profiles when nothing was collected', () => {
    // Python iterates the discovered copy counts, so an empty run has no
    // profile (and therefore no baseline warning) at all.
    const report = buildReport('run-3', config, [], root);
    expect(report.groups[0]!.planned_runs).toBe(0);
    expect(report.profiles).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('rejects an unknown baseline group', () => {
    expect(() => buildReport('run-4', config, jobs([]), root, 'absent')).toThrow('未知基线组');
  });

  it('reports RESULT metrics without an overall score', () => {
    writeReport('host1/os1/ub/round-001', 'report.txt', table(1, { total: 1000 }));
    const report = buildReport('run-5', config, jobs(['succeeded']), root, null, {
      metric: 'result',
    });
    expect(report.metric).toBe('result');
    expect(report.profiles[0]!.overall).toEqual({});
    expect(report.profiles[0]!.tests.length).toBe(12);
    expect(TEST_ORDER[0]).toBe('Dhrystone 2 using register variables');
  });

  it('compares groups against the selected baseline', () => {
    const twoGroups = {
      machines: [
        { id: 'host1', systems: [{ id: 'os1' }] },
        { id: 'host1', systems: [{ id: 'os2' }] },
      ],
      benchmarks: [{ id: 'ub' }],
    } as unknown as Config;
    // With a saved configuration the round directory is derived from the group
    // key and repetition, exactly like the Python `report_groups`.
    writeReport('host1/os1/ub/round-001', 'report.txt', table(1, { total: 1000 }));
    writeReport('host1/os2/ub/round-001', 'report.txt', table(1, { total: 1100 }));
    const entries: ReportJobLike[] = [
      {
        machine: 'host1',
        system: 'os1',
        benchmark: 'ub',
        repetition: 1,
        status: 'succeeded',
        details: { result_relative: 'os1' },
      },
      {
        machine: 'host1',
        system: 'os2',
        benchmark: 'ub',
        repetition: 1,
        status: 'succeeded',
        details: { result_relative: 'os2' },
      },
    ] as unknown as ReportJobLike[];
    const report = buildReport('run-6', twoGroups, entries, root, 'host1/os1/ub');
    expect(report.baseline).toBe('host1/os1/ub');
    const cells = report.profiles[0]!.overall;
    expect(cells['host1/os1/ub']!.change_percent).toBe(0);
    expect(cells['host1/os2/ub']!.change_percent).toBeCloseTo(10, 6);
  });
});
