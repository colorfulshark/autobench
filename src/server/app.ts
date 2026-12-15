/**
 * Fastify application factory.
 *
 * Mirrors the FastAPI app: access middleware, the same static assets, the same
 * JSON error envelope and a graceful shutdown that detaches operations without
 * cancelling remote systemd jobs.
 */

import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { loadConfig, type Config } from '../core/config/index.js';
import { ConfigFiles } from './services/config-files.js';
import { Operations } from './services/operations.js';
import { accessMiddleware, securityHeaders } from './middleware/access.js';
import { installErrorHandler } from './middleware/errors.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerOperationsRoutes } from './routes/operations.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerInspectionRoutes } from './routes/inspections.js';
import { registerBuildRoutes } from './routes/build.js';
import { registerPerformanceRoutes, type PerformanceRuntime } from './routes/performance.js';
import { VERSION } from '../version.js';
import configSchema from './schema/config-schema.json' with { type: 'json' };

export interface AppOptions {
  config: string | null;
  stateDir: string;
  host: string;
  baseDir?: string;
  logger?: boolean;
  /** Test seam: replace the performance harness/build wiring with fakes. */
  performanceRuntime?: PerformanceRuntime;
}

export interface AppContext {
  server: FastifyInstance;
  files: ConfigFiles;
  operations: Operations;
  defaultState: string;
  secrets: Set<string>;
  clean(value: unknown): unknown;
  remember(value: unknown): void;
  close(): Promise<void>;
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC_DIR = path.join(PACKAGE_ROOT, 'public');

/** Collect passwords from any remembered document for log/report redaction. */
export function createContextScrubber(): {
  remember(value: unknown): void;
  clean(value: unknown): unknown;
} {
  const secrets = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    for (const [key, item] of Object.entries(value)) {
      if (key === 'password' && typeof item === 'string' && item) secrets.add(item);
      else visit(item);
    }
  };
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') {
      let text = value;
      for (const secret of [...secrets].sort((left, right) => right.length - left.length)) {
        text = text.split(secret).join('********');
      }
      return text;
    }
    if (Array.isArray(value)) return value.map((item) => redact(item));
    if (typeof value === 'object' && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = redact(item);
      return out;
    }
    return value;
  };
  return {
    remember(value: unknown): void {
      visit(value);
    },
    clean(value: unknown): unknown {
      return redact(value);
    },
  };
}

export async function buildApp(options: AppOptions): Promise<AppContext> {
  const scrubber = createContextScrubber();
  const files = new ConfigFiles(options.baseDir ?? process.cwd());
  const defaultState = files.path(options.stateDir);
  const scrub = (value: unknown): unknown => scrubber.clean(value);
  const remember = (value: unknown): void => scrubber.remember(value);
  const operations = new Operations(scrub);
  const server = Fastify({ logger: options.logger ?? false, bodyLimit: 16 * 1024 * 1024 });
  server.addHook('onRequest', accessMiddleware({ listenHost: options.host }));
  server.addHook('onSend', securityHeaders);
  installErrorHandler(server, scrub);
  await server.register(fastifyStatic, {
    root: PUBLIC_DIR,
    prefix: '/static/',
    // Disable the plugin's own cache header so the middleware value wins.
    cacheControl: false,
  });

  const context: AppContext = {
    server,
    files,
    operations,
    defaultState,
    secrets: new Set(),
    clean: scrub,
    remember,
    close: async () => {
      await operations.stop();
      await server.close();
    },
  };

  server.get('/', async (_request, reply) => {
    await reply.type('text/html; charset=utf-8').sendFile('index.html');
  });
  server.get('/favicon.ico', async (_request, reply) => reply.status(204).send());

  const runtime = {
    version: VERSION,
    listenHost: options.host,
    config: options.config,
    schema: configSchema,
  };
  const stopPerformance = registerPerformanceRoutes(server, context, {
    ...(options.performanceRuntime !== undefined ? { runtime: options.performanceRuntime } : {}),
  });
  const baseClose = (): Promise<void> => context.operations.stop().then(() => server.close());
  context.close = async () => {
    await stopPerformance();
    await baseClose();
  };
  registerConfigRoutes(server, context, runtime);
  registerOperationsRoutes(server, context);
  registerInspectionRoutes(server, context);
  registerRunRoutes(server, context);
  registerBuildRoutes(server, context);
  return context;
}

/** Boot the HTTP server and resolve once it is listening. */
export async function startServer(
  options: AppOptions & { port: number; openBrowser: boolean },
): Promise<void> {
  const address = options.host;
  const browserHost = address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address;
  const authority = (value: string): string => (value.includes(':') ? `[${value}]` : value);
  const app = await buildApp(options);
  await app.server.listen({ host: address, port: options.port });
  process.stdout.write(`AutoBench Web: http://${authority(address)}:${options.port}\n`);
  if (address === '0.0.0.0' || address === '::') {
    process.stdout.write(`Local URL: http://${authority(browserHost)}:${options.port}\n`);
  }
  process.stdout.write('Remote jobs survive controller exit; use resume to reconnect.\n');
  if (options.openBrowser) {
    const { spawn } = await import('node:child_process');
    const url = `http://${authority(browserHost)}:${options.port}`;
    setTimeout(() => {
      try {
        spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
          stdio: 'ignore',
          detached: true,
        }).unref();
      } catch {
        // A headless host simply has no browser to open.
      }
    }, 800);
  }
  const shutdown = async (): Promise<void> => {
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  if (!existsSync(PUBLIC_DIR)) {
    process.stderr.write(`warning: static assets not found at ${PUBLIC_DIR}\n`);
  }
  // Keep the process alive until a signal arrives.
  await new Promise<void>(() => undefined);
}

/**
 * Bind addresses must be literal IPv4/IPv6 addresses, matching the previous
 * `ip_address(host)` validation. Hostnames are rejected before listening.
 */
export function normalizeListenAddress(host: string): string {
  const address = host.trim();
  if (!address || isIP(address) === 0) {
    throw new Error(`invalid listen address: ${host}`);
  }
  // `ip_address` prints the canonical compressed form (for example 2001:db8::1).
  return isIP(address) === 6 ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address;
}

/** Load the initial configuration when the CLI passed one. */
export async function initialConfig(file: string | null): Promise<Config | null> {
  if (file === null) return null;
  return loadConfig(file, { checkSources: false });
}
