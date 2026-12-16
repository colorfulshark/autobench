/** Read-only queries for optimization, reporting and user feedback. */
import type { BaselineGroup, ControllerJournal, PerformanceTask, Operation } from './controller.js';
import { HISTORY_KINDS } from './report.js';

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function taskHistory(
  db: ControllerJournal,
  key: string,
  kind: string,
  after: number,
  latest = false,
) {
  if (!HISTORY_KINDS.some((allowed) => allowed === kind)) throw new Error('未知报告资料类型');
  const rows = db.records(key, { kind, after, latest, limit: 12 });
  return rows.map(({ seq, iteration, body }) => {
    const text = JSON.stringify(body);
    return text.length > 4096
      ? { seq, iteration, excerpt: text.slice(0, 4096), truncated: true }
      : { seq, iteration, body };
  });
}

/** No controller, project checkout, credentials or live machine access required. */
export function readEvidence(
  db: ControllerJournal,
  t: PerformanceTask,
  name: string,
  p: Record<string, unknown>,
): unknown {
  const spec = t.spec;
  const systems = Array.isArray(spec.systems) ? spec.systems : [];
  let op = t.operation;
  if (name === 'read_task_history')
    return taskHistory(db, t.id, asText(p.kind), numberOr(p.after, 0));
  if (name === 'get_operation_status') {
    const operationId = asText(p.operation_id);
    if (!op || op.id !== operationId) {
      op = db.operation(t.id, { operation_id: operationId }) as Operation | null;
    }
    if (!op) throw new Error('未知操作');
    return op;
  }
  if (name === 'read_memory') {
    if (p.system !== null && p.system !== undefined && !systems.includes(asText(p.system))) {
      throw new Error('系统未获授权');
    }
    const notes = db.memory(t.id);
    const rows = notes.search({
      after: numberOr(p.after, 0),
      category: (p.category ?? null) as string | null,
      keyword: (p.keyword ?? null) as string | null,
      system: (p.system ?? null) as string | null,
      status: (p.status ?? null) as string | null,
      hypothesis_id: (p.hypothesis_id ?? null) as number | null,
      include_history: Boolean(p.include_history),
      view: null,
    });
    return rows.slice(0, 12);
  }
  if (name === 'get_performance_data') {
    const system = asText(p.system);
    if (!systems.includes(system)) {
      throw new Error('系统未获授权，请使用 get_task_context 中的完整机器/系统标识。');
    }
    const current = Boolean(p.current);
    if (current && system !== spec.target) {
      throw new Error('仅目标系统有复测数据。请使用 current=false 读取对照系统基线。');
    }
    const data = (current ? t.current : t.baseline[system]) as BaselineGroup | undefined | null;
    if (!data) {
      if (current && system in t.baseline) {
        throw new Error('尚无已完成的正式复测，请使用 current=false 读取已有基线数据。');
      }
      throw new Error('此系统尚无基线数据，请先用 start_benchmark 采集缺失的基线。');
    }
    const start = numberOr(p.offset, 0);
    if (start < 0) throw new Error('数据偏移量不能为负数');
    const all = Array.isArray(data.scores) ? data.scores : [];
    const scores = all.slice(start, start + 30);
    return { run_id: data.run_id, scores, total: all.length };
  }

  throw new Error('只能查阅已保存的任务资料。');
}
