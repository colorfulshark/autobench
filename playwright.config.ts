import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

/**
 * The CI image installs a matching Chromium; developer machines may only have a
 * slightly older cached build, so an explicit executable path is honoured.
 */
function cachedChromium(): string | undefined {
  const explicit = process.env.AUTOBENCH_CHROMIUM_EXECUTABLE;
  if (explicit) return explicit;
  const root = path.join(homedir(), '.cache', 'ms-playwright');
  for (const version of ['chromium-1259', 'chromium-1258', 'chromium-1255']) {
    for (const layout of ['chrome-linux64', 'chrome-linux']) {
      const candidate = path.join(root, version, layout, 'chrome');
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const executablePath = cachedChromium();

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 120_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: executablePath === undefined ? {} : { executablePath },
  },
});
