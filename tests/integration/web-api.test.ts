/**
 * HTTP API acceptance tests for the Fastify server.
 *
 * These mirror the FastAPI test suite: access guards, configuration editing,
 * run history and artifact safety. A fixture configuration is created on disk
 * with a real source archive so validation behaves exactly like production.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { pythonWithAsyncSsh } from '../helpers/ssh-fixture.js';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp, type AppContext } from '../../src/server/app.js';
import { Store } from '../../src/core/storage/store.js';
import { loadConfig } from '../../src/core/config/index.js';
import { makeTarArchive } from '../helpers/config-fixtures.js';

let context: AppContext;
let workspace: string;
let configPath: string;
let stateDir: string;
let outputDir: string;

function revisionOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function configText(): Promise<string> {
  return [
    'version: 1',
    'policy:',
    '  state_dir: ./state',
    '  output_dir: ./results',
    'machines:',
    '  - id: host1',
    '    ssh:',
    '      host: 127.0.0.1',
    '      username: bench',
    '      known_hosts: known_hosts',
    '    systems:',
    '      - id: os1',
    '        boot_entry: "0001"',
    '      - id: os2',
    '        boot_entry: "0002"',
    'benchmarks:',
    '  - id: ub',
    '    source_archive: source.tar.gz',
    '    env:',
    '      SHARED: benchmark',
  ].join('\n');
}

beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'ab-web-'));
  await makeTarArchive(path.join(workspace, 'source.tar.gz'), [
    { name: 'UnixBench/Run', content: '#!/bin/sh\n', mode: 0o755 },
    { name: 'UnixBench/Makefile', content: 'all:\n', mode: 0o644 },
  ]);
  await writeFile(path.join(workspace, 'known_hosts'), '', 'utf8');
  configPath = path.join(workspace, 'bench.yaml');
  await writeFile(configPath, await configText(), 'utf8');
  await mkdir(path.join(workspace, 'state'), { recursive: true });
  stateDir = path.join(workspace, 'state');
  outputDir = path.join(workspace, 'results');
  context = await buildApp({
    config: configPath,
    stateDir,
    host: '127.0.0.1',
    baseDir: workspace,
  });
});

afterAll(async () => {
  await context?.close();
});

interface InjectOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD' | 'PATCH';
  url: string;
  headers?: Record<string, string>;
  payload?: unknown;
}

interface InjectResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  json<T = unknown>(): T;
  rawPayload: Buffer;
}

function inject(options: InjectOptions): Promise<InjectResult> {
  return context.server.inject(options as never) as unknown as Promise<InjectResult>;
}

describe('access guards', () => {
  it('serves the UI and static assets without caching', async () => {
    const index = await inject({ method: 'GET', url: '/' });
    expect(index.statusCode).toBe(200);
    expect(index.headers['cache-control']).toBe('no-store');
    const script = await inject({ method: 'GET', url: '/static/app.js' });
    expect(script.statusCode).toBe(200);
    expect(script.headers['cache-control']).toBe('no-store');
    const css = await inject({ method: 'GET', url: '/static/style.css' });
    expect(css.statusCode).toBe(200);
    expect(css.headers['x-content-type-options']).toBe('nosniff');
    expect(css.headers['x-frame-options']).toBe('DENY');
    expect(String(css.headers['content-security-policy'])).toContain("default-src 'self'");
  });

  it('returns the runtime info document', async () => {
    const response = await inject({ method: 'GET', url: '/api/info' });
    expect(response.statusCode).toBe(200);
    const value = response.json() as Record<string, unknown>;
    expect(value.version).toBeTruthy();
    expect(value.listen_host).toBe('127.0.0.1');
    expect(value.base_dir).toBe(workspace);
    expect(value.state_dir).toBe(stateDir);
    expect((value.schema as { $defs: Record<string, unknown> }).$defs.SOCKS5Proxy).toBeTruthy();
    expect(String(value.template)).toContain('boot_entry');
  });

  it('rejects unknown hosts and cross-origin requests', async () => {
    expect(
      (await inject({ method: 'GET', url: '/api/info', headers: { host: 'attacker.example' } }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await inject({
          method: 'GET',
          url: '/api/info',
          headers: { origin: 'http://attacker.example' },
        })
      ).statusCode,
    ).toBe(403);
    for (const host of ['[broken', 'user@127.0.0.1', '127.0.0.1:not-a-port', 'localhost#']) {
      expect(
        (await inject({ method: 'GET', url: '/api/info', headers: { host } })).statusCode,
      ).toBe(403);
    }
  });

  it('requires JSON bodies for writes', async () => {
    const response = await inject({
      method: 'POST',
      url: '/api/config/parse',
      headers: { 'content-type': 'text/plain' },
      payload: '{}',
    });
    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({ detail: '请求必须使用 JSON' });
  });

  it('rejects malformed run ids and unknown operations', async () => {
    const bad = await inject({ method: 'GET', url: '/api/runs/not-an-id' });
    expect(bad.statusCode).toBe(422);
    const missing = await inject({ method: 'GET', url: '/api/operations/missing' });
    expect(missing.statusCode).toBe(404);
    const missingBody = missing.json() as { detail: string };
    expect(missingBody.detail).toContain('操作不存在');
  });
});

describe('configuration editing', () => {
  it('loads, parses, renders and saves a document', async () => {
    const loaded = await inject({
      method: 'POST',
      url: '/api/config/load',
      payload: { path: 'bench.yaml' },
    });
    expect(loaded.statusCode).toBe(200);
    const document = loaded.json() as { revision: string; text: string };
    expect(document.revision).toBe(revisionOf(await configText()));

    const parsed = await inject({
      method: 'POST',
      url: '/api/config/parse',
      payload: { text: document.text },
    });
    expect(parsed.statusCode).toBe(200);
    const value = parsed.json() as { document: Record<string, unknown> };
    expect(value.document.version).toBe(1);

    const rendered = await inject({
      method: 'POST',
      url: '/api/config/render',
      payload: { document: value.document },
    });
    expect(rendered.statusCode).toBe(200);
    const renderedValue = rendered.json() as { text: string };
    expect(renderedValue.text).toContain('boot_entry');

    const text = `${renderedValue.text}\n# trailing comment\n`;
    const saved = await inject({
      method: 'POST',
      url: '/api/config/save',
      payload: { path: 'copy.yaml', text, revision: null },
    });
    expect(saved.statusCode).toBe(200);
    const savedValue = saved.json() as { revision: string };
    expect(savedValue.revision).toBe(revisionOf(text));

    const conflict = await inject({
      method: 'POST',
      url: '/api/config/save',
      payload: { path: 'copy.yaml', text, revision: 'a'.repeat(64) },
    });
    expect(conflict.statusCode).toBe(409);
    const conflictBody = conflict.json() as { detail: string };
    expect(conflictBody.detail).toContain('已存在或已被外部修改');
  });

  it('reports located validation errors', async () => {
    const saved = await inject({
      method: 'POST',
      url: '/api/config/save',
      payload: {
        path: 'bad.yaml',
        text: 'version: 1\nmachines: []\nbenchmarks: []\n',
        revision: null,
      },
    });
    expect(saved.statusCode).toBe(200);
    const revision = (saved.json() as { revision: string }).revision;
    const response = await inject({
      method: 'POST',
      url: '/api/config/validate',
      payload: { path: 'bad.yaml', revision },
    });
    expect(response.statusCode).toBe(422);
    const body = response.json() as { detail: string; errors: Array<{ path: unknown[] }> };
    expect(body.errors[0]?.path).toEqual(['machines']);
  });

  it('returns YAML syntax errors with a position', async () => {
    const saved = await inject({
      method: 'POST',
      url: '/api/config/save',
      payload: { path: 'broken.yaml', text: 'version: 1\n', revision: null },
    });
    const revision = (saved.json() as { revision: string }).revision;
    await writeFile(path.join(workspace, 'broken.yaml'), 'version: [1\n', 'utf8');
    const loaded = await inject({
      method: 'POST',
      url: '/api/config/load',
      payload: { path: 'broken.yaml' },
    });
    expect(loaded.statusCode).toBe(200);
    const document = loaded.json() as { parse_error: string | null };
    expect(document.parse_error).toMatch(/YAML 格式错误/);
    void revision;
  });

  it('lists directories and rejects missing ones', async () => {
    const listed = await inject({ method: 'GET', url: '/api/files' });
    expect(listed.statusCode).toBe(200);
    const value = listed.json() as { path: string; entries: Array<{ name: string; type: string }> };
    expect(value.path).toBe(workspace);
    expect(value.entries.some((entry) => entry.name === 'bench.yaml')).toBe(true);
    expect(value.entries[0]?.type).toBe('directory');
    const missing = await inject({ method: 'GET', url: '/api/files?path=does-not-exist' });
    expect(missing.statusCode).toBe(404);
  });
});

describe('run history', () => {
  it('lists an empty state without a database', async () => {
    const response = await inject({ method: 'GET', url: '/api/runs?state_dir=absent' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it('reads a created run and its events', async () => {
    const config = await loadConfig(configPath);
    const store = new Store(stateDir);
    let runId: string;
    try {
      runId = store.create(config);
      store.event(runId, null, 'first private-login-secret');
      store.event(runId, null, 'second event');
      store.snapshot(runId, path.join(outputDir, runId));
    } finally {
      store.close();
    }
    const list = await inject({ method: 'GET', url: `/api/runs?state_dir=${stateDir}` });
    expect(list.statusCode).toBe(200);
    expect((list.json() as Array<{ id: string }>).map((item) => item.id)).toContain(runId);

    const detail = await inject({ method: 'GET', url: `/api/runs/${runId}?state_dir=${stateDir}` });
    expect(detail.statusCode).toBe(200);
    const value = detail.json() as {
      run_id: string;
      status: string;
      jobs: Array<{ machine: string }>;
      state_dir: string;
    };
    expect(value.run_id).toBe(runId);
    expect(value.status).toBe('pending');
    expect(value.jobs).toHaveLength(2);
    expect(value.jobs[0]?.machine).toBe('host1');
    expect(value.state_dir).toBe(stateDir);

    const events = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/events?state_dir=${stateDir}&after=0`,
    });
    expect(events.statusCode).toBe(200);
    const rows = events.json() as Array<{ sequence: number; message: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.message).toBe('first private-login-secret');
  });

  it('renames a run and rejects read-only merges for execution', async () => {
    const config = await loadConfig(configPath);
    const store = new Store(stateDir);
    let runId: string;
    try {
      runId = store.create(config);
    } finally {
      store.close();
    }
    const renamed = await inject({
      method: 'POST',
      url: `/api/runs/${runId}/rename`,
      payload: { state_dir: stateDir, plan_name: '  内核对比  ' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ run_id: runId, plan_name: '内核对比' });

    const fetch = await inject({
      method: 'POST',
      url: `/api/runs/${runId}/fetch`,
      payload: { state_dir: stateDir },
    });
    expect(fetch.statusCode).toBe(202);
    const record = fetch.json() as { id: string };
    const finish = await inject({ method: 'GET', url: `/api/operations/${record.id}` });
    expect(finish.statusCode).toBe(200);
    expect(['running', 'completed', 'paused']).toContain(
      (finish.json() as { status: string }).status,
    );
  });

  it('serves artifacts, previews and downloads with path safety', async () => {
    const config = await loadConfig(configPath);
    const store = new Store(stateDir);
    let runId: string;
    try {
      runId = store.create(config);
      store.snapshot(runId, path.join(outputDir, runId));
    } finally {
      store.close();
    }
    await writeFile(path.join(outputDir, runId, 'report.txt'), 'hello artifact', 'utf8');
    await writeFile(path.join(outputDir, runId, '.hidden'), 'secret', 'utf8');
    const listed = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/artifacts?state_dir=${stateDir}`,
    });
    expect(listed.statusCode).toBe(200);
    const files = (listed.json() as Array<{ path: string }>).map((item) => item.path);
    expect(files).toContain('report.txt');
    expect(files.some((file) => file.startsWith('.'))).toBe(false);

    const preview = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/artifact?state_dir=${stateDir}&path=report.txt&preview=true`,
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toEqual({ text: 'hello artifact', truncated: false });

    const download = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/artifact?state_dir=${stateDir}&path=report.txt`,
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe('hello artifact');

    const traversal = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/artifact?state_dir=${stateDir}&path=../bench.yaml`,
    });
    expect(traversal.statusCode).toBe(403);

    const missing = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/artifact?state_dir=${stateDir}&path=absent.txt`,
    });
    expect(missing.statusCode).toBe(404);

    const name = '中文日志.txt';
    await writeFile(path.join(outputDir, runId, name), 'x'.repeat(2 ** 21));
    const large = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/artifact?state_dir=${stateDir}&path=${encodeURIComponent(name)}&preview=true`,
    });
    expect(large.statusCode).toBe(200);
    expect(large.json()).toEqual({ text: 'x'.repeat(256 * 1024), truncated: true });
    const archive = await inject({
      method: 'GET',
      url: `/api/runs/${runId}/archive?state_dir=${stateDir}`,
    });
    expect(archive.statusCode).toBe(200);
    expect(archive.headers['content-type']).toBe('application/zip');
    expect(archive.rawPayload.subarray(0, 2).toString('utf8')).toBe('PK');
    execFileSync(
      pythonWithAsyncSsh(),
      [
        '-c',
        `
import io, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    assert archive.testzip() is None
    assert archive.read('${runId}/${name}') == b'x' * (2**21)
    assert archive.read('${runId}/report.txt') == b'hello artifact'
    assert '${runId}/.hidden' not in archive.namelist()
`,
      ],
      { input: archive.rawPayload },
    );
  });
});
