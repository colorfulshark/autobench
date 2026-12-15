/**
 * Differential tests against the original Python implementation.
 *
 * A temporary directory is populated with UnixBench reports, then both the
 * Python `autobench.reports.build_report` and the TypeScript port are run on the
 * identical inputs. Everything except `generated_at` must match exactly, which
 * is what the Web client and the Excel exporter rely on.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildReport,
  formatCell,
  meanScore,
  medianScore,
  parseUnixbench,
} from '../../src/reports/index.js';
import type { Config } from '../../src/core/config/index.js';

const PYTHON = '/home/rwang/upstream/autobench/.venv/bin/python';
const PYTHON_SOURCE = '/home/rwang/upstream/autobench/src';
const available = existsSync(PYTHON) && existsSync(PYTHON_SOURCE);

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

const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(PYTHON_SOURCE)})
from pathlib import Path
from autobench import reports

payload = json.load(sys.stdin)
root = payload["root"]
jobs = payload["jobs"]
config_path = payload["config"]
config = None
if config_path:
    from autobench.config import load_config
    config = load_config(Path(config_path))
result = reports.build_report(
    payload["run_id"], config, jobs, Path(root), payload.get("baseline"),
    aggregation=payload["aggregation"], metric=payload["metric"],
)
result.pop("generated_at", None)
json.dump(result, sys.stdout, ensure_ascii=False, sort_keys=True)
`;

/** `generated_at` is the only field that legitimately differs between runs. */
function withoutTimestamp(value: unknown): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete copy.generated_at;
  return copy;
}

function pythonReport(payload: Record<string, unknown>): Record<string, unknown> {
  const output = execFileSync(PYTHON, ['-c', script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  return JSON.parse(output) as Record<string, unknown>;
}

describe.skipIf(!available)('reports parity with Python', () => {
  let root = '';
  const config = {
    machines: [
      { id: 'host1', systems: [{ id: 'os1' }] },
      { id: 'host2', systems: [{ id: 'os2' }] },
    ],
    benchmarks: [{ id: 'ub' }],
  } as unknown as Config;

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
   * Merged-run jobs: with no saved configuration both implementations discover
   * groups from `group_fingerprint` and read `result_relative` from the details.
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

  it('produces an identical report document', () => {
    const expected = pythonReport({
      root,
      jobs: jobs(),
      config: null,
      run_id: 'run-diff',
      baseline: null,
      aggregation: 'mean',
      metric: 'index',
    });
    const actual = buildReport('run-diff', null, jobs() as never, root, null, {
      aggregation: 'mean',
      metric: 'index',
    });
    expect(withoutTimestamp(actual)).toEqual(expected);
  });

  it('matches the median aggregation', () => {
    const expected = pythonReport({
      root,
      jobs: jobs(),
      config: null,
      run_id: 'run-diff',
      baseline: null,
      aggregation: 'median',
      metric: 'index',
    });
    const actual = buildReport('run-diff', null, jobs() as never, root, null, {
      aggregation: 'median',
      metric: 'index',
    });
    expect(withoutTimestamp(actual)).toEqual(expected);
  });

  it('matches the RESULT metric', () => {
    const expected = pythonReport({
      root,
      jobs: jobs(),
      config: null,
      run_id: 'run-diff',
      baseline: null,
      aggregation: 'mean',
      metric: 'result',
    });
    const actual = buildReport('run-diff', null, jobs() as never, root, null, {
      aggregation: 'mean',
      metric: 'result',
    });
    expect(withoutTimestamp(actual)).toEqual(expected);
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
    const output = execFileSync(
      PYTHON,
      [
        '-c',
        `import json,sys
sys.path.insert(0, ${JSON.stringify(PYTHON_SOURCE)})
from autobench import reports
cells = json.load(sys.stdin)
print(json.dumps({
  "cells": [reports.format_cell(c) for c in cells],
  "mean": reports._mean_score([1.0, 2.0, 3.0]),
  "median": reports._median_score([1.0, 2.0, 3.0, 4.0]),
  "copies": [reports.profile_name(1), reports.profile_name(4)],
}))`,
      ],
      { input: JSON.stringify(cells), encoding: 'utf8' },
    );
    const parsed = JSON.parse(output) as {
      cells: string[];
      mean: number;
      median: number;
      copies: string[];
    };
    expect(cells.map((cell) => formatCell(cell))).toEqual(parsed.cells);
    expect(meanScore([1, 2, 3])).toBe(parsed.mean);
    expect(medianScore([1, 2, 3, 4])).toBe(parsed.median);
    expect(['1 parallel copy', '4 parallel copies']).toEqual(parsed.copies);
  });

  it('parses every table exactly like Python', () => {
    const text = table(1, 1000) + '\n' + table(4, 2000);
    writeFileSync(path.join(root, 'multi.txt'), text);
    const output = execFileSync(
      PYTHON,
      [
        '-c',
        `import json,sys
sys.path.insert(0, ${JSON.stringify(PYTHON_SOURCE)})
from pathlib import Path
from autobench import reports
text = Path(sys.argv[1]).read_text()
json.dump({str(k): v for k, v in reports.parse_unixbench(text).items()}, sys.stdout, sort_keys=True)`,
        path.join(root, 'multi.txt'),
      ],
      { encoding: 'utf8' },
    );
    const expected = JSON.parse(output) as Record<string, unknown>;
    const actual: Record<string, unknown> = {};
    for (const [copies, profile] of parseUnixbench(text)) actual[String(copies)] = profile;
    expect(actual).toEqual(expected);
  });
});

describe.skipIf(available)('reports parity (skipped)', () => {
  it('requires the reference checkout', () => {
    expect(available).toBe(false);
  });
});
