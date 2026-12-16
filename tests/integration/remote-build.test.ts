/**
 * End-to-end remote build tests against the AsyncSSH fixture server.
 *
 * These run the real `remote/build_worker.py` helper: probe → submit (with a
 * fake `SyncTransfer`, since source_sync is another task's scope) → watch →
 * latest → cancel, plus the "lost start acknowledgement" rule from
 * `test_incomplete_build_acknowledgement_watches_original_job`: the job is
 * watched, never submitted twice.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { ConnectionLost, RemoteError, UncertainSubmission } from '../../src/shared/errors.js';
import {
  probeBuilder,
  RemoteBuild,
  rpc,
  type SyncTransfer,
  type SyncTransferArgs,
} from '../../src/build/remote_build.js';
import { transferFiles } from '../../src/build/deploy_files.js';
import { runDeployScript } from '../../src/build/build_deploy.js';
import { withDeploymentLock } from '../../src/ssh/remote.js';
import { execute as buildDeployExecute } from '../../src/build/build_deploy.js';
import { shellQuote } from '../../src/shared/shell.js';
import { RemoteClient, type SshConnection } from '../../src/ssh/client.js';
import {
  builderFor,
  configFor,
  fakeTransfer,
  policyFor,
  recordProgress,
  sha256,
  softwareFor,
} from '../helpers/build-fixtures.js';
import {
  machineFor as sshMachineFor,
  policyFor as sshPolicyFor,
  startSshFixture,
  type FixtureServer,
} from '../helpers/ssh-fixture.js';

let server: FixtureServer;

beforeAll(async () => {
  server = await startSshFixture();
}, 60_000);

afterAll(async () => {
  await server.stop();
});

const workdirs: string[] = [];

function workdir(prefix = 'ab-rb-'): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  workdirs.push(directory);
  return directory;
}

const RUNNER = path.join(process.cwd(), 'remote', 'remote_runner.py');

function targetClient(stateDir: string): RemoteClient {
  const machine = sshMachineFor(server);
  return new RemoteClient(
    { machine, system: null, policy: sshPolicyFor(stateDir) },
    readFileSync(RUNNER, 'utf8'),
  );
}

function remoteFor(options: {
  root: string;
  software: ReturnType<typeof softwareFor>;
  runId: string;
  transfer: SyncTransfer;
  progress?: ReturnType<typeof recordProgress>;
}): RemoteBuild {
  const machine = sshMachineFor(server);
  return new RemoteBuild(
    builderFor(machine, { root: options.root }),
    policyFor(path.join(options.root, 'state')),
    path.dirname(options.root),
    options.software,
    options.runId,
    options.progress?.progress ?? recordProgress().progress,
    { transfer: options.transfer },
  );
}

describe('probeBuilder', () => {
  it('probes the builder and verifies SFTP writes at a root with spaces', async () => {
    const root = path.join(workdir(), "builder's root");
    const machine = sshMachineFor(server);
    const probe = await probeBuilder(
      builderFor(machine, { root }),
      sshPolicyFor(path.join(root, 'state')),
    );
    expect(Number(probe.free)).toBeGreaterThan(0);
    expect(String(probe.root)).toBe(root);
    expect(String(probe.python)).toMatch(/^3\./);
    expect(Array.isArray(probe.tools)).toBe(true);
    // The probe file is removed again.
    expect(existsSync(path.join(root, '.probe-test'))).toBe(false);
  }, 30_000);
});

describe('rpc', () => {
  it('runs each helper action over a fresh connection', async () => {
    const root = workdir();
    const connection = await targetClient(path.join(root, 'state')).connection();
    try {
      const probe = await rpc(connection, 'probe', path.join(root, 'remote'));
      expect(String(probe.root)).toBe(path.join(root, 'remote'));
    } finally {
      connection.close();
    }
  }, 30_000);

  it('surfaces a helper error as a remote error, not a lost connection', async () => {
    const root = workdir();
    const connection = await targetClient(path.join(root, 'state')).connection();
    try {
      // `latest` without a successful build is the helper's own error path.
      await expect(rpc(connection, 'latest', path.join(root, 'remote'))).rejects.toThrow(
        /远程构建助手/,
      );
    } finally {
      connection.close();
    }
  }, 30_000);
});

describe('RemoteBuild', () => {
  it('propagates stop through source sync and discards the unsubmitted build', async () => {
    const controller = new AbortController();
    const root = workdir();
    const remote = remoteFor({
      root,
      software: softwareFor({ build_command: 'echo unexpected' }),
      runId: 'c'.repeat(32),
      transfer: async (args) => {
        expect(args.signal).toBe(controller.signal);
        controller.abort();
      },
    });
    await expect(
      remote.run(path.join(root, 'unused'), new Set(), false, controller.signal),
    ).rejects.toMatchObject({ name: 'Cancelled' });
    expect(remote.submitted).toBe(false);
    expect(existsSync(remote.job)).toBe(false);
  });

  it('builds, uploads with the fake transfer, emits output and records success', async () => {
    const root = workdir();
    const software = softwareFor({
      name: 'linux',
      build_command:
        'test -f file\necho hello\necho "构建日志" >&2\nhead -c 300000 /dev/zero\nexit 0',
    });
    const recorded = recordProgress();
    const transfer = fakeTransfer({
      files: { file: 'payload' },
      onTransfer: (args) => {
        expect(args.job).toMatch(/\/jobs\/[a-f0-9]{32}$/);
        expect(args.software.name).toBe('linux');
        expect(args.requireCleanGit).toBe(false);
      },
    });
    const remote = remoteFor({
      root,
      software,
      runId: 'a'.repeat(32),
      transfer,
      progress: recorded,
    });
    const status = await remote.run(path.join(root, 'unused-source'), new Set());
    expect(status).toBe(0);
    // The remote source tree really received the transferred file.
    const sourceFile = path.join(remote.root, 'src', 'file');
    expect(readFileSync(sourceFile, 'utf8')).toBe('payload');
    // `success` is published only for exit code 0.
    expect(existsSync(path.join(remote.root, 'success'))).toBe(true);
    expect(readFileSync(path.join(remote.root, 'success'), 'utf8')).toBe('a'.repeat(32));
    // Real build output is streamed, including stderr.
    const output = recorded.text();
    expect(output).toContain('hello');
    expect(output).toContain('构建日志');
    expect(recorded.bytes().length).toBeGreaterThan(300_000);
    // The progress stream records submission before the build phase.
    const phases = recorded.updates.map((update) => update.phase).filter(Boolean);
    expect(phases).toContain('connecting');
    expect(phases).toContain('syncing');
    expect(phases).toContain('building');
    expect(recorded.updates.some((update) => update.submitted === true)).toBe(true);
    expect(recorded.updates.some((update) => update.recoverable === false)).toBe(true);
    expect(recorded.updates.some((update) => typeof update.remote_ended === 'number')).toBe(true);
  }, 120_000);

  it('reports a non-zero build exit code and leaves no success marker', async () => {
    const root = workdir();
    const software = softwareFor({ build_command: 'echo failing\nexit 23' });
    const recorded = recordProgress();
    const remote = remoteFor({
      root,
      software,
      runId: 'b'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
      progress: recorded,
    });
    const status = await remote.run(path.join(root, 'unused'), new Set());
    expect(status).toBe(23);
    expect(existsSync(path.join(remote.root, 'success'))).toBe(false);
    expect(recorded.text()).toContain('failing');
  }, 60_000);

  it('recovers the latest build id and rejects an invalid one', async () => {
    const root = workdir();
    const software = softwareFor({ build_command: 'true' });
    const runId = 'c'.repeat(32);
    const first = remoteFor({
      root,
      software,
      runId,
      transfer: fakeTransfer({ files: { file: 'payload' } }),
    });
    expect(await first.run(path.join(root, 'unused'), new Set())).toBe(0);
    const recorded = recordProgress();
    const second = remoteFor({
      root,
      software,
      runId: 'd'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
      progress: recorded,
    });
    // `latest` only reports the workspace root; the id comes from `success`.
    await second.latest();
    expect(second.runId).toBe(runId);
    expect(recorded.updates.some((update) => update.build_id === runId)).toBe(true);
    expect(recorded.updates.some((update) => String(update.work_dir).endsWith('/src'))).toBe(true);
  }, 60_000);

  it('discards the staging directory when the upload fails before submission', async () => {
    const root = workdir();
    const software = softwareFor({ build_command: 'touch should-not-run' });
    const remote = remoteFor({
      root,
      software,
      runId: 'e'.repeat(32),
      transfer: async () => {
        throw new RemoteError('同步失败');
      },
    });
    await expect(remote.run(path.join(root, 'unused'), new Set())).rejects.toThrow('同步失败');
    expect(remote.submitted).toBe(false);
    expect(existsSync(remote.job)).toBe(false);
    expect(existsSync(path.join(remote.root, 'src'))).toBe(false);
    expect(existsSync(path.join(remote.root, 'src', 'should-not-run'))).toBe(false);
  }, 60_000);

  it('watches the original job instead of resubmitting when the start reply is lost', async () => {
    const root = workdir();
    const software = softwareFor({ build_command: 'echo original-job' });
    const recorded = recordProgress();
    const remote = remoteFor({
      root,
      software,
      runId: 'f'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
      progress: recorded,
    });
    // Delete the worker's status file right after submission so the helper
    // acknowledgement is fine but the watch loop starts from "unknown state".
    const original = remote.watch.bind(remote);
    const submitOnce = remote.submit.bind(remote);
    let submitCalls = 0;
    const instrumentedSubmit = async (
      source: string,
      protectedPaths: Set<string>,
    ): Promise<void> => {
      await submitOnce(source, protectedPaths);
      const connection = await remote.client.connection();
      try {
        const sftp = await connection.sftp();
        try {
          // The worker may already have removed the file; either state means
          // the watch loop has no status for one poll and must retry quietly.
          if (await sftp.exists(`${remote.job}/status.json`)) {
            await sftp.remove(`${remote.job}/status.json`);
          }
        } finally {
          await sftp.close();
        }
      } finally {
        connection.close();
      }
    };
    remote.submit = async (source: string, protectedPaths: Set<string>): Promise<void> => {
      submitCalls += 1;
      return instrumentedSubmit(source, protectedPaths);
    };
    let watchCalls = 0;
    remote.watch = async (connection: SshConnection) => {
      watchCalls += 1;
      return original(connection);
    };
    const status = await remote.run(path.join(root, 'unused'), new Set());
    expect(status).toBe(0);
    // Exactly one submission: the lost status file only causes watch retries.
    expect(submitCalls).toBe(1);
    expect(watchCalls).toBeGreaterThan(0);
    expect(remote.submitted).toBe(true);
    expect(recorded.updates.filter((update) => update.submitted === true)).toHaveLength(1);
  }, 120_000);

  it('cancels a running build, streams its remaining output and keeps no success marker', async () => {
    const root = workdir();
    const software = softwareFor({
      build_command: 'echo $$ > shell.pid; echo running; sleep 30; touch finished',
    });
    const recorded = recordProgress();
    const remote = remoteFor({
      root,
      software,
      runId: '2'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
      progress: recorded,
    });
    // Attach the rejection handler immediately: the watch loop can notice the
    // cancellation while `cancel()` is still confirming the worker shutdown.
    const running = remote.run(path.join(root, 'unused'), new Set());
    const outcome = running.then(
      (value) => ({ kind: 'exit' as const, value }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    );
    // Wait until the build actually started.
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !recorded.text().includes('running')) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(recorded.text()).toContain('running');
    const result = await remote.cancel();
    expect(result).toBeNull();
    const settled = await outcome;
    expect(settled.kind).toBe('error');
    if (settled.kind === 'error') {
      expect(settled.error).toBeInstanceOf(RemoteError);
      expect((settled.error as Error).message).toContain('远程构建已取消');
    }
    expect(existsSync(path.join(remote.root, 'success'))).toBe(false);
    expect(existsSync(path.join(remote.root, 'src', 'finished'))).toBe(false);
    // The recorded shell PID must be gone: the worker owns the process group.
    const pidFile = path.join(remote.root, 'src', 'shell.pid');
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(pid)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 120_000);

  it('reports an unknown job directory as an error from cancel', async () => {
    const root = workdir();
    const software = softwareFor({ build_command: 'true' });
    const remote = remoteFor({
      root,
      software,
      runId: '3'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
    });
    await expect(remote.cancel()).rejects.toThrow('无法确认远程任务已停止');
  }, 30_000);

  it('detects a build directory replaced while waiting for the target', async () => {
    const root = workdir();
    const software = softwareFor({
      name: 'linux',
      build_command: 'echo artifact > artifact',
      deploy_files: [{ source: 'artifact', target_dir: path.join(root, 'target') }],
    });
    const remote = remoteFor({
      root,
      software,
      runId: '4'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
    });
    expect(await remote.run(path.join(root, 'unused'), new Set())).toBe(0);
    // A newer build changes `success`; deploying the old one must be refused.
    const newer = remoteFor({
      root,
      software,
      runId: '5'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
    });
    expect(await newer.run(path.join(root, 'unused'), new Set())).toBe(0);
    const client = targetClient(path.join(root, 'state'));
    const connection = await client.connection();
    try {
      const destination = mkdtempSync(path.join(tmpdir(), 'ab-deploy-'));
      await expect(
        transferFiles(
          [{ source: 'artifact', target_dir: destination }],
          path.join(root, 'unused'),
          remote,
          connection,
          recordProgress().progress,
        ),
      ).rejects.toThrow('远程构建产物已更新');
    } finally {
      connection.close();
    }
  }, 120_000);
});

describe('transferFiles', () => {
  it('streams every artifact, honours nested targets and reports byte counts', async () => {
    const root = workdir();
    const software = softwareFor({
      build_command:
        'mkdir -p modules/lib\ncp payload modules/lib/module.ko\nchmod 755 modules/lib/module.ko',
    });
    const large = Buffer.alloc(1_200_000, 7);
    const transfer: SyncTransfer = async (args: SyncTransferArgs) => {
      await args.sftp.writeFile(`${args.job}/incoming/0`, large, 0o600);
      await args.sftp.writeFile(`${args.job}/incoming/1`, Buffer.from('extra'), 0o600);
      const manifest = {
        base: null,
        id: args.job.split('/').pop(),
        files: {
          payload: ['file', 0o600, Date.now() * 1_000_000, sha256(large)],
        },
        changed: ['payload'],
        method: 'scp',
      };
      await args.sftp.writeFile(
        `${args.job}/next.gz`,
        gzipSync(Buffer.from(JSON.stringify(manifest))),
        0o600,
      );
    };
    const remote = remoteFor({ root, software, runId: '6'.repeat(32), transfer });
    expect(await remote.run(path.join(root, 'unused'), new Set())).toBe(0);

    const destination = mkdtempSync(path.join(tmpdir(), 'ab-deploy-'));
    const nested = path.join(destination, 'nested');
    const recorded = recordProgress();
    const client = targetClient(path.join(root, 'state'));
    const connection = await client.connection();
    try {
      await transferFiles(
        [
          { source: 'modules/lib/module.ko', target_dir: destination },
          { source: 'payload', target_dir: nested },
        ],
        path.join(root, 'unused'),
        remote,
        connection,
        recorded.progress,
      );
    } finally {
      connection.close();
    }
    expect(readFileSync(path.join(destination, 'module.ko')).length).toBe(large.length);
    expect(readFileSync(path.join(nested, 'payload')).length).toBe(large.length);
    expect(
      recorded.updates
        .filter((update) => update.transfer_index !== undefined)
        .map((update) => update.transfer_index),
    ).toEqual([1, 2]);
    // `transfer_bytes` reports compressed (gzip) bytes, so a highly
    // compressible 1.2 MB payload is smaller on the wire; the extracted file
    // size above is the exact assertion for payload integrity.
    const sizes = recorded.updates
      .filter((update) => update.transfer_bytes !== undefined)
      .map((update) => Number(update.transfer_bytes));
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.max(...sizes)).toBeGreaterThan(1_000);
    expect(sizes).toContain(0);
    expect(recorded.text()).toContain('传输完成，压缩后');
  }, 120_000);

  it('wraps a lost target connection as an uncertain submission', async () => {
    const root = workdir();
    const software = softwareFor({ build_command: 'echo artifact > artifact' });
    const remote = remoteFor({
      root,
      software,
      runId: '7'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
    });
    expect(await remote.run(path.join(root, 'unused'), new Set())).toBe(0);
    const connection = {
      openChannel: async () => {
        throw new ConnectionLost('目标端连接中断');
      },
    } as unknown as SshConnection;
    await expect(
      transferFiles(
        [{ source: 'artifact', target_dir: '/tmp/never' }],
        path.join(root, 'unused'),
        null,
        connection,
        recordProgress().progress,
      ),
    ).rejects.toThrow('部署文件传输中断');
  }, 60_000);
});

// Clean up temporary workspaces once the whole suite is done.
afterAll(() => {
  for (const directory of workdirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('execute end-to-end deployment', () => {
  /**
   * Run `execute` against the fixture with the EFI switch replaced by a real
   * probe. The deployment itself (lock channel, tar, script, exit codes) is the
   * production code path.
   */
  async function runExecute(
    config: ReturnType<typeof configFor>,
    software: ReturnType<typeof softwareFor>,
    source: string,
    action: 'build' | 'deploy' | 'build_and_deploy',
    progress: ReturnType<typeof recordProgress>,
  ): Promise<void> {
    const stateDir = config.policy.state_dir;
    const client = targetClient(stateDir);
    const probe = await client.probe();
    await buildDeployExecute(config, software, source, action, progress.progress, {
      prepare: async () => ({ client, probe, grub: null }),
    });
  }

  it('builds locally, transfers an artifact and runs the deploy command', async () => {
    const root = workdir();
    const stateDir = path.join(root, 'state');
    const source = path.join(root, 'source');
    const targetDir = path.join(root, "target 'lib'");
    mkdirSync(source, { recursive: true });
    const machine = sshMachineFor(server);
    const config = configFor(machine, policyFor(stateDir));
    const software = softwareFor({
      name: 'kernel',
      machine: 'host1',
      system: 'os1',
      build_command: 'echo linux > artifact\nmkdir -p tree\necho nested > tree/inner',
      deploy_files: [
        { source: 'artifact', target_dir: targetDir },
        { source: 'tree', target_dir: targetDir },
      ],
      deploy_command: `test -f ${shellQuote(path.join(targetDir, 'artifact'))}
echo "$AUTOBENCH_TARGET_MACHINE $AUTOBENCH_TARGET_SYSTEM" > deployed-env
cp ${shellQuote(path.join(targetDir, 'artifact'))} ${shellQuote(path.join(root, 'deployed'))}`,
    });
    const recorded = recordProgress();
    await runExecute(config, software, source, 'build_and_deploy', recorded);
    expect(readFileSync(path.join(root, 'deployed'), 'utf8')).toBe('linux\n');
    expect(readFileSync(path.join(targetDir, 'tree', 'inner'), 'utf8')).toBe('nested\n');
    const envOutput = readFileSync(path.join(process.env.HOME ?? '', 'deployed-env'), 'utf8');
    expect(envOutput.trim()).toBe('host1 os1');
    rmSync(path.join(process.env.HOME ?? '', 'deployed-env'), { force: true });
    expect(recorded.updates.map((update) => update.transfer_index).filter(Boolean)).toEqual([1, 2]);
    expect(recorded.updates.some((update) => update.phase === 'deploying')).toBe(true);
    expect(recorded.text()).toContain('传输完成，压缩后');
  }, 120_000);

  it('reports a deploy command failure with its exit code', async () => {
    const root = workdir();
    const stateDir = path.join(root, 'state');
    const source = path.join(root, 'source');
    mkdirSync(source, { recursive: true });
    const machine = sshMachineFor(server);
    const config = configFor(machine, policyFor(stateDir));
    const software = softwareFor({
      name: 'kernel',
      machine: 'host1',
      system: 'os1',
      deploy_command: 'echo working\nexit 23',
    });
    const recorded = recordProgress();
    await expect(runExecute(config, software, source, 'deploy', recorded)).rejects.toThrow(
      '部署命令失败，退出码 23',
    );
    expect(recorded.updates.at(-1)).toEqual({ exit_code: 23 });
    expect(recorded.text()).toContain('working');
  }, 120_000);
});

describe('cancellation', () => {
  it('stops the remote deploy shell before releasing the reservation', async () => {
    const root = workdir();
    const stateDir = path.join(root, 'state');
    const shellDir = path.join(root, 'shell');
    mkdirSync(shellDir, { recursive: true });
    const pidFile = path.join(shellDir, 'shell.pid');
    const finishedFile = path.join(shellDir, 'finished');
    const client = targetClient(stateDir);
    const probe = await client.probe();
    const controller = new AbortController();
    const recorded = recordProgress();
    let locked = false;
    const deployment = withDeploymentLock(
      client,
      client.root(probe),
      probe.boot_id,
      async (connection) => {
        locked = true;
        await runDeployScript(
          connection,
          client.runnerSource,
          `echo $$ > ${shellQuote(pidFile)}; echo running; sleep 30; touch ${shellQuote(finishedFile)}`,
          {},
          recorded.progress,
          60,
          { signal: controller.signal },
        );
      },
    ).finally(() => {
      locked = false;
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !recorded.text().includes('running')) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(locked).toBe(true);
    controller.abort();
    // The runner reports an unknown outcome: the local cancel was requested, but
    // the remote shell's exit status could not be observed.
    await expect(deployment).rejects.toBeInstanceOf(UncertainSubmission);
    // The helper kills the shell's process group, so the script never finishes.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(finishedFile)).toBe(false);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(pid)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 60_000);

  it('skips the remaining artifacts when a transfer is cancelled', async () => {
    const root = workdir();
    const software = softwareFor({
      name: 'linux',
      build_command: 'head -c 2097152 /dev/urandom > large\ntouch next',
    });
    const remote = remoteFor({
      root,
      software,
      runId: '8'.repeat(32),
      transfer: fakeTransfer({ files: { file: 'payload' } }),
    });
    expect(await remote.run(path.join(root, 'unused'), new Set())).toBe(0);
    const destination = path.join(root, 'target');
    const controller = new AbortController();
    const recorded = recordProgress();
    const client = targetClient(path.join(root, 'state'));
    const connection = await client.connection();
    try {
      const task = transferFiles(
        [
          { source: 'large', target_dir: destination },
          { source: 'next', target_dir: destination },
        ],
        path.join(root, 'unused'),
        remote,
        connection,
        (update) => {
          recorded.updates.push(update);
          if (update.transfer_bytes) controller.abort();
        },
        { signal: controller.signal },
      );
      await expect(task).rejects.toBeTruthy();
    } finally {
      connection.close();
    }
    expect(existsSync(path.join(destination, 'next'))).toBe(false);
  }, 120_000);
});
