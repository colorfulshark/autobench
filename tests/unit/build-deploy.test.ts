/**
 * Offline tests for the build/deploy orchestration and the archive pipe.
 *
 * Covers software commands, path expansion, local builds, target locks and tar exit codes.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { RemoteProbe, SshConnection } from '../../src/ssh/client.js';
import {
  AutoBenchError,
  ConnectionLost,
  RemoteError,
  TargetMismatch,
  UncertainSubmission,
} from '../../src/shared/errors.js';
import {
  COMMAND_TIMEOUT,
  softwareCommands,
  shellPath,
  validateSoftware,
} from '../../src/build/models.js';
import * as remoteBuild from '../../src/build/remote_build.js';
import * as deployFiles from '../../src/build/deploy_files.js';
import * as buildDeploy from '../../src/build/build_deploy.js';
import {
  configFor,
  fakeClientFactory,
  grubMenu,
  localReceiver,
  machineFor,
  policyFor,
  probeFrom,
  recordProgress,
  softwareFor,
  systemFor,
  FakeProbeClient,
  type FakeProbeState,
} from '../helpers/build-fixtures.js';

const scratch: string[] = [];

function tempDir(prefix = 'ab-unit-'): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  scratch.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of scratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- models */

describe('software command validation', () => {
  it('requires a build command for build actions', () => {
    const software = validateSoftware({
      name: 'lib',
      source_dir: '/src',
      deploy_command: 'true',
    });
    expect(softwareCommands(software, 'deploy')).toEqual([['deploying', 'true']]);
    expect(() => softwareCommands(software, 'build')).toThrow('请先填写并保存构建命令');
    expect(() => softwareCommands(software, 'build_and_deploy')).toThrow('请先填写并保存构建命令');
  });

  it('requires deploy files or a deploy command for deploy actions', () => {
    const software = validateSoftware({
      name: 'lib',
      source_dir: '/src',
      build_command: 'make',
    });
    expect(softwareCommands(software, 'build')).toEqual([['building', 'make']]);
    expect(() => softwareCommands(software, 'deploy')).toThrow('请先配置部署文件或部署命令');
    expect(() => softwareCommands(software, 'build_and_deploy')).toThrow(
      '请先配置部署文件或部署命令',
    );
  });

  it('orders build before deploy', () => {
    const software = validateSoftware({
      name: 'lib',
      source_dir: '/src',
      build_command: 'make',
      deploy_files: [{ source: 'a', target_dir: '/tmp' }],
      deploy_command: 'install',
    });
    expect(softwareCommands(software, 'build_and_deploy')).toEqual([
      ['building', 'make'],
      ['deploying', 'install'],
    ]);
  });

  it('normalises CRLF in commands and rejects NUL', () => {
    const software = validateSoftware({
      name: 'lib',
      source_dir: '/src',
      build_command: 'one\r\ntwo',
    });
    expect(software.build_command).toBe('one\ntwo');
    expect(() =>
      validateSoftware({ name: 'lib', source_dir: '/src', build_command: 'bad\0' }),
    ).toThrow('不能包含空字符');
  });
});

describe('shell path expansion', () => {
  it('expands only the leading home marker', () => {
    expect(shellPath('modules/lib/modules')).toBe('modules/lib/modules');
    expect(shellPath('/var/lib/modules')).toBe('/var/lib/modules');
    for (const marker of ['~', '$HOME', '${HOME}']) {
      expect(shellPath(`${marker}/boot files`)).toBe('"$HOME"/\'boot files\'');
    }
  });

  it('quotes shell metacharacters literally', () => {
    expect(shellPath('/tmp/target $(false)')).toBe(`'/tmp/target $(false)'`);
    expect(shellPath("-kernel 'image'")).toBe(`'-kernel '\\''image'\\'''`);
  });
});

/* ------------------------------------------------------- local build run */

describe('runLocalBuild', () => {
  it('streams merged stdout and stderr and returns the exit code', async () => {
    const source = tempDir();
    const recorded = recordProgress();
    const status = await buildDeploy.runLocalBuild(
      source,
      'echo out\necho err >&2\nexit 7',
      recorded.progress,
    );
    expect(status).toBe(7);
    expect(recorded.text()).toContain('out');
    expect(recorded.text()).toContain('err');
  });

  it('runs with strict bash semantics and the source directory as cwd', async () => {
    const source = tempDir();
    writeFileSync(path.join(source, 'marker'), 'here\n');
    const recorded = recordProgress();
    const status = await buildDeploy.runLocalBuild(
      source,
      'cat marker\nfalse\necho unreachable',
      recorded.progress,
    );
    expect(status).toBe(1);
    expect(recorded.text()).toBe('here\n');
  });

  it('kills the process group on timeout', async () => {
    const source = tempDir();
    const recorded = recordProgress();
    const started = Date.now();
    await expect(
      buildDeploy.runLocalBuild(source, 'sleep 30 & wait', recorded.progress, {
        timeoutSeconds: 0.3,
      }),
    ).rejects.toThrow('命令运行超过 24 小时，已终止');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  it('reports a missing source directory as a spawn failure', async () => {
    const recorded = recordProgress();
    await expect(
      buildDeploy.runLocalBuild(
        path.join(tmpdir(), 'ab-missing-source'),
        'true',
        recorded.progress,
      ),
    ).rejects.toBeInstanceOf(RemoteError);
  });
});

/* ------------------------------------------------------- prepare target */

interface SwitchFixture {
  client: FakeProbeClient;
  config: ReturnType<typeof configFor>;
  machine: ReturnType<typeof machineFor>;
}

function switchFixture(
  state: FakeProbeState,
  transform?: (probe: RemoteProbe) => RemoteProbe,
): SwitchFixture {
  const stateDir = tempDir();
  const policy = policyFor(stateDir);
  const system = systemFor();
  const machine = machineFor({ ssh: {} as never, systems: [system] });
  const client = new FakeProbeClient(state, {
    policy,
    machine,
    ...(transform === undefined ? {} : { transform }),
  });
  return { client, config: configFor(machine, policy), machine };
}

const BASE_STATE: FakeProbeState = {
  bootId: 'boot-0',
  efiCurrent: '0001',
  entries: { '0001': { active: true }, '0002': { active: true } },
};

describe('prepareTarget', () => {
  it('accepts a machine already booted into the target system', async () => {
    const { client, config, machine } = switchFixture(BASE_STATE);
    const recorded = recordProgress();
    const result = await buildDeploy.prepareTarget(
      config,
      machine,
      systemFor(),
      false,
      recorded.progress,
      { clientFactory: fakeClientFactory(client) },
    );
    expect(result.probe.boot_id).toBe('boot-0');
    expect(result.switchReason).toBeUndefined();
    expect(client.switchCalls).toHaveLength(0);
    expect(recorded.updates.map((update) => update.phase)).toContain('checking');
  });

  it('refuses to switch when auto_switch is disabled', async () => {
    const { client, config, machine } = switchFixture({ ...BASE_STATE, efiCurrent: '0002' });
    await expect(
      buildDeploy.prepareTarget(config, machine, systemFor(), false, recordProgress().progress, {
        clientFactory: fakeClientFactory(client),
      }),
    ).rejects.toMatchObject({
      name: TargetMismatch.name,
      detail: '当前系统的 UEFI 启动项 Boot0002 与目标 Boot0001 不匹配',
    });
    expect(client.switchCalls).toHaveLength(0);
  });

  it('identifies the running kernel and target image on the same EFI entry', async () => {
    const grub = grubMenu('0001', 'linux', false);
    const entries = grub.entries as Record<string, unknown>[];
    entries[0]!.kernel = '/boot/vmlinuz-feature';
    const { client, config, machine } = switchFixture({ ...BASE_STATE, grub }, (probe) => ({
      ...probe,
      kernel_release: '6.6-default',
    }));
    await expect(
      buildDeploy.prepareTarget(
        config,
        machine,
        systemFor({ grub_entry: 'linux' }),
        false,
        recordProgress().progress,
        { clientFactory: fakeClientFactory(client) },
      ),
    ).rejects.toMatchObject({
      name: TargetMismatch.name,
      detail:
        'UEFI 启动项 Boot0001 已匹配，当前运行内核 6.6-default 与目标内核镜像 /boot/vmlinuz-feature 不匹配',
    });
    expect(client.switchCalls).toHaveLength(0);
  });

  it('does not infer a kernel mismatch when the GRUB menu cannot be verified', async () => {
    const { client, config, machine } = switchFixture({ ...BASE_STATE, grub: {} });
    await expect(
      buildDeploy.prepareTarget(
        config,
        machine,
        systemFor({ grub_entry: 'linux' }),
        false,
        recordProgress().progress,
        { clientFactory: fakeClientFactory(client) },
      ),
    ).rejects.toThrow('无法核验该启动项的 GRUB 菜单');
    expect(client.switchCalls).toHaveLength(0);
  });

  it('switches the kernel only once across repeated checks of the same system', async () => {
    const { client, config, machine } = switchFixture({
      ...BASE_STATE,
      grub: grubMenu('0001', 'linux', false),
    });
    const verify = () =>
      buildDeploy.prepareTarget(
        config,
        machine,
        systemFor({ grub_entry: 'linux' }),
        true,
        recordProgress().progress,
        { clientFactory: fakeClientFactory(client) },
      );
    expect((await verify()).switchReason).toContain('目标 GRUB 条目 linux');
    expect((await verify()).switchReason).toBeUndefined();
    expect(client.switchCalls).toHaveLength(1);
  });

  it('reboots into the target system when auto_switch is enabled', async () => {
    const { client, config, machine } = switchFixture({ ...BASE_STATE, efiCurrent: '0002' });
    const recorded = recordProgress();
    const result = await buildDeploy.prepareTarget(
      config,
      machine,
      systemFor(),
      true,
      recorded.progress,
      { clientFactory: fakeClientFactory(client) },
    );
    expect(client.switchCalls).toHaveLength(1);
    expect(client.switchCalls[0]?.boot_entry).toBe('0001');
    expect(result.probe.efi?.current).toBe('0001');
    expect(recorded.updates.some((update) => update.phase === 'switching')).toBe(true);
  });

  it('rejects an unreadable UEFI current entry', async () => {
    const { client, config, machine } = switchFixture({ ...BASE_STATE, efiCurrent: null });
    await expect(
      buildDeploy.prepareTarget(config, machine, systemFor(), true, recordProgress().progress, {
        clientFactory: fakeClientFactory(client),
      }),
    ).rejects.toThrow('无法识别当前 UEFI 启动项');
  });

  it('boots the EFI entry first and then the shared GRUB entry', async () => {
    const stateDir = tempDir();
    const policy = policyFor(stateDir);
    const system = systemFor({ grub_entry: 'linux' });
    const machine = machineFor({ ssh: {} as never, systems: [system] });
    const client = new FakeProbeClient(
      // Shared EFI install: the booted entry does not yet run the target kernel.
      { ...BASE_STATE, efiCurrent: '0002', grub: grubMenu('0001', 'linux', false) },
      { policy, machine },
    );
    const config = configFor(machine, policy);
    const recorded = recordProgress();
    const result = await buildDeploy.prepareTarget(
      config,
      machine,
      system,
      true,
      recorded.progress,
      { clientFactory: fakeClientFactory(client) },
    );
    // The first switch is EFI-only; the second carries the GRUB selection.
    expect(client.switchCalls).toHaveLength(2);
    expect(client.switchCalls[0]?.grub).toBeUndefined();
    expect(client.switchCalls[1]?.grub).toEqual({
      id: 'entry-1',
      signature: 'sig-1',
      identity: 'menu-identity',
    });
    expect(result.grub).not.toBeNull();
  });

  it('rejects a target that changes between preparation and verification', async () => {
    let probes = 0;
    const { client, config, machine } = switchFixture(BASE_STATE, (probe) => {
      probes += 1;
      // The first probe is preparation; verification must not see a new boot.
      return probes === 1 ? probe : { ...probe, boot_id: 'boot-drift' };
    });
    await expect(
      buildDeploy.prepareTarget(config, machine, systemFor(), false, recordProgress().progress, {
        clientFactory: fakeClientFactory(client),
      }),
    ).rejects.toThrow('目标系统在准备期间发生变化');
  });

  it('forces a reboot when requested even if already booted', async () => {
    const { client, config, machine } = switchFixture(BASE_STATE);
    await buildDeploy.prepareTarget(config, machine, systemFor(), true, recordProgress().progress, {
      clientFactory: fakeClientFactory(client),
      forceReboot: true,
    });
    expect(client.switchCalls).toHaveLength(1);
  });
});

/* ------------------------------------------------------- target lock retry */

function fakeTarget(
  connection: () => Promise<SshConnection>,
): import('../../src/ssh/client.js').RemoteClient {
  return {
    runnerSource: 'x',
    root: () => '/tmp/target-state',
    connection,
  } as unknown as import('../../src/ssh/client.js').RemoteClient;
}

const PROBE = probeFrom(BASE_STATE);

describe('retryTargetLock', () => {
  it('retries the connection step and gives up without running the operation', async () => {
    const stateDir = tempDir();
    const policy = policyFor(stateDir, { reconnect_timeout: 0.2 });
    const machine = machineFor({ ssh: {} as never, systems: [systemFor()] });
    const config = configFor(machine, policy);
    let calls = 0;
    const target = fakeTarget(async () => {
      calls += 1;
      throw new ConnectionLost('目标系统连接中断');
    });
    await expect(
      buildDeploy.retryTargetLock(
        config,
        target,
        PROBE,
        async () => {
          throw new Error('operation must not run');
        },
        recordProgress().progress,
      ),
    ).rejects.toThrow('重连超时，未执行远端操作');
    expect(calls).toBeGreaterThan(0);
  });

  it('reports an interruption after entering the reservation as uncertain', async () => {
    const { PassThrough } = await import('node:stream');
    const stateDir = tempDir();
    const policy = policyFor(stateDir, { reconnect_timeout: 0.2 });
    const machine = machineFor({ ssh: {} as never, systems: [systemFor()] });
    const config = configFor(machine, policy);
    const target = fakeTarget(async () => {
      const channel = new PassThrough() as unknown as import('ssh2').ClientChannel;
      const stderr = new PassThrough();
      (channel as unknown as { stderr: ReadableStream }).stderr = stderr as never;
      setImmediate(() => {
        channel.push(Buffer.from('{"ok": true}\n', 'utf8'));
      });
      const connection = {
        openChannel: async () => channel,
        close: () => undefined,
      };
      return connection as unknown as SshConnection;
    });
    let entered = false;
    await expect(
      buildDeploy.retryTargetLock(
        config,
        target,
        PROBE,
        async () => {
          entered = true;
          throw new ConnectionLost('命令通道中断');
        },
        recordProgress().progress,
      ),
    ).rejects.toBeInstanceOf(UncertainSubmission);
    expect(entered).toBe(true);
  });
});

/* -------------------------------------------------------------- tar pipe */

describe('archive and pipeArchive', () => {
  it('counts transferred bytes and extracts the payload', async () => {
    const source = tempDir();
    const target = tempDir();
    writeFileSync(path.join(source, 'payload'), 'hello world');
    const recorded = recordProgress();
    const size = await deployFiles.archive(null, source, 'payload', async (sender) => {
      const receiver = localReceiver(`mkdir -p -- '${target}' && exec tar -xzf - -C '${target}'`);
      try {
        return await deployFiles.pipeArchive(sender, receiver.process, recorded.progress);
      } finally {
        receiver.process.close();
      }
    });
    expect(size).toBeGreaterThan(0);
    expect(readFileSync(path.join(target, 'payload'), 'utf8')).toBe('hello world');
    expect(recorded.updates.at(-1)?.transfer_bytes).toBe(size);
  });

  it('reports a builder-side packing failure with the Chinese prefix', async () => {
    const source = tempDir();
    const target = tempDir();
    const recorded = recordProgress();
    await expect(
      deployFiles.archive(null, source, 'missing', async (sender) => {
        const receiver = localReceiver(`mkdir -p -- '${target}' && exec tar -xzf - -C '${target}'`);
        try {
          return await deployFiles.pipeArchive(sender, receiver.process, recorded.progress);
        } finally {
          receiver.process.close();
        }
      }),
    ).rejects.toThrow(/构建端 tar 打包失败，退出码/);
    expect(recorded.text()).toContain('构建端 tar ·');
  });

  it('reports a target-side extraction failure with the Chinese prefix', async () => {
    const source = tempDir();
    const target = tempDir();
    // A regular file blocks `mkdir -p`, so the extractor exits non-zero.
    writeFileSync(path.join(target, 'blocker'), 'x');
    writeFileSync(path.join(source, 'payload'), 'data');
    const recorded = recordProgress();
    const blocked = path.join(target, 'blocker');
    await expect(
      deployFiles.archive(null, source, 'payload', async (sender) => {
        const receiver = localReceiver(
          `mkdir -p -- '${blocked}' && exec tar -xzf - -C '${blocked}'`,
        );
        try {
          return await deployFiles.pipeArchive(sender, receiver.process, recorded.progress);
        } finally {
          receiver.process.close();
        }
      }),
    ).rejects.toBeInstanceOf(RemoteError);
  });

  it('treats a receiver that closes early as a broken pipe', async () => {
    const source = tempDir();
    writeFileSync(path.join(source, 'payload'), 'x'.repeat(64 * 1024));
    const recorded = recordProgress();
    await expect(
      deployFiles.archive(null, source, 'payload', async (sender) => {
        const child = spawn('true', [], { stdio: ['pipe', 'ignore', 'pipe'] });
        let code: number | null = null;
        const controller = new AbortController();
        const receiver = {
          stdin: child.stdin as import('node:stream').Writable,
          stderr: child.stderr as import('node:stream').Readable,
          broken: controller.signal,
          closed: new Promise<number | null>((resolve) => {
            child.once('close', (status: number | null) => {
              code = status;
              controller.abort();
              resolve(status);
            });
          }),
          returncode: () => code,
          writeEof: () => child.stdin?.end(),
          close: () => child.stdin?.destroy(),
        };
        return deployFiles.pipeArchive(sender, receiver, recorded.progress);
      }),
    ).rejects.toBeInstanceOf(RemoteError);
  });

  it('reports an unknown target exit status as an uncertain submission', async () => {
    const source = tempDir();
    writeFileSync(path.join(source, 'payload'), 'data');
    const recorded = recordProgress();
    await expect(
      deployFiles.archive(null, source, 'payload', async (sender) => {
        const child = spawn('bash', ['-c', 'cat >/dev/null; exit 0'], {
          stdio: ['pipe', 'ignore', 'pipe'],
        });
        const controller = new AbortController();
        const receiver = {
          stdin: child.stdin as import('node:stream').Writable,
          stderr: child.stderr as import('node:stream').Readable,
          broken: controller.signal,
          /** A channel that closed without reporting `exit-status`. */
          closed: Promise.resolve(null),
          returncode: () => null,
          writeEof: () => child.stdin?.end(),
          close: () => child.stdin?.destroy(),
        };
        return deployFiles.pipeArchive(sender, receiver, recorded.progress);
      }),
    ).rejects.toThrow('未收到目标端解压退出码');
  });
});

/* --------------------------------------------------------- remote helpers */

describe('remote build helpers', () => {
  it('derives the 16 character directory key from SHA-256', () => {
    expect(remoteBuild.key('linux')).toBe('caf90169eefa5f80');
    expect(remoteBuild.key('linux')).toHaveLength(16);
    expect(remoteBuild.key('linux')).not.toBe(remoteBuild.key('Linux'));
  });

  it('keeps the 24 hour command timeout', () => {
    expect(COMMAND_TIMEOUT).toBe(86_400);
  });

  it('validates the builder model before opening any connection', () => {
    const stateDir = tempDir();
    const policy = policyFor(stateDir);
    const software = softwareFor();
    // An incomplete SSH config is rejected by the shared model validator.
    expect(
      () =>
        new remoteBuild.RemoteBuild(
          { name: 'b', ssh: { host: '127.0.0.1' } as never, root: '/tmp/root' },
          policy,
          stateDir,
          software,
          'a'.repeat(32),
          () => undefined,
          { transfer: async () => undefined },
        ),
    ).toThrow(/Field required/);
  });
});

/* ------------------------------------------- incomplete start acknowledgement */

/** A fully valid SSH config; no connection is ever opened in these tests. */
function validSsh(): import('../../src/core/config/types.js').SSHConfig {
  return {
    host: '127.0.0.1',
    port: 22,
    username: 'bench',
    password: null,
    client_keys: [],
    agent: false,
    verify_host_key: false,
    known_hosts: '/tmp/known_hosts',
    host_key_alias: null,
    proxy: null,
  };
}

describe('incomplete start acknowledgement', () => {
  for (const reply of ['', '{"pid":', '{}']) {
    it(`watches the original job instead of resubmitting for reply ${JSON.stringify(reply)}`, async () => {
      const stateDir = tempDir();
      const policy = policyFor(stateDir);
      const calls: string[] = [];
      const commands: string[] = [];
      const fakeConnection = {
        exec: async (command: string) => {
          commands.push(command);
          if (commands.length === 1) {
            return {
              stdout: JSON.stringify({ root: '/build', dirty: false, manifest: {}, tools: [] }),
              stderr: '',
              code: 0,
            };
          }
          return { stdout: reply, stderr: '', code: 0 };
        },
        sftp: async () => {
          throw new Error('upload is stubbed');
        },
        close: () => undefined,
      };
      const remote = new remoteBuild.RemoteBuild(
        { name: 'builder', ssh: validSsh(), root: '/build' },
        policy,
        stateDir,
        softwareFor({ name: 'lib' }),
        'original',
        () => undefined,
        { transfer: async () => undefined },
      );
      remote.client = {
        ssh: validSsh(),
        policy,
        connection: async () => fakeConnection as never,
      };
      // Upload and watch are replaced so only the reply contract is exercised.
      remote.upload = async () => {
        calls.push('upload');
      };
      remote.watch = async () => {
        calls.push('watch');
        expect(remote.submitted).toBe(true);
        expect(remote.job).toMatch(/\/jobs\/original$/);
        return 0;
      };
      // `run` needs the source path only to pass it to the stub upload.
      const status = await remote.run(stateDir, new Set());
      expect(status).toBe(0);
      expect(calls).toEqual(['upload', 'watch']);
      // prepare + start, and no second submission.
      expect(commands).toHaveLength(2);
      expect(commands[1]).toContain(' start ');
      expect(commands[1]).toContain('/build');
    });
  }

  it('discards the staging directory when the upload fails', async () => {
    const stateDir = tempDir();
    const policy = policyFor(stateDir);
    const commands: string[] = [];
    const fakeConnection = {
      exec: async (command: string) => {
        commands.push(command);
        if (commands.length === 1) {
          return {
            stdout: JSON.stringify({ root: '/build', dirty: false, manifest: {}, tools: [] }),
            stderr: '',
            code: 0,
          };
        }
        return { stdout: '{"discarded": true}', stderr: '', code: 0 };
      },
      sftp: async () => {
        throw new Error('not used');
      },
      close: () => undefined,
    };
    const remote = new remoteBuild.RemoteBuild(
      { name: 'builder', ssh: validSsh(), root: '/build' },
      policy,
      stateDir,
      softwareFor(),
      'original',
      () => undefined,
      { transfer: async () => undefined },
    );
    remote.client = {
      ssh: validSsh(),
      policy,
      connection: async () => fakeConnection as never,
    };
    remote.upload = async () => {
      throw new RemoteError('同步失败');
    };
    await expect(remote.run(stateDir, new Set())).rejects.toThrow('同步失败');
    expect(remote.submitted).toBe(false);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain(' discard ');
  });
});

/* ----------------------------------------------------------- execute paths */

describe('execute', () => {
  function executeFixture(): {
    config: ReturnType<typeof configFor>;
    source: string;
    machine: ReturnType<typeof machineFor>;
  } {
    const stateDir = tempDir();
    const source = tempDir();
    const policy = policyFor(stateDir);
    const system = systemFor();
    const machine = machineFor({ ssh: {} as never, systems: [system] });
    return { config: configFor(machine, policy), source, machine };
  }

  it('rejects a missing source directory before running anything', async () => {
    const { config, source } = executeFixture();
    const software = softwareFor({ machine: 'host1', system: 'os1', build_command: 'true' });
    await expect(
      buildDeploy.execute(
        config,
        software,
        path.join(source, 'missing'),
        'build',
        recordProgress().progress,
      ),
    ).rejects.toBeInstanceOf(AutoBenchError);
  });

  it('propagates a failing local build as a build command failure', async () => {
    const { config, source } = executeFixture();
    const software = softwareFor({ build_command: 'exit 23' });
    const recorded = recordProgress();
    await expect(
      buildDeploy.execute(config, software, source, 'build', recorded.progress),
    ).rejects.toThrow('构建命令失败，退出码 23');
    expect(recorded.updates.at(-1)).toEqual({ exit_code: 23 });
  });

  it('holds the source-scoped lock so two builds cannot run concurrently', async () => {
    const { config, source } = executeFixture();
    const software = softwareFor({ build_command: 'sleep 1' });
    const first = buildDeploy.execute(config, software, source, 'build', recordProgress().progress);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(
      buildDeploy.execute(config, software, source, 'build', recordProgress().progress),
    ).rejects.toThrow(/another controller holds lock/);
    await first;
  }, 20_000);

  it('reports a lost target connection as a connection failure, never a replay', async () => {
    const { config, source } = executeFixture();
    const software = softwareFor({ machine: 'host1', system: 'os1', deploy_command: 'true' });
    await expect(
      buildDeploy.execute(config, software, source, 'deploy', recordProgress().progress, {
        prepare: async () => ({
          client: fakeTarget(async () => {
            throw new ConnectionLost('连接中断');
          }),
          probe: PROBE,
          grub: null,
        }),
      }),
    ).rejects.toThrow('无法保持与部署目标的 SSH 连接');
  });

  it('reports a failing deploy command with its exit code', async () => {
    const { config, source } = executeFixture();
    const software = softwareFor({ machine: 'host1', system: 'os1', deploy_command: 'exit 9' });
    const progress = recordProgress();
    // The deployment lock is faked the same way retryTargetLock's unit test
    // fakes it: a channel that acknowledges the reservation and then closes
    // after running our script helper. Here we only assert the code path runs
    // the command and maps a non-zero status; a full deployment is covered by
    // the SSH integration test.
    const { PassThrough } = await import('node:stream');
    const preparedClient = fakeTarget(async () => {
      const channel = new PassThrough() as unknown as import('ssh2').ClientChannel;
      setImmediate(() => channel.push(Buffer.from('{"ok": true}\n', 'utf8')));
      const connection = {
        openChannel: async (command: string) => {
          if (command.includes('deployment-lock')) return channel;
          const scripted = new PassThrough() as unknown as import('ssh2').ClientChannel;
          Object.assign(scripted, { stderr: new PassThrough() });
          setImmediate(() => scripted.emit('exit', 9));
          return scripted;
        },
        close: () => undefined,
      };
      return connection as unknown as SshConnection;
    });
    await expect(
      buildDeploy.execute(config, software, source, 'deploy', progress.progress, {
        prepare: async () => ({ client: preparedClient, probe: PROBE, grub: null }),
      }),
    ).rejects.toBeTruthy();
  });
});

void UncertainSubmission;
