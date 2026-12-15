/**
 * Fixtures for the UnixBench report tests.
 *
 * The Excel exporter only consumes a `Report` document, so these helpers build
 * one directly: the shapes mirror `tests/test_reports.py`'s reports (mixed
 * profiles, a partial row, an N/A row, an extra test name that is missing from
 * one profile) without needing a storage database or a result tree on disk.
 */

import { profileName, TEST_ORDER } from '../../src/reports/index.js';
import type {
  ProfileReport,
  Report,
  ReportGroup,
  ReportMetric,
  ScoreAggregation,
  ScoreCell,
} from '../../src/reports/types.js';

/** Data directory written to `Summary!B3`. */
export const FIXTURE_DATA_DIRECTORY = '/srv/autobench/results/run-fixture';

/** A reported cell: comparisons are shown as `score (delta)`. */
function cell(display: string, overrides: Partial<ScoreCell> = {}): ScoreCell {
  return {
    mean: 100,
    score: 100,
    valid_runs: 2,
    planned_runs: 2,
    partial: false,
    change_percent: 0,
    display,
    ...overrides,
  };
}

const MISSING = cell('N/A', { mean: null, score: null, valid_runs: 0 });
const PARTIAL = cell('90.00 (-10.00%) [Partial]', {
  mean: 90,
  score: 90,
  valid_runs: 1,
  change_percent: -10,
  partial: true,
});

export interface ReportFixtureOptions {
  /** Number of comparison groups (defaults to 13, the template's block size). */
  groups?: number;
  metric?: ReportMetric;
  aggregation?: ScoreAggregation;
  /** Parallel-copy counts, one profile per entry (defaults to `[1, 8]`). */
  copies?: readonly number[];
  warnings?: readonly string[];
}

/** Build one comparison group with distinguishable labels and counts. */
function group(index: number): ReportGroup {
  return {
    id: `group-${index}`,
    label: `Group ${index}`,
    planned_runs: 2,
    discovered_runs: 2,
    parsed_runs: index === 0 ? 2 : 1,
  };
}

/**
 * Build a report whose values exercise every exporter branch: a normal score,
 * a missing score, a partial index score, an extra test name that only one
 * profile reports, and a test name that looks like a formula.
 */
export function reportFixture(options: ReportFixtureOptions = {}): Report {
  const count = options.groups ?? 13;
  const metric = options.metric ?? 'index';
  const copies = options.copies ?? [1, 8];
  const groups = Array.from({ length: count }, (_, index) => group(index));
  const firstGroup = groups[0]?.id ?? 'group-0';

  const profiles: ProfileReport[] = copies.map((parallelCopies, profileIndex) => {
    // The second profile reports an extra name the first one does not, which is
    // how the exporter reaches its "test name missing from profile" branch.
    const extra = profileIndex === 0 ? '=SUM(1,2)' : 'Custom Script';
    const names = [...TEST_ORDER, extra];
    const overall: Record<string, ScoreCell> = {};
    if (metric === 'index') {
      for (const [index, reportGroup] of groups.entries()) {
        overall[reportGroup.id] =
          index === 1
            ? cell('90.00 (-10.00%)', { mean: 90, score: 90, change_percent: -10 })
            : cell('100.00 (0.00%)');
      }
    }
    const tests = names.map((name, nameIndex) => {
      const values: Record<string, ScoreCell> = {};
      for (const reportGroup of groups) {
        if (nameIndex === 4 && reportGroup.id === firstGroup) values[reportGroup.id] = MISSING;
        else if (nameIndex === 6) values[reportGroup.id] = PARTIAL;
        else values[reportGroup.id] = cell('100.00 (0.00%)');
      }
      return { name, values };
    });
    return { copies: parallelCopies, label: profileName(parallelCopies), overall, tests };
  });

  return {
    run_id: 'run-fixture',
    data_directory: FIXTURE_DATA_DIRECTORY,
    generated_at: 1_700_000_000,
    baseline: firstGroup,
    aggregation: options.aggregation ?? 'mean',
    metric,
    groups,
    profiles,
    warnings: [...(options.warnings ?? [])],
  };
}
