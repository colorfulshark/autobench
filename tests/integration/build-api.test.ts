/**
 * HTTP API acceptance tests for the build/deploy routes.
 *
 * Mirrors the build-deploy half of `tests/test_web.py`: software settings
 * round-trip with revision CAS and password masking, local build execution and
 * paged/private logs, cancellation, and the `recover` safety checks.
 *
 * Every build here is a *local* build (`bash` on the AutoBench host); no SSH
 * connection is opened and no remote builder is contacted.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildApp, type AppContext } from '../../src/server/app.js';
import { key as workspaceKey } from '../../src/build/remote_build.js';
import { buildDirectory, builder, software, writeProject } from '../helpers/build-api-fixtures.js';

let context: AppContext;
let workspace: string;
let counter = 0;

interface InjectOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  payload?: unknown;
  headers?: Record<string, string>;
}
interface InjectResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  json<T = Record<string, unknown>>(): T;
  rawPayload: Buffer;
}

function inject(options: InjectOptions): Promise<InjectResult> {
  return context.server.inject(options as never) as unknown as Promise<InjectResult>;
}

beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'ab-build-api-'));
  context = await buildApp({
    config: null,
    stateDir: path.join(workspace, 'state'),
    host: '127.0.0.1',
    baseDir: workspace,
  });
});

afterAll(async () => {
  await context?.close();
  await rm(workspace, { recursive: true, force: true });
});

/** A unique project per test, with its own state directory. */
async function project(
  options: { machines?: Array<{ id: string; systems: string[] }>; source?: string } = {},
): Promise<{
  path: string;
  reference: { path: string; revision: string };
  state: string;
  source: string;
}> {
  counter += 1;
  const name = `project-${counter}.yaml`;
  const state = `./state-${counter}`;
  const file = await writeProject(workspace, name, {
    stateDir: state,
    machines: options.machines ?? [],
  });
  const source = path.join(workspace, options.source ?? `source-${counter}`);
  mkdirSync(source, { recursive: true });
  const loaded = await inject({ method: 'POST', url: '/api/config/load', payload: { path: file } });
  expect(loaded.statusCode).toBe(200);
  const revision = (loaded.json() as { revision: string }).revision;
  return {
    path: file,
    reference: { path: file, revision },
    state: path.join(workspace, `state-${counter}`),
    source: `source-${counter}`,
  };
}

async function saveSoftware(
  reference: { path: string; revision: string },
  payload: {
    software_revision?: string | null;
    software: Array<Record<string, unknown>>;
    builders?: Array<Record<string, unknown>>;
  },
): Promise<InjectResult> {
  return inject({
    method: 'POST',
    url: '/api/build-deploy/save',
    payload: { ...reference, software_revision: null, ...payload },
  });
}

async function loadSoftware(reference: { path: string; revision: string }): Promise<InjectResult> {
  return inject({
    method: 'POST',
    url: '/api/build-deploy/load',
    payload: { path: reference.path, revision: reference.revision },
  });
}

async function waitOperation(
  id: string,
  predicate: (value: Record<string, unknown>) => boolean = () => true,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const response = await inject({ method: 'GET', url: `/api/operations/${id}` });
    expect(response.statusCode).toBe(200);
    const value = response.json();
    if (value['status'] !== 'running' && predicate(value)) return value;
    if (Date.now() > deadline) throw new Error(`operation ${id} did not settle: ${response.body}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('build-deploy settings', () => {
  it('loads settings for a project with no saved software file', async () => {
    const { reference } = await project({ machines: [{ id: 'host1', systems: ['os1', 'os2'] }] });
    const response = await loadSoftware(reference);
    expect(response.statusCode).toBe(200);
    const value = response.json();
    expect(value['software']).toEqual([]);
    expect(value['builders']).toEqual([]);
    expect(value['revision']).toBeNull();
    expect(value['deploy_command_host']).toBe('target');
    expect(value['deploy_files_supported']).toBe(true);
    expect(value['default_root']).toBe('~/.local/state/autobench/builds');
    expect(value['sync_methods']).toEqual(['rsync', 'git', 'scp']);
    expect(value['targets']).toEqual([
      { machine: 'host1', system: 'os1' },
      { machine: 'host1', system: 'os2' },
    ]);
    expect(value['project_key']).toBe(workspaceKey(reference.path));
    expect(value['operation']).toBeNull();
  });

  it('lists no targets for a project without machines', async () => {
    const { reference } = await project();
    const value = (await loadSoftware(reference)).json();
    expect(value['targets']).toEqual([]);
  });

  it('exposes the workspace key for the UI preview', async () => {
    const response = await inject({
      method: 'POST',
      url: '/api/build-deploy/workspace-key',
      payload: { name: '测试 kernel' },
    });
    expect(response.statusCode).toBe(200);
    const expected = createHash('sha256').update('测试 kernel').digest('hex').slice(0, 16);
    expect(response.json()).toEqual({ key: expected });
  });

  it('saves software with revision CAS and masks builder passwords', async () => {
    const { reference } = await project({ machines: [{ id: 'host1', systems: ['os1'] }] });
    const item = software({
      machine: 'host1',
      system: 'os1',
      builder: 'remote',
      deploy_command: 'make install',
    });
    const remote = builder();
    const saved = await saveSoftware(reference, { software: [item], builders: [remote] });
    expect(saved.statusCode).toBe(200);
    const value = saved.json();
    expect(value['revision']).toMatch(/^[0-9a-f]{64}$/);
    expect(value['builders']).toEqual([
      {
        name: 'remote',
        ssh: {
          host: '192.0.2.10',
          port: 22,
          username: 'build',
          password: '********',
          client_keys: [],
          agent: false,
          verify_host_key: true,
          known_hosts: '~/.ssh/known_hosts',
          host_key_alias: null,
          proxy: null,
        },
        root: '~/.local/state/autobench/builds',
      },
    ]);
    expect(value['workspace_keys']).toEqual({ demo: workspaceKey('demo') });
    const loadValue = (await loadSoftware(reference)).json();
    expect(loadValue['software']).toEqual(value['software']);
    expect(loadValue['builders']).toEqual(value['builders']);
    // The file on disk keeps the real password.
    const text = readFileSync(`${reference.path}.build-deploy.yaml`, 'utf8');
    expect(text).toContain('secret-password');
  });

  it('rejects a stale software revision with a conflict', async () => {
    const { reference } = await project();
    const item = software();
    const first = await saveSoftware(reference, { software: [item] });
    expect(first.statusCode).toBe(200);
    const revision = (first.json() as { revision: string }).revision;
    const second = await saveSoftware(reference, {
      software: [{ ...item, build_command: 'echo second' }],
      software_revision: revision,
    });
    expect(second.statusCode).toBe(200);
    const stale = await saveSoftware(reference, { software: [item], software_revision: revision });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { detail: string }).detail).toBe(
      '配置已被外部修改，请重新加载或另存为',
    );
  });

  it('reports a deleted software file as a conflict when a revision was given', async () => {
    const { reference } = await project();
    const response = await inject({
      method: 'POST',
      url: '/api/build-deploy/save',
      payload: { ...reference, software_revision: 'a'.repeat(64), software: [] },
    });
    expect(response.statusCode).toBe(409);
  });

  it('requires the builders field once remote builders are saved', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, { software: [], builders: [builder()] });
    expect(saved.statusCode).toBe(200);
    const revision = (saved.json() as { revision: string }).revision;
    const response = await inject({
      method: 'POST',
      url: '/api/build-deploy/save',
      payload: { ...reference, software_revision: revision, software: [] },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { detail: string }).detail).toBe('请刷新页面后再修改远程构建配置');
  });

  it('rejects stale target systems and unknown builders with Chinese messages', async () => {
    const { reference } = await project({ machines: [{ id: 'host1', systems: ['os1'] }] });
    const missing = await saveSoftware(reference, {
      software: [software({ machine: 'host1', system: 'missing', deploy_command: 'true' })],
    });
    expect(missing.statusCode).toBe(422);
    expect((missing.json() as { detail: string }).detail).toContain('目标系统');
    const unknownBuilder = await saveSoftware(reference, {
      software: [software({ builder: 'absent' })],
    });
    expect(unknownBuilder.statusCode).toBe(422);
    expect((unknownBuilder.json() as { detail: string }).detail).toContain('构建服务器');
  });

  it('rejects duplicate builders and relative work roots', async () => {
    const { reference } = await project();
    const duplicate = await saveSoftware(reference, {
      software: [software()],
      builders: [builder(), builder()],
    });
    expect(duplicate.statusCode).toBe(422);
    expect((duplicate.json() as { detail: string }).detail).toContain('构建服务器名称不能重复');
    const relative = await saveSoftware(reference, {
      software: [software()],
      builders: [builder({ root: 'relative/path' })],
    });
    expect(relative.statusCode).toBe(422);
    expect((relative.json() as { detail: string }).detail).toContain('工作根目录');
  });

  it('defaults the sync method of an old software file to rsync', async () => {
    const { reference } = await project();
    writeFileSync(
      `${reference.path}.build-deploy.yaml`,
      [
        'software:',
        '- name: kernel',
        '  source_dir: src',
        '  builder: remote',
        '  build_command: make',
        'builders:',
        '- name: remote',
        '  ssh: {host: 192.0.2.10, username: build}',
        '',
      ].join('\n'),
      'utf8',
    );
    const value = (await loadSoftware(reference)).json();
    const entries = value['software'] as Array<Record<string, unknown>>;
    expect(entries[0]?.['sync_method']).toBe('rsync');
  });

  it('round-trips software values that YAML 1.1 would otherwise retype', async () => {
    const { reference } = await project();
    // `yes`, `on`, `0001` and `1:30` are booleans/numbers to the PyYAML-compatible
    // loader, so the writer must quote them or a saved command silently changes.
    const item = software({
      name: 'demo',
      build_command: 'yes',
      deploy_command: '0001',
      excludes: ['on', '1:30', '~'],
    });
    const saved = await saveSoftware(reference, { software: [item] });
    expect(saved.statusCode).toBe(200);
    const text = readFileSync(`${reference.path}.build-deploy.yaml`, 'utf8');
    expect(text).toContain('"yes"');
    const loaded = (await loadSoftware(reference)).json()['software'] as Array<
      Record<string, unknown>
    >;
    expect(loaded[0]?.['build_command']).toBe('yes');
    expect(loaded[0]?.['deploy_command']).toBe('0001');
    expect(loaded[0]?.['excludes']).toEqual(['on', '1:30', '~']);
  });

  it('restores a masked builder password on a save round-trip', async () => {
    const { reference } = await project();
    const first = await saveSoftware(reference, { software: [software()], builders: [builder()] });
    expect(first.statusCode).toBe(200);
    const masked = first.json() as {
      revision: string;
      builders: Array<Record<string, unknown>>;
      software: Array<Record<string, unknown>>;
    };
    // The browser posts the masked builder back unchanged.
    const second = await inject({
      method: 'POST',
      url: '/api/build-deploy/save',
      payload: {
        ...reference,
        software_revision: masked.revision,
        software: masked.software,
        builders: masked.builders,
      },
    });
    expect(second.statusCode).toBe(200);
    expect(
      (second.json() as { builders: Array<{ ssh: { password: string } }> }).builders[0]?.ssh
        .password,
    ).toBe('********');
    expect(readFileSync(`${reference.path}.build-deploy.yaml`, 'utf8')).toContain(
      'secret-password',
    );
  });

  it('requires a new password when the connection target changes', async () => {
    const { reference } = await project();
    const first = await saveSoftware(reference, { software: [software()], builders: [builder()] });
    const masked = first.json() as {
      revision: string;
      builders: Array<Record<string, unknown>>;
      software: Array<Record<string, unknown>>;
    };
    const changed = {
      ...masked.builders[0],
      ssh: { ...(masked.builders[0]?.['ssh'] as Record<string, unknown>), host: '198.51.100.7' },
    };
    const response = await inject({
      method: 'POST',
      url: '/api/build-deploy/save',
      payload: {
        ...reference,
        software_revision: masked.revision,
        software: masked.software,
        builders: [changed],
      },
    });
    expect(response.statusCode).toBe(422);
    const body = response.json() as { detail: string; errors: Array<{ path: unknown[] }> };
    expect(body.detail).toBe('连接地址或用户已更改，请重新输入密码');
    expect(body.errors[0]?.path).toEqual([]);
  });

  it('hides empty optional fields and the unset builder in the public view', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, { software: [software()] });
    expect(saved.statusCode).toBe(200);
    const entry = (saved.json()['software'] as Array<Record<string, unknown>>)[0] ?? {};
    expect(entry).not.toHaveProperty('builder');
    expect(entry).not.toHaveProperty('sync_method');
    expect(entry).not.toHaveProperty('deploy_files');
    expect(entry).not.toHaveProperty('excludes');
  });
});

describe('local build execution', () => {
  it('runs a build, records output and serves paged logs', async () => {
    const { reference, state } = await project();
    const saved = await saveSoftware(reference, {
      software: [software({ build_command: "printf 'printf ok\\\\n' > /dev/null; echo ok" })],
    });
    expect(saved.statusCode).toBe(200);
    const revision = (saved.json() as { revision: string }).revision;
    const run = await inject({
      method: 'POST',
      url: '/api/build-deploy/run',
      payload: { ...reference, software_revision: revision, name: 'demo', action: 'build' },
    });
    expect(run.statusCode).toBe(202);
    const started = run.json();
    expect(started['kind']).toBe('build_deploy');
    expect(started['status']).toBe('running');
    const id = String(started['id']);
    expect(id).toMatch(/^[a-f0-9]{32}$/);

    const operation = await waitOperation(id);
    expect(operation['status']).toBe('completed');
    expect(operation['result']).toBeNull();
    const details = operation['details'] as Record<string, unknown>;
    expect(details['outputs']).toEqual({ building: 'ok\n' });
    expect(details['phase']).toBe('done');
    expect(typeof details['finished']).toBe('number');
    expect(details['revision']).toBe(reference.revision);
    expect(details['software_revision']).toBe(revision);
    expect(details['name']).toBe('demo');
    expect(details['action']).toBe('build');

    const log = await inject({ method: 'GET', url: `/api/build-deploy/log/${id}/building` });
    expect(log.statusCode).toBe(200);
    const first = log.json();
    expect(first['text']).toBe('ok\n');
    expect(first['offset']).toBe(3);
    expect(first['size']).toBe(3);
    const second = (
      await inject({
        method: 'GET',
        url: `/api/build-deploy/log/${id}/building?offset=${String(first['offset'])}`,
      })
    ).json();
    expect(second['text']).toBe('');
    expect(second['offset']).toBe(3);

    const download = await inject({
      method: 'GET',
      url: `/api/build-deploy/log/${id}/building?download=true`,
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe('ok\n');
    expect(download.headers['content-type']).toContain('text/plain');
    expect(download.headers['content-disposition']).toContain(`${id}-building.log`);

    // The checkpoint is durable: a fresh load reports the finished operation.
    const late = await inject({
      method: 'POST',
      url: '/api/build-deploy/cancel',
      payload: { operation_id: id },
    });
    expect(late.statusCode).toBe(409);
    expect((late.json() as { detail: string }).detail).toBe(
      '任务已结束或服务正在退出，请刷新核实状态',
    );

    const loaded = (await loadSoftware(reference)).json();
    expect(loaded['operation']).toMatchObject({ id, status: 'completed' });
    // After a service restart the only way to find a log directory is the
    // checkpoint, so `load` must repopulate it and serve the old download.
    const reloadedLog = await inject({
      method: 'GET',
      url: `/api/build-deploy/log/${id}/building?download=true`,
    });
    expect(reloadedLog.statusCode).toBe(200);
    expect(reloadedLog.body).toBe('ok\n');
    const checkpoint = JSON.parse(
      readFileSync(path.join(buildDirectory(state, reference.path), 'latest.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(checkpoint['status']).toBe('completed');
    expect((checkpoint['details'] as Record<string, unknown>)['phase']).toBe('done');
  });

  it('reports a failed build with exit code, error stage and tail output', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, {
      software: [
        software({
          build_command: "printf 'build error\\n' >&2; exit 7",
        }),
      ],
    });
    const revision = (saved.json() as { revision: string }).revision;
    const run = (
      await inject({
        method: 'POST',
        url: '/api/build-deploy/run',
        payload: { ...reference, software_revision: revision, name: 'demo', action: 'build' },
      })
    ).json();
    const operation = await waitOperation(String(run['id']));
    expect(operation['status']).toBe('failed');
    expect(String(operation['error'])).toContain('退出码 7');
    const details = operation['details'] as Record<string, unknown>;
    expect(details['exit_codes']).toEqual({ building: 7 });
    expect(details['error_stage']).toBe('building');
    expect(details['recoverable']).toBe(false);
    expect(details['phase']).toBe('building');
    expect((details['outputs'] as Record<string, string>)['building']).toBe('build error\n');
  });

  it('redacts a builder password that a local build echoes', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, {
      software: [
        software({
          build_command:
            "printf '%08188d' 1; printf 'secr'; sleep 0.05; " +
            "printf 'et-password'; printf '长%.0s' $(seq 1 12000); exit 7",
        }),
      ],
      builders: [builder()],
    });
    expect(saved.statusCode).toBe(200);
    const revision = (saved.json() as { revision: string }).revision;
    const run = (
      await inject({
        method: 'POST',
        url: '/api/build-deploy/run',
        payload: { ...reference, software_revision: revision, name: 'demo', action: 'build' },
      })
    ).json();
    const id = String(run['id']);
    const operation = await waitOperation(id);
    expect(operation['status']).toBe('failed');
    const output = String(
      ((operation['details'] as Record<string, unknown>)['outputs'] as Record<string, string>)[
        'building'
      ],
    );
    expect(output).not.toContain('secret-password');
    expect(output).toContain('********');
    expect(output.split('长').length - 1).toBe(12000);
    expect(Array.from(output).length).toBeLessThan(32768);

    const url = `/api/build-deploy/log/${id}/building`;
    let page = (await inject({ method: 'GET', url })).json();
    let collected = String(page['text']);
    while (Number(page['offset']) < Number(page['size'])) {
      page = (
        await inject({
          method: 'GET',
          url: `${url}?offset=${String(page['offset'])}`,
        })
      ).json();
      collected += String(page['text']);
    }
    const download = await inject({ method: 'GET', url: `${url}?download=true` });
    expect(collected).toBe(download.body);
    expect(download.body).not.toContain('secret-password');
  });

  it('serves no log for a phase that never ran and rejects an invalid phase', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, { software: [software()] });
    const revision = (saved.json() as { revision: string }).revision;
    const run = (
      await inject({
        method: 'POST',
        url: '/api/build-deploy/run',
        payload: { ...reference, software_revision: revision, name: 'demo', action: 'build' },
      })
    ).json();
    const id = String(run['id']);
    await waitOperation(id);
    const missing = await inject({
      method: 'GET',
      url: `/api/build-deploy/log/${id}/deploying`,
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { detail: string }).detail).toBe('此阶段没有可用日志');
    const badPhase = await inject({
      method: 'GET',
      url: `/api/build-deploy/log/${id}/syncing`,
    });
    expect(badPhase.statusCode).toBe(422);
    const unknown = await inject({
      method: 'GET',
      url: `/api/build-deploy/log/${'0'.repeat(32)}/building`,
    });
    expect(unknown.statusCode).toBe(404);
    expect((unknown.json() as { detail: string }).detail).toBe('未找到任务日志');
  });

  it('validates the log query parameters', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, { software: [software()] });
    const revision = (saved.json() as { revision: string }).revision;
    const run = (
      await inject({
        method: 'POST',
        url: '/api/build-deploy/run',
        payload: { ...reference, software_revision: revision, name: 'demo', action: 'build' },
      })
    ).json();
    const id = String(run['id']);
    await waitOperation(id);
    const url = `/api/build-deploy/log/${id}/building`;
    expect((await inject({ method: 'GET', url: `${url}?offset=-1` })).statusCode).toBe(422);
    expect((await inject({ method: 'GET', url: `${url}?offset=abc` })).statusCode).toBe(422);
    expect((await inject({ method: 'GET', url: `${url}?download=maybe` })).statusCode).toBe(422);
    // FastAPI's boolean spellings are accepted both ways.
    for (const value of ['1', 'true', 'yes', 'on', 't', 'y']) {
      const response = await inject({ method: 'GET', url: `${url}?download=${value}` });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/plain');
    }
    for (const value of ['0', 'false', 'no', 'off', 'f', 'n']) {
      expect((await inject({ method: 'GET', url: `${url}?download=${value}` })).statusCode).toBe(
        200,
      );
    }
  });

  it('rejects unknown software, missing source and a new-task operation id', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, {
      software: [software({ source_dir: 'absent-directory' })],
    });
    const revision = (saved.json() as { revision: string }).revision;
    const base = { ...reference, software_revision: revision, action: 'build' };
    const unknown = await inject({
      method: 'POST',
      url: '/api/build-deploy/run',
      payload: { ...base, name: 'other' },
    });
    expect(unknown.statusCode).toBe(404);
    expect((unknown.json() as { detail: string }).detail).toBe('找不到已保存的软件');
    const missing = await inject({
      method: 'POST',
      url: '/api/build-deploy/run',
      payload: { ...base, name: 'demo' },
    });
    expect(missing.statusCode).toBe(422);
    expect((missing.json() as { detail: string }).detail).toBe('AutoBench 主机上不存在此源码目录');

    const fresh = await saveSoftware(reference, {
      software: [software({ build_command: 'echo fresh' })],
      software_revision: revision,
    });
    expect(fresh.statusCode).toBe(200);
    const freshRevision = (fresh.json() as { revision: string }).revision;
    const withId = await inject({
      method: 'POST',
      url: '/api/build-deploy/run',
      payload: {
        ...reference,
        software_revision: freshRevision,
        name: 'demo',
        action: 'build',
        operation_id: 'a'.repeat(32),
      },
    });
    expect(withId.statusCode).toBe(422);
    expect((withId.json() as { detail: string }).detail).toBe('新任务不能指定任务编号');
  });
});

describe('concurrency guard', () => {
  it('rejects a second run while the project already has an active build', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, {
      software: [software({ build_command: 'echo running; sleep 30' })],
    });
    const revision = (saved.json() as { revision: string }).revision;
    const payload = { ...reference, software_revision: revision, name: 'demo', action: 'build' };
    const first = await inject({ method: 'POST', url: '/api/build-deploy/run', payload });
    expect(first.statusCode).toBe(202);
    const id = String(first.json()['id']);
    const second = await inject({ method: 'POST', url: '/api/build-deploy/run', payload });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { detail: string }).detail).toBe(
      '此项目或源码目录已有正在执行的构建部署任务',
    );
    // `load` reports the live operation so the UI reattaches instead of retrying.
    const loaded = (await loadSoftware(reference)).json();
    expect(loaded['operation']).toMatchObject({ id, status: 'running' });

    await inject({
      method: 'POST',
      url: '/api/build-deploy/cancel',
      payload: { operation_id: id },
    });
    expect((await waitOperation(id))['status']).toBe('cancelled');
  });
});

describe('cancellation', () => {
  it('cancels a running local build, kills the process group and clears recoverable', async () => {
    const { reference, source } = await project();
    const saved = await saveSoftware(reference, {
      software: [
        software({
          source_dir: source,
          build_command: 'echo $$ > shell.pid; echo running; sleep 30; touch finished',
        }),
      ],
    });
    const revision = (saved.json() as { revision: string }).revision;
    const run = (
      await inject({
        method: 'POST',
        url: '/api/build-deploy/run',
        payload: { ...reference, software_revision: revision, name: 'demo', action: 'build' },
      })
    ).json();
    const id = String(run['id']);

    const deadline = Date.now() + 10_000;
    let live = (await inject({ method: 'GET', url: `/api/operations/${id}` })).json();
    while (
      !String(
        ((live['details'] as Record<string, unknown>)['outputs'] as Record<string, string>)[
          'building'
        ] ?? '',
      ).includes('running')
    ) {
      expect(live['status']).toBe('running');
      if (Date.now() > deadline) throw new Error('build did not start');
      await new Promise((resolve) => setTimeout(resolve, 20));
      live = (await inject({ method: 'GET', url: `/api/operations/${id}` })).json();
    }

    expect(
      (
        await inject({
          method: 'POST',
          url: '/api/build-deploy/cancel',
          payload: { operation_id: '0'.repeat(32) },
        })
      ).statusCode,
    ).toBe(404);

    const cancelled = await inject({
      method: 'POST',
      url: '/api/build-deploy/cancel',
      payload: { operation_id: id },
    });
    expect(cancelled.statusCode).toBe(202);
    expect((cancelled.json()['details'] as Record<string, unknown>)['cancel_requested']).toBe(true);
    const again = await inject({
      method: 'POST',
      url: '/api/build-deploy/cancel',
      payload: { operation_id: id },
    });
    expect(again.statusCode).toBe(202);

    const result = await waitOperation(id);
    expect(result['status']).toBe('cancelled');
    const details = result['details'] as Record<string, unknown>;
    expect(details['phase']).toBe('building');
    expect(details['recoverable']).toBe(false);
    expect(details['cancel_stage']).toBe('building');
    expect((details['outputs'] as Record<string, string>)['building']).toBe('running\n');

    const pid = Number(readFileSync(path.join(workspace, source, 'shell.pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(path.join(workspace, source, 'finished'))).toBe(false);

    const after = await inject({
      method: 'POST',
      url: '/api/build-deploy/cancel',
      payload: { operation_id: id },
    });
    // Python returns the recorded cancelled operation unchanged.
    expect(after.statusCode).toBe(202);
    expect(after.json()['status']).toBe('cancelled');
  });
});

describe('recover validation', () => {
  /** Write a checkpoint that looks like an interrupted remote build. */
  function writeCheckpoint(
    state: string,
    project_: string,
    overrides: {
      revision: string;
      software_revision: string;
      name?: string;
      source: string;
      id?: string;
    },
  ): string {
    const id = overrides.id ?? 'c'.repeat(32);
    const directory = buildDirectory(state, project_);
    mkdirSync(path.join(directory, id), { recursive: true, mode: 0o700 });
    const details = {
      project: project_,
      source: overrides.source,
      name: overrides.name ?? 'demo',
      machine: '',
      system: '',
      action: 'build',
      phase: 'building',
      outputs: {},
      revision: overrides.revision,
      software_revision: overrides.software_revision,
      recoverable: true,
      builder: 'remote',
      host: '192.0.2.10',
      submitted: true,
      work_dir: '/tmp/remote/src',
    };
    const record = {
      id,
      kind: 'build_deploy',
      run_id: null,
      status: 'stopped',
      created: 1,
      result: null,
      error: '控制服务已中断，请核实任务状态',
      details,
    };
    writeFileSync(path.join(directory, 'latest.json'), JSON.stringify(record), 'utf8');
    return id;
  }

  it('lists the interrupted checkpoint through load', async () => {
    const { reference, state } = await project();
    const saved = await saveSoftware(reference, {
      software: [software({ builder: 'remote' })],
      builders: [builder()],
    });
    const revision = (saved.json() as { revision: string }).revision;
    const id = writeCheckpoint(state, reference.path, {
      revision: reference.revision,
      software_revision: revision,
      source: path.join(workspace, `source-${counter}`),
    });
    const loaded = (await loadSoftware(reference)).json();
    expect(loaded['operation']).toMatchObject({ id, status: 'stopped' });
    expect((loaded['operation'] as { error: string }).error).toBe('控制服务已中断，请核实任务状态');
  });

  it('rejects recover with a changed name, action or revision', async () => {
    const { reference, state } = await project();
    const saved = await saveSoftware(reference, {
      software: [software({ builder: 'remote' })],
      builders: [builder()],
    });
    const revision = (saved.json() as { revision: string }).revision;
    const source = path.join(workspace, `source-${counter}`);
    const id = writeCheckpoint(state, reference.path, {
      // A different software revision than the request => refuse to recover.
      revision: reference.revision,
      software_revision: 'f'.repeat(64),
      source,
    });
    const base = { ...reference, software_revision: revision, action: 'build' };
    const unknownName = await inject({
      method: 'POST',
      url: '/api/build-deploy/recover',
      payload: { ...base, name: 'renamed', operation_id: id },
    });
    expect(unknownName.statusCode).toBe(404);
    expect((unknownName.json() as { detail: string }).detail).toBe('找不到已保存的软件');
    const mismatched = await inject({
      method: 'POST',
      url: '/api/build-deploy/recover',
      payload: { ...base, name: 'demo', operation_id: id },
    });
    expect(mismatched.statusCode).toBe(409);
    expect((mismatched.json() as { detail: string }).detail).toBe(
      '任务状态或配置已更改，无法安全恢复',
    );

    const wrongId = await inject({
      method: 'POST',
      url: '/api/build-deploy/recover',
      payload: { ...base, name: 'demo', operation_id: 'd'.repeat(32) },
    });
    expect(wrongId.statusCode).toBe(409);
  });

  it('rejects recover without any checkpoint', async () => {
    const { reference } = await project();
    const saved = await saveSoftware(reference, {
      software: [software({ builder: 'remote' })],
      builders: [builder()],
    });
    const revision = (saved.json() as { revision: string }).revision;
    const response = await inject({
      method: 'POST',
      url: '/api/build-deploy/recover',
      payload: {
        ...reference,
        software_revision: revision,
        name: 'demo',
        action: 'build',
        operation_id: 'e'.repeat(32),
      },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { detail: string }).detail).toBe(
      '任务状态或配置已更改，无法安全恢复',
    );
  });
});

describe('request validation', () => {
  it('requires JSON bodies and rejects unknown fields', async () => {
    const { reference } = await project();
    const wrongType = await inject({
      method: 'POST',
      url: '/api/build-deploy/load',
      headers: { 'content-type': 'text/plain' },
      payload: '{}',
    });
    expect(wrongType.statusCode).toBe(415);
    const extra = await inject({
      method: 'POST',
      url: '/api/build-deploy/load',
      payload: { ...reference, unexpected: true },
    });
    expect(extra.statusCode).toBe(422);
    expect((extra.json() as { errors: Array<{ code: string }> }).errors[0]?.code).toBe(
      'unrecognized_keys',
    );
    const badRevision = await inject({
      method: 'POST',
      url: '/api/build-deploy/load',
      payload: { path: reference.path, revision: 'short' },
    });
    expect(badRevision.statusCode).toBe(422);
  });

  it('reports a YAML syntax error from the project document', async () => {
    const file = path.join(workspace, 'broken-project.yaml');
    writeFileSync(file, 'policy: [1\n', 'utf8');
    const response = await inject({
      method: 'POST',
      url: '/api/build-deploy/load',
      payload: { path: file, revision: 'a'.repeat(64) },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { detail: string }).detail).toContain('外部修改');
  });
});

describe('shutdown', () => {
  it('records an interrupted build as stopped without requesting remote cancel', async () => {
    const local = await mkdtemp(path.join(tmpdir(), 'ab-build-api-stop-'));
    const file = await writeProject(local, 'project.yaml', { stateDir: './state' });
    mkdirSync(path.join(local, 'source'), { recursive: true });
    const app = await buildApp({
      config: null,
      stateDir: path.join(local, 'state'),
      host: '127.0.0.1',
      baseDir: local,
    });
    try {
      const loaded = await app.server.inject({
        method: 'POST',
        url: '/api/config/load',
        payload: { path: file },
      } as never);
      const revision = (loaded.json() as { revision: string }).revision;
      const saved = await app.server.inject({
        method: 'POST',
        url: '/api/build-deploy/save',
        payload: {
          path: file,
          revision,
          software_revision: null,
          software: [
            software({
              source_dir: 'source',
              build_command: 'echo running; sleep 30',
            }),
          ],
        },
      } as never);
      const softwareRevision = (saved.json() as { revision: string }).revision;
      const run = await app.server.inject({
        method: 'POST',
        url: '/api/build-deploy/run',
        payload: {
          path: file,
          revision,
          software_revision: softwareRevision,
          name: 'demo',
          action: 'build',
        },
      } as never);
      expect(run.statusCode).toBe(202);
      const value = run.json() as Record<string, unknown>;
      const id = String(value['id']);
      const deadline = Date.now() + 10_000;
      for (;;) {
        const live = (
          await app.server.inject({ method: 'GET', url: `/api/operations/${id}` } as never)
        ).json() as Record<string, unknown>;
        const outputs = (live['details'] as Record<string, unknown>)['outputs'] as Record<
          string,
          string
        >;
        if ((outputs['building'] ?? '').includes('running')) break;
        if (Date.now() > deadline) throw new Error('build did not start');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      await app.close();
    }
    const checkpoint = JSON.parse(
      readFileSync(
        path.join(local, 'state', 'build-deploy', workspaceKey(path.resolve(file)), 'latest.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    // A shutdown detaches the watcher: the operation is stopped, not cancelled.
    expect(checkpoint['status']).toBe('stopped');
    expect((checkpoint['details'] as Record<string, unknown>)['cancel_requested']).toBeUndefined();
    await rm(local, { recursive: true, force: true });
  });
});
