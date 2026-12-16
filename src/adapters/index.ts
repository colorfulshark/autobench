/**
 * Benchmark adapters. Each adapter maps one benchmark configuration onto the
 * remote worker's execution contract (build argv, run argv, requirements).
 */

import { unixbench } from './unixbench.js';
import type { BenchmarkConfig } from '../core/config/types.js';

export interface BenchmarkAdapter {
  /** External tools the remote helper needs for this benchmark. */
  requirements(benchmark: BenchmarkConfig): string[];
  /** How the remote worker builds and runs the benchmark. */
  execution(benchmark: BenchmarkConfig): Record<string, unknown>;
  /** Non-secret metadata recorded in the job manifest. */
  metadata(benchmark: BenchmarkConfig): Record<string, unknown>;
}

export type BenchmarkType = BenchmarkConfig['type'];

const registry = new Map<BenchmarkType, BenchmarkAdapter>([['unixbench', unixbench]]);

export function registerAdapter(type: BenchmarkType, adapter: BenchmarkAdapter): void {
  registry.set(type, adapter);
}

export function getAdapter(type: BenchmarkType): BenchmarkAdapter {
  const adapter = registry.get(type);
  if (!adapter) throw new Error(`unsupported benchmark type: ${type}`);
  return adapter;
}

export function knownBenchmarkTypes(): BenchmarkType[] {
  return [...registry.keys()];
}
