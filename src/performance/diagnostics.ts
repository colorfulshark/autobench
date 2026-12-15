/**
 * Track SSH analyses by the latest attempt, independent of the rolling memory
 * window.
 *
 * Port of `src/autobench/performance/diagnostics.py`. A failed or truncated
 * command lands in `pending_diagnostics` keyed by operation id; a linked retry
 * (`retry_of`) replaces its predecessor instead of appending a second entry.
 */

export interface DiagnosticItem {
  operation_id: string;
  system: string;
  description: string;
  attempts: number;
  status: string;
  error?: string;
  detail?: string;
  deferred_reason?: string;
  outcome?: string;
  reason?: string;
}

export interface DiagnosticOperation {
  id: string;
  tool: string;
  status: string;
  params: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  instruction?: string;
  diagnostic?: DiagnosticItem;
  [key: string]: unknown;
}

export interface DiagnosticTask {
  pending_diagnostics?: Record<string, DiagnosticItem>;
  [key: string]: unknown;
}

/** Read the task's pending diagnostics in insertion order. */
export function pending(task: DiagnosticTask): DiagnosticItem[] {
  return Object.values(task.pending_diagnostics ?? {});
}

/** Look up one operation's pending diagnostic, with the stable user message. */
export function lookup(task: DiagnosticTask, operationId: string): DiagnosticItem {
  const item = task.pending_diagnostics?.[operationId];
  if (!item) {
    throw new Error(
      '未知或已处理的诊断，请用 get_task_context 核对 pending_diagnostics 的最新 operation_id',
    );
  }
  return item;
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** Slice by code points, matching Python `str` slicing. */
function truncate(value: string, limit: number): string {
  const characters = [...value];
  return characters.length <= limit ? value : characters.slice(0, limit).join('');
}

/**
 * Record an operation that needs review, or update the retry it replaces.
 * Only scrubbed operation data is stored; a linked retry replaces its
 * predecessor so the pending list always has one item per investigation.
 */
export function track(
  task: DiagnosticTask,
  operation: DiagnosticOperation,
): DiagnosticItem | undefined {
  const params = operation.params;
  const result = operation.result ?? {};
  const previous = text(params.retry_of) || null;
  const successful = operation.status === 'completed';
  const warning = text(operation.instruction) || undefined;
  if (successful && !previous && !warning) return undefined;
  if (!successful && operation.status !== 'unknown' && !('exit_code' in result)) {
    // A preflight or connection failure did not execute the script.
    return undefined;
  }
  const items = (task.pending_diagnostics ??= {});
  const old: DiagnosticItem | Record<string, DiagnosticItem> =
    previous !== null ? (items[previous] ?? ({} as DiagnosticItem)) : ({} as DiagnosticItem);
  const oldItem = old as Partial<DiagnosticItem>;
  if (previous !== null) delete items[previous];
  const item: DiagnosticItem = {
    operation_id: operation.id,
    system: text(params.system),
    description:
      oldItem.description || truncate(text(params.description).trim(), 200) || '远程命令',
    attempts: (oldItem.attempts ?? 0) + 1,
    status: 'failed',
  };
  if (successful && !warning && !result.truncated) {
    item.status = 'needs_review';
    operation.instruction =
      '重试命令已执行。核对负载、字段、单位、采样窗口及数据完整性。' +
      '确认原目标完成后用 resolve_diagnostic(verified) 说明核验依据，否则修正后继续重试。';
  } else {
    if (successful) {
      item.status = 'suspect';
      item.error = warning || '重试输出被截断，无法确认采集完整';
    } else {
      const output = text(result.output).trim();
      const tail = output.split('\n');
      item.status = operation.status;
      item.error = operation.error;
      const last = tail[tail.length - 1];
      item.detail = last ? truncate(last, 400) : '';
    }
    operation.instruction =
      (warning ?? '') +
      '该项已列入诊断待办，未核验的数据不可作为证据。先核对现场及错误，修正后在同一系统' +
      '调用 ssh_exec，retry_of 填本次 operation_id。若无需继续，用 resolve_diagnostic 说明原因。';
  }
  items[operation.id] = { ...item };
  operation.diagnostic = item;
  return item;
}

const OUTCOMES = new Set(['verified', 'deferred', 'abandoned']);

/** Resolve or defer one pending diagnostic; returns the updated item. */
export function resolve(
  task: DiagnosticTask,
  operationId: string,
  outcome: string,
  reason: string,
): DiagnosticItem {
  const item = lookup(task, operationId);
  if (!OUTCOMES.has(outcome) || reason.trim() === '') {
    throw new Error('请填写有效的处理方式及核验依据、延期或放弃原因');
  }
  if (outcome === 'verified' && item.status !== 'needs_review') {
    throw new Error('须先通过 ssh_exec(retry_of=...) 修正并成功重试，再核验采集结果');
  }
  if (outcome === 'deferred') {
    item.deferred_reason = truncate(reason.trim(), 1000);
  } else {
    delete task.pending_diagnostics?.[operationId];
  }
  return { ...item, outcome, reason: truncate(reason.trim(), 1000) };
}

/**
 * Review work on the same machine before switching away or forcing a reboot.
 * Only diagnostics belonging to the machines being left are blocking.
 */
export function checkSwitch(task: DiagnosticTask, systems: string[], reboot = false): void {
  for (const system of systems) {
    for (const item of pending(task)) {
      const source = item.system;
      if ('deferred_reason' in item || source.split('/')[0] !== system.split('/')[0]) continue;
      if (source !== system || reboot) {
        throw new Error(
          `尚未切换或提交作业。${source} 有未处理诊断「${item.description}」` +
            `（operation_id=${item.operation_id}）。请先补采并核验，或调用 resolve_diagnostic ` +
            '说明延期(deferred)或放弃(abandoned)原因，再继续。用 get_task_context 查看全部待办。',
        );
      }
    }
  }
}
