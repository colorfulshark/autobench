/**
 * Memory views, ported from `tests/test_performance.py`
 * (`test_memory_revision_links_and_task_isolation`,
 * `test_memory_recovery_preserves_categories_and_groups_failures`, plus the
 * read_memory pagination assertions).
 *
 * The Python tests drive these through the controller's MCP dispatch; here the
 * same note sequences are applied directly to the `Memory` class, which is the
 * layer that owns every rule being asserted.
 */

import { describe, expect, it } from 'vitest';
import {
  CORE,
  HYPOTHESIS,
  LIMITS,
  Memory,
  bucket,
  failureKey,
  pythonJsonDumps,
} from '../../src/performance/memory.js';
import type { MemoryNote, MemoryRecord } from '../../src/performance/memory.js';
import { memoryRecord } from '../helpers/performance-data-fixtures.js';

const TARGET = 'host1/os2';
const SYSTEMS = ['host1/os1', TARGET];

/** Append a note the way `Controller.memory()` does. */
class JournalLike {
  readonly records: MemoryRecord[] = [];
  private seq = 0;

  add(category: string, text: MemoryNote['text'], fields: Partial<MemoryNote> = {}): MemoryNote {
    this.seq += 1;
    const body: MemoryNote = { category, text, ...fields };
    this.records.push(memoryRecord(this.seq, body));
    return body;
  }

  memory(): Memory {
    return new Memory(this.records);
  }
}

function write(memory: Memory, category: string, text: string, fields = {}): MemoryNote {
  return memory.prepare(category, text, fields);
}

describe('pythonJsonDumps', () => {
  it('matches json.dumps for the shapes stored in the journal', () => {
    expect(pythonJsonDumps({ b: 1, a: 'x' })).toBe('{"b": 1, "a": "x"}');
    expect(pythonJsonDumps({ b: 1, a: 'x' }, { sortKeys: true })).toBe('{"a": "x", "b": 1}');
    expect(pythonJsonDumps(['a', 1, 1.5, null, true])).toBe('["a", 1, 1.5, null, true]');
    // ensure_ascii defaults to True in Python.
    expect(pythonJsonDumps('中文')).toBe('"\\u4e2d\\u6587"');
    expect(pythonJsonDumps('中文', { ensureAscii: false })).toBe('"中文"');
    expect(pythonJsonDumps(1e-7)).toBe('1e-07');
    // Python prints floats >= 1e16 in scientific notation; JavaScript numbers
    // above 2^53 are indistinguishable from integers, so they stay integer
    // literals here (documented difference, no journal payload relies on it).
    expect(pythonJsonDumps(1e16)).toBe('10000000000000000');
    expect(pythonJsonDumps(-0)).toBe('0');
    expect(pythonJsonDumps(123456789012345)).toBe('123456789012345');
  });
});

describe('categories', () => {
  it('accepts exactly the seven documented categories', () => {
    const memory = new JournalLike().memory();
    for (const category of [
      '环境事实',
      '分析发现',
      '失败经验',
      '当前进度',
      '剖析证据',
      '待验证假设',
      '实验结论',
    ]) {
      const note = write(memory, category, '内容');
      expect(note.category).toBe(category);
    }
    for (const category of ['', '配置实验', 'unknown']) {
      expect(() => write(memory, category, '内容')).toThrow('请填写有效的记忆分类及内容');
    }
    expect(() => write(memory, '分析发现', '   ')).toThrow('请填写有效的记忆分类及内容');
  });

  it('trims and truncates long text', () => {
    const memory = new JournalLike().memory();
    const note = write(memory, '分析发现', `  ${'x'.repeat(5000)}  `);
    expect(typeof note.text).toBe('string');
    const text = note.text as string;
    expect(text).toHaveLength(4000);
    expect(text.startsWith('x')).toBe(true);
  });

  it('declares the core categories and per-category limits used by focus', () => {
    expect([...CORE].sort()).toEqual(['人工指导', '目标与约束', '补充资料'].sort());
    expect(LIMITS).toEqual({ 剖析证据: 3, 分析发现: 3, 实验结论: 2, 环境事实: 2 });
  });
});

describe('revisions and hypothesis links', () => {
  it('supersedes from the latest revision and keeps history', () => {
    const journal = new JournalLike();
    const first = journal.add(HYPOTHESIS, '迁移成本过高', { system: TARGET });
    const evidence = journal.add('剖析证据', 'PERF 数据', { system: TARGET });
    const trial = journal.add(
      '配置实验',
      { operation_id: 'op-1', verified: true },
      {
        system: TARGET,
      },
    );
    const memory = journal.memory();
    expect(memory.current.size).toBe(3);
    const key = first.memory_id as number;
    expect(key).toBe(1);
    expect([...memory.search({ status: 'pending' })].map((row) => row.seq)).toEqual([1]);

    // Revisions must keep the category and the system.
    expect(() => write(memory, '分析发现', '不能更换分类', { supersedes: key })).toThrow(
      '只能更新本任务同分类的最新文本记忆，请用 read_memory 核对 seq',
    );
    expect(() =>
      write(memory, HYPOTHESIS, '不能更换系统', { supersedes: key, system: SYSTEMS[0] }),
    ).toThrow('更新记忆不能更换系统');

    const updated = write(memory, HYPOTHESIS, '迁移成本过高未获数据支持，见两组采样', {
      supersedes: key,
      status: 'refuted',
    });
    expect(updated.memory_id).toBe(key);
    expect(updated.supersedes).toBe(key);

    // The reviewed revision is the current one; the old one only shows in history.
    const after = new Memory([
      ...journal.records,
      memoryRecord(5, {
        category: HYPOTHESIS,
        text: '迁移成本过高未获数据支持',
        memory_id: key,
        status: 'refuted',
        supersedes: key,
        system: TARGET,
      }),
    ]);
    expect([...after.search({ status: 'pending' })]).toEqual([]);
    const history = [...after.search({ include_history: true, category: HYPOTHESIS })];
    expect(history).toHaveLength(2);
    expect(history[0]!.body.superseded_by).toBe(5);
    expect(history[0]!.body.status).toBe('pending');
    expect(history[1]!.body.status).toBe('refuted');
    // An older revision can never overwrite a newer one.
    expect(() => write(after, HYPOTHESIS, '旧版本不能覆盖更新', { supersedes: key })).toThrow(
      '只能更新本任务同分类的最新文本记忆，请用 read_memory 核对 seq',
    );
    void evidence;
    void trial;
  });

  it('validates hypothesis status transitions', () => {
    const memory = new JournalLike().memory();
    // A new hypothesis must start pending.
    expect(() => write(memory, HYPOTHESIS, '新假设', { status: 'confirmed' })).toThrow(
      '新假设应先记为 pending，验证后再更新',
    );
    expect(write(memory, HYPOTHESIS, '新假设').status).toBe('pending');
    expect(() => write(memory, HYPOTHESIS, '新假设', { status: 'bogus' })).toThrow(
      '请使用有效的假设状态，更新假设请传 supersedes',
    );
    expect(() => write(memory, HYPOTHESIS, '新假设', { hypothesis_id: 1 })).toThrow(
      '请使用有效的假设状态，更新假设请传 supersedes',
    );
    // Only hypotheses may carry a status.
    expect(() => write(memory, '分析发现', '结论', { status: 'confirmed' })).toThrow(
      '只有假设可设置状态',
    );
    // A non-hypothesis note may link to an existing hypothesis only.
    expect(() => write(memory, '剖析证据', '证据', { hypothesis_id: 99 })).toThrow(
      '请使用本任务假设的 memory_id',
    );
  });

  it('links evidence to a hypothesis and exposes hypothesis_status', () => {
    const journal = new JournalLike();
    journal.add(HYPOTHESIS, '迁移成本过高', { system: TARGET });
    // `memory_id` is stamped by Memory on construction; the creating row's seq is it.
    const key = 1;
    journal.add('剖析证据', 'PERF 数据', { system: TARGET, hypothesis_id: key });
    journal.add(
      '配置实验',
      { operation_id: 'op-1', verified: true },
      {
        system: TARGET,
        hypothesis_id: key,
      },
    );
    journal.add(HYPOTHESIS, '迁移成本过高未获数据支持', {
      memory_id: key,
      status: 'refuted',
      supersedes: key,
      system: TARGET,
    });
    const memory = journal.memory();

    const linked = memory.search({ hypothesis_id: key, system: TARGET });
    expect(linked.map((row) => row.body.category)).toEqual(['剖析证据', '配置实验', '待验证假设']);
    expect((linked[1]!.body.text as Record<string, unknown>).operation_id).toBe('op-1');
    expect(linked[0]!.body.hypothesis_status).toBe('refuted');
    expect(linked[1]!.body.hypothesis_status).toBe('refuted');
    expect(linked[2]!.body.status).toBe('refuted');

    const summary = memory.summary()['剖析证据'] as Record<string, unknown>;
    expect(summary.hypothesis_status).toBe('refuted');
    expect(summary.system).toBe(TARGET);
    expect(memory.search({ keyword: 'perf 数据', category: '剖析证据' })).toEqual([linked[0]]);
  });

  it('refuses to link to a superseded or foreign hypothesis id', () => {
    const journal = new JournalLike();
    const hypothesis = journal.add(HYPOTHESIS, '假设', { system: TARGET });
    journal.add('待验证假设', '旧假设', { memory_id: 7, status: 'pending' });
    const memory = journal.memory();
    expect(memory.hypothesis(1)).toBe(hypothesis);
    expect(() => memory.hypothesis(2)).toThrow('请使用本任务假设的 memory_id');
    expect(() => memory.search({ hypothesis_id: 2 })).toThrow('请使用本任务假设的 memory_id');
    // A non-hypothesis note cannot be used as a hypothesis.
    journal.add('失败经验', 'boom', { status: 'failed' });
    expect(() => journal.memory().hypothesis(8)).toThrow('请使用本任务假设的 memory_id');
  });

  it('stamps a stable memory_id on legacy notes', () => {
    const memory = new Memory([
      memoryRecord(3, { category: '环境事实', text: 'legacy', system: TARGET }),
      memoryRecord(4, { category: '失败经验', text: { detail: 'x' }, system: TARGET }),
      memoryRecord(5, { category: HYPOTHESIS, text: 'legacy hypothesis' }),
    ]);
    expect([...memory.current.keys()].sort()).toEqual([3, 4, 5]);
    expect(memory.current.get(5)!.body.status).toBe('pending');
    // Text.system is promoted onto the note when the note has no explicit system.
    expect(memory.current.get(3)!.body.system).toBe(TARGET);
  });
});

describe('search', () => {
  it('filters by category, system, status, keyword and seq', () => {
    const journal = new JournalLike();
    journal.add('环境事实', 'CPU 0', { system: SYSTEMS[0] });
    journal.add('环境事实', 'CPU 1', { system: TARGET });
    journal.add('分析发现', '路径 A 较慢', { system: TARGET });
    journal.add(HYPOTHESIS, '任务放置不均', { system: TARGET });
    journal.add('失败经验', { detail: 'ValueError', operation_id: 'x' }, { system: TARGET });
    const memory = journal.memory();

    expect(memory.search({}).map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(memory.search({ after: 3 }).map((row) => row.seq)).toEqual([4, 5]);
    expect(memory.search({ category: '环境事实' }).map((row) => row.seq)).toEqual([1, 2]);
    expect(memory.search({ system: TARGET }).map((row) => row.seq)).toEqual([2, 3, 4, 5]);
    expect(memory.search({ status: 'pending' }).map((row) => row.seq)).toEqual([4]);
    // Keyword search is case-insensitive and works on structured text too.
    expect(memory.search({ keyword: 'PATHA' })).toEqual([]);
    expect(memory.search({ keyword: '路径 a' }).map((row) => row.seq)).toEqual([3]);
    expect(memory.search({ keyword: 'valueerror' }).map((row) => row.seq)).toEqual([5]);
    expect(() => memory.search({ after: -1 })).toThrow('记忆序号不能为负数');
  });

  it('pages the failure timeline exactly like read_memory', () => {
    const journal = new JournalLike();
    for (let index = 0; index < 16; index += 1) {
      journal.add('失败经验', `ValueError ${index}`, { system: TARGET });
    }
    const memory = journal.memory();
    const first = memory.search({ category: '失败经验', keyword: 'valueerror' }).slice(0, 12);
    expect(first).toHaveLength(12);
    const rest = memory.search({ category: '失败经验', after: first[11]!.seq });
    expect(rest).toHaveLength(4);
    // Search is generator-like in Python (islice 12); the controller applies the
    // page limit, so the full match set stays addressable by `after`.
    expect([...first, ...rest].map((row) => row.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);
  });

  it('supports grouped and focus views', () => {
    const journal = new JournalLike();
    for (let index = 0; index < 3; index += 1) {
      journal.add('失败经验', { detail: 'same' }, { system: TARGET, hypothesis_id: null });
    }
    journal.add('失败经验', { detail: 'other' }, { system: TARGET });
    const memory = journal.memory();
    expect(memory.search({ view: 'grouped' })).toEqual(memory.grouped());
    expect(memory.search({ view: 'focus' })).toEqual(memory.focus());
    expect(memory.search({ view: 'history' })).toHaveLength(4);
  });
});

describe('grouped failures', () => {
  it('groups equal summaries and ignores volatile fields', () => {
    const same = { detail: 'ValueError', operation_id: 'a', attempts: 1, status: 'failed' };
    const other = { ...same, operation_id: 'b', attempts: 2 };
    expect(failureKey({ category: '失败经验', text: same, system: TARGET })).toBe(
      failureKey({ category: '失败经验', text: other, system: TARGET }),
    );
    // A different system or hypothesis is a different bucket.
    expect(failureKey({ category: '失败经验', text: same, system: TARGET })).not.toBe(
      failureKey({ category: '失败经验', text: same, system: SYSTEMS[0] }),
    );
    expect(
      failureKey({ category: '失败经验', text: same, system: TARGET, hypothesis_id: 1 }),
    ).not.toBe(failureKey({ category: '失败经验', text: same, system: TARGET }));
    // Equal text dedupes even with different text key order.
    expect(failureKey({ category: '失败经验', text: { a: 1, b: 2 } })).toBe(
      failureKey({ category: '失败经验', text: { b: 2, a: 1 } }),
    );
  });

  it('keeps the latest example and counts occurrences', () => {
    const journal = new JournalLike();
    for (let index = 0; index < 3; index += 1) {
      journal.add('失败经验', { detail: 'same', operation_id: String(index) }, { system: TARGET });
    }
    journal.add('失败经验', { detail: 'other' }, { system: TARGET });
    const grouped = journal.memory().grouped();
    expect(grouped).toHaveLength(2);
    // Python keeps ascending sequence order; the sample is the newest of the group.
    expect(grouped.map((row) => row.seq)).toEqual([3, 4]);
    expect(grouped.map((row) => row.body.occurrences)).toEqual([3, 1]);
    expect((grouped[0]!.body.text as Record<string, unknown>).operation_id).toBe('2');
  });
});

describe('focus and recovery', () => {
  it('preserves categories and groups failures (Python recovery test)', () => {
    const journal = new JournalLike();
    journal.add('分析发现', '分析发现不会被挤掉');
    journal.add('剖析证据', '两侧的调度采样');
    journal.add('当前进度', '过去的进度');
    journal.add('当前进度', '下一步检查字段');
    journal.add(HYPOTHESIS, '需要采样验证');
    for (const system of SYSTEMS) {
      for (let index = 0; index < 4; index += 1) {
        journal.add('环境事实', `CPU ${index}`, { system });
      }
    }
    for (let index = 0; index < 16; index += 1) {
      journal.add('失败经验', {
        operation_id: String(index),
        system: TARGET,
        detail: 'ValueError',
        status: 'failed',
      });
    }
    journal.add('失败经验', {
      operation_id: 'other',
      system: SYSTEMS[0],
      detail: 'ValueError',
      status: 'failed',
    });
    const memory = journal.memory();
    const notes = memory.recovery().memory;

    expect(notes.filter((note) => note.category === '当前进度').map((note) => note.text)).toEqual([
      '下一步检查字段',
    ]);
    expect(notes.filter((note) => note.category === '环境事实').map((note) => note.text)).toEqual([
      'CPU 2',
      'CPU 3',
      'CPU 2',
      'CPU 3',
    ]);
    expect(notes[0]!.category).toBe('分析发现');
    expect(notes[1]!.category).toBe('剖析证据');
    expect(memory.summary()['假设状态']).toEqual({ pending: 1 });
    expect(memory.summary()['失败记录数']).toBe(17);
    expect(
      notes.filter((note) => note.category === '失败经验').map((note) => note.occurrences),
    ).toEqual([16, 1]);
    const failures = notes.filter((note) => note.category === '失败经验');
    expect((failures[0]!.text as Record<string, unknown>).operation_id).toBe('15');
    // Each returned note carries its journal position and iteration.
    for (const note of notes) {
      expect(note.seq).toBeGreaterThan(0);
      expect(note.iteration).toBe(0);
    }
  });

  it('shows the newest progress note and per-bucket evidence limits', () => {
    const journal = new JournalLike();
    for (let index = 0; index < 5; index += 1)
      journal.add('剖析证据', `证据 ${index}`, { system: TARGET });
    for (let index = 0; index < 5; index += 1)
      journal.add('实验结论', `结论 ${index}`, { system: TARGET });
    for (let index = 0; index < 3; index += 1) journal.add(HYPOTHESIS, `假设 ${index}`);
    const rows = journal.memory().focus();
    expect(
      rows.filter((row) => row.body.category === '剖析证据').map((row) => row.body.text),
    ).toEqual(['证据 2', '证据 3', '证据 4']);
    expect(
      rows.filter((row) => row.body.category === '实验结论').map((row) => row.body.text),
    ).toEqual(['结论 3', '结论 4']);
    // Pending hypotheses keep at most 3 per status bucket.
    expect(rows.filter((row) => row.body.category === HYPOTHESIS)).toHaveLength(3);
  });

  it('keeps core categories out of focus but in recovery only via focus', () => {
    const journal = new JournalLike();
    journal.add('目标与约束', '提升 5%');
    journal.add('补充资料', '工具在 /opt');
    journal.add('人工指导', '先查调度');
    journal.add('分析发现', '路径 A 较慢');
    const memory = journal.memory();
    expect(memory.focus().map((row) => row.body.category)).toEqual(['分析发现']);
    expect(memory.recovery().memory).toHaveLength(1);
    expect(memory.summary()).toEqual({
      分析发现: { seq: 4, iteration: 0, excerpt: '路径 A 较慢' },
      假设状态: {},
      失败记录数: 0,
    });
  });

  it('summarises the latest statement per category with 180-character excerpts', () => {
    const journal = new JournalLike();
    journal.add('分析发现', '早期发现', { system: TARGET });
    journal.add('剖析证据', 'x'.repeat(300), { system: TARGET, hypothesis_id: 2 });
    journal.add('分析发现', '最新发现，路径 A 较慢', { system: TARGET });
    journal.add('当前进度', '正在对比', { system: TARGET });
    journal.add('实验结论', '未复现', { system: TARGET });
    journal.add(HYPOTHESIS, '假设一');
    journal.add(HYPOTHESIS, '假设二', { status: 'confirmed' });
    journal.add('失败经验', 'boom');
    const summary = journal.memory().summary();
    expect(summary['分析发现']).toEqual({
      seq: 3,
      iteration: 0,
      excerpt: '最新发现，路径 A 较慢',
      system: TARGET,
    });
    expect((summary['剖析证据'] as Record<string, unknown>).excerpt).toHaveLength(180);
    expect(summary['当前进度']).toMatchObject({ excerpt: '正在对比' });
    expect(summary['实验结论']).toMatchObject({ excerpt: '未复现' });
    expect(summary['假设状态']).toEqual({ pending: 1, confirmed: 1 });
    expect(summary['失败记录数']).toBe(1);
  });

  it('returns the latest failure and the most frequent other summary', () => {
    const journal = new JournalLike();
    for (let index = 0; index < 3; index += 1) journal.add('失败经验', 'A', { system: TARGET });
    for (let index = 0; index < 5; index += 1) journal.add('失败经验', 'B', { system: TARGET });
    journal.add('失败经验', 'C', { system: TARGET });
    const failures = journal
      .memory()
      .focus()
      .filter((row) => row.body.category === '失败经验');
    expect(failures).toHaveLength(2);
    // The last recorded failure is always kept, plus the most frequent summary;
    // the returned selection is ordered by journal position like Python's
    // `sorted(selected, key=seq)`.
    expect(failures.map((row) => row.body.text)).toEqual(['B', 'C']);
  });

  it('buckets environment facts per system and configuration results per verified flag', () => {
    expect(bucket({ category: '环境事实', text: 'x', system: TARGET })).toBe(
      JSON.stringify(['环境事实', TARGET]),
    );
    expect(bucket({ category: HYPOTHESIS, text: 'x', status: 'refuted' })).toBe(
      JSON.stringify([HYPOTHESIS, 'refuted']),
    );
    expect(bucket({ category: '配置实验', text: { verified: true } })).toBe(
      JSON.stringify(['配置实验', true]),
    );
    expect(bucket({ category: '分析发现', text: 'x' })).toBe(JSON.stringify(['分析发现', null]));
  });

  it('reports recovery as focus notes plus the summary', () => {
    const journal = new JournalLike();
    journal.add('分析发现', '发现一');
    journal.add('失败经验', { detail: 'boom' }, { system: TARGET });
    const recovery = journal.memory().recovery();
    expect(Object.keys(recovery).sort()).toEqual(['memory', 'memory_summary']);
    expect(recovery.memory.map((note) => note.category)).toEqual(['分析发现', '失败经验']);
    expect(recovery.memory[1]!.occurrences).toBe(1);
    expect(recovery.memory_summary['失败记录数']).toBe(1);
  });
});

describe('Python slicing and truthiness parity', () => {
  it('truncates by code points, not UTF-16 units', () => {
    const memory = new JournalLike().memory();
    // 4001 emoji are 4001 Python characters but 8002 UTF-16 units; the limit is
    // 4000 characters, so exactly one emoji is dropped.
    const note = write(memory, '分析发现', '😀'.repeat(4001));
    expect(note.text).toBe('😀'.repeat(4000));
    const journal = new JournalLike();
    journal.add('分析发现', '😀'.repeat(200));
    const summary = journal.memory().summary()['分析发现'] as Record<string, unknown>;
    expect([...(summary.excerpt as string)]).toHaveLength(180);
  });

  it('treats an empty system string like an omitted one', () => {
    const memory = new JournalLike().memory();
    const note = write(memory, '分析发现', '没有系统', { system: '' });
    expect('system' in note).toBe(false);
    expect(memory.search({ system: '' })).toEqual([]);
  });
});
