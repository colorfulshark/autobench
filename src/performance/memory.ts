/**
 * Task-local views over the append-only memory journal, including legacy notes.
 *
 * Mirrors `src/autobench/performance/memory.py` exactly: notes are immutable
 * records, a later record with the same `memory_id` supersedes an earlier one,
 * and every view (`grouped`/`focus`/`summary`/`recovery`) is derived from the
 * current revision of each note.
 */

export const CATEGORIES = [
  '环境事实',
  '分析发现',
  '失败经验',
  '当前进度',
  '剖析证据',
  '待验证假设',
  '实验结论',
] as const;

export type Category = (typeof CATEGORIES)[number];

export const STATUSES = ['pending', 'confirmed', 'refuted'] as const;

export type Status = (typeof STATUSES)[number];

export const HYPOTHESIS = '待验证假设';

/** The goal, context and guidance have dedicated fields in the task prompt. */
export const CORE = new Set(['目标与约束', '补充资料', '人工指导']);

/** Per-category selection limits used by `focus()`; every other category keeps 1. */
export const LIMITS: Record<string, number> = {
  剖析证据: 3,
  分析发现: 3,
  实验结论: 2,
  环境事实: 2,
};

export type MemoryText = string | Record<string, unknown>;

export interface MemoryNote {
  category: string;
  text: MemoryText;
  memory_id?: number;
  system?: string | null;
  status?: string;
  hypothesis_id?: number | null;
  hypothesis_status?: string;
  superseded_by?: number;
  supersedes?: number;
  occurrences?: number;
  [key: string]: unknown;
}

/** One row from `Journal.records(key, "memory")`. */
export interface MemoryRecord {
  seq: number;
  at?: number;
  kind?: string;
  task?: string;
  body: MemoryNote;
  iteration: number;
}

export interface MemorySearchOptions {
  after?: number;
  category?: string | null;
  keyword?: string | null;
  system?: string | null;
  status?: string | null;
  hypothesis_id?: number | null;
  include_history?: boolean;
  view?: 'grouped' | 'focus' | 'history' | null;
}

export interface MemoryPrepareOptions {
  system?: string | null;
  supersedes?: number | null;
  status?: string | null;
  hypothesis_id?: number | null;
}

export interface PythonJsonOptions {
  /** Emit object keys in sorted order (`json.dumps(sort_keys=True)`). */
  sortKeys?: boolean;
  /** Escape non-ASCII characters as `\uXXXX` (Python's default). */
  ensureAscii?: boolean;
}

/**
 * Python's `json.dumps` for the plain data shapes stored in the journal.
 *
 * Default separators are `", "` and `": "`, object order is insertion order and
 * `ensure_ascii=True` escapes every non-ASCII code unit. Keeping this identical
 * to Python matters because failure summaries are grouped by their JSON text.
 */
export function pythonJsonDumps(value: unknown, options: PythonJsonOptions = {}): string {
  const sortKeys = options.sortKeys ?? false;
  const ensureAscii = options.ensureAscii ?? true;
  return encodeJson(value, sortKeys, ensureAscii);
}

function encodeJson(value: unknown, sortKeys: boolean, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return encodeJsonString(value, ensureAscii);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Out of range float values are not JSON compliant');
    }
    return Number.isInteger(value) ? String(value) : pythonFloatRepr(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    return `[${value.map((item) => encodeJson(item, sortKeys, ensureAscii)).join(', ')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    let keys = Object.keys(record).filter((key) => record[key] !== undefined);
    if (sortKeys) keys = keys.sort();
    const entries = keys.map(
      (key) =>
        `${encodeJsonString(key, ensureAscii)}: ${encodeJson(record[key], sortKeys, ensureAscii)}`,
    );
    return `{${entries.join(', ')}}`;
  }
  throw new Error(`cannot serialise ${typeof value} as JSON`);
}

function encodeJsonString(text: string, ensureAscii: boolean): string {
  const encoded = JSON.stringify(text);
  if (!ensureAscii) return encoded;
  return encoded.replace(
    /[\u0080-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Shortest round-trip decimal for a non-integral double, formatted like
 * `repr(float)` in Python: scientific notation below 1e-4 and from 1e16.
 */
function pythonFloatRepr(value: number): string {
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  const exponential = absolute.toExponential();
  const [mantissa = '', exponentText = '0'] = exponential.split('e');
  const digits = mantissa.replace('.', '');
  const exponent = Number(exponentText);
  if (exponent < -4 || exponent >= 16) {
    const fraction = digits.slice(1);
    const head = fraction.length > 0 ? `${digits.slice(0, 1)}.${fraction}` : digits.slice(0, 1);
    const exponentSign = exponent < 0 ? '-' : '+';
    const magnitude = Math.abs(exponent).toString().padStart(2, '0');
    return `${sign}${head}e${exponentSign}${magnitude}`;
  }
  if (exponent >= 0) {
    const integer = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0');
    const fraction = digits.slice(exponent + 1);
    return `${sign}${integer}${fraction.length > 0 ? `.${fraction}` : ''}`;
  }
  return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Slice by Unicode code points so a limit counts the same characters Python's
 * `str` slicing does (a surrogate pair is one character, not two).
 */
function truncate(text: string, limit: number): string {
  const characters = [...text];
  return characters.length <= limit ? text : characters.slice(0, limit).join('');
}

/** Group equal summaries, not all failures with the same exit code. */
export function failureKey(note: MemoryNote): string {
  let text: unknown = note.text;
  if (isRecord(text)) {
    text = Object.fromEntries(
      Object.entries(text).filter(([key]) => key !== 'operation_id' && key !== 'attempts'),
    );
  }
  return pythonJsonDumps([note.system ?? null, note.hypothesis_id ?? null, text], {
    sortKeys: true,
  });
}

/** Bucket key for per-category focus limits (`bucket()` in Python). */
export function bucket(note: MemoryNote): string {
  const category = note.category;
  if (category === '环境事实') return bucketKey(category, note.system ?? null);
  if (category === HYPOTHESIS) return bucketKey(category, note.status ?? null);
  if (category === '配置实验' && isRecord(note.text)) {
    return bucketKey(category, note.text.verified ?? null);
  }
  return bucketKey(category, null);
}

function bucketKey(category: string, detail: unknown): string {
  return JSON.stringify([category, detail]);
}

export class Memory {
  readonly history: MemoryRecord[];
  readonly current: Map<number, MemoryRecord>;

  constructor(records: MemoryRecord[]) {
    this.history = records;
    this.current = new Map();
    for (const row of records) {
      const note = row.body;
      // Legacy notes predate stable IDs; the creating record's sequence is the ID
      // (`setdefault`, so an existing key is never overwritten).
      if (!('memory_id' in note) || note.memory_id === undefined || note.memory_id === null) {
        note.memory_id = row.seq;
      }
      if (isRecord(note.text) && note.text.system && !('system' in note)) {
        note.system = note.text.system as string;
      }
      if (note.category === HYPOTHESIS && !('status' in note)) note.status = 'pending';
      const key = note.memory_id ?? row.seq;
      const previous = this.current.get(key);
      if (previous) previous.body.superseded_by = row.seq;
      // Re-inserting moves the revision to the end, matching Python's
      // `pop` + assignment (dict insertion order drives every view's order).
      this.current.delete(key);
      this.current.set(key, row);
    }
    for (const row of this.current.values()) {
      const note = row.body;
      const hypothesis = note.hypothesis_id;
      if (hypothesis === undefined || hypothesis === null) continue;
      const source = this.current.get(hypothesis);
      if (source) note.hypothesis_status = source.body.status;
    }
  }

  hypothesis(key: number): MemoryNote {
    const row = this.current.get(key);
    if (!row || row.body.category !== HYPOTHESIS) {
      throw new Error('请使用本任务假设的 memory_id');
    }
    return row.body;
  }

  prepare(category: string, text: string, options: MemoryPrepareOptions = {}): MemoryNote {
    if (
      !(CATEGORIES as readonly string[]).includes(category) ||
      typeof text !== 'string' ||
      text.trim().length === 0
    ) {
      throw new Error('请填写有效的记忆分类及内容');
    }
    // Python tests `if system:` (truthiness), so an empty string behaves like
    // "not provided" everywhere below.
    let system = options.system ?? null;
    if (system === '') system = null;
    let status = options.status ?? null;
    let hypothesisId = options.hypothesis_id ?? null;
    const supersedes = options.supersedes ?? null;
    const note: MemoryNote = { category, text: truncate(text.trim(), 4000) };
    if (supersedes !== null) {
      const previousRow = [...this.current.values()].find((row) => row.seq === supersedes);
      const previous = previousRow?.body;
      if (!previous || previous.category !== category || typeof previous.text !== 'string') {
        throw new Error('只能更新本任务同分类的最新文本记忆，请用 read_memory 核对 seq');
      }
      if (system !== null && system !== (previous.system ?? null)) {
        throw new Error('更新记忆不能更换系统');
      }
      system = previous.system ?? null;
      if (hypothesisId === null) hypothesisId = previous.hypothesis_id ?? null;
      if (status === null) status = previous.status ?? null;
      note.memory_id = previous.memory_id;
      note.supersedes = supersedes;
    }
    if (system !== null && system !== '') note.system = system;
    if (category === HYPOTHESIS) {
      if (
        hypothesisId !== null ||
        (status !== null && !(STATUSES as readonly string[]).includes(status))
      ) {
        throw new Error('请使用有效的假设状态，更新假设请传 supersedes');
      }
      if (supersedes === null && status !== null && status !== 'pending') {
        throw new Error('新假设应先记为 pending，验证后再更新');
      }
      note.status = status ?? 'pending';
    } else if (status !== null) {
      throw new Error('只有假设可设置状态');
    } else if (hypothesisId !== null) {
      this.hypothesis(hypothesisId);
      note.hypothesis_id = hypothesisId;
    }
    return note;
  }

  search(options: MemorySearchOptions = {}): MemoryRecord[] {
    const after = options.after ?? 0;
    const category = options.category ?? null;
    const keyword = options.keyword ?? null;
    const system = options.system ?? null;
    const status = options.status ?? null;
    const hypothesisId = options.hypothesis_id ?? null;
    const includeHistory = options.include_history ?? false;
    const view = options.view ?? null;
    if (after < 0) throw new Error('记忆序号不能为负数');
    if (hypothesisId !== null) this.hypothesis(hypothesisId);
    let rows: MemoryRecord[];
    if (view === 'focus') rows = this.focus();
    else if (view === 'grouped') rows = this.grouped();
    else rows = includeHistory ? this.history : [...this.current.values()];
    const matches: MemoryRecord[] = [];
    for (const row of rows) {
      const note = row.body;
      if (row.seq <= after) continue;
      if (category !== null && category !== '' && category !== note.category) continue;
      if (system !== null && system !== '' && system !== (note.system ?? null)) continue;
      if (status !== null && status !== '' && status !== (note.status ?? null)) continue;
      if (
        hypothesisId !== null &&
        hypothesisId !== note.memory_id &&
        hypothesisId !== (note.hypothesis_id ?? null)
      ) {
        continue;
      }
      if (keyword !== null && keyword !== '') {
        const value = note.text;
        const content =
          typeof value === 'string' ? value : pythonJsonDumps(value, { ensureAscii: false });
        if (!content.toLowerCase().includes(keyword.toLowerCase())) continue;
      }
      matches.push(row);
    }
    return matches;
  }

  /** Fold equal failure messages for presentation only, retaining the latest example. */
  grouped(): MemoryRecord[] {
    const failures = new Map<string, MemoryNote>();
    const rows: MemoryRecord[] = [];
    const values = [...this.current.values()];
    for (const row of [...values].reverse()) {
      const note = row.body;
      if (note.category === '失败经验') {
        const key = failureKey(note);
        const existing = failures.get(key);
        if (existing) {
          existing.occurrences = (existing.occurrences ?? 1) + 1;
          continue;
        }
        const merged: MemoryNote = { ...note, occurrences: 1 };
        failures.set(key, merged);
        rows.push({ ...row, body: merged });
        continue;
      }
      rows.push(row);
    }
    return rows.reverse();
  }

  /** Select independently per category so errors cannot evict evidence. */
  focus(): MemoryRecord[] {
    const counts = new Map<string, number>();
    const selected: MemoryRecord[] = [];
    const failures: MemoryRecord[] = [];
    const rows = [...this.grouped()].reverse();
    for (const row of rows) {
      const note = row.body;
      const category = note.category;
      if (CORE.has(category)) continue;
      if (category === '失败经验') {
        failures.push(row);
        continue;
      }
      const group = bucket(note);
      const limit =
        category === HYPOTHESIS && (note.status ?? 'pending') === 'pending'
          ? 3
          : (LIMITS[category] ?? 1);
      const used = counts.get(group) ?? 0;
      if (used < limit) {
        selected.push(row);
        counts.set(group, used + 1);
      }
    }
    // Keep the latest failure and the most frequent other summary.
    const latest = failures[0];
    if (latest) selected.push(latest);
    if (failures.length > 1) {
      let frequent = failures[1];
      for (const row of failures.slice(1)) {
        if (frequent && (row.body.occurrences ?? 0) > (frequent.body.occurrences ?? 0)) {
          frequent = row;
        }
      }
      if (frequent) selected.push(frequent);
    }
    return selected.sort((left, right) => left.seq - right.seq);
  }

  /** Extract the latest recorded statements, without inferring conclusions. */
  summary(): Record<string, unknown> {
    const summary: Record<string, unknown> = {};
    const hypotheses = new Map<string, number>();
    let failures = 0;
    for (const row of this.current.values()) {
      const note = row.body;
      const category = note.category;
      if (
        (category === '当前进度' ||
          category === '分析发现' ||
          category === '剖析证据' ||
          category === '实验结论') &&
        typeof note.text === 'string'
      ) {
        const excerpt: Record<string, unknown> = {
          seq: row.seq,
          iteration: row.iteration,
          excerpt: truncate(note.text, 180),
        };
        for (const field of ['system', 'hypothesis_id', 'hypothesis_status']) {
          if (field in note) excerpt[field] = note[field];
        }

        summary[category] = excerpt;
        continue;
      }
      if (category === HYPOTHESIS) {
        const status = String(note.status ?? 'pending');
        hypotheses.set(status, (hypotheses.get(status) ?? 0) + 1);
        continue;
      }
      if (category === '失败经验') failures += 1;
    }
    summary['假设状态'] = Object.fromEntries(hypotheses);
    summary['失败记录数'] = failures;
    return summary;
  }

  recovery(): {
    memory: Array<MemoryNote & { seq: number; iteration: number }>;
    memory_summary: Record<string, unknown>;
  } {
    const notes = this.focus().map((row) => ({
      ...row.body,
      seq: row.seq,
      iteration: row.iteration,
    }));
    return { memory: notes, memory_summary: this.summary() };
  }
}
