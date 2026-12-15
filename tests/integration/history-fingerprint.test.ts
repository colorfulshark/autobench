/**
 * Differential test: the Node.js group fingerprints must be byte-identical to
 * the Python controller's.
 *
 * Historic runs store `details.group_fingerprint`; if the TypeScript port
 * computed a different digest for the same configuration, previously collected
 * and newly collected rounds would silently stop grouping together. This test
 * therefore asks the reference implementation (in
 * `/home/rwang/upstream/autobench`) for its fingerprints for the same
 * configuration documents and compares them one by one.
 */

import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/core/config/index.js';
import { groupFingerprints, groupKeyId } from '../../src/core/history/index.js';
import {
  PyFloat,
  encodePyJson,
  pyJsonIndent2,
  pyReprFloat,
} from '../../src/core/history/pyjson.js';

const PYTHON_SOURCE = path.resolve(process.cwd(), '..', 'autobench', 'src');
const VENV_PYTHON = path.resolve(process.cwd(), '..', 'autobench', '.venv', 'bin', 'python');
const PYTHON = existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3';

interface Document {
  version: 1;
  machines: Array<Record<string, unknown>>;
  benchmarks: Array<Record<string, unknown>>;
  policy: Record<string, unknown>;
}

interface PythonResult {
  python: string;
  fingerprints: Array<[string[], string]>;
}

function pythonAvailable(): boolean {
  if (!existsSync(path.join(PYTHON_SOURCE, 'autobench', 'history.py'))) return false;
  const probe = spawnSync(PYTHON, ['-c', 'import sys; print(sys.version_info[0])'], {
    encoding: 'utf8',
  });
  if (probe.status !== 0) return false;
  const modules = spawnSync(
    PYTHON,
    [
      '-c',
      `import sys; sys.path.insert(0, ${JSON.stringify(PYTHON_SOURCE)}); import autobench.history`,
    ],
    { encoding: 'utf8' },
  );
  return modules.status === 0;
}

const AVAILABLE = pythonAvailable();

/** Run a Python snippet with a JSON payload on stdin and parse its JSON output. */
function runPython<T>(script: string, payload: unknown): T {
  const result = spawnSync(PYTHON, ['-c', script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: PYTHON_SOURCE, PYTHONWARNINGS: 'ignore' },
    cwd: process.cwd(),
  });
  if (result.status !== 0) {
    throw new Error(`python exited ${String(result.status)}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout) as T;
}

/** Ask the reference implementation for fingerprints of each configuration. */
function pythonFingerprints(
  items: Array<{ document: Document; sourceKey: string }>,
): PythonResult[] {
  const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(PYTHON_SOURCE)})
from autobench.config import Config
from autobench import history

payload = json.load(sys.stdin)
results = []
for item in payload:
    config = Config.model_validate(item["document"])
    fingerprints = history.group_fingerprints(config, item["sourceKey"])
    results.append({
        "python": sys.executable,
        "fingerprints": [[list(group), digest] for group, digest in fingerprints.items()],
    })
json.dump(results, sys.stdout)
`;
  return runPython<PythonResult[]>(script, items);
}

function system(
  id: string,
  bootEntry: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, boot_entry: bootEntry, ...extra };
}

function machine(
  id: string,
  systemList: Array<Record<string, unknown>>,
  ssh: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    ssh: { host: 'localhost', username: 'bench', known_hosts: '/tmp/known_hosts', ...ssh },
    systems: systemList,
  };
}

function benchmark(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, source_archive: '/tmp/source.tar.gz', ...extra };
}

function document(
  machines: Array<Record<string, unknown>>,
  benchmarks: Array<Record<string, unknown>>,
  policy: Record<string, unknown> = {},
): Document {
  return {
    version: 1,
    machines,
    benchmarks,
    policy: {
      state_dir: '/tmp/state',
      output_dir: '/tmp/output',
      poll_interval: 0.001,
      reconnect_timeout: 0.1,
      boot_timeout: 0.05,
      ...policy,
    },
  };
}

/** The fingerprint cases that exercise every branch of the identity array. */
const CASES: Array<{ name: string; document: Document; sourceKey: string }> = [
  {
    name: 'pytest baseline (int settle_seconds)',
    document: document(
      [machine('host1', [system('os1', '0001', { env: { SHARED: 'system' } })])],
      [benchmark('ub', { env: { SHARED: 'benchmark', BENCHMARK_ONLY: 'yes' } })],
      { settle_seconds: 0 },
    ),
    sourceKey: 'source',
  },
  {
    name: 'defaults with two systems and a source digest',
    document: document(
      [
        machine('host1', [
          system('os1', '0001', {
            env: { SHARED: 'system', SYSTEM_ONLY: 'yes' },
            init_command: 'echo "$SHARED"',
          }),
          system('os2', '0002', { env: { SHARED: 'other-system' } }),
        ]),
      ],
      [
        benchmark('ub', {
          source_sha256: 'A'.repeat(64),
          source_subdir: 'UnixBench',
          env: { SHARED: 'benchmark' },
        }),
      ],
    ),
    sourceKey: 'fallback-key',
  },
  {
    name: 'float settle_seconds variants',
    document: document([machine('host1', [system('os1', '0001')])], [benchmark('ub')], {
      settle_seconds: 0.5,
    }),
    sourceKey: 'source',
  },
  {
    name: 'tiny settle_seconds (scientific notation)',
    document: document([machine('host1', [system('os1', '0001')])], [benchmark('ub')], {
      settle_seconds: 1e-5,
    }),
    sourceKey: 'source',
  },
  {
    name: 'huge settle_seconds (scientific notation)',
    document: document([machine('host1', [system('os1', '0001')])], [benchmark('ub')], {
      settle_seconds: 1e16,
    }),
    sourceKey: 'source',
  },
  {
    name: 'proxy, host key alias and GRUB entry',
    document: document(
      [
        machine(
          'host1',
          [
            system('os1', '0001', {
              grub_entry: 'Ubuntu>Advanced',
              env: { UNICODE: '值-🙂', LATIN: 'naïve' },
            }),
          ],
          {
            port: 2222,
            host_key_alias: 'alias',
            proxy: { host: 'proxy.local', port: 1080, username: 'u', password: 'p' },
          },
        ),
      ],
      [
        benchmark('ub', {
          make_args: ['-j4'],
          args: ['-c', '1'],
          tests: ['dhry2reg'],
          warmup: false,
        }),
      ],
      { settle_seconds: 60 },
    ),
    sourceKey: 'source',
  },
  {
    name: 'multiple machines and benchmarks',
    document: document(
      [
        machine('host1', [system('os1', '0001')], { host: 'one' }),
        machine('host2', [system('os2', '0002')], { host: 'two', verify_host_key: false }),
      ],
      [benchmark('ub'), benchmark('ub2', { args: ['-i'] })],
      { settle_seconds: 0 },
    ),
    sourceKey: 'source',
  },
  {
    name: 'init_command with surrounding whitespace only',
    document: document(
      [
        machine('host1', [
          system('os1', '0001', {
            init_command: ' \n\t ',
            env: { SHARED: 'system' },
          }),
        ]),
      ],
      [benchmark('ub')],
    ),
    sourceKey: 'source',
  },
];

describe.skipIf(!AVAILABLE)('group fingerprints vs Python', () => {
  it('produces byte-identical digests for every configuration', () => {
    const results = pythonFingerprints(
      CASES.map((item) => ({ document: item.document, sourceKey: item.sourceKey })),
    );
    expect(results).toHaveLength(CASES.length);
    for (const [index, item] of CASES.entries()) {
      const reference = results[index];
      if (reference === undefined) throw new Error(`missing python result for ${item.name}`);
      const config = validateConfig(item.document);
      const actual = groupFingerprints(config, item.sourceKey);
      const expected = new Map<string, string>();
      for (const [group, digest] of reference.fingerprints) {
        expected.set(groupKeyId([group[0] ?? '', group[1] ?? '', group[2] ?? '']), digest);
      }
      expect([...actual.entries()].sort(), item.name).toEqual([...expected.entries()].sort());
      expect(actual.size, item.name).toBeGreaterThan(0);
    }
  });

  it('formats floats exactly like Python repr()', () => {
    const values = [
      0,
      0.5,
      1 / 3,
      60,
      0.0001,
      1e-5,
      2e-7,
      123456789,
      1e15,
      1e16,
      1.5e16,
      // Exponent boundaries around Python's repr() switch-over points.
      1e17 + 2,
      1e21,
      21000000.25,
      12345678901234568,
    ];
    const reference = runPython<string[]>(
      'import json, sys\nvalues = json.load(sys.stdin)\njson.dump([repr(float(v)) for v in values], sys.stdout)',
      values,
    );
    expect(reference).toHaveLength(values.length);
    for (const [index, value] of values.entries()) {
      expect(pyReprFloat(value), `float ${String(value)}`).toBe(reference[index]);
    }
  });

  it('encodes sort_keys JSON exactly like Python json.dumps', () => {
    const script = `
import json, sys
payload = json.load(sys.stdin)
out = []
for item in payload:
    value = eval(item["expression"])
    out.append(json.dumps(value, sort_keys=True, ensure_ascii=False))
json.dump(out, sys.stdout)
`;
    const cases: Array<{ expression: string; value: unknown }> = [
      { expression: '{"b": 1, "a": 2}', value: { b: 1, a: 2 } },
      {
        expression: '[60.0, 0.5, 1e-05, 1e+16]',
        value: [new PyFloat(60), new PyFloat(0.5), new PyFloat(1e-5), new PyFloat(1e16)],
      },
      { expression: '{"键": "值", "emoji": "🙂"}', value: { 键: '值', emoji: '🙂' } },
      {
        expression: '[None, True, False, [], {}, ""]',
        value: [null, true, false, [], {}, ''],
      },
      {
        expression: '{"nested": [{"x": [1, 2.5]}, None]}',
        value: { nested: [{ x: [1, 2.5] }, null] },
      },
    ];
    const reference = runPython<string[]>(
      script,
      cases.map((item) => ({ expression: item.expression })),
    );
    for (const [index, item] of cases.entries()) {
      const encoded = encodePyJson(item.value as never);
      expect(encoded, item.expression).toBe(reference[index]);
    }
  });

  it('writes indented snapshot JSON exactly like Python json.dump', () => {
    const script = `
import json, sys
payload = json.load(sys.stdin)
out = []
for item in payload:
    value = eval(item["expression"])
    out.append(json.dumps(value, ensure_ascii=False, indent=2))
json.dump(out, sys.stdout)
`;
    const cases: Array<{ expression: string; value: unknown }> = [
      {
        expression: '[{"time": 1797349021.163, "message": "ok"}]',
        value: [{ time: 1797349021.163, message: 'ok' }],
      },
      {
        expression: '{"run_id": "2026-01-01_00-00-00", "created": 1.0, "folder": "x"}',
        value: { run_id: '2026-01-01_00-00-00', created: 1, folder: 'x' },
      },
      { expression: '[]', value: [] },
      { expression: '{}', value: {} },
      { expression: '[[], {}, 0.0]', value: [[], {}, 0] },
    ];
    const reference = runPython<string[]>(
      script,
      cases.map((item) => ({ expression: item.expression })),
    );
    for (const [index, item] of cases.entries()) {
      expect(pyJsonIndent2(item.value), item.expression).toBe(reference[index]);
    }
  });
});
