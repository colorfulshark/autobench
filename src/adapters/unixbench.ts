/** UnixBench adapter, matching `src/autobench/adapters/unixbench.py`. */

import { shellSplit } from '../shared/shell.js';
import type { BenchmarkConfig } from '../core/config/types.js';
import { registerAdapter, type BenchmarkAdapter } from './index.js';

/** Compiler from an explicit `CC=` make assignment, never evaluated locally. */
function compilerArgs(benchmark: BenchmarkConfig): string[] {
  const cc = benchmark.make_args.find((argument) => argument.startsWith('CC='));
  const words = shellSplit(cc === undefined ? 'gcc' : cc.slice(3));
  if (words.length === 0) throw new Error('CC cannot be empty');
  return words;
}

const unixbench: BenchmarkAdapter = {
  requirements(benchmark) {
    // `make` receives CC overrides as argv entries; AutoBench never evaluates them.
    return ['make', 'perl', compilerArgs(benchmark)[0] ?? 'gcc'];
  },
  execution(benchmark) {
    return {
      build_argv: ['make', ...benchmark.make_args],
      run_argv: ['./Run', ...benchmark.args, ...benchmark.tests],
      source_subdir: benchmark.source_subdir,
      build_timeout: benchmark.build_timeout,
      timeout: benchmark.timeout,
      artifact_dir: 'results',
      result_env: 'UB_RESULTDIR',
      compiler_argv: compilerArgs(benchmark),
    };
  },
  metadata(benchmark) {
    return {
      adapter: 'unixbench',
      source_sha256: benchmark.source_sha256,
      make_args: benchmark.make_args,
      args: benchmark.args,
      tests: benchmark.tests,
      warnings: [
        'UnixBench may overwrite LANG internally; run-environment.json records ' +
          'the launch environment. Source code is not modified.',
      ],
    };
  },
};

registerAdapter('unixbench', unixbench);

export { unixbench };
