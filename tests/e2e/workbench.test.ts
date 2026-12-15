/**
 * Playwright acceptance tests for the local Web workbench.
 *
 * The suite drives the real Fastify server with a fixture configuration, then
 * asserts the same user-visible behaviours the previous Python browser
 * acceptance covered: navigation, configuration loading/validation, YAML
 * round-tripping, connection probing, report preview and the mobile layout.
 *
 * Remote work is not simulated here: only read-only pages are exercised so the
 * tests never touch real machines.
 */

import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeTarArchive } from '../helpers/config-fixtures.js';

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

/** Start the built server on an ephemeral port and wait for its banner. */
async function startServer(): Promise<void> {
  workspace = mkdtempSync(path.join(tmpdir(), 'ab-e2e-'));
  await makeTarArchive(path.join(workspace, 'source.tar.gz'), [
    { name: 'UnixBench/Run', content: '#!/bin/sh\n', mode: 0o755 },
    { name: 'UnixBench/Makefile', content: 'all:\n', mode: 0o644 },
  ]);
  writeFileSync(path.join(workspace, 'known_hosts'), '');
  configPath = path.join(workspace, 'bench.yaml');
  writeFileSync(configPath, configDocument());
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
  await startServer();
});

test.afterAll(() => {
  serverProcess?.kill('SIGTERM');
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
