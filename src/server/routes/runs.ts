/**
 * Run history, events, reports, artifacts and downloads.
 *
 * Every path is validated against the frozen output directory before use, and
 * only regular files below it are ever served.
 */

import { createReadStream, existsSync, mkdtempSync, rmSync, statSync, lstatSync } from 'node:fs';
import { readdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { resultPath } from '../../core/artifacts/index.js';
import { UnsafeArtifactPath } from '../../shared/errors.js';
import { RUN_ID_PATTERN } from '../../core/storage/store.js';
import type { AppContext } from '../app.js';
import { HttpError, NotFoundError } from '../middleware/errors.js';
import { executeRun, runStatus } from '../services/state.js';
import { parseBody, runIdSchema, sendJson } from './helpers.js';
import * as historyActive from '../services/history-active.js';

const eventsQuery = z.object({
  state_dir: z.string().optional(),
  after: z.coerce.number().int().min(0).default(0),
});

const reportQuery = z.object({
  state_dir: z.string().optional(),
  baseline: z.string().nullable().optional(),
  aggregation: z.enum(['mean', 'median']).default('mean'),
  metric: z.enum(['index', 'result']).default('index'),
});

const artifactQuery = z.object({
  state_dir: z.string().optional(),
  path: z.string(),
  preview: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => value === true || value === 'true' || value === '1'),
});

interface ReportsModule {
  buildReport: (
    runId: string,
    config: unknown,
    jobs: unknown,
    root: string,
    baseline: string | null,
    options: { aggregation: 'mean' | 'median'; metric: 'index' | 'result' },
  ) => Promise<unknown>;
  reportWorkbook?: (report: unknown) => Promise<Buffer>;
}

export function registerRunRoutes(server: FastifyInstance, context: AppContext): void {
  // Report generation needs the ported report module; it is registered lazily so
  // the server still starts if only part of the migration is built.
  // The module specifier stays dynamic so the server can start even before the
  // report bundle exists (the route then returns 503 instead of crashing).
  const REPORT_MODULE = '../../reports/index.js';

  const reportModule = async (): Promise<ReportsModule | null> => {
    try {
      return (await import(REPORT_MODULE)) as ReportsModule;
    } catch {
      return null;
    }
  };

  const storeAt = async (stateDir: string | null | undefined) => {
    const { Store } = await import('../../core/storage/store.js');
    const directory = context.files.path(stateDir ?? context.defaultState);
    if (!existsSync(path.join(directory, 'state.sqlite3'))) {
      throw new NotFoundError('此状态目录中没有运行数据库');
    }
    return new Store(directory);
  };

  const withStore = async <T>(
    stateDir: string | null | undefined,
    operation: (store: Awaited<ReturnType<typeof storeAt>>) => Promise<T> | T,
  ): Promise<T> => {
    const store = await storeAt(stateDir);
    try {
      return await operation(store);
    } finally {
      store.close();
    }
  };

  const resultRoot = async (
    runId: string,
    stateDir: string | null | undefined,
  ): Promise<string> => {
    const root = await withStore(stateDir, (store) => store.resultDirectory(runId));
    let current = path.dirname(root);
    for (;;) {
      try {
        if (lstatSync(current).isSymbolicLink()) {
          throw new HttpError(403, '结果目录不允许经过符号链接');
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    try {
      if (lstatSync(root).isSymbolicLink()) throw new HttpError(403, '结果目录不允许使用符号链接');
    } catch (error) {
      if (error instanceof HttpError) throw error;
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(root).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) throw new NotFoundError('结果尚未回收');
    return root;
  };

  const artifact = (root: string, name: string): string => {
    const selected = resultPath(root, name);
    let isFile = false;
    try {
      isFile = statSync(selected).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new NotFoundError('产物不存在');
    return selected;
  };

  const listArtifacts = async (root: string): Promise<Array<{ path: string; size: number }>> => {
    const result: Array<{ path: string; size: number }> = [];
    const walk = async (directory: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(root, absolute).split(path.sep).join('/');
        if (relative.split('/').some((part) => part.startsWith('.'))) continue;
        if (entry.isDirectory()) {
          await walk(absolute);
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const checked = artifact(root, relative);
          result.push({ path: relative, size: statSync(checked).size });
        } catch (error) {
          if (!(error instanceof NotFoundError) && !(error instanceof UnsafeArtifactPath))
            throw error;
        }
      }
    };
    await walk(root);
    result.sort((left, right) => left.path.localeCompare(right.path));
    return result;
  };

  server.get('/api/runs', async (request, reply) => {
    const query = request.query as { state_dir?: string };
    const directory = context.files.path(query.state_dir ?? context.defaultState);
    if (!existsSync(path.join(directory, 'state.sqlite3'))) {
      await sendJson(reply, []);
      return;
    }
    const history = await import('../../core/history/index.js');
    const { Store } = await import('../../core/storage/store.js');
    const store = new Store(directory);
    try {
      await history.recover(store);
      const runs = store.runs();
      for (const item of runs) {
        const key = `${String(store.directory)}:${item.id}`;
        const eligible =
          !context.operations.hasActiveKey(key) &&
          !historyActive.isBusy(historyActive.keyFor(String(store.directory), item.id)) &&
          history.allowed(store, item.id, item.status);
        Object.assign(item, { can_delete: eligible, can_merge: eligible });
      }
      await sendJson(reply, runs);
    } finally {
      store.close();
    }
  });

  server.post('/api/runs', async (request, reply) => {
    const body = parseBody(z.object({ path: z.string().min(1), revision: z.string() }), request);
    const document = await context.files.load(body.path, body.revision);
    context.remember(document.document);
    const { loadConfigText, inspectArchive } = await import('../../core/config/index.js');
    const parsed = await loadConfigText(document.text, document.path, { checkSources: false });
    for (const benchmark of parsed.benchmarks) await inspectArchive(benchmark);
    const { createRun } = await import('../services/state.js');
    const runId = createRun(parsed);
    const directory = parsed.policy.state_dir;
    const operation = context.operations.start({
      kind: 'run',
      runId,
      key: `${directory}:${runId}`,
      factory: (signal) => executeRun(runId, directory, { signal }),
    });
    await sendJson(reply, { run_id: runId, state_dir: directory, operation }, 202);
  });

  server.post('/api/runs/merge', async (request, reply) => {
    const body = parseBody(
      z.object({
        state_dir: z.string(),
        run_ids: z.array(runIdSchema).min(2),
      }),
      request,
    );
    if (new Set(body.run_ids).size !== body.run_ids.length) {
      throw new HttpError(422, '请选择不同的运行记录');
    }
    const directory = context.files.path(body.state_dir);
    const history = await import('../../core/history/index.js');
    const keys = body.run_ids.map((runId) => historyActive.keyFor(directory, runId));
    await historyActive.reserve(keys, context.operations);
    try {
      const result = await withStore(directory, async (store) => {
        for (const runId of body.run_ids) {
          const row = store.run(runId);
          context.remember(JSON.parse(row.config));
        }
        const merged = await history.merge(store, body.run_ids, (value) =>
          String(context.clean(value)),
        );
        return { run_id: merged, state_dir: store.directory };
      });
      await sendJson(reply, result, 201);
    } finally {
      historyActive.unreserve(keys);
    }
  });

  server.get('/api/runs/:runId', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    if (!RUN_ID_PATTERN.test(runId)) {
      throw new HttpError(422, 'invalid run id');
    }
    const query = request.query as { state_dir?: string };
    const result = await withStore(query.state_dir, async (store) => {
      context.remember(JSON.parse(store.run(runId).config));
      const status = runStatus(store, runId);
      const output: Record<string, unknown> = { ...status };
      output.plan_name = store.runPlanName(runId);
      output.state_dir = store.directory;
      output.controller_active = await controllerActive(store, runId);
      output.jobs = status.jobs.map((job) => ({
        ...job,
        reason: context.clean(job.reason ?? null) as string | null,
      }));
      const history = await import('../../core/history/index.js');
      const key = historyActive.keyFor(String(store.directory), runId);
      const eligible =
        !output.controller_active &&
        !context.operations.hasActiveKey(key) &&
        !historyActive.isBusy(key) &&
        history.allowed(store, runId, status.status);
      output.can_delete = eligible;
      output.can_merge = eligible;
      return output;
    });
    await sendJson(reply, result);
  });

  server.post('/api/runs/:runId/delete', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const body = parseBody(z.object({ state_dir: z.string() }), request);
    const directory = context.files.path(body.state_dir);
    const history = await import('../../core/history/index.js');
    const keys = [historyActive.keyFor(directory, runId)];
    await historyActive.reserve(keys, context.operations);
    try {
      const result = await withStore(directory, (store) => history.deleteRun(store, runId));
      await sendJson(reply, result);
    } finally {
      historyActive.unreserve(keys);
    }
  });

  server.post('/api/runs/:runId/rename', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const body = parseBody(
      z.object({ state_dir: z.string(), plan_name: z.string().nullable() }),
      request,
    );
    const planName = normalizePlanName(body.plan_name);
    await withStore(body.state_dir, async (store) => {
      store.renameRun(runId, planName);
    });
    await sendJson(reply, { run_id: runId, plan_name: planName });
  });

  server.post('/api/runs/:runId/:action', async (request, reply) => {
    const { runId, action } = request.params as { runId: string; action: string };
    if (!['resume', 'fetch', 'cancel'].includes(action)) {
      throw new NotFoundError('unknown action');
    }
    const body = parseBody(z.object({ state_dir: z.string() }), request);
    let directory = '';
    let scheduled = 'start';
    await withStore(body.state_dir, async (store) => {
      const row = store.run(runId);
      directory = store.directory;
      if (row.status === 'merged') throw new HttpError(409, '合并记录是只读快照');
      store.requireExecutable(runId);
      context.remember(JSON.parse(row.config));
      if (action === 'cancel') {
        store.requestCancel(runId);
        const active = await controllerActive(store, runId);
        if (active || context.operations.hasActiveKey(`${directory}:${runId}`)) {
          scheduled = 'cancel_requested';
          return;
        }
      } else if (await controllerActive(store, runId)) {
        throw new HttpError(409, '已有控制端正在执行此运行');
      }
    });
    if (scheduled === 'cancel_requested') {
      await sendJson(reply, { status: 'cancel_requested', run_id: runId });
      return;
    }
    const operation = context.operations.start({
      kind: action,
      runId,
      key: `${directory}:${runId}`,
      factory: (signal) =>
        executeRun(runId, directory, {
          signal,
          fetchOnly: action === 'fetch',
          cancel: action === 'cancel',
          report: () => undefined,
        }),
    });
    await sendJson(reply, operation, 202);
  });

  server.get('/api/runs/:runId/events', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const query = eventsQuery.parse(request.query ?? {});
    const result = await withStore(query.state_dir, async (store) => {
      const row = store.run(runId);
      context.remember(JSON.parse(row.config));
      const merged = row.status === 'merged';
      const sources: Record<string, string> = {};
      if (merged) {
        for (const source of store.mergeSources(runId)) {
          sources[String(source.key)] = String(source.run_id);
        }
      }
      return store.events(runId, query.after, 500, { withSource: merged }).map((event) => {
        const cleaned: Record<string, unknown> = { ...event };
        cleaned.message = context.clean(event.message);
        if (merged && event.source_key !== undefined && event.source_key !== null) {
          cleaned.source_run_id = sources[event.source_key] ?? null;
          delete cleaned.source_key;
        }
        return cleaned;
      });
    });
    await sendJson(reply, result);
  });

  server.get('/api/runs/:runId/report', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const query = reportQuery.parse(request.query ?? {});
    const report = await buildRunReport(runId, query);
    await sendJson(reply, report);
  });

  server.get('/api/runs/:runId/report.xlsx', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const query = reportQuery.parse(request.query ?? {});
    const report = await buildRunReport(runId, query);
    const reports = await reportModule();
    if (reports === null || typeof reports.reportWorkbook !== 'function') {
      throw new HttpError(503, '报告模块尚未构建');
    }
    const value = await reports.reportWorkbook(report);
    await reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="unixbench-${runId}.xlsx"`)
      .send(value);
  });

  server.get('/api/runs/:runId/artifacts', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const query = request.query as { state_dir?: string };
    const root = await resultRoot(runId, query.state_dir);
    await sendJson(reply, await listArtifacts(root));
  });

  server.get('/api/runs/:runId/artifact', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const query = artifactQuery.parse(request.query ?? {});
    const root = await resultRoot(runId, query.state_dir);
    const selected = artifact(root, query.path);
    if (query.preview) {
      if (/\.(html?|svg)$/i.test(selected)) {
        throw new HttpError(415, '此类报告请下载查看');
      }
      const limit = 256 * 1024;
      const file = await open(selected, 'r');
      const value = Buffer.alloc(limit + 1);
      let size = 0;
      try {
        while (size < value.length) {
          const { bytesRead } = await file.read(value, size, value.length - size);
          if (!bytesRead) break;
          size += bytesRead;
        }
      } finally {
        await file.close();
      }
      const truncated = size > limit;
      await sendJson(reply, {
        text: value.subarray(0, Math.min(size, limit)).toString('utf8'),
        truncated,
      });
      return;
    }
    await sendFile(reply, selected, 'application/octet-stream');
  });

  server.get('/api/runs/:runId/archive', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const query = request.query as { state_dir?: string };
    const root = await resultRoot(runId, query.state_dir);
    const directory = mkdtempSync(path.join(tmpdir(), 'autobench-'));
    const target = path.join(directory, 'archive.zip');
    try {
      const { createZip } = await import('../services/zip.js');
      await createZip(
        target,
        (await listArtifacts(root)).map((item) => ({
          source: artifact(root, item.path),
          name: `${runId}/${item.path}`,
        })),
      );
      await reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="autobench-${runId}.zip"`)
        .send(createReadStream(target));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function buildRunReport(
    runId: string,
    query: z.infer<typeof reportQuery>,
  ): Promise<unknown> {
    const root = await resultRoot(runId, query.state_dir);
    const reports = await reportModule();
    if (reports === null) throw new HttpError(503, '报告模块尚未构建');
    const jobs = await withStore(query.state_dir, (store) => {
      const config = store.run(runId).status === 'merged' ? null : store.config(runId);
      return { config, jobs: store.jobs(runId) };
    });
    try {
      return await reports.buildReport(
        runId,
        jobs.config,
        jobs.jobs as unknown as Parameters<typeof reports.buildReport>[2],
        root,
        query.baseline ?? null,
        { aggregation: query.aggregation, metric: query.metric },
      );
    } catch (error) {
      if (error instanceof UnsafeArtifactPath) throw new HttpError(403, error.message);
      throw error;
    }
  }
}

async function controllerActive(
  store: { runLock(runId: string): Promise<{ release(): Promise<void> }> },
  runId: string,
): Promise<boolean> {
  try {
    const lock = await store.runLock(runId);
    await lock.release();
    return false;
  } catch {
    return true;
  }
}

function normalizePlanName(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.trim();
  if (normalized.split('\n').length > 1) {
    throw new HttpError(422, 'test plan name must be a single line');
  }
  return normalized === '' ? null : normalized;
}

async function sendFile(
  reply: FastifyReply,
  file: string,
  contentType: string,
  filename?: string,
): Promise<void> {
  const size = statSync(file).size;
  const stream = new PassThrough();
  createReadStream(file).pipe(stream);
  await reply
    .header('content-type', contentType)
    .header('content-length', String(size))
    .header('content-disposition', `attachment; filename="${filename ?? path.basename(file)}"`)
    .send(stream);
}
