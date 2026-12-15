import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  inspectArchive,
  loadConfig,
  loadConfigText,
  validateBenchmark,
  validateConfig,
  validatePolicy,
  validateProxy,
  validateSSHConfig,
  validateSSHOverride,
  validateSystem,
} from '../../src/core/config/index.js';
import { ConfigurationFieldError } from '../../src/shared/errors.js';
import { parseYaml } from '../../src/core/config/yaml.js';
import { makeTarArchive, fixtureConfigDocument } from '../helpers/config-fixtures.js';

describe('system init command', () => {
  it('defaults to an empty string and normalises CRLF', () => {
    expect(validateSystem({ id: 'os', boot_entry: '0001' }).init_command).toBe('');
    const command = "if true; then\r\n  echo '内容'\r\nfi\r\n";
    const system = validateSystem({ id: 'os', boot_entry: '0001', init_command: command });
    expect(system.init_command).toBe(command.replace(/\r\n/g, '\n'));
  });

  it.each([[false], [['echo']], ['a\x00b'], ['a'.repeat(65537)]])(
    'rejects invalid init_command %j',
    (invalid) => {
      expect(() =>
        validateSystem({ id: 'os', boot_entry: '0001', init_command: invalid }),
      ).toThrow();
    },
  );
});

describe('plan name', () => {
  it.each([
    [null, null],
    ['', null],
    [' \t ', null],
    ['  内核测试 A/B  ', '内核测试 A/B'],
    [undefined, null],
  ])('normalises %j to %j', (value, expected) => {
    const policy = validatePolicy(value === undefined ? {} : { plan_name: value });
    expect(policy.plan_name).toBe(expected);
  });

  it.each([[42], [true], [['name']], ['first\nsecond']])('rejects %j', (value) => {
    try {
      validatePolicy({ plan_name: value });
      throw new Error('expected validation failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationFieldError);
      expect((error as ConfigurationFieldError).path).toEqual(['plan_name']);
    }
  });
});

describe('warmup', () => {
  it('defaults to true and accepts explicit booleans', () => {
    expect(validateBenchmark({ id: 'default', source_archive: '/tmp/a.tar' }).warmup).toBe(true);
    expect(validateBenchmark({ id: 'x', source_archive: '/tmp/a.tar', warmup: false }).warmup).toBe(
      false,
    );
  });

  it.each([[null], [0], [1], ['true'], ['false'], [[]], [{}]])(
    'rejects non-boolean warmup %j',
    (value) => {
      expect(() =>
        validateBenchmark({ id: 'x', source_archive: '/tmp/a.tar', warmup: value }),
      ).toThrow();
    },
  );
});

describe('environment entries', () => {
  it.each([
    [{ 'BAD-NAME': 'x' }],
    [{ '9BAD': 'x' }],
    [{ OK: 3 }],
    [{ OK: null }],
    [{ OK: true }],
    [{ OK: 'a\x00b' }],
    [{ UB_RESULTDIR: '/tmp/out' }],
    [{ UB_BINDIR: '/tmp/bin' }],
    [{ MAKE: 'make' }],
  ])('rejects %j for benchmarks and systems', (env) => {
    expect(() => validateBenchmark({ id: 'x', source_archive: '/tmp/a.tar', env })).toThrow();
    expect(() => validateSystem({ id: 'os', boot_entry: '0001', env })).toThrow();
  });
});

describe('source archive inspection', () => {
  it('autodetects the source subdirectory and freezes the digest', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ab-archive-'));
    const archive = await makeTarArchive(path.join(dir, 'source.tar.gz'), [
      { name: 'UnixBench/Run', content: '#!/bin/sh\n', mode: 0o755 },
      { name: 'UnixBench/Makefile', content: 'all:\n', mode: 0o644 },
    ]);
    const benchmark = validateBenchmark({ id: 'ub', source_archive: archive });
    await inspectArchive(benchmark);
    expect(benchmark.source_subdir).toBe('UnixBench');
    expect(benchmark.source_sha256).toHaveLength(64);
    benchmark.source_sha256 = '0'.repeat(64);
    await expect(inspectArchive(benchmark)).rejects.toThrow(/checksum/);
  });

  it.each(['traversal', 'symlink', 'hardlink', 'duplicate'] as const)(
    'rejects unsafe %s archives',
    async (kind) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'ab-archive-'));
      const archive = path.join(dir, 'bad.tar');
      const { writeFile: write } = await import('node:fs/promises');
      const tar = await import('../helpers/tar-fixtures.js');
      await write(archive, tar.buildUnsafeTar(kind));
      const benchmark = validateBenchmark({ id: 'ub', source_archive: archive });
      await expect(inspectArchive(benchmark)).rejects.toThrow();
    },
  );
});

describe('YAML loading', () => {
  it('resolves relative paths against the YAML directory', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ab-config-'));
    const archive = await makeTarArchive(path.join(dir, 'source.tar.gz'), [
      { name: 'UnixBench/Run', content: '', mode: 0o755 },
      { name: 'UnixBench/Makefile', content: '', mode: 0o644 },
    ]);
    const document = fixtureConfigDocument({ sourceArchive: path.basename(archive) });
    const configPath = path.join(dir, 'config.yaml');
    await writeFile(configPath, JSON.stringify(document), 'utf8');
    const parsed = await loadConfig(configPath);
    expect(parsed.benchmarks[0]!.source_archive).toBe(archive);
    expect(parsed.policy.output_dir).toBe(path.join(dir, 'output'));
    expect(parsed.policy.state_dir).toBe(path.join(dir, 'state'));
  });

  it('keeps passwords literal and applies sparse system overrides', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ab-config-'));
    const known = path.join(dir, 'known_hosts');
    await writeFile(known, '', 'utf8');
    const archive = await makeTarArchive(path.join(dir, 'source.tar.gz'), [
      { name: 'UnixBench/Run', content: '', mode: 0o755 },
      { name: 'UnixBench/Makefile', content: '', mode: 0o644 },
    ]);
    const password = '$LOGIN ${SECRET} $(id) `id` # : 雪\n';
    const text = `
version: 1
machines:
  - id: host1
    ssh:
      host: localhost
      username: bench
      known_hosts: ${JSON.stringify(path.basename(known))}
      password: ${JSON.stringify(password)}
    systems:
      - id: os1
        boot_entry: "0001"
      - id: os2
        boot_entry: "0002"
        ssh:
          password: system-secret
benchmarks:
  - id: ub
    source_archive: ${JSON.stringify(path.basename(archive))}
`;
    const parsed = await loadConfigText(text, path.join(dir, 'config.yaml'));
    const machine = parsed.machines[0]!;
    expect(machine.ssh.password).toBe(password);
    expect(machine.systems[1]!.ssh.password).toBe('system-secret');
    machine.systems[1]!.ssh = { password: null };
    const merged = await import('../../src/core/config/types.js');
    expect(merged.connectionFor(machine, machine.systems[1]!).password).toBeNull();
  });
});

describe('SSH and proxy validation', () => {
  it.each([
    [{ host: '' }],
    [{ host: '   ' }],
    [{ host: 'a\x00b' }],
    [{ host: 'localhost', port: 0 }],
    [{ host: 'localhost', port: 65536 }],
    [{ host: 'localhost', username: 'user' }],
    [{ host: 'localhost', password: 'proxy-secret' }],
    [{ host: 'localhost', username: '', password: 'proxy-secret' }],
    [{ host: 'localhost', username: '雪', password: 'proxy-secret' }],
    [{ host: 'localhost', username: 'x'.repeat(256), password: 'proxy-secret' }],
    [{ host: 'localhost', username: 'user', password: '秘密' }],
    [{ host: 'localhost', username: 'user', password: '' }],
    [{ host: 'localhost', username: 'user', password: 'x'.repeat(256) }],
    [{ host: 'localhost', username: 'user', password: 123 }],
  ])('rejects invalid proxy %j', (proxy) => {
    expect(() => validateProxy(proxy)).toThrow();
  });

  it.each(['x', 'x'.repeat(255)])('accepts proxy password boundary %s', (password) => {
    expect(validateProxy({ host: 'localhost', username: 'bench', password }).password).toBe(
      password,
    );
  });

  it.each(['false', 'true', 0, 1, null])(
    'requires strict booleans for verify_host_key %j',
    (value) => {
      expect(() =>
        validateSSHConfig({ host: 'localhost', username: 'bench', verify_host_key: value }),
      ).toThrow();
      expect(() => validateSSHOverride({ verify_host_key: value })).toThrow();
    },
  );

  it('does not leak passwords in validation errors', () => {
    const values = { host: 'localhost', username: 'bench', password: 'private-login-secret' };
    expect(() => validateSSHConfig({ ...values, port: 0 })).toThrow();
    try {
      validateSSHConfig({ ...values, port: 0 });
    } catch (error) {
      expect(String(error)).not.toContain('private-login-secret');
    }
    try {
      validateSSHConfig({ ...values, unknown_option: 'private-login-secret' });
    } catch (error) {
      expect(String(error)).not.toContain('private-login-secret');
    }
  });

  it('keeps omitted overrides absent and explicit nulls meaningful', () => {
    expect(validateSSHOverride({})).toEqual({});
    expect(validateSSHOverride({ host_key_alias: null })).toEqual({ host_key_alias: null });
    expect(validateSSHOverride({ password: null })).toEqual({ password: null });
    expect(validateSSHOverride({ proxy: null })).toEqual({ proxy: null });
    expect(() => validateSSHOverride({ agent: null })).toThrow();
  });
});

describe('machine and config structure', () => {
  it('rejects duplicate system ids', () => {
    expect(() =>
      validateConfig({
        machines: [
          {
            id: 'm',
            ssh: { host: 'h', username: 'u' },
            systems: [
              { id: 'a', boot_entry: '0001' },
              { id: 'a', boot_entry: '0002' },
            ],
          },
        ],
        benchmarks: [{ id: 'b', source_archive: '/tmp/a.tar' }],
      }),
    ).toThrow();
  });

  it('rejects duplicate boot entries unless GRUB selectors differ', () => {
    const base = {
      id: 'm',
      ssh: { host: 'h', username: 'u' },
      systems: [
        {
          id: 'first',
          boot_entry: '0001',
          grub_entry: 'advanced>first-kernel',
        },
        {
          id: 'second',
          boot_entry: '0001',
          grub_entry: 'second-kernel',
        },
      ],
    };
    const config = {
      machines: [base],
      benchmarks: [{ id: 'b', source_archive: '/tmp/a.tar' }],
    };
    expect(validateConfig(config).machines[0]!.systems).toHaveLength(2);
    for (const invalid of [null, 'advanced>first-kernel', 'advanced>', 1, 'bad\nentry']) {
      const broken = structuredClone(config);
      (broken.machines[0]!.systems[1] as Record<string, unknown>).grub_entry = invalid;
      expect(() => validateConfig(broken)).toThrow();
    }
  });

  it('validates identifiers', () => {
    expect(() =>
      validateConfig({
        machines: [
          {
            id: 'a'.repeat(65),
            ssh: { host: 'h', username: 'u' },
            systems: [{ id: 'os', boot_entry: '0001' }],
          },
        ],
        benchmarks: [{ id: 'b', source_archive: '/tmp/a.tar' }],
      }),
    ).toThrow();
  });

  it('applies defaults for policy and benchmark timeouts', () => {
    const config = validateConfig({
      machines: [
        {
          id: 'm',
          ssh: { host: 'h', username: 'u' },
          systems: [{ id: 'os', boot_entry: '0001' }],
        },
      ],
      benchmarks: [{ id: 'b', source_archive: '/tmp/a.tar' }],
    });
    expect(config.policy.parallel_machines).toBe(4);
    expect(config.policy.poll_interval).toBe(10);
    expect(config.policy.settle_seconds).toBe(60);
    expect(config.benchmarks[0]!.build_timeout).toBe(1800);
    expect(config.benchmarks[0]!.timeout).toBe(21600);
    expect(config.machines[0]!.remote_dir).toBe('.local/state/autobench');
  });
});

describe('YAML scalar resolution', () => {
  it('resolves PyYAML 1.1 scalars', () => {
    const { document } = parseYaml(
      [
        'a: yes',
        'b: no',
        'c: on',
        'd: off',
        'e: 0001',
        'f: 1_000',
        'g: 0o17',
        'h: .inf',
        'i: null',
        'j: ~',
        'k: 2020-01-01',
        'l: "yes"',
        'm: 1e3',
        'n: 012',
        'o: 0x1f',
        'p: 1:30',
        'q: 1.5',
        'r: 0b101',
      ].join('\n'),
    );
    expect(document).toEqual({
      a: true,
      b: false,
      c: true,
      d: false,
      e: 1,
      f: 1000,
      g: '0o17',
      h: Infinity,
      i: null,
      j: null,
      k: '2020-01-01',
      l: 'yes',
      m: 1000,
      n: 10,
      o: 31,
      p: 90,
      q: 1.5,
      r: 5,
    });
  });

  it('parses the boot entry as a string when quoted', () => {
    const { document } = parseYaml('boot_entry: "0001"\nother: 0001\n');
    expect(document).toEqual({ boot_entry: '0001', other: 1 });
  });

  it('rejects duplicate mapping keys', () => {
    expect(() => parseYaml('a: 1\na: 2\n')).toThrow();
  });

  it('reports YAML syntax errors with a position', () => {
    try {
      parseYaml('a: [1, 2\n');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationFieldError);
      expect((error as ConfigurationFieldError).code).toBe('yaml_syntax');
    }
  });

  it('keeps multi-line block scalars intact', () => {
    const { document } = parseYaml('script: |\n  one\n  two\n');
    expect(document).toEqual({ script: 'one\ntwo\n' });
  });
});

describe('gzip source archives', () => {
  it('accepts gzip compressed tar files', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ab-archive-'));
    const plain = await makeTarArchive(path.join(dir, 'plain.tar'), [
      { name: 'UnixBench/Run', content: '', mode: 0o755 },
      { name: 'UnixBench/Makefile', content: '', mode: 0o644 },
    ]);
    const { readFile } = await import('node:fs/promises');
    const compressed = path.join(dir, 'source.tar.gz');
    await writeFile(compressed, gzipSync(await readFile(plain)));
    const benchmark = validateBenchmark({ id: 'ub', source_archive: compressed });
    await inspectArchive(benchmark);
    expect(benchmark.source_subdir).toBe('UnixBench');
  });
});
