// Stored group fingerprints must continue to match historical runs.
import reference from '../fixtures/history.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/core/config/index.js';
import { groupFingerprints, groupKeyId } from '../../src/core/history/index.js';
import {
  PyFloat,
  type PyValue,
  encodePyJson,
  pyJsonIndent2,
  pyReprFloat,
} from '../../src/core/history/pyjson.js';

interface Document {
  version: 1;
  machines: Array<Record<string, unknown>>;
  benchmarks: Array<Record<string, unknown>>;
  policy: Record<string, unknown>;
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
    name: 'integer settle_seconds',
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

describe('history compatibility', () => {
  it('produces byte-identical digests for every configuration', () => {
    const results = reference.fingerprints;
    expect(results).toHaveLength(CASES.length);
    for (const [index, item] of CASES.entries()) {
      const groups = results[index];
      if (groups === undefined) throw new Error(`missing expected digests for ${item.name}`);
      const config = validateConfig(item.document);
      const actual = groupFingerprints(config, item.sourceKey);
      const expected = new Map<string, string>();
      for (const { group, digest } of groups) {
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
    expect(reference.floats).toHaveLength(values.length);
    for (const [index, value] of values.entries()) {
      expect(pyReprFloat(value), `float ${String(value)}`).toBe(reference.floats[index]);
    }
  });

  it('preserves sorted JSON for group fingerprints', () => {
    const cases: PyValue[] = [
      { b: 1, a: 2 },
      [new PyFloat(60), new PyFloat(0.5), new PyFloat(1e-5), new PyFloat(1e16)],
      { 键: '值', emoji: '🙂' },
      [null, true, false, [], {}, ''],
      { nested: [{ x: [1, 2.5] }, null] },
    ];
    expect(cases.map((value) => encodePyJson(value))).toEqual(reference.compact);
  });

  it('preserves indented snapshot JSON including integral floats', () => {
    const cases = [
      [{ time: 1797349021.163, message: 'ok' }],
      { run_id: '2026-01-01_00-00-00', created: 1, folder: 'x' },
      [],
      {},
      [[], {}, 0],
    ];
    expect(cases.map((value) => pyJsonIndent2(value))).toEqual(reference.indented);
  });
});
