/**
 * Playwright acceptance tests for the local Web workbench.
 *
 * The suite drives the real Fastify server with a fixture configuration, then
 * asserts the same user-visible behaviours the previous Python browser
 * acceptance covered: navigation, configuration loading/validation, YAML
 * round-tripping, connection probing, report preview and the mobile layout.
 *
 * Run controls use a loopback SSH server which only simulates job RPCs.
 */

import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Journal, Settings } from '../../src/performance/store.js';
import { startFakeModel } from '../helpers/performance-fixtures.js';
import { makeTarArchive } from '../helpers/config-fixtures.js';

import { machineFor, policyFor, startSshFixture } from '../helpers/ssh-fixture.js';

let serverProcess: ChildProcess | null = null;
let baseUrl = '';
let workspace = '';
let configPath = '';

function configDocument(): string {
  return [
    '# fixture configuration used by the browser acceptance tests',
    'version: 1',
    'policy:',
    '  state_dir: ./state',
    '  output_dir: ./results',
    'machines:',
    '  - id: server01',
    '    ssh:',
    '      host: 127.0.0.1',
    '      username: bench',
    '      known_hosts: known_hosts',
    '    systems:',
    '      - id: linux',
    '        boot_entry: "0001"',
    '      - id: rt',
    '        boot_entry: "0002"',
    'benchmarks:',
    '  - id: unixbench',
    '    type: unixbench',
    '    source_archive: source.tar.gz',
    '    warmup: true',
  ].join('\n');
}

async function initialize(): Promise<void> {
  workspace = mkdtempSync(path.join(tmpdir(), 'ab-e2e-'));
  await makeTarArchive(path.join(workspace, 'source.tar.gz'), [
    { name: 'UnixBench/Run', content: '#!/bin/sh\n', mode: 0o755 },
    { name: 'UnixBench/Makefile', content: 'all:\n', mode: 0o644 },
  ]);
  writeFileSync(path.join(workspace, 'known_hosts'), '');
  configPath = path.join(workspace, 'bench.yaml');
  writeFileSync(configPath, configDocument());
}

/** Restarting the web server must preserve the workspace and its run history. */
async function startServer(): Promise<void> {
  const port = 18000 + Math.floor(Math.random() * 2000);
  baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [
      path.join(process.cwd(), 'dist', 'cli', 'entry.js'),
      'web',
      '--config',
      configPath,
      '--state-dir',
      path.join(workspace, 'state'),
      '--port',
      String(port),
    ],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  serverProcess = child;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 30_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('AutoBench Web')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk);
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('server exited before listening'));
    });
  });
}

/**
 * The workbench always asks for a project on a fresh page; enter the fixture
 * configuration path and wait for the configuration page.
 */
async function openWorkbench(page: Page): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(baseUrl);
  const dialog = page.locator('#startup-dialog');
  if (await dialog.isVisible()) {
    await page.locator('#startup-directory').fill(workspace);
    await page.locator('#startup-filename').fill('bench.yaml');
    await page.locator('#startup-save').click();
  }
  await expect(page.locator('#page-config')).toBeVisible();
  expect(errors).toEqual([]);
}

test.beforeAll(async () => {
  await initialize();
  await startServer();
});

test.afterAll(async () => {
  if (serverProcess && serverProcess.exitCode === null && !serverProcess.killed) await stopServer();
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

test('opens the fixture configuration and switches pages', async ({ page }) => {
  await openWorkbench(page);
  const source = await page.locator('#yaml-editor').inputValue();
  expect(source).toContain('server01');
  expect(source).toContain('boot_entry');

  await page.getByRole('tab', { name: '运行记录' }).click();
  await expect(page.locator('#page-runs')).toBeVisible();
  await page.getByRole('tab', { name: '构建部署' }).click();
  await expect(page.locator('#page-build-deploy')).toBeVisible();
  await page.getByRole('tab', { name: '测试配置' }).click();
  await expect(page.locator('#page-config')).toBeVisible();
});

test('shows the final performance report, preserves the trace and downloads Markdown', async ({
  page,
}) => {
  await openWorkbench(page);
  const journal = new Journal(path.join(workspace, 'state'));
  const original = readFileSync(configPath, 'utf8');
  const model = await startFakeModel('report');
  try {
    journal.settings(new Settings({ api_key: 'local-test-key', base_url: model.url }), {
      save: true,
    });
    const loaded = await page.request.post(`${baseUrl}/api/config/load`, {
      data: { path: configPath },
    });
    const { revision } = (await loaded.json()) as { revision: string };
    const created = await page.request.post(`${baseUrl}/api/performance/tasks`, {
      data: {
        name: '报告验收',
        path: configPath,
        revision,
        systems: ['server01/linux', 'server01/rt'],
        target: 'server01/rt',
        benchmark: 'unixbench',
        goal: '提升 5%',
      },
    });
    expect(created.status()).toBe(201);
    const task = journal.load(((await created.json()) as { id: string }).id);
    task.phase = 'review';
    task.status = 'succeeded';
    task.iteration = 1;
    journal.record(task, 'proposal', { hypothesis: '减少重复查找' });
    journal.record(task, 'run', 'official-1');
    task.assessment = { iteration: 1, run_id: 'official-1', achieved: true, reason: '提升 6%' };
    task.final_report = '# 性能优化最终报告\n\n## 关键修改\n\n优化 cache.c <img src="x">';
    journal.save(task);
    // The browser and the completed task both reference the old project revision.
    writeFileSync(configPath, original.replace('warmup: true', 'warmup: false'));
    await page.getByRole('tab', { name: '性能工程' }).click();
    await page.getByRole('button', { name: '报告验收', exact: true }).click();
    const report = page.getByRole('region', { name: '性能优化最终报告' });
    await expect(report).toContainText('优化 cache.c');
    await expect(report.locator('img')).toHaveCount(0);
    const panels = page.locator('.perf-work .panel');
    await expect(panels).toHaveCount(3);
    await expect(panels.first()).toContainText(/目标评估.*提升 5%.*提升 6%.*正式运行.*official-1/s);
    await expect(panels.nth(1)).toContainText('工作记录');
    await expect(panels.last()).toContainText(/Agent 记忆.*优化方案与产物.*减少重复查找/s);
    await page.getByRole('button', { name: '执行轨迹', exact: true }).click();
    await expect(report).toBeHidden();
    await page.getByRole('button', { name: '最终报告', exact: true }).click();
    const pending = page.waitForEvent('download');
    await page.getByRole('link', { name: '下载 Markdown' }).click();
    const download = await pending;
    expect(readFileSync(await download.path(), 'utf8')).toBe(task.final_report);
    const input = page.getByRole('textbox', { name: '向 Agent 反馈' });
    await expect(input).toBeVisible();
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
    await input.fill('请重新生成报告，补充修改原理');
    await page.getByRole('button', { name: '发送消息' }).click();
    await expect(report).toContainText('优化查找路径', { timeout: 30000 });
    await expect(report).not.toContainText('优化 cache.c');
    const revised = page.waitForEvent('download');
    await page.getByRole('link', { name: '下载 Markdown' }).click();
    expect(readFileSync(await (await revised).path(), 'utf8')).toContain('优化查找路径');
    await input.fill('为什么这样修改？');
    await page.getByRole('button', { name: '发送消息' }).click();
    const chat = page.getByRole('region', { name: '工作记录会话' });
    await expect(chat).toContainText('为什么这样修改？');
    await expect.poll(() => model.requests.length, { timeout: 20000 }).toBe(3);
    expect(JSON.stringify(model.requests[2]!.body.messages)).toContain('请重新生成报告');
    await expect(page.getByRole('button', { name: '结束会话' })).toBeVisible({ timeout: 10000 });
    expect(journal.load(task.id).status).toBe('succeeded');
    expect(journal.load(task.id).report_revision).toBe(2);
    await input.fill('请按新配置继续优化');
    await page.getByRole('button', { name: '发送消息' }).click();
    await expect(page.getByText('继续优化前请核对配置')).toBeVisible({ timeout: 20000 });
    await expect(page.getByText(/预热.*开启 → 关闭/)).toBeVisible();
    await page.getByLabel('选择回答').selectOption({ label: '暂不优化，保留当前结果' });
    await page.getByRole('button', { name: '提交回答' }).click();
    await expect(page.getByRole('button', { name: '结束会话' })).toBeVisible({ timeout: 10000 });
    expect(journal.load(task.id).spec.revision).toBe(revision);
    expect(journal.load(task.id).final_report).toContain('优化查找路径');
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: '结束会话' }).click();
    await expect.poll(() => journal.load(task.id).status, { timeout: 15000 }).toBe('stopped');
  } finally {
    writeFileSync(configPath, original);
    await model.close();
  }
});

test('renders the configuration plan from the YAML source', async ({ page }) => {
  await openWorkbench(page);
  await expect
    .poll(async () => (await page.locator('#config-plan').innerText()).length)
    .toBeGreaterThan(0);
  const plan = await page.locator('#config-plan').innerText();
  expect(plan).toContain('server01');
});

test('round-trips the YAML source through the structured form', async ({ page }) => {
  await openWorkbench(page);
  const editor = page.locator('#yaml-editor');
  const original = await editor.inputValue();
  expect(original).toContain('server01');
  // Switch to the form view and back: the document must survive the round trip.
  await page.getByRole('tab', { name: '运行记录' }).click();
  await page.getByRole('tab', { name: '测试配置' }).click();
  await expect.poll(async () => editor.inputValue()).toBe(original);
});

test('walks the wizard forward from the configuration page', async ({ page }) => {
  await openWorkbench(page);
  const action = page.locator('#primary-action');
  await expect(action).toHaveText(/下一步|开始测试|检查配置|保存并检查/);
  await expect(page.locator('#config-plan')).toContainText('server01');
});

/** Validation runs through the same HTTP contract the page uses. */
test('validates the saved configuration and returns the source digest', async ({ page }) => {
  await openWorkbench(page);
  const loaded = await page.request.post(`${baseUrl}/api/config/load`, {
    data: { path: configPath },
  });
  expect(loaded.status()).toBe(200);
  const document = (await loaded.json()) as { revision: string };
  const validated = await page.request.post(`${baseUrl}/api/config/validate`, {
    data: { path: configPath, revision: document.revision },
  });
  expect(validated.status()).toBe(200);
  const body = (await validated.json()) as {
    valid: boolean;
    machines: number;
    benchmarks: Array<{ source_sha256: string; source_subdir: string }>;
    warnings: string[];
  };
  expect(body.valid).toBe(true);
  expect(body.machines).toBe(1);
  expect(body.benchmarks[0]?.source_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(body.benchmarks[0]?.source_subdir).toBe('UnixBench');
  expect(body.warnings.length).toBeGreaterThan(0);
});

test('serves static assets with security headers', async ({ page }) => {
  const response = await page.request.get(`${baseUrl}/static/app.js`);
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['content-security-policy']).toContain("default-src 'self'");
});

test('reports API errors in the shared envelope', async ({ page }) => {
  const response = await page.request.get(`${baseUrl}/api/runs/not-an-id`);
  expect(response.status()).toBe(422);
  const body = (await response.json()) as { detail: string; errors: unknown[] };
  expect(Array.isArray(body.errors)).toBe(true);
  expect(body.detail.length).toBeGreaterThan(0);
});

test('keeps the page responsive at a mobile width', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });
  await openWorkbench(page);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(2);
});

test('keeps the web process alive after an SSH handshake timeout', async ({ request }) => {
  // Accept TCP but never send an SSH identification line. Keep our side
  // open even if the client ends its write side before ssh2 times out.
  const peers = new Set<Socket>();
  const silent = createServer({ allowHalfOpen: true }, (socket) => {
    peers.add(socket);
    socket.resume();
  });
  await new Promise<void>((resolve, reject) => {
    silent.once('error', reject);
    silent.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = silent.address();
    if (!address || typeof address === 'string') throw new Error('missing test port');
    const started = await request.post(`${baseUrl}/api/connections/probe`, {
      data: {
        ssh: {
          host: '127.0.0.1',
          port: address.port,
          username: 'bench',
          agent: false,
          known_hosts: path.join(workspace, 'known_hosts'),
        },
        connect_timeout: 1,
      },
    });
    expect(started.status()).toBe(202);
    const { id } = (await started.json()) as { id: string };
    await expect
      .poll(async () => {
        const result = await request.get(`${baseUrl}/api/operations/${id}`);
        return (await result.json()) as unknown;
      })
      .toMatchObject({
        status: 'completed',
        result: {
          checks: [
            {
              id: 'connection',
              status: 'failed',
              message: expect.stringContaining('SSH 握手超时'),
            },
          ],
        },
      });
    expect(peers.size).toBe(1);
    expect((await request.get(baseUrl)).status()).toBe(200);
  } finally {
    silent.close();
    for (const socket of peers) socket.destroy();
  }
});

async function stopServer(): Promise<void> {
  const child = serverProcess!;
  child.kill('SIGTERM');
  await expect.poll(() => child.exitCode, { timeout: 8000 }).toBe(0);
}

for (const action of ['resume', 'cancel']) {
  test(`starts a job and handles ${action} through the workbench`, async ({ page }) => {
    const ssh = await startSshFixture({ simulateJobs: true });
    const starts = path.join(ssh.root, 'starts');
    try {
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 1,
          policy: { ...policyFor(path.join(workspace, 'state')), poll_interval: 0.2 },
          machines: [machineFor(ssh)],
          benchmarks: [
            {
              id: 'ub',
              type: 'unixbench',
              source_archive: path.join(workspace, 'source.tar.gz'),
              warmup: false,
              repetitions: 1,
            },
          ],
        }),
      );
      await openWorkbench(page);
      const primary = page.locator('#primary-action');
      for (let i = 0; i < 4; i++) {
        await expect(primary).toHaveText('下一步');
        await primary.click();
      }
      await expect(primary).toHaveText(/检查配置|保存并检查/);
      await primary.click();
      await expect(primary).toHaveText('开始测试');
      const created = page.waitForResponse(
        (r) => r.url().endsWith('/api/runs') && r.request().method() === 'POST',
      );
      await primary.click();
      const { run_id } = (await (await created).json()) as { run_id: string };
      const status = async () => {
        const response = await page.request.get(`${baseUrl}/api/runs/${run_id}`);
        return (await response.json()) as { status: string; controller_active: boolean };
      };
      await expect.poll(() => existsSync(starts), { timeout: 10000 }).toBe(true);
      if (action === 'resume') {
        await stopServer();
        await startServer();
        await openWorkbench(page);
        await expect.poll(status).toMatchObject({ status: 'paused', controller_active: false });
        await page.getByRole('tab', { name: '运行记录' }).click();
        await page.locator(`[data-history-control="open"][data-run="${run_id}"]`).click();
        await page.getByRole('button', { name: '恢复控制' }).click();
        await expect.poll(status).toMatchObject({ controller_active: true });
        writeFileSync(path.join(ssh.root, 'finish'), '');
      } else {
        await page.getByRole('button', { name: '取消运行' }).click();
      }
      await expect.poll(status, { timeout: 10000 }).toMatchObject({
        status: action === 'resume' ? 'succeeded' : 'cancelled',
        controller_active: false,
      });
      expect(readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      writeFileSync(configPath, configDocument());
      await ssh.stop();
      rmSync(ssh.workspace, { recursive: true, force: true });
    }
  });
}
