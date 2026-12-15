/**
 * Data model for UnixBench reports.
 *
 * The shapes mirror the dictionaries returned by `autobench/reports.py` because
 * `public/reports.js` and the Excel exporter consume them directly.
 */

/** Aggregation method applied to the valid runs of one group. */
export type ScoreAggregation = 'mean' | 'median';

/** Which UnixBench column is reported: the INDEX column or the raw RESULT one. */
export type ReportMetric = 'index' | 'result';

/** Parsed System Benchmarks results of one `N parallel copies` profile. */
export interface Profile {
  /** Test name to selected column value; `null` means "present but not indexable". */
  tests: Record<string, number | null>;
  /** System Benchmarks Index Score, `null` for partial or RESULT-only tables. */
  total: number | null;
  /** Whether the table was a Partial Index / Partial Only one. */
  partial: boolean;
}

/** Parsed profiles of one round, keyed by parallel copy count. */
export type ParsedRound = Map<number, Profile>;

/** Job details read by the report builder. */
export interface ReportJobDetails extends Record<string, unknown> {
  group_fingerprint?: string;
  result_relative?: string;
}

/** The subset of a stored job used by reports. */
export interface ReportJob {
  machine: string;
  system: string;
  benchmark: string;
  repetition: number;
  status: string;
  details: ReportJobDetails;
}

/** One machine / system / benchmark comparison group. */
export interface ReportGroup {
  id: string;
  label: string;
  planned_runs: number;
  discovered_runs: number;
  parsed_runs: number;
}

/** One cell of the comparison tables. */
export interface ScoreCell {
  mean: number | null;
  score: number | null;
  valid_runs: number;
  planned_runs: number;
  partial: boolean;
  change_percent: number | null;
  display: string;
}

/** Per-test row of one profile. */
export interface ProfileTest {
  name: string;
  values: Record<string, ScoreCell>;
}

/** One parallel-copy profile of the report. */
export interface ProfileReport {
  copies: number;
  label: string;
  overall: Record<string, ScoreCell>;
  tests: ProfileTest[];
}

/** The complete report document shared with the Web client and Excel export. */
export interface Report {
  run_id: string;
  data_directory: string;
  generated_at: number;
  baseline: string;
  aggregation: ScoreAggregation;
  metric: ReportMetric;
  groups: ReportGroup[];
  profiles: ProfileReport[];
  warnings: string[];
}
