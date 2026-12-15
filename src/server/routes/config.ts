/** Configuration editing, validation, and inspection routes. */

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { inspectArchive, loadConfigText, type Config } from '../../core/config/index.js';
import { ConfigurationFieldError } from '../../shared/errors.js';
import type { AppContext } from '../app.js';
import {
  documentBody,
  parseBody,
  pathBody,
  renderBody,
  saveBody,
  savedBody,
  sendJson,
} from './helpers.js';
import { parseDocument, renderDocument } from '../services/config-files.js';
import { validateConfig as selectConfig } from '../services/state.js';

export interface RuntimeInfo {
  version: string;
  listenHost: string;
  config: string | null;
  schema: unknown;
}

export const TEMPLATE = `version: 1
policy:
  state_dir: ~/.local/state/autobench
  output_dir: ./results
machines:
  - id: server01
    ssh:
      host: 192.0.2.10
      username: bench
      known_hosts: ~/.ssh/known_hosts
      client_keys: []
      agent: true
    systems:
      - id: linux
        boot_entry: "0001"
benchmarks:
  - id: unixbench
    type: unixbench
    source_archive: ./sources/unixbench.tar.gz
    warmup: true
`;

export function registerConfigRoutes(
  server: FastifyInstance,
  context: AppContext,
  runtime: RuntimeInfo,
): void {
  /** Load and validate a saved document, optionally inspecting archives. */
  const saved = async (
    body: { path: string; revision: string },
    options: { checkSources?: boolean } = {},
  ): Promise<Config> => {
    const document = await context.files.load(body.path, body.revision);
    context.remember(document.document);
    const parsed = await loadConfigText(document.text, document.path, {
      checkSources: false,
    });
    if (options.checkSources !== false) {
      for (const [index, benchmark] of parsed.benchmarks.entries()) {
        try {
          await inspectArchive(benchmark);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const field = message.includes('source_subdir')
            ? 'source_subdir'
            : message.includes('checksum')
              ? 'source_sha256'
              : 'source_archive';
          throw new ConfigurationFieldError(message, ['benchmarks', index, field], 'source');
        }
      }
    }
    return parsed;
  };

  server.get('/api/info', async (_request, reply) => {
    await sendJson(reply, {
      version: runtime.version,
      listen_host: runtime.listenHost,
      config:
        runtime.config === null
          ? null
          : path.resolve(
              path.isAbsolute(runtime.config)
                ? runtime.config
                : path.join(context.files.baseDir, runtime.config),
            ),
      state_dir: context.defaultState,
      base_dir: context.files.baseDir,
      schema: runtime.schema,
      template: TEMPLATE,
    });
  });

  server.post('/api/config/load', async (request, reply) => {
    const body = parseBody(pathBody, request);
    const value = await context.files.load(body.path);
    context.remember(value.document);
    await sendJson(reply, value);
  });

  server.get('/api/files', async (request, reply) => {
    const query = request.query as { path?: string };
    let directory = context.files.path(query.path ?? context.files.baseDir);
    try {
      if ((await stat(directory)).isFile()) directory = path.dirname(directory);
      if (!(await stat(directory)).isDirectory()) throw new Error('not a directory');
    } catch {
      throw Object.assign(new Error('目录不存在，请输入已有服务器目录'), { code: 'ENOENT' });
    }
    const entries: Array<{ name: string; path: string; type: 'directory' | 'file' }> = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      try {
        if (!entry.isDirectory() && !entry.isFile()) continue;
        entries.push({
          name: entry.name,
          path: path.join(directory, entry.name),
          type: entry.isDirectory() ? 'directory' : 'file',
        });
      } catch {
        // Unreadable entries are simply not listed.
      }
    }
    entries.sort((left, right) => {
      const leftDirectory = left.type === 'directory' ? 0 : 1;
      const rightDirectory = right.type === 'directory' ? 0 : 1;
      if (leftDirectory !== rightDirectory) return leftDirectory - rightDirectory;
      return left.name.toLowerCase().localeCompare(right.name.toLowerCase());
    });
    await sendJson(reply, {
      path: directory,
      parent: path.dirname(directory),
      entries,
    });
  });

  server.post('/api/config/parse', async (request, reply) => {
    const body = parseBody(documentBody, request);
    await sendJson(reply, { document: parseDocument(body.text) });
  });

  server.post('/api/config/render', async (request, reply) => {
    const body = parseBody(renderBody, request);
    const text = renderDocument(body.document);
    await sendJson(reply, { text, document: parseDocument(text) });
  });

  server.post('/api/config/save', async (request, reply) => {
    const body = parseBody(saveBody, request);
    const value = await context.files.save(body.path, body.text, body.revision ?? null);
    context.remember(value.document);
    await sendJson(reply, value);
  });

  server.post('/api/config/validate', async (request, reply) => {
    const body = parseBody(savedBody, request);
    const parsed = selectConfig(await saved(body));
    await sendJson(reply, {
      valid: true,
      machines: parsed.machines.length,
      state_dir: parsed.policy.state_dir,
      benchmarks: parsed.benchmarks.map((benchmark) => ({
        id: benchmark.id,
        source_sha256: benchmark.source_sha256,
        source_subdir: benchmark.source_subdir,
      })),
      warnings: ['UnixBench 可能覆盖 LANG；UB_RESULTDIR 由 AutoBench 管理。'],
    });
  });
}
