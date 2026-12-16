/**
 * Performance task controller: one session for optimization, reports and feedback.
 *
 * The controller coordinates the task state machine, operation journal, MCP
 * dispatch and harness handoff. It enforces the following recovery rules.
 *
 * - `request_id` idempotency: a repeated job submission returns the recorded
 *   receipt instead of starting a second job (`operation.origin IS NULL`);
 * - `resume_required`: a job with a durable remote identity that may still be
 *   running is never replayed, only reattached;
 * - `before_command`/`resumable`: only operations with a persistent ID and a
 *   recovery path may be detached from the current controller;
 * - query records store only the declared `QUERY_PARAMS` fields, never memory
 *   text, task context or command output;
 * - diagnostics are tracked before a system switch and resolved explicitly;
 * - Chinese user-facing text is copied verbatim from the Python original.
 *
 * Dependencies are injected through `ControllerDeps` so the controller never
 * imports the HTTP server (which would create a cycle) and tests can substitute
 * a fake harness session, fake actions and fake services.
 */

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BenchmarkConfig, Config, MachineConfig, SystemConfig } from '../core/config/index.js';
import type { Progress } from './actions.js';
import { SYSTEM_OPERATIONS, methodInfo } from './actions.js';
import { acquireFileLock, privateDir, type FileLock } from '../core/storage/locks.js';
import { HISTORY_TERMINAL } from '../core/storage/store.js';
import {
  AutoBenchError,
  Cancelled,
  ConnectionLost,
  TargetMismatch,
  UncertainSubmission,
} from '../shared/errors.js';
import { throwIfAborted, AsyncLock, TimeoutError as AsyncTimeoutError } from '../shared/async.js';
import * as diagnostics from './diagnostics.js';
import { WRITE_ERROR, validateExperiment } from './experiment.js';
import * as goals from './goals.js';
import type { CollectedGroup } from './goals.js';
import { HarnessError } from './harness/errors.js';
import { MCP_RULES, PROGRESS_RULES, RULES } from './harness/messages.js';
import type {
  QuestionAnswer,
  SessionHandle,
  SessionOptions,
  SessionQuestion,
} from './harness/session.js';
import type { ModelSettings } from './harness/types.js';
import type { Journal, RecordRow, TaskRecord } from './store.js';
import { ACTIVE, scrub } from './store.js';
import { EVIDENCE_TOOLS, REPORT_TOOLS, renderReport } from './report.js';
import type { ConfigurationSummary } from './configuration.js';
import { readEvidence, taskHistory } from './evidence.js';
import * as toolPolicy from './tool-policy.js';

/* --------------------------------------------------------------- constants */

/**
 * Only these query arguments belong in the journal. In particular, never copy
 * memory text, task context or command output into a query record.
 */
export const QUERY_PARAMS: Record<string, readonly string[]> = {
  get_task_context: [],
  get_operation_status: ['operation_id'],
  get_performance_data: ['system', 'current', 'offset'],
  get_benchmark_method: ['system'],
  read_memory: ['after'],
  read_task_history: ['kind', 'after'],
};

/** Tools whose submission creates a durable remote job. */
export const JOB_TOOLS = new Set(['start_benchmark', 'build_deploy']);

export const KERNEL_RECHECK =
  '内核已部署。请检查 GRUB 配置，调用 switch_system 核验目标系统（不传 candidate_grub）' +
  '并重新查询候选内核，无需重复部署。';

/** Error text written by older controllers for a failed configuration change. */
export const CONFIGURATION_LEGACY_ERROR = '配置应用或核验失败，请检查实际状态';

/** Operation fields that `progress()` may persist. */
const PROGRESS_FIELDS = [
  'phase',
  'submitted',
  'work_dir',
  'exit_code',
  'git_commit',
  'recoverable',
];

/* ------------------------------------------------------------------- types */

/** One recorded control-plane operation. */
export interface Operation extends Record<string, unknown> {
  id: string;
  tool: string;
  status: string;
  params: Record<string, unknown>;
  phase?: string;
  run_id?: string;
  error?: string;
  instruction?: string;
  result?: Record<string, unknown>;
  output?: string;
  resume_required?: boolean;
  needs_switch?: boolean;
  started?: number;
  exit_code?: number;
  submitted?: boolean;
  work_dir?: string;
  recoverable?: boolean;
  git_commit?: string;
  diagnostic?: diagnostics.DiagnosticItem;
}

/** One collected baseline / retest group (`goals.collect` value). */
export type BaselineGroup = Record<string, unknown> & {
  run_id?: string;
  scores?: unknown[];
  group?: string;
};

/** A recorded system switch request, kept until the retry succeeds. */
export interface SystemRecovery {
  system: string;
  tool: string;
  params: Record<string, unknown>;
}

/** The journal task as the controller sees it (adds the controller fields). */
export interface PerformanceTask extends TaskRecord, diagnostics.DiagnosticTask {
  baseline: Record<string, BaselineGroup>;
  operation: Operation | null;
  system_recovery?: SystemRecovery | null;
  kernel_candidates?: Array<Record<string, unknown>> | null;
  current?: BaselineGroup | null;
  prompt_state?: Record<string, unknown> | null;
  session?: boolean;
  imported?: boolean;
  experiments_since_profile?: number;
  tested_changes?: Record<string, unknown> | null;
  grub?: string;
}

/** The live harness question being answered through the Web UI. */
export interface PendingQuestion {
  id: string;
  questions: Array<Record<string, unknown>>;
}

/** One answer as the answer endpoint receives it. */
export interface QuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

/** Minimal journal surface used by the controller (satisfied by `Journal`). */
export type ControllerJournal = Pick<
  Journal,
  'state' | 'root' | 'load' | 'save' | 'record' | 'records' | 'memory' | 'operation'
>;

/** Minimal run store surface used for job status and failure summaries. */
export interface ControllerStore {
  run(runId: string): { status: string };
  jobs(runId: string): Array<{
    id: string;
    machine: string;
    system: string;
    repetition: number;
    status: string;
    details: Record<string, unknown>;
  }>;
  close(): void;
}

/** The action layer (`performance/actions.ts`) as the controller needs it. */
export interface ControllerActions {
  readonly root: string;
  readonly config: Config;
  readonly method: BenchmarkConfig;
  readonly systems: Map<string, { machine: MachineConfig; system: SystemConfig }>;
  sources(): Record<string, Record<string, unknown>>;
  connections(): Record<string, { host: string; port: number; username: string }>;
  benchmarkMethod(system: string): Record<string, unknown>;
  build(
    software: string,
    op: Record<string, unknown>,
    progress: Progress,
    resume?: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  kernels(system: string): Promise<Array<Record<string, unknown>>>;
  remote(
    tool: string,
    system: string,
    args: Record<string, unknown>,
    progress: Progress,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
}

/** Injected services; the production wiring lives in the HTTP route layer. */
export interface ControllerDeps {
  /** Launch one Agent session for the task. */
  openSession(
    settings: ModelSettings | null,
    root: string,
    key: string,
    options: SessionOptions,
  ): Promise<SessionHandle>;
  /** `goals.collect` with the report/history dependencies bound. */
  collect(config: Config, runId: string): Promise<Record<string, CollectedGroup>>;
  /** `services.create_run`. */
  createRun(config: Config): string;
  /** `services.execute_run`. */
  executeRun(
    runId: string,
    stateDir: string,
    options: { report?: (line: string) => void; signal?: AbortSignal },
  ): Promise<string>;
  /** `Store(stateDir)`; open a short-lived run database handle. */
  store(stateDir: string): ControllerStore;
}

/** One in-flight detached operation, cancellable like the Python task. */
interface Work {
  promise: Promise<void>;
  signal: AbortSignal;
  cancel(): void;
}

/* ----------------------------------------------------------------- helpers */

/** JSON-style equality for state snapshots (arrays compare by value). */
export function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  // JSON null and an absent key are the same value in a state snapshot.
  if ((left === null && right === undefined) || (left === undefined && right === null)) return true;
  if (left === undefined && right === undefined) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/** Python's `str()` for the primitive values that appear in tool params. */
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (value === null || value === undefined) return '';
  const encoded = JSON.stringify(value);
  return encoded === undefined ? '' : encoded;
}

/** Python's `repr()` for a plain string (single quotes, escaped). */
function pythonRepr(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Slice by code points, matching Python `str` slicing. */
function truncate(value: string, limit: number): string {
  const characters = [...value];
  return characters.length <= limit ? value : characters.slice(0, limit).join('');
}

/** Python `str[-n:]` (code points, not UTF-16 units). */
function truncateFromEnd(value: string, limit: number): string {
  const characters = [...value];
  return characters.length <= limit ? value : characters.slice(characters.length - limit).join('');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * True when the error is a user-facing validation/`ValueError`-class failure.
 *
 * Python mapped `AutoBenchError`, `ValueError` and `FileNotFoundError` to the
 * verbatim message; a plain JavaScript `Error` is this port's `ValueError`.
 * `TypeError`/`RangeError` stay generic, exactly like Python's `TypeError`.
 */
function isUserError(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof RangeError) return false;
  return error instanceof AutoBenchError || error instanceof HarnessError || error instanceof Error;
}

/** `OSError` equivalents used by the Python `except (… OSError)` clauses. */
function isSystemError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code.length > 0;
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof AsyncTimeoutError || (error instanceof Error && error.name === 'TimeoutError')
  );
}

function errorName(error: unknown): string {
  return error instanceof Error && error.name ? error.name : 'Error';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Map a failed configuration change to its three-stage user message.
 *
 * Arbitrary command output is never copied into the task summary: only two
 * common, well-understood failure causes are recognised.
 */
export function configurationError(result: Record<string, unknown>): string {
  const stages: Array<[string, string, string]> = [
    ['before', '配置应用前检查', '未执行应用命令，请核对检查命令。'],
    ['apply', '配置应用', '配置可能已部分生效，请先核对实际状态。'],
    ['after', '配置应用后核验', '已执行应用命令，请核对实际状态和核验条件。'],
  ];
  for (const [stage, label, advice] of stages) {
    const step = record(result[stage]);
    const code = step.exit_code;
    if (code === 0) continue;
    if (code === undefined || code === null) return `${label}结果缺失，请核对实际状态。`;
    let reason = '';
    const output = (typeof step.output === 'string' ? step.output : '').replace(/\s+$/, '');
    if (output.endsWith('No such file or directory') || output.endsWith('没有那个文件或目录')) {
      reason = '文件或目录不存在。';
    } else if (
      output.endsWith('Permission denied') ||
      output.endsWith('权限不够') ||
      output.endsWith('拒绝访问')
    ) {
      reason = '权限不足。';
    }
    return `${label}失败（退出码 ${asText(code)}）。${reason}${advice}详见工作记录中的「配置变更」。`;
  }
  return '';
}

/** True while an operation has not started its remote command yet. */
export function beforeCommand(op: Operation | null | undefined): boolean {
  if (!op) return false;
  const phase = op.phase;
  if (op.tool === 'switch_system') return phase === 'checking' && !op.switch_requested;
  if (op.tool === 'build_deploy') {
    return (
      phase === 'connecting' ||
      phase === 'checking' ||
      (phase === 'syncing' && !op.submitted) ||
      (phase === 'reconnecting' && 'exit_code' in op)
    );
  }
  return (
    SYSTEM_OPERATIONS.has(op.tool) &&
    (phase === 'checking' || phase === 'connecting' || phase === 'reconnecting')
  );
}

/** Only detach operations with a durable ID and a recovery path. */
export function resumable(op: Operation | null | undefined): boolean {
  if (!op) return false;
  if (op.tool === 'start_benchmark') return Boolean(op.run_id);
  return (
    op.tool === 'build_deploy' &&
    Boolean(op.submitted) &&
    Boolean(op.work_dir) &&
    !('exit_code' in op) &&
    Boolean(op.recoverable ?? true) &&
    (op.phase === 'building' || op.phase === 'reconnecting' || op.phase === 'syncing')
  );
}

/* --------------------------------------------------------------- deferred */

/** A promise settled from outside (`respond` / `request`). */
class Deferred<T> {
  readonly promise: Promise<T>;
  private resolveFn!: (value: T) => void;
  private rejectFn!: (error: unknown) => void;
  private settled = false;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
    // A deferred may be rejected while nobody is awaiting it (shutdown races).
    this.promise.catch(() => undefined);
  }

  get done(): boolean {
    return this.settled;
  }

  resolve(value: T): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveFn(value);
  }

  reject(error: unknown): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectFn(error);
  }
}

/* --------------------------------------------------------------- controller */

/** Revalidate the project at the transition from conversation to execution. */
export type PrepareOptimization = (confirm: (detail: string) => Promise<boolean>) => Promise<{
  actions: ControllerActions;
  spec: goals.TaskSpec;
  secrets: string[];
  digest: string;
  configuration: ConfigurationSummary;
  changed: boolean;
} | null>;

export class Controller {
  readonly db: ControllerJournal;
  readonly t: PerformanceTask;
  readonly spec: goals.TaskSpec;
  private execution: ControllerActions | null;
  private readonly root: string;
  private readonly prepareOptimization?: PrepareOptimization;
  get actions(): ControllerActions {
    if (!this.execution) throw new Error('请先确认执行配置，才能继续优化。');
    return this.execution;
  }
  readonly settings: ModelSettings | null;
  readonly secrets: string[];
  readonly deps: ControllerDeps;

  work: Work | null = null;
  failure = '';
  job: Promise<void> | null = null;

  private readonly wake = new Deferred<void>();
  private waiting: Deferred<void> | null = null;
  private readonly cancellation = new Deferred<never>();
  private readonly gate = new AsyncLock();
  private readonly questionLock = new AsyncLock();
  private lock: FileLock | null = null;
  private readonly nativeCalls = new Map<string, string>();
  private lastReply: string | null = null;
  private question: PendingQuestion | null = null;
  private answer: Deferred<QuestionAnswer> | null = null;
  private readRunId: string | null = null;
  private inbox: number;
  private sentState: Record<string, unknown> | null = null;
  private resuming: boolean;
  private output: Buffer = Buffer.alloc(0);

  constructor(
    db: ControllerJournal,
    task: TaskRecord,
    actions: ControllerActions | null,
    settings: ModelSettings | null,
    secrets: Iterable<string>,
    deps: ControllerDeps,
    prepareOptimization?: PrepareOptimization,
  ) {
    this.db = db;
    const t = task as PerformanceTask;
    this.t = t;
    this.spec = goals.validateTaskSpec(task.spec);
    this.execution = actions;
    this.root = actions?.root ?? path.join(db.root, t.id);
    this.prepareOptimization = prepareOptimization;
    this.settings = settings;
    this.secrets = [...secrets];
    this.deps = deps;
    this.inbox = task.handled;
    this.resuming =
      task.status === 'paused' || task.status === 'blocked' || task.status === 'succeeded';
    if (actions && task.grub) this.entryFor(this.spec.target).system.grub_entry = asText(task.grub);
  }

  private entryFor(system: string): { machine: MachineConfig; system: SystemConfig } {
    const entry = this.actions.systems.get(system);
    if (!entry) throw new TargetMismatch();
    return entry;
  }

  /** Public form of the live question, read by the task detail endpoint. */
  get questionState(): PendingQuestion | null {
    return this.question;
  }

  clean<T>(value: T): T {
    return scrub(value, this.secrets) as T;
  }

  record(kind: string, data: unknown): void {
    this.db.record(this.t, kind, this.clean(data));
  }

  memory(category: string, text: unknown, options: { hypothesis_id?: unknown } = {}): void {
    const note: Record<string, unknown> = { category, text };
    if (options.hypothesis_id !== undefined && options.hypothesis_id !== null) {
      note.hypothesis_id = options.hypothesis_id;
    }
    this.record('memory', note);
  }

  agentMessage(text: string): void {
    if (ACTIVE.has(this.t.status)) {
      this.received();
      this.lastReply = this.clean(text);
      this.db.save(this.t, 'agent', this.lastReply);
    }
  }

  /** Audit the SDK's native tools without storing source files or raw output. */
  nativeTool(sessionId: string, event: Record<string, unknown>): void {
    if (!ACTIVE.has(this.t.status)) return;
    const data = record(event.data);
    const callKey = (callId: unknown): string => `${sessionId}\u0000${asText(callId)}`;
    if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : '';
      if (name.startsWith('mcp__autobench__')) return; // Already audited by dispatch.
      this.received();
      const callId = data.callId;
      this.nativeCalls.set(callKey(callId), name);
      let args: unknown = data.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args) as unknown;
        } catch {
          args = {};
        }
      }
      const params: Record<string, unknown> = {};
      for (const field of ['description', 'command', 'workdir', 'path', 'file_path', 'filePath']) {
        const value = isRecord(args) ? args[field] : undefined;
        if (typeof value === 'string') params[field] = truncate(this.clean(value), 4096);
      }
      this.record('tool', { tool: name, origin: 'Harness', id: callId, params });
      return;
    }
    const message = record(data.message);
    const callId = message.toolCallId;
    const name = this.nativeCalls.get(callKey(callId));
    if (callId !== undefined) this.nativeCalls.delete(callKey(callId));
    if (!name) return;
    const failure = data.error ?? message.isError;
    const content = Array.isArray(message.content) ? message.content : [];
    let outputChars = 0;
    for (const block of content) {
      const text = isRecord(block) ? block.text : undefined;
      if (typeof text === 'string') outputChars += [...text].length;
    }
    const error = record(data.error);
    this.record('result', {
      tool: name,
      origin: 'Harness',
      id: callId,
      status: failure ? 'failed' : 'completed',
      error_code: error.code ?? null,
      output_chars: outputChars,
    });
  }

  /**
   * Ask the user one question batch and wait for the answer.
   *
   * The SDK can issue concurrent questions from different sessions, so the
   * shared question slot is serialized. A pause/stop or an aborted signal
   * cancels the pending question.
   */
  async askUser(request: SessionQuestion, signal: AbortSignal): Promise<QuestionAnswer> {
    return this.questionLock.run(async () => {
      if (this.t.status !== 'running' || signal.aborted) throw new Error('提问已取消');
      this.received();
      this.question = this.clean({
        id: request.request_id,
        questions: request.questions,
      }) as PendingQuestion;
      this.answer = new Deferred<QuestionAnswer>();
      this.db.save(this.t, 'question', this.question);
      const pending = this.answer;
      try {
        for (;;) {
          if (signal.aborted) throw new Error('提问已取消');
          const settled = await Promise.race([
            pending.promise.then((value) => ({ done: true as const, value })),
            sleep(500).then(() => ({ done: false as const })),
          ]);
          if (settled.done) return settled.value;
          if (this.t.status !== 'running') throw new Error('提问已取消');
        }
      } finally {
        this.question = null;
        this.answer = null;
        if (ACTIVE.has(this.t.status)) this.db.save(this.t);
      }
    });
  }

  /** Deliver one answer batch; a request_id is accepted exactly once. */
  respond(requestId: string, answers: QuestionAnswerItem[]): void {
    const question = this.question;
    const pending = this.answer;
    if (
      !question ||
      requestId !== question.id ||
      !pending ||
      pending.done ||
      this.t.status !== 'running'
    ) {
      throw new Error('问题已过期，请刷新任务详情');
    }
    const items = question.questions;
    const ids = items.map((item) => asText(item.id));
    if (
      answers.length !== ids.length ||
      answers.some((answer, index) => answer.id !== ids[index])
    ) {
      throw new Error('请依次回答所有问题');
    }
    for (const [index, item] of items.entries()) {
      const answer = answers[index]!;
      const options = Array.isArray(item.options) ? item.options : [];
      const allowed = new Set(options.map((option) => asText(record(option).label)));
      const selected = answer.selected;
      const custom = (answer.custom ?? '').trim();
      if (selected.length === 0 && !custom) throw new Error('请填写回答或选择选项');
      const invalid = selected.some((choice) => !allowed.has(choice));
      const multiple = selected.length > 1 && !(item.multi_select || item.multiSelect);
      if (invalid || multiple) throw new Error('所选选项无效');
    }
    const reply = this.clean({ answers }) as QuestionAnswer;
    this.memory('人工问答', { question, ...reply });
    pending.resolve(reply);
  }

  /** Record that a retry needs an explicit system switch. */
  requireSwitch(op: Operation, detail?: string): void {
    const params = op.params;
    const system = typeof params.system === 'string' ? params.system : this.spec.target;
    this.t.system_recovery = { system, tool: op.tool, params };
    op.needs_switch = true;
    op.status = 'failed';
    op.error = this.clean(
      `${system} 预检未通过，${detail ?? '未能确认目标系统及内核'}。原操作尚未执行，重试前请调用 switch_system。`,
    );
  }

  /** The pending switch instruction, if any (`system_recovery` in prompts). */
  switchRequest(): { system: string; tool: string; instruction: string } | null {
    const recovery = this.t.system_recovery;
    if (!recovery) return null;
    const raw = this.t.system_recovery as SystemRecovery;
    return {
      system: raw.system,
      tool: raw.tool,
      instruction:
        `重试 ${raw.tool} 前请调用 switch_system(system=${pythonRepr(raw.system)})，` +
        '不传 candidate_grub。核验成功后按 retry.params 原样重试，预检失败的 ID 不可用于 retry_of。' +
        'start_benchmark 和 build_deploy 由 AutoBench 自动切换系统。',
    };
  }

  /** Full task context returned by `get_task_context` and the first prompt. */
  context(): Record<string, unknown> {
    const t = this.t;
    const spec = this.spec;
    const recovery = this.db.memory(t.id).recovery();
    const messages = this.db.records(t.id, {
      kind: 'message',
      limit: 10,
      latest: true,
      before: t.handled + 1,
    });
    if (t.phase === 'reporting' || t.phase === 'review') {
      return this.clean({
        ...toolPolicy.phaseContext(t.phase),
        method: t.configuration?.method,
        configuration_from_iteration: t.configuration_from_iteration,
        final_report: t.final_report,
        report_revision: t.report_revision,
        goal: spec.goal,
        context: spec.context,
        target: spec.target,
        benchmark: spec.benchmark,
        systems: spec.systems,
        baseline: this.baselineIds(),
        assessment: t.assessment,
        iteration: t.iteration,
        software: spec.software,
        pending_diagnostics: diagnostics.pending(t),
        recent_iterations: taskHistory(this.db, t.id, 'iteration', 0, true),
        ...recovery,
        guidance: messages.map((row) => row.body),
      });
    }
    return this.clean({
      goal: spec.goal,
      systems: spec.systems,
      target: spec.target,
      software: spec.software,
      sources: this.actions.sources(),
      connections: this.actions.connections(),
      method: methodInfo(this.actions.method),
      configuration_from_iteration: t.configuration_from_iteration,
      context: spec.context,
      ...toolPolicy.phaseContext(t.phase as toolPolicy.Phase, Boolean(t.pending_assessment)),
      iteration: t.iteration,
      missing: this.missing(),
      baseline: this.baselineIds(),
      pending_assessment: t.pending_assessment,
      tested_changes: t.tested_changes,
      assessment: t.assessment,
      proposal: t.proposal,
      changes: t.changes,
      kernel_candidates: t.kernel_candidates,
      system_recovery: this.switchRequest(),
      pending_diagnostics: diagnostics.pending(t),
      operation: t.operation,
      ...recovery,
      guidance: messages.map((row) => row.body),
      rules: RULES,
    }) as Record<string, unknown>;
  }

  /**
   * Snapshot only state that can change outside the agent's own tool replies.
   * The delta between two snapshots is what a follow-up prompt carries.
   */
  promptState(): Record<string, unknown> {
    const t = this.t;
    const op = t.operation;
    return {
      mcp_rules_version: 12,
      progress_rules_version: 1,
      phase: t.phase,
      iteration: t.iteration,
      missing: this.missing(),
      baseline: this.baselineIds(),
      pending_assessment: t.pending_assessment,
      kernel_candidates: t.kernel_candidates,
      system_recovery: this.switchRequest(),
      operation: op ? [op.id, op.status] : null,
    };
  }

  private baselineIds(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [system, group] of Object.entries(this.t.baseline)) {
      result[system] = asText(group.run_id);
    }
    return result;
  }

  private fullPromptReason(): 'initial' | 'restore' {
    // A paused task may need a fresh Harness session after migration.
    return this.t.session || this.resuming ? 'restore' : 'initial';
  }

  /** Compose the next prompt text (state delta + guidance) and remember it. */
  prompt(pending: RecordRow[]): string {
    const t = this.t;
    const previous = (t.prompt_state ?? null) as Record<string, unknown> | null;
    const state = this.promptState();
    this.sentState = state;
    let text: string;
    let data: Record<string, unknown>;
    if (t.phase === 'review') {
      text = '请在当前会话处理用户反馈。';
      data =
        previous === null || this.resuming
          ? this.context()
          : {
              ...toolPolicy.phaseContext('review'),
              assessment: t.assessment,
              report_revision: t.report_revision,
            };
    } else if (t.phase === 'reporting') {
      text = '请根据以下记录完成最终报告，按 phase_guidance 调用 submit_final_report。';
      data = this.context();
    } else if (previous === null) {
      data = this.context();
      if (this.fullPromptReason() === 'restore') {
        text = '已从任务记忆恢复，请根据以下完整上下文继续执行，无需重复读取任务上下文。';
      } else {
        text =
          '这是新任务的首次启动，以下已提供完整任务上下文。历史基线和初始记忆均为本次任务的输入。' +
          '不要把开场描述为恢复任务，也不要为初始化调用 get_task_context 或 read_memory。' +
          '先向用户简述优化目标和分析计划，' +
          (this.missing().length > 0
            ? '再调用 start_benchmark 补齐 missing 中的基线。'
            : '再直接调用 get_performance_data（current=false）读取各系统的基线数据。');
      }
    } else {
      text = '继续执行。';
      data = {};
      for (const [key, value] of Object.entries(state)) {
        if (!jsonEqual(value, previous[key])) data[key] = value;
      }
      const rulesChanged = data.mcp_rules_version;
      delete data.mcp_rules_version;
      if (rulesChanged) data.updated_mcp_rules = MCP_RULES;
      const progressChanged = data.progress_rules_version;
      delete data.progress_rules_version;
      if (progressChanged) data.updated_progress_rules = PROGRESS_RULES;
      if (rulesChanged || 'phase' in data || 'pending_assessment' in data) {
        Object.assign(
          data,
          toolPolicy.phaseContext(t.phase as toolPolicy.Phase, Boolean(t.pending_assessment)),
        );
      }
      if (data.operation) {
        const op = t.operation as Operation;
        const subset: Record<string, unknown> = {};
        for (const key of ['id', 'tool', 'status', 'run_id', 'error', 'instruction']) {
          if (key in op) subset[key] = op[key];
        }
        const requestId = record(op.params).request_id;
        if (requestId !== undefined && requestId !== null && requestId !== '') {
          subset.request_id = requestId;
        }
        if (op.tool !== 'start_benchmark' && 'result' in op) {
          const result: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(record(op.result))) {
            if (key !== 'kernel_candidates') result[key] = value;
          }
          subset.result = result;
        }
        data.operation = subset;
      }
      if (t.pending_diagnostics && Object.keys(t.pending_diagnostics).length > 0) {
        data.pending_diagnostics = diagnostics.pending(t);
      }
      if (rulesChanged || (this.resuming && !t.pending_assessment)) {
        const recovery = this.db.memory(t.id).recovery();
        if (recovery.memory.length > 0) Object.assign(data, recovery);
      }
      data = this.clean(data) as Record<string, unknown>;
    }
    const operation = t.operation;
    if (
      this.resuming &&
      t.phase !== 'reporting' &&
      t.phase !== 'review' &&
      operation?.resume_required
    ) {
      text += asText(operation.instruction);
    } else if (
      this.resuming &&
      t.phase !== 'collection' &&
      t.phase !== 'reporting' &&
      t.phase !== 'review' &&
      !t.pending_assessment
    ) {
      if (state.system_recovery) {
        data.system_recovery = this.clean(state.system_recovery);
      } else {
        text +=
          '任务已恢复。诊断或应用配置前先用 switch_system 核验所需系统。' +
          '正式测试和构建部署由 AutoBench 自动切换系统。';
      }
    }
    if (Object.keys(data).length > 0) {
      // Compact JSON with non-ASCII preserved, like the Python separator tuple.
      text += '\n' + JSON.stringify(data);
    }
    if (pending.length > 0) {
      this.inbox = pending[pending.length - 1]!.seq;
      // Python serialises guidance with `ensure_ascii=False` and compact
      // separators; `JSON.stringify` matches both.
      text += '\n新要求：' + JSON.stringify(this.clean(pending.map((row) => row.body)));
    }
    return text;
  }

  /**
   * Record each handoff to Harness without acknowledging delivery.
   *
   * Delivery is confirmed by the next tool call or public reply; until then the
   * guidance stays in the durable queue even if the model request is cancelled.
   */
  async sendPrompt(
    run: (prompt: string) => Promise<string>,
    pending: RecordRow[],
  ): Promise<string> {
    const t = this.t;
    if (t.status !== 'running') return '';
    const previous = (t.prompt_state ?? null) as Record<string, unknown> | null;
    const text = this.prompt(pending);
    const reasons: string[] = [];
    if (t.phase === 'reporting') {
      reasons.push('reporting');
    } else if (previous === null) {
      reasons.push(this.fullPromptReason());
    } else {
      const sent = this.sentState ?? {};
      if (Object.entries(sent).some(([key, value]) => !jsonEqual(value, previous[key]))) {
        reasons.push('state');
      }
    }
    if (this.resuming) reasons.push('resume');
    if (pending.length > 0) reasons.push('guidance');
    // `prompt()` scrubs structured values before serializing them. Scrubbing the
    // flattened JSON again could swallow the rest of a whole line.
    this.db.record(t, 'prompt', {
      phase: t.phase,
      reasons: reasons.length > 0 ? reasons : ['continue'],
      text,
    });
    return await run(text);
  }

  /** Invalidate the in-flight snapshot after compaction. */
  compacted(): void {
    if (!ACTIVE.has(this.t.status)) return;
    this.sentState = null;
    this.readRunId = null;
    this.t.session = true;
    delete this.t.prompt_state;
    this.db.save(this.t, 'state', '会话上下文已压缩，将从任务记忆恢复。');
  }

  missing(): string[] {
    return this.spec.systems.filter((system) => !(system in this.t.baseline));
  }

  /**
   * Persist operation progress.
   *
   * Also the cancellation point for a pause/stop requested while the operation
   * has not yet started its remote command: raising `Cancelled` here matches
   * Python's `asyncio.CancelledError` surfacing inside the action layer.
   */
  progress(update: Record<string, unknown>): void {
    throwIfAborted(this.work?.signal);
    const op = this.t.operation;
    const stopping = this.t.status === 'pausing' || this.t.status === 'stopping';
    if (stopping && op?.phase === 'switching' && update.phase === 'switching') {
      // An EFI bootstrap can be followed by a second reboot for GRUB.
      throw new AutoBenchError('已停止后续系统切换，继续前请核对当前启动项。');
    }
    if (stopping && beforeCommand(op)) {
      // A lock callback can already be scheduled when pause is requested.
      throw new Cancelled();
    }
    if (op?.tool === 'switch_system' && update.phase === 'switching') {
      // Once a reboot was requested we must finish verifying it, even if
      // the user pauses while the machine is coming back up.
      op.switch_requested = true;
    }
    const chunk = update.chunk;
    if (Buffer.isBuffer(chunk) && chunk.length > 0) {
      this.output = Buffer.concat([this.output, chunk]);
      if (this.output.length > 65536)
        this.output = this.output.subarray(this.output.length - 65536);
    }
    const reason = update.retry_error;
    const fields: Record<string, unknown> = {};
    for (const key of PROGRESS_FIELDS) {
      if (key in update) fields[key] = update[key];
    }
    const changed = Object.entries(fields).some(([key, value]) => !jsonEqual(op?.[key], value));
    if (reason || changed) {
      if (op) Object.assign(op, fields);
      const body: Record<string, unknown> = { ...fields };
      if (reason) body.reason = reason;
      this.db.save(this.t, 'progress', this.clean(body));
    }
  }

  /** Bound callback handed to the action layer. */
  readonly progressCallback: Progress = (update) =>
    this.progress(update as Record<string, unknown>);

  finish(status: string, error = ''): void {
    const t = { ...this.t };
    if (t.started) t.elapsed += Date.now() / 1000 - t.started;
    t.status = status;
    t.started = null;
    t.error = this.clean(error);
    this.db.save(t, 'state', { status, error: t.error });
    Object.assign(this.t, t);
  }

  /** Acquire the task lock and start the controller task. */
  async begin(): Promise<void> {
    this.lock = await acquireFileLock(path.join(this.root, 'controller.lock'));
    try {
      if (this.t.harness_profile !== 'sdk' && this.t.harness_profile !== 'sdk-preset') {
        // Older JSONL sessions need a fresh start. Existing sdk sessions can
        // resume in place and will adopt the default agent preset.
        delete this.t.prompt_state;
        delete this.t.session;
        delete this.t.fix_attempts;
        delete this.t.pending_builds;
        this.memory('当前进度', '已升级到完整 Harness。请先核对旧副本与原始源码，再按需迁移修改。');
      }
      if (this.t.status === 'succeeded') {
        this.t.phase = 'review';
        this.t.review_after ??= this.t.handled;
      }
      this.t.harness_profile = 'sdk-preset';
      this.t.status = 'running';
      this.t.started = Date.now() / 1000;
      this.t.error = '';
      this.db.save(this.t, 'state', '开始执行');
      this.job = this.run();
    } catch (error) {
      await this.releaseLock();
      throw error;
    }
  }

  private async releaseLock(): Promise<void> {
    const lock = this.lock;
    this.lock = null;
    if (lock) await lock.release();
  }

  /** Wake the parked conversation only. Mid-turn messages stay queued until the next handoff. */
  notifyGuidance(): void {
    if (!this.waiting || this.t.status !== 'succeeded') return;
    this.t.status = 'running';
    this.t.started = Date.now() / 1000;
    this.t.error = '';
    this.db.save(this.t, 'state', '处理用户反馈');
    this.waiting.resolve();
  }

  /** Request a pause or stop; the job keeps its lock until it winds down. */
  request(action: 'pause' | 'stop'): void {
    this.t.status = action === 'pause' ? 'pausing' : 'stopping';
    this.db.save(this.t, 'state', { status: this.t.status });
    this.wake.resolve();
    const answer = this.answer;
    if (answer && !answer.done) answer.reject(new Error('提问已取消'));
    const op = this.t.operation;
    if (this.work && op?.status === 'running' && (resumable(op) || beforeCommand(op))) {
      // Stop the local scheduler/watcher, never request remote cancellation.
      this.work.cancel();
    }
  }

  /** Service shutdown: pause like a user request, then cancel the job task. */
  async cancel(): Promise<void> {
    if (this.t.status === 'running') this.request('pause');
    this.wake.resolve();
    this.cancellation.reject(new Cancelled('controller cancelled'));
  }

  /* ------------------------------------------------------------ lifecycle */

  async initialize(): Promise<void> {
    const t = this.t;
    let op = t.operation;
    if (t.status !== 'running' || t.phase === 'reporting' || t.phase === 'review') return;
    // Earlier versions required a switch for method queries and builds. Do not
    // turn an old query into an unsolicited remote preparation.
    const recovery = t.system_recovery as SystemRecovery | undefined;
    if (
      recovery &&
      (recovery.tool === 'get_benchmark_method' || recovery.tool === 'build_deploy')
    ) {
      delete t.system_recovery;
      if (op && op.tool === 'get_benchmark_method' && op.needs_switch) {
        // Keep the historical failure in the journal, not as a live instruction.
        t.operation = op = null;
      }
      this.db.save(t, 'state', `${recovery.tool} 已无需预先切换系统。`);
    }
    // Older controllers blocked on this exact preflight error. Never infer
    // retryability from arbitrary remote output or an interrupted operation.
    if (
      op &&
      SYSTEM_OPERATIONS.has(op.tool) &&
      op.status === 'failed' &&
      op.phase === 'checking' &&
      op.error === new TargetMismatch().message
    ) {
      this.requireSwitch(op);
      this.db.save(t, 'state', this.switchRequest());
    }
    if (op && op.status === 'failed' && resumable(op)) {
      // Older controllers could label a disconnected watcher as failed.
      if (this.jobPending(op)) {
        this.requireResume(op);
      } else if (op.tool === 'start_benchmark') {
        // The run may have succeeded before local sample collection failed.
        try {
          const result = await this.benchmark(op, { collectOnly: true });
          if (result !== null) {
            delete op.error;
            op.status = 'completed';
            op.result = this.clean(result);
          }
        } catch (error) {
          if (isUserError(error) || isSystemError(error)) this.operationFailed(op, error);
          else throw error;
        }
      }
      this.db.save(t, 'result', this.clean(op));
      if (t.status !== 'running') return;
    }
    if (op && (op.status === 'running' || op.status === 'tracking_paused')) {
      if (resumable(op)) {
        await this.runWork(async (signal) => {
          await this.operate(op, { recover: true, signal });
        });
      } else {
        try {
          this.operationFailed(op, new UncertainSubmission('上次操作中断，结果未知'));
        } finally {
          this.db.save(t, 'result', this.clean(op));
        }
      }
      if (t.status !== 'running') return;
    }
    if (Array.isArray(t.kernel_candidates) && t.kernel_candidates.length === 0) {
      // A failed post-deployment query must not prevent Harness from starting,
      // diagnosing the host or retrying just the query.
      this.memory('当前进度', KERNEL_RECHECK);
    }
    if (t.phase !== 'collection') return;
    if (this.spec.initial && !t.imported) {
      t.baseline = (await this.deps.collect(
        this.actions.config,
        this.spec.initial,
      )) as unknown as Record<string, BaselineGroup>;
      t.imported = true;
      this.memory('性能基线', { history: this.spec.initial, missing: this.missing() });
      this.db.save(t);
    }
    if (this.missing().length === 0) {
      this.beginAnalysis();
      this.db.save(t);
    }
  }

  /** Start the analysis phase once the whole baseline exists. */
  beginAnalysis(): void {
    this.t.phase = 'analysis';
    this.memory('性能基线', this.baselineIds());
  }

  /**
   * Run one detached work item and keep `this.work` current.
   *
   * The abort signal lets a pause stop a local scheduler/watcher (never the
   * remote job), which is what makes `tracking_paused` safe.
   */
  private async runWork(body: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    const work: Work = {
      promise: Promise.resolve(),
      signal: controller.signal,
      cancel: () => controller.abort(),
    };
    // Register the work item *before* the body starts: the body's first
    // synchronous section calls `cancellable`, which reads this signal.
    this.work = work;
    work.promise = (async () => {
      try {
        await body(controller.signal);
      } finally {
        if (this.work === work) this.work = null;
      }
    })();
    work.promise.catch(() => undefined);
    await work.promise;
  }

  // The operation owns its file locks. Wait for cleanup before marking the
  // task paused, so a resumed controller cannot race a detached operation.
  private async cancellable<T>(promise: Promise<T>): Promise<T> {
    const signal = this.work?.signal;
    try {
      return await promise;
    } finally {
      throwIfAborted(signal);
    }
  }

  /** The controller task: initialize, then run the harness conversation. */
  async run(): Promise<void> {
    const t = this.t;
    let failure = '';
    try {
      await this.initialize();
      if (t.status === 'running') await this.runSession();
    } catch (error) {
      if (error instanceof Cancelled) {
        if (this.work) {
          this.work.cancel();
          await this.work.promise.catch(() => undefined);
        }
        failure = '服务已关闭，继续前将核对未完成的操作。';
      } else {
        failure = Controller.error(error);
        if (this.work) await this.work.promise.catch(() => undefined);
      }
    } finally {
      try {
        if (ACTIVE.has(t.status)) {
          const state =
            t.status === 'pausing' ? 'paused' : t.status === 'stopping' ? 'stopped' : 'blocked';
          this.finish(state, this.failure || failure);
        }
      } finally {
        await this.releaseLock();
      }
    }
  }

  private async runSession(): Promise<void> {
    const t = this.t;
    const session = await this.deps.openSession(this.settings, this.root, t.id, {
      resume: Boolean(t.session),
      dispatch: (name, params) => this.dispatch(name, params),
      onCompact: () => this.compacted(),
      onMessage: (text) => this.agentMessage(text),
      onTool: (id, event) => this.nativeTool(id, event),
      onQuestion: (request, signal) => this.askUser(request, signal),
    });
    try {
      await Promise.race([this.loop((prompt) => session.run(prompt)), this.cancellation.promise]);
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  /** Map an internal exception to the task error line (bounded, no stack). */
  static error(error: unknown): string {
    if (isUserError(error)) return truncate(errorText(error), 2048);
    return `操作失败（${errorName(error)}），请检查任务配置及操作记录。`;
  }

  /** Wait for new guidance without closing the session or issuing idle model calls. */
  private async waitForGuidance(error: string): Promise<void> {
    this.t.review_after = this.t.handled;
    this.finish('succeeded', error);
    this.waiting = new Deferred<void>();
    try {
      await Promise.race([this.waiting.promise, this.wake.promise]);
    } finally {
      this.waiting = null;
    }
  }

  /** Only pause, stop or controller failure may interrupt an in-flight turn. */
  async loop(run: (prompt: string) => Promise<string>): Promise<void> {
    const t = this.t;
    let reminders = 0;
    while (t.status === 'running' && !this.wake.done) {
      const pending = this.db.records(t.id, { kind: 'message', after: t.handled, limit: 10 });
      const phase = t.phase;
      if (phase === 'review' && !pending.length && t.handled <= (t.review_after ?? 0)) {
        await this.waitForGuidance('');
        continue;
      }
      this.lastReply = null;
      let answer = '';
      let error = '';
      try {
        const reply = await Promise.race([this.sendPrompt(run, pending), this.wake.promise]);
        if (reply !== undefined) {
          answer = reply;
          this.received();
          if (answer.trim() && this.clean(answer) !== this.lastReply) this.agentMessage(answer);
        }
      } catch (cause) {
        // A failed follow-up must not end the original conversation or lose its report.
        if (t.phase !== 'review' || cause instanceof Cancelled) throw cause;
        this.received();
        error = '本轮回复未完成，请重新发送。' + Controller.error(cause);
      }
      if (this.work) await this.work.promise.catch(() => undefined);
      if (this.failure || t.status !== 'running') break;
      if (this.db.records(t.id, { kind: 'message', after: t.handled, limit: 1 }).length) continue;
      if (t.phase === 'review') {
        reminders = 0;
        await this.waitForGuidance(error);
        continue;
      }
      if (answer.trim().startsWith('BLOCKED:')) {
        throw new Error(answer.replace(/^BLOCKED:/, '').trim() || '等待人工处理');
      }
      if (t.phase !== 'reporting' || phase !== 'reporting') reminders = 0;
      else if (++reminders >= 2) {
        throw new Error('已达标，但 Agent 未提交完整的最终报告。继续后将在原会话重试。');
      }
    }
  }

  /** A tool request or public reply confirms prompt delivery. */
  received(): void {
    this.resuming = false;
    if (this.sentState !== null) {
      this.t.session = true;
      this.t.prompt_state = this.sentState;
      this.sentState = null;
    }
    if (this.inbox > this.t.handled) {
      this.t.handled = this.inbox;
      this.db.save(this.t, 'received', this.inbox);
    }
  }

  private querySummary(
    name: string,
    params: Record<string, unknown>,
    reply: unknown,
  ): Record<string, unknown> | undefined {
    const value = record(reply);
    if (name === 'get_performance_data') {
      let source = params.current ? 'retest' : 'baseline';
      if (source === 'baseline' && value.run_id === this.spec.initial) source = 'history';
      const scores = Array.isArray(value.scores) ? value.scores : [];
      return { source, run_id: value.run_id, count: scores.length, total: value.total };
    }
    if (name === 'get_operation_status') return { tool: value.tool, status: value.status };
    if (name === 'get_benchmark_method') return { system: value.system, benchmark: value.id };
    if (name === 'read_memory' || name === 'read_task_history')
      return { count: Array.isArray(reply) ? reply.length : 0 };
    if (name === 'get_task_context') return { phase: value.phase };
    return undefined;
  }

  /** Dispatch one MCP tool call from the private controller socket. */
  async dispatch(name: string, params: Record<string, unknown>): Promise<unknown> {
    const journal: Record<string, unknown> = { tool: name };
    try {
      // Queries and memory writes do not take the machine operation lock. Keep
      // each lookup in a single record, separate from resumable jobs.
      const allowed = QUERY_PARAMS[name];
      if (allowed !== undefined) {
        let query = params;
        if (name === 'get_performance_data') query = { current: false, offset: 0, ...params };
        const stored: Record<string, unknown> = {};
        for (const key of allowed) {
          if (key in query) stored[key] = query[key];
        }
        journal.params = stored;
        const reply = await this.tool(name, query);
        const summary = this.querySummary(name, query, reply);
        this.record('query', { ...journal, status: 'completed', result: summary });
        return this.clean(reply);
      }
      if (name === 'write_memory') return this.clean(await this.tool(name, params));
      // AsyncLock is FIFO. Check policy and the current task state *after*
      // waiting, since an earlier call may have changed both.
      return await this.gate.run(async () => {
        if (this.work) {
          // The previous waiter disconnected, but its job still owns the
          // machine. Cancelling another waiter must not cancel it.
          await this.work.promise.catch(() => undefined);
        }
        return this.clean(await this.tool(name, params));
      });
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      const message = this.clean(Controller.error(error));
      this.record('rejected', { ...journal, error: message });
      return { error: message };
    }
  }

  /** Build the tool reply from the recorded operation. */
  operationReply(op: Operation): Record<string, unknown> {
    const reply: Record<string, unknown> = { operation_id: op.id, status: op.status };
    const requestId = record(op.params).request_id;
    if (requestId !== undefined && requestId !== null && requestId !== '') {
      reply.request_id = requestId;
    }
    for (const key of [
      'result',
      'error',
      'run_id',
      'exit_code',
      'phase',
      'instruction',
      'diagnostic',
      'resume_required',
    ]) {
      if (key in op) reply[key] = op[key];
    }
    const output = op.output;
    const status = op.status;
    if (typeof output === 'string' && output && (status === 'failed' || status === 'unknown')) {
      reply.output = truncateFromEnd(output, 4096);
    }
    if (op.needs_switch) reply.system_recovery = this.switchRequest();
    if (op.tool === 'start_benchmark' && op.status === 'completed') {
      Object.assign(reply, {
        pending_assessment: this.t.pending_assessment,
        iteration: this.t.iteration,
        memory_summary: this.db.memory(this.t.id).summary(),
        ...toolPolicy.phaseContext(
          this.t.phase as toolPolicy.Phase,
          Boolean(this.t.pending_assessment),
        ),
      });
    }
    return reply;
  }

  /** Run one detached operation and surface controller faults as task failures. */
  private async execute(
    op: Operation,
    params: Record<string, unknown>,
    recover: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.operate(op, { recover, params, signal });
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      // A failed boot transition or controller fault still needs intervention.
      // Stop new submissions before the next waiter acquires the gate.
      this.failure = this.clean(Controller.error(error));
      this.wake.resolve();
    }
  }

  private async confirmConfiguration(detail: string): Promise<boolean> {
    const accept = '采用新配置并重新采集基线';
    const response = await this.askUser(
      {
        request_id: 'config-' + randomUUID(),
        session_id: this.t.id,
        questions: [
          {
            id: 'adopt_configuration',
            question: '执行配置已变化，是否采用新版继续优化？',
            detail,
            options: [{ label: accept }, { label: '暂不优化，保留当前结果' }],
          },
        ],
      },
      new AbortController().signal,
    );
    return response.answers[0]?.selected[0] === accept;
  }

  private async continueOptimization(reason: string): Promise<Record<string, unknown>> {
    const t = this.t;
    const prepared = await this.prepareOptimization?.((detail) =>
      this.confirmConfiguration(detail),
    );
    if (t.status !== 'running') throw new Error('任务已暂停或结束');
    if (prepared === null) {
      t.review_after = t.handled;
      this.db.save(t, 'state', '未采用新配置，保留当前结果。');
      return { phase: t.phase, instruction: '用户暂不继续优化。保留当前结果，等待新消息。' };
    }
    if (this.db.records(t.id, { kind: 'message', after: t.handled, limit: 1 }).length) {
      throw new Error('请先用 get_task_context 查看新增人工指导。');
    }
    if (!prepared && !this.execution) throw new Error('请先核对执行配置。');
    const changed = prepared?.changed ?? false;
    const next: PerformanceTask = {
      ...t,
      phase: changed ? 'collection' : 'analysis',
      assessment: null,
    };
    delete next.final_report;
    delete next.review_after;
    if (prepared) {
      next.configuration = prepared.configuration;
      if (changed) {
        next.spec = { ...prepared.spec, initial: null };
        next.digest = prepared.digest;
        next.configuration_from_iteration = t.iteration + 1;
        next.baseline = {};
        next.current = null;
        next.pending_assessment = null;
        next.operation = null;
        next.proposal = null;
        next.changes = [];
        next.deployed = [];
        delete next.grub;
        delete next.imported;
        delete next.tested_changes;
        delete next.system_recovery;
        delete next.kernel_candidates;
      } else if (t.grub) {
        const target = prepared.actions.systems.get(this.spec.target);
        if (!target) throw new TargetMismatch();
        target.system.grub_entry = asText(t.grub);
      }
    }
    const note = changed
      ? '已确认配置变更。先重新采集所有系统的基线，再正式复测。旧数据仅供查阅，不得用于新版达标评估。'
      : '根据用户反馈继续优化。';
    const message = scrub(this.clean(note + reason), prepared?.secrets);
    this.db.save(next, 'state', message);
    if (prepared) {
      this.execution = prepared.actions;
      for (const secret of prepared.secrets)
        if (!this.secrets.includes(secret)) this.secrets.push(secret);
      Object.assign(this.spec, next.spec);
    }
    for (const key of Object.keys(t)) if (!(key in next)) delete t[key];
    Object.assign(t, next);
    this.readRunId = null;
    t.prompt_state = this.promptState();
    this.memory('当前进度', message);
    return { ...this.context(), instruction: note };
  }

  /** Execute one MCP tool; throws for policy violations (recorded as rejected). */
  async tool(name: string, p: Record<string, unknown>): Promise<unknown> {
    const t = this.t;
    const spec = this.spec;
    let op = t.operation;
    if (this.failure || t.status !== 'running') {
      throw new Error(this.failure || '任务已暂停或结束');
    }
    this.received();
    const pending = t.pending_assessment;
    if (t.phase === 'reporting' || t.phase === 'review') {
      if (!REPORT_TOOLS.some((tool) => tool === name))
        throw new Error('报告阶段请先根据用户新要求调用 continue_optimization，再执行优化操作。');
    } else if (!(toolPolicy.TOOLS as readonly string[]).includes(name)) {
      throw new Error('未知的 AutoBench MCP 工具');
    }
    if (name === 'get_task_context') {
      const messages = this.db.records(t.id, { kind: 'message', after: t.handled, limit: 10 });
      const context = this.context();
      if (messages.length > 0) {
        context.new_guidance = messages.map((row) => row.body);
        this.inbox = messages[messages.length - 1]!.seq;
      }
      const state = this.promptState();
      if (!jsonEqual(t.prompt_state ?? null, state)) {
        t.prompt_state = state;
        this.db.save(t);
      }
      return context;
    }
    if (!('prompt_state' in t) && t.session) {
      throw new Error('上下文已压缩，请先用 get_task_context 恢复任务记忆。');
    }
    if (EVIDENCE_TOOLS.some((tool) => tool === name)) {
      const result = readEvidence(this.db, t, name, p);
      if (name === 'get_performance_data' && p.current) {
        const { scores, run_id } = record(result);
        if (Array.isArray(scores) && scores.length > 0) this.readRunId = asText(run_id);
      }
      return result;
    }
    if (name === 'continue_optimization' || name === 'submit_final_report') {
      if (this.db.records(t.id, { kind: 'message', after: t.handled, limit: 1 }).length) {
        throw new Error('请先用 get_task_context 查看新增人工指导。');
      }
      if (
        (name === 'continue_optimization' || t.phase === 'review') &&
        t.handled <= (t.review_after ?? 0)
      ) {
        throw new Error('请等待用户提出新的优化要求或报告修改意见。');
      }
      if (name === 'continue_optimization') {
        if (typeof p.reason !== 'string' || !p.reason.trim())
          throw new Error('请说明需要继续优化的原因');
        return this.continueOptimization(p.reason.trim());
      }
      const report = renderReport(this.clean(p), t.assessment);
      const next = {
        ...t,
        phase: 'review',
        final_report: report,
        review_after: t.handled,
        report_revision: (t.report_revision ?? 0) + 1,
      };
      this.db.save(next, 'agent', report);
      Object.assign(t, next);
      return {
        phase: 'review',
        report_revision: t.report_revision,
        instruction: '报告已保存。结束本轮并等待用户反馈。',
      };
    }
    if (name === 'get_benchmark_method') {
      const system = p.system === null || p.system === undefined ? spec.target : asText(p.system);
      if (!spec.systems.includes(system)) throw new Error('系统未获授权');
      if (!this.execution) {
        return {
          system,
          id: spec.benchmark,
          source_sha256: t.digest,
          historical: true,
          method: t.configuration?.method ?? '历史任务未保存测试参数，请以正式运行记录为准。',
        };
      }
      return this.actions.benchmarkMethod(system);
    }
    if (name === 'write_memory') {
      if (p.system !== null && p.system !== undefined && !spec.systems.includes(asText(p.system))) {
        throw new Error('系统未获授权');
      }
      const notes = this.db.memory(t.id);
      const cleaned = this.clean(p) as Record<string, unknown>;
      const note = notes.prepare(asText(cleaned.category), asText(cleaned.text), {
        system: (cleaned.system ?? null) as string | null,
        supersedes: (cleaned.supersedes ?? null) as number | null,
        status: (cleaned.status ?? null) as string | null,
        hypothesis_id: (cleaned.hypothesis_id ?? null) as number | null,
      });
      const seq = this.db.record(t, 'memory', note);
      if (p.category === '剖析证据') {
        t.experiments_since_profile = 0;
        this.db.save(t);
      }
      return { saved: true, seq, memory_id: note.memory_id ?? seq };
    }
    if ('system' in p && !spec.systems.includes(asText(p.system))) {
      throw new Error('系统未获授权');
    }
    if (name === 'run_configuration_experiment') {
      const system = p.system === null || p.system === undefined ? spec.target : asText(p.system);
      if (system !== spec.target) throw new Error('配置实验只能在优化目标系统上执行');
      validateExperiment(p);
      if (p.hypothesis_id !== null && p.hypothesis_id !== undefined) {
        this.db.memory(t.id).hypothesis(Number(p.hypothesis_id));
      }
    }
    if ('software' in p && !spec.software.includes(asText(p.software))) {
      throw new Error('软件未获授权');
    }
    let recover = false;
    const resuming = t.operation;
    if (resuming?.resume_required) {
      if (name !== resuming.tool || !jsonEqual(this.clean(p), resuming.params)) {
        throw new Error(asText(resuming.instruction));
      }
      recover = true;
    }
    if (JOB_TOOLS.has(name)) {
      const requestId = p.request_id;
      if (typeof requestId !== 'string' || requestId.trim() === '' || [...requestId].length > 128) {
        throw new Error('请为本次作业指定 1 至 128 字符的唯一 request_id');
      }
      if (requestId !== this.clean(requestId)) {
        throw new Error('请勿在 request_id 中使用敏感信息');
      }
      const previous = this.db.operation(t.id, { request_id: requestId }) as Operation | null;
      if (previous && !recover) {
        if (previous.tool !== name || !jsonEqual(previous.params, this.clean(p))) {
          throw new Error('request_id 已用于其他操作，请核对原请求参数');
        }
        // Legacy builds could fail a system check before submission. Never
        // replay a build that reached submission or completion.
        const legacyBuild =
          name === 'build_deploy' &&
          Boolean(previous.needs_switch) &&
          !previous.submitted &&
          !('exit_code' in previous);
        if (!legacyBuild) return { ...this.operationReply(previous), reused: true };
      }
    }
    if (this.db.records(t.id, { kind: 'message', after: t.handled, limit: 1 }).length > 0) {
      throw new Error('有新人工要求，请先调用 get_task_context 读取 new_guidance');
    }
    if (name === 'resolve_diagnostic') {
      const note = diagnostics.resolve(
        t,
        asText(p.operation_id),
        asText(p.outcome),
        this.clean(asText(p.reason)),
      );
      this.db.save(t, 'memory', { category: '诊断处理', text: note });
      return { saved: true, operation_id: p.operation_id, outcome: p.outcome };
    }
    // Only direct machine operations depend on the diagnostic preflight.
    // Official runs and deployments handle their own boot verification.
    const switchRequest = this.switchRequest();
    if ((SYSTEM_OPERATIONS.has(name) || name === 'switch_system') && switchRequest) {
      if (
        name !== 'switch_system' ||
        asText(p.system) !== switchRequest.system ||
        Boolean(p.candidate_grub)
      ) {
        throw new Error(switchRequest.instruction);
      }
    }
    if (name === 'ssh_exec' && p.retry_of !== null && p.retry_of !== undefined) {
      const id = asText(p.retry_of);
      if (!t.pending_diagnostics?.[id]) {
        const previous = this.db.operation(t.id, { operation_id: id });
        if (previous?.needs_switch || previous?.tool === 'switch_system') {
          throw new Error(
            '预检和切换均未执行原命令。请沿用 retry.params 中的 retry_of，原来未填就不填。',
          );
        }
      }
      const item = diagnostics.lookup(t, id);
      if (item.system !== asText(p.system)) throw new Error('请在原诊断系统上重试');
    }
    if (name === 'submit_assessment') {
      if (!pending || asText(p.run_id) !== pending) {
        throw new Error('只能评估当前待评估的正式复测记录');
      }
      if (this.readRunId !== pending) {
        throw new Error('请先用 get_performance_data 读取本轮目标系统复测数据（current=true）');
      }
      if (typeof p.achieved !== 'boolean' || !asText(p.reason).trim()) {
        throw new Error('请说明是否达标，并提供实测数据和判断依据');
      }
      const summary = typeof p.change_summary === 'string' ? p.change_summary.trim() : '';
      if (p.achieved && !summary) {
        throw new Error('请用 change_summary 说明最终保留的关键修改及作用，无修改时明确说明。');
      }
      const result = {
        ...(summary ? { change_summary: this.clean(summary) } : {}),
        run_id: pending,
        iteration: t.iteration,
        achieved: p.achieved,
        reason: this.clean(asText(p.reason).trim()),
      };
      t.assessment = result as unknown as Record<string, unknown>;
      t.pending_assessment = null;
      const snapshot = (t.tested_changes as Record<string, unknown> | null | undefined) ?? {
        proposal: t.proposal,
        changes: t.changes,
      };
      delete t.tested_changes;
      t.phase = result.achieved ? 'reporting' : 'analysis';
      if (result.achieved) t.review_after = t.handled;
      t.prompt_state = this.promptState();
      this.db.save(t, 'iteration', this.clean({ ...result, ...snapshot }));
      this.memory('目标评估', result);
      if (result.achieved) {
        return {
          status: 'running',
          ...toolPolicy.phaseContext('reporting'),
          instruction: '请在当前会话直接调用 submit_final_report 提交报告。',
        };
      }
      return {
        ...toolPolicy.phaseContext(t.phase as toolPolicy.Phase),
        memory_summary: this.db.memory(t.id).summary(),
      };
    }
    if (name === 'submit_proposal') {
      if (Object.values(p).some((value) => typeof value !== 'string' || !value.trim())) {
        throw new Error('请完整填写方案');
      }
      t.proposal = this.clean(p);
      if (t.phase === 'analysis') t.phase = 'validation';
      t.prompt_state = this.promptState();
      this.db.save(t, 'proposal', t.proposal);
      this.memory('优化方案', t.proposal);
      return {
        iteration: t.iteration,
        ...toolPolicy.phaseContext(t.phase as toolPolicy.Phase),
        memory_summary: this.db.memory(t.id).summary(),
      };
    }
    if (name === 'start_benchmark' && !recover) {
      if (pending) throw new Error(toolPolicy.ASSESSMENT);
      if (Array.isArray(t.kernel_candidates) && t.kernel_candidates.length === 0) {
        throw new Error(KERNEL_RECHECK);
      }
      if ('kernel_candidates' in t) {
        throw new Error('请通过 switch_system 启动并核验本轮部署的内核');
      }
    }
    if (p.candidate_grub) {
      const candidates = Array.isArray(t.kernel_candidates) ? t.kernel_candidates : [];
      const ids = new Set(candidates.map((entry) => asText(entry.id)));
      if (asText(p.system) !== spec.target || !ids.has(asText(p.candidate_grub))) {
        throw new Error('只能核验已部署的目标内核');
      }
    }
    for (const [key, value] of Object.entries(p)) {
      if (key === 'candidate_grub' || key === 'description') continue;
      if (typeof value === 'string' && !value.trim()) throw new Error('操作内容不能为空');
    }
    if (!recover) {
      if (name === 'switch_system') {
        diagnostics.checkSwitch(t, [asText(p.system)], Boolean(p.candidate_grub));
      } else if (JOB_TOOLS.has(name)) {
        const collecting = name === 'start_benchmark' && t.phase === 'collection';
        diagnostics.checkSwitch(t, collecting ? this.missing() : [spec.target]);
      }
      op = {
        id: randomUUID().replace(/-/g, ''),
        tool: name,
        status: 'running',
        params: this.clean(p) as Record<string, unknown>,
        started: Date.now() / 1000,
      };
      t.operation = op;
      this.db.save(t, 'tool', op);
    }
    const operation = op as Operation;
    const controller = new AbortController();
    const work: Work = {
      promise: Promise.resolve(),
      signal: controller.signal,
      cancel: () => controller.abort(),
    };
    this.work = work;
    work.promise = (async () => {
      try {
        await this.execute(operation, p, recover, controller.signal);
      } finally {
        if (this.work === work) this.work = null;
      }
    })();
    work.promise.catch(() => undefined);
    await work.promise;
    // As with a prompt, acknowledge the delivered state on the next agent
    // action. A dropped response must still be recoverable.
    if ('prompt_state' in t) this.sentState = this.promptState();
    return this.operationReply(operation);
  }

  /** Record one paired configuration trial and its instruction. */
  recordExperiment(op: Operation, result: Record<string, unknown>): void {
    const t = this.t;
    const params = op.params;
    const count = (t.experiments_since_profile ?? 0) + 1;
    t.experiments_since_profile = count;
    const text = (value: unknown): string => (typeof value === 'string' ? value : '');
    const note: Record<string, unknown> = {
      operation_id: op.id,
      system: this.spec.target,
      comparison: truncate(text(params.comparison), 500),
      hypothesis: truncate(text(params.hypothesis), 500),
      evidence: truncate(text(params.evidence), 500),
      expected_effect: truncate(text(params.expected_effect), 500),
      original_value: params.original_value,
      trial_value: params.trial_value,
      verified: result.verified,
      restored: result.restored,
    };
    if (result.verified) {
      for (const key of ['control', 'trial'] as const) {
        note[key] = truncate(this.clean(text(record(result[key]).output)), 500);
      }
      op.instruction =
        '配置和恢复已核验。比较两组指标、波动和反例，记录实验结论，不能以单次结果认定根因。';
    } else {
      note.error = op.instruction = asText(result.error);
    }
    if (count >= 2) {
      op.instruction =
        asText(op.instruction) +
        ` 已连续进行 ${count} 组配置实验。若结果不稳定或与预测矛盾，请停止扫参，` +
        '补做针对性 tracing 或 profiling 并用 write_memory 记录剖析证据。';
    }
    this.memory('配置实验', note, { hypothesis_id: params.hypothesis_id });
    if (!result.verified) {
      op.result = this.clean(result);
      throw new Error(asText(result.error));
    }
  }

  /** Run one operation, mapping each failure class to its retry semantics. */
  async operate(
    op: Operation,
    options: { recover?: boolean; params?: Record<string, unknown>; signal?: AbortSignal } = {},
  ): Promise<void> {
    const t = this.t;
    const name = op.tool;
    const recover = options.recover ?? false;
    const p = options.params ?? op.params;
    this.output = Buffer.alloc(0);
    let result: Record<string, unknown>;
    try {
      if (t.status !== 'running') {
        if (!recover) op.status = 'skipped';
        return;
      }
      if (recover) {
        for (const key of ['error', 'instruction', 'resume_required', 'result', 'output']) {
          delete op[key];
        }
        if (name === 'start_benchmark') delete op.phase;
        op.status = 'running';
        this.db.save(t);
      }
      if (name === 'start_benchmark') {
        result = (await this.benchmark(op)) as Record<string, unknown>;
      } else if (name === 'build_deploy') {
        await this.cancellable(
          this.actions.build(
            String(p.software),
            op,
            this.progressCallback,
            recover,
            options.signal,
          ),
        );
        // Deployment has verified the target EFI and may have rebooted.
        delete t.system_recovery;
        t.deployed.push(String(p.software));
        result = { deployed: p.software };
        if (op.git_commit) result.git_commit = op.git_commit;
        t.changes.push({ ...result });
        if (p.kernel) {
          t.kernel_candidates = [];
          op.result = this.clean(result);
          this.db.save(t);
          await this.queryKernels(op, result);
        }
      } else {
        const system =
          p.system === undefined || p.system === null ? this.spec.target : asText(p.system);
        if (name === 'switch_system') this.progress({ phase: 'checking' });
        result = await this.cancellable(
          this.actions.remote(name, system, p, this.progressCallback, options.signal),
        );
        if (name === 'run_configuration_experiment') this.recordExperiment(op, result);
        if (name === 'ssh_exec' && !result.exit_code && WRITE_ERROR.test(asText(result.output))) {
          op.instruction =
            '脚本退出码为 0，但输出包含疑似写入错误。先回读核对实际值，' +
            '核验前不得采用实验结果。临时对照用 run_configuration_experiment。';
        }
        if (name === 'switch_system' && t.system_recovery) {
          const retry = t.system_recovery;
          delete t.system_recovery;
          result.retry = retry;
          result.instruction =
            '系统已核验，原操作在预检时尚未执行。请用 retry.tool 和 retry.params 重试，' +
            '不要新增或改写 retry_of，预检及切换的 operation_id 均不可用于 retry_of。' +
            '遵守最新人工指导，不得将脱敏占位符作为实参。';
        }
        if (name === 'switch_system') {
          const outstanding = diagnostics.pending(t).filter((item) => item.system === system);
          if (outstanding.length > 0) {
            result.pending_diagnostics = outstanding.map((item) => ({ ...item }));
            for (const item of outstanding) delete item.deferred_reason;
            op.instruction = '当前系统有未完成诊断，请查看 pending_diagnostics 并优先补采或核验。';
          }
        }
        if (p.save_as && !result.exit_code && !result.truncated) {
          const extensions: Record<string, string> = { text: 'txt', svg: 'svg', folded: 'folded' };
          const extension = extensions[asText(p.save_as)];
          if (extension === undefined) throw new Error('未知的产物格式');
          const file = `iteration-${t.iteration}-${randomUUID().replace(/-/g, '')}.${extension}`;
          const directory = privateDir(path.join(this.actions.root, 'artifacts'));
          const sanitized = this.clean(asText(result.output));
          writeFileSync(path.join(directory, file), sanitized);
          this.record('artifact', { file, system });
          result.file = file;
          result.output = truncate(sanitized, 4096);
        } else if (p.save_as) {
          result.output = truncateFromEnd(asText(result.output), 8192);
        }
        if (p.candidate_grub) {
          t.grub = asText(p.candidate_grub);
          delete t.kernel_candidates;
        } else if (
          name === 'switch_system' &&
          system === this.spec.target &&
          Array.isArray(t.kernel_candidates) &&
          t.kernel_candidates.length === 0
        ) {
          await this.queryKernels(op, result);
        }
        if (name === 'apply_configuration') {
          t.changes.push(this.clean({ command: p.command, ...result }) as Record<string, unknown>);
          const error = configurationError(result);
          if (error) {
            this.record('configuration', result);
            op.result = this.clean(result);
            throw new Error(error);
          }
          t.deployed.push('configuration');
        }
        if (name === 'prepare_benchmark' && !result.exit_code) {
          this.memory('环境事实', { system, ...result });
        }
        if (result.exit_code) {
          op.result = this.clean(result);
          op.exit_code = Number(result.exit_code);
          throw new Error(`${name} 命令失败，退出码 ${asText(result.exit_code)}`);
        }
      }
      op.status = 'completed';
      op.result = this.clean(result);
      if (name === 'ssh_exec') {
        const item = diagnostics.track(t, op);
        if (item) this.memory(item.status === 'needs_review' ? '诊断重试' : '失败经验', item);
      }
    } catch (error) {
      if (error instanceof Cancelled) {
        if (t.status !== 'pausing' && t.status !== 'stopping') throw error;
        if (beforeCommand(op)) {
          op.status = 'skipped';
        } else if (resumable(op)) {
          op.status = 'tracking_paused';
        } else {
          throw error;
        }
        return;
      }
      if (error instanceof TargetMismatch && SYSTEM_OPERATIONS.has(name)) {
        this.requireSwitch(op, error.detail);
        return;
      }
      this.operationFailed(op, error);
    } finally {
      if (this.output.length > 0 && (name !== 'start_benchmark' || op.status !== 'completed')) {
        op.output = this.clean(this.output.toString('utf8'));
      }
      this.db.save(t, 'result', this.clean(op));
    }
  }

  /** Query the deployed candidate kernels, keeping the deployment result. */
  async queryKernels(op: Operation, result: Record<string, unknown>): Promise<void> {
    this.progress({ phase: 'checking' });
    let candidates: Array<Record<string, unknown>>;
    try {
      candidates = await this.actions.kernels(this.spec.target);
      if (candidates.length === 0) throw new Error('未发现可核验的候选内核');
    } catch (error) {
      if (isUserError(error) || isSystemError(error)) op.instruction = KERNEL_RECHECK;
      throw error;
    }
    this.t.kernel_candidates = candidates;
    result.kernel_candidates = candidates;
  }

  /** True while a detachable operation still has a running remote job. */
  jobPending(op: Operation): boolean {
    if (!resumable(op)) return false;
    if (op.tool === 'start_benchmark') {
      const store = this.deps.store(this.db.state);
      try {
        return !HISTORY_TERMINAL.has(store.run(asText(op.run_id)).status);
      } finally {
        store.close();
      }
    }
    return true;
  }

  /** Bind a receipt to an existing job so it can only be resumed by identity. */
  requireResume(op: Operation): void {
    // Legacy tasks predate request IDs.
    if (!record(op.params).request_id) op.params.request_id = randomUUID().replace(/-/g, '');
    op.status = 'unknown';
    op.resume_required = true;
    op.instruction =
      `${op.tool} 作业可能仍在运行。请先用 get_task_context 核对 operation，` +
      '使用原 request_id 和全部原参数恢复跟踪，禁止换 ID 重复提交。';
  }

  /** Return tool failures to Harness while protecting unresolved remote work. */
  operationFailed(op: Operation, error: unknown): void {
    const name = op.tool;
    op.status = 'failed';
    op.error = this.clean(Controller.error(error));
    if (this.jobPending(op)) {
      this.requireResume(op);
    } else if (
      error instanceof UncertainSubmission ||
      ((error instanceof ConnectionLost || isTimeout(error)) &&
        (op.phase === 'executing' || op.phase === 'deploying' || op.phase === 'transferring'))
    ) {
      op.status = 'unknown';
      op.instruction =
        '命令可能已执行，AutoBench 未重放。请先只读核实现状，再决定下一步，勿盲目重试。';
    }
    if (name === 'run_configuration_experiment' && op.phase === 'executing' && !('result' in op)) {
      op.instruction =
        '配置实验中断，本组无效，恢复状态未确认。请先只读核对原值和现场，勿重放实验。';
      this.memory(
        '配置实验',
        {
          operation_id: op.id,
          system: this.spec.target,
          error: op.instruction,
          verified: false,
        },
        { hypothesis_id: op.params.hypothesis_id },
      );
    }
    let item: Record<string, unknown> | undefined =
      name === 'ssh_exec'
        ? (diagnostics.track(this.t, op) as Record<string, unknown> | undefined)
        : undefined;
    if (!item) {
      item = { tool: name, reason: op.error, status: op.status, operation_id: op.id };
      if (SYSTEM_OPERATIONS.has(name) || name === 'switch_system') {
        item.system = asText(op.params.system ?? this.spec.target);
      }
    }
    this.memory('失败经验', item, { hypothesis_id: op.params.hypothesis_id });
    // A failed boot transition requires reconciliation. Storage/controller
    // faults also must not be treated as a routine remote tool failure.
    if (op.phase === 'switching' || !(isUserError(error) || isSystemError(error))) {
      throw new Error(asText(op.error));
    }
  }

  /** Run the official benchmark (baseline collection or target retest). */
  async benchmark(
    op: Operation,
    options: { collectOnly?: boolean } = {},
  ): Promise<Record<string, unknown> | null> {
    const t = this.t;
    const spec = this.spec;
    const collectOnly = options.collectOnly ?? false;
    const first = t.phase === 'collection';
    const systems = first ? this.missing() : [spec.target];
    let config = goals.subset(this.actions.config, systems, spec.benchmark);
    if (!collectOnly && !op.run_id) {
      const iteration = first ? t.iteration : t.iteration + 1;
      config = {
        ...config,
        policy: { ...config.policy, plan_name: `性能工程 · ${spec.name} · ${iteration}` },
      };
      op.run_id = this.deps.createRun(config);
      // The scheduler now owns the boot state. A later direct operation will
      // preflight again instead of replaying the old diagnostic.
      delete t.system_recovery;
      if (!first) {
        t.phase = 'validation';
        t.iteration = iteration;
      }
      this.db.save(t, 'run', op.run_id);
    }
    const runId = asText(op.run_id);
    const probeStore = this.deps.store(this.db.state);
    let status: string;
    try {
      status = probeStore.run(runId).status;
    } finally {
      probeStore.close();
    }
    if (collectOnly && status !== 'succeeded') return null;
    if (!HISTORY_TERMINAL.has(status)) {
      const report = (line: string): void => {
        this.record('log', line);
        this.progress({ chunk: Buffer.from(this.clean(line) + '\n') });
      };
      const signal = this.work?.signal;
      status = await this.cancellable(
        this.deps.executeRun(runId, this.db.state, {
          report,
          ...(signal !== undefined ? { signal } : {}),
        }),
      );
    }
    if (status !== 'succeeded') {
      const failures: Array<Record<string, unknown>> = [];
      const store = this.deps.store(this.db.state);
      try {
        for (const job of store.jobs(runId)) {
          if (job.status === 'blocked' || job.status === 'pending' || job.status === 'succeeded') {
            continue;
          }
          const details = job.details;
          if (!details.remote_dir && (Boolean(details.switch) || Boolean(details.efi_bootstrap))) {
            op.phase = 'switching';
          }
          const failure: Record<string, unknown> = {
            id: job.id,
            machine: job.machine,
            system: job.system,
            repetition: job.repetition,
            status: job.status,
          };
          for (const key of ['reason', 'exit_code', 'output']) {
            if (key in details) failure[key] = details[key];
          }
          failures.push(failure);
        }
      } finally {
        store.close();
      }
      op.result = this.clean({ failed_jobs: failures.slice(0, 3) }) as Record<string, unknown>;
      const reason =
        failures
          .slice(0, 3)
          .filter((job) => Boolean(job.reason))
          .map((job) => `${asText(job.machine)}/${asText(job.system)}：${asText(job.reason)}`)
          .join('，') || '请检查运行记录';
      throw new Error(`运行 ${runId} 未成功（${status}），${reason}`);
    }
    const data = await this.deps.collect(config, runId);
    const collected = new Set(Object.keys(data));
    if (collected.size !== systems.length || systems.some((system) => !collected.has(system))) {
      throw new Error('正式样本不完整或指标与测试方法不匹配，请检查运行报告');
    }
    if (first) {
      Object.assign(t.baseline, data as unknown as Record<string, BaselineGroup>);
      this.beginAnalysis();
      return { run_id: runId, systems };
    }
    t.current = data[spec.target] as unknown as BaselineGroup;
    t.pending_assessment = runId;
    t.tested_changes = { proposal: t.proposal, changes: t.changes };
    t.proposal = null;
    t.changes = [];
    t.deployed = [];
    return { run_id: runId, instruction: toolPolicy.ASSESSMENT };
  }
}

/* ----------------------------------------------------------------- helpers */

/** Resolve after `ms` milliseconds (never keeps the process alive on its own). */
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
