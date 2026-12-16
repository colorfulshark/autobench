import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import reference from '../fixtures/reports.json' with { type: 'json' };
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildReport,
  formatCell,
  meanScore,
  medianScore,
  parseUnixbench,
  profileName,
} from '../../src/reports/index.js';

function table(copies: number, total: number, partial = false): string {
  return [
    ' BYTE UNIX Benchmarks (Version 5.1.3)',
    ` 1 CPU in system; running ${copies} parallel copy of tests`,
    '',
    `   System Benchmarks ${partial ? 'Partial Index' : 'Index Values'}   BASELINE       RESULT      INDEX`,
    '',
    'Dhrystone 2 using register variables       11670000.0   30000000.0  25706.9',
    'Double-Precision Whetstone                     5500.0      6000.0  10909.1',
    'Execl Throughput                               1800.0      2000.0  11111.1',
    'File Copy 1024 bufsize 2000 maxblocks         330000.0    400000.0  12121.2',
    'File Copy 256 bufsize 500 maxblocks            85000.0    100000.0  11764.7',
    'File Copy 4096 bufsize 8000 maxblocks         900000.0   1200000.0  13333.3',
    'Pipe Throughput                              1250000.0   1500000.0  12000.0',
    'Pipe-based Context Switching                  250000.0    300000.0  12000.0',
    'Process Creation                               5000.0      6000.0  12000.0',
    'Shell Scripts (1 concurrent)                   3000.0      3600.0  12000.0',
    'Shell Scripts (8 concurrent)                    500.0       600.0  12000.0',
    'System Call Overhead                         2500000.0   3000000.0  12000.0',
    '',
    `   System Benchmarks Index Score                 ${total.toFixed(1)}${partial ? '  (Partial Only)' : ''}`,
  ].join('\n');
}

/** `generated_at` is the only field that legitimately differs between runs. */
function withoutTimestamp(value: unknown): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete copy.generated_at;
  return copy;
}

describe('UnixBench report format', () => {
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'ab-report-diff-'));
    const rounds: Array<[string, number, boolean]> = [
      ['host1/os1/ub/round-001', 1000, false],
      ['host1/os1/ub/round-002', 1100, false],
      ['host2/os2/ub/round-001', 950, true],
    ];
    for (const [relative, total, partial] of rounds) {
      const directory = path.join(root, relative, 'results');
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, 'report.txt'), table(1, total, partial));
    }
  });

  /**
   * Merged-run jobs: with no saved configuration the report discovers
   * groups from `group_fingerprint` and reads `result_relative` from the details.
   */
  function jobs(): Array<Record<string, unknown>> {
    const rows: Array<Record<string, unknown>> = [];
    for (const [machine, system, count] of [
      ['host1', 'os1', 2],
      ['host2', 'os2', 1],
    ] as const) {
      for (let repetition = 1; repetition <= count; repetition += 1) {
        const relative = `${machine}/${system}/ub/round-${String(repetition).padStart(3, '0')}`;
        rows.push({
          machine,
          system,
          benchmark: 'ub',
          repetition,
          status: 'succeeded',
          details: { group_fingerprint: `${machine}-${system}`, result_relative: relative },
        });
      }
    }
    return rows;
  }

  it.each([
    ['mean', 'index'],
    ['median', 'index'],
    ['mean', 'result'],
  ] as const)('preserves the complete %s/%s report', (aggregation, metric) => {
    const actual = buildReport('run-diff', null, jobs() as never, root, null, {
      aggregation,
      metric,
    });
    const key = `${aggregation}-${metric}` as 'mean-index' | 'median-index' | 'mean-result';
    expect(withoutTimestamp(actual)).toEqual({ ...reference[key], data_directory: root });
  });

  it('matches cell formatting and statistics helpers', () => {
    const cells = [
      {
        mean: 1,
        score: 100,
        valid_runs: 1,
        planned_runs: 1,
        partial: false,
        change_percent: 0,
        display: '',
      },
      {
        mean: 1,
        score: 100,
        valid_runs: 1,
        planned_runs: 1,
        partial: true,
        change_percent: 1.234,
        display: '',
      },
      {
        mean: 1,
        score: 100,
        valid_runs: 1,
        planned_runs: 1,
        partial: false,
        change_percent: -1.239,
        display: '',
      },
      {
        mean: null,
        score: null,
        valid_runs: 0,
        planned_runs: 1,
        partial: false,
        change_percent: null,
        display: '',
      },
    ];
    const parsed = reference.helpers;
    expect(cells.map((cell) => formatCell(cell))).toEqual(parsed.cells);
    expect(meanScore([1, 2, 3])).toBe(parsed.mean);
    expect(medianScore([1, 2, 3, 4])).toBe(parsed.median);
    expect([profileName(1), profileName(4)]).toEqual(parsed.copies);
  });

  it('parses every parallel copy count', () => {
    const text = table(1, 1000) + '\n' + table(4, 2000);
    const expected = reference.tables;
    const actual: Record<string, unknown> = {};
    for (const [copies, profile] of parseUnixbench(text)) actual[String(copies)] = profile;
    expect(actual).toEqual(expected);
  });
});
