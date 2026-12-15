/**
 * Background operation registry.
 *
 * Operations are transient (bounded to 200 records) while durable run state
 * lives in SQLite. Cancelling a local operation never cancels a remote job:
 * the remote systemd unit keeps running and `resume` reattaches.
 */

import { randomUUID } from 'node:crypto';
import { AutoBenchError, Cancelled } from '../../shared/errors.js';
import { AsyncLock } from '../../shared/async.js';

export type OperationStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'stopped';

export interface OperationRecord {
  id: string;
  kind: string;
  run_id: string | null;
  status: OperationStatus;
  created: number;
  result: unknown;
  error: string | null;
  details?: Record<string, unknown>;
}

export interface OperationStartOptions {
  kind: string;
  runId?: string | null;
  key?: string | null;
  details?: Record<string, unknown>;
  operationId?: string;
  created?: number;
  factory: (signal: AbortSignal) => Promise<unknown>;
  onFinish?: () => Promise<void> | void;
  onError?: (error: unknown) => void;
}

export class OperationConflict extends AutoBenchError {}
export class OperationNotFound extends AutoBenchError {}
export class ServerStopping extends AutoBenchError {}

export class Operations {
  private readonly records = new Map<string, OperationRecord>();
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly active = new Set<string>();
  private stopping = false;
  private readonly scrub: (value: unknown) => unknown;
  private readonly lock = new AsyncLock();

  constructor(scrub: (value: unknown) => unknown) {
    this.scrub = scrub;
  }

  /** Start a background operation and return its public record immediately. */
  start(options: OperationStartOptions): OperationRecord {
    if (this.stopping) throw new ServerStopping('服务正在退出');
    const key = options.key ?? null;
    if (key !== null && this.active.has(key)) {
      throw new OperationConflict('此运行已有正在执行的控制操作');
    }
    const id = options.operationId ?? randomUUID().replace(/-/g, '');
    const record: OperationRecord = {
      id,
      kind: options.kind,
      run_id: options.runId ?? null,
      status: 'running',
      created: options.created ?? Date.now() / 1000,
      result: null,
      error: null,
      ...(options.details !== undefined ? { details: options.details } : {}),
    };
    this.prune();
    this.records.set(id, record);
    if (key !== null) this.active.add(key);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const task = (async () => {
      try {
        const result = await options.factory(controller.signal);
        record.result = this.scrub(result) as unknown;
        record.status = 'completed';
      } catch (error) {
        if (error instanceof Cancelled) {
          record.status = 'cancelled';
        } else {
          record.status = 'failed';
          record.error = this.scrub(
            error instanceof Error ? error.message : String(error),
          ) as string;
          options.onError?.(error);
        }
      } finally {
        this.controllers.delete(id);
        if (key !== null) this.active.delete(key);
        try {
          await options.onFinish?.();
        } catch {
          // Cleanup failures must not mask the operation outcome.
        }
        this.tasks.delete(id);
      }
    })();
    this.tasks.set(id, task);
    return record;
  }

  private prune(): void {
    const completed = [...this.records.values()].filter((item) => item.status !== 'running');
    for (const record of completed.slice(0, Math.max(0, this.records.size - 199))) {
      this.records.delete(record.id);
    }
  }

  /** True when an operation currently owns this run key. */
  hasActiveKey(key: string): boolean {
    return this.active.has(key);
  }

  get(id: string): OperationRecord | undefined {
    return this.records.get(id);
  }

  list(): OperationRecord[] {
    return [...this.records.values()].sort((left, right) => right.created - left.created);
  }

  /** Request cancellation; a running remote job is stopped by its own controller. */
  cancel(id: string): OperationRecord {
    const record = this.records.get(id);
    if (!record) throw new OperationNotFound('找不到操作记录');
    if (record.status === 'cancelled') return record;
    if (!this.tasks.has(id) || this.stopping) {
      throw new OperationConflict('任务已结束或服务正在退出，请刷新核实状态');
    }
    const controller = this.controllers.get(id);
    controller?.abort();
    return record;
  }

  /** Update a record's details from the running operation (used by build logs). */
  async patch(id: string, details: Record<string, unknown>): Promise<void> {
    await this.lock.run(async () => {
      const record = this.records.get(id);
      if (!record) return;
      record.details = { ...(record.details ?? {}), ...details };
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const controller of this.controllers.values()) controller.abort();
    const tasks = [...this.tasks.values()];
    await Promise.allSettled(tasks);
  }

  get isStopping(): boolean {
    return this.stopping;
  }
}
