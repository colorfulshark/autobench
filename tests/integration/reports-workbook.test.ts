/**
 * Excel export of the UnixBench report.
 *
 * The workbook is compared against the reference implementation in two ways:
 * structural assertions on the generated sheets, and a cell-by-cell diff
 * against `autobench.reports.report_workbook` run through Python + openpyxl.
 * The differential test normalises the known representational differences
 * (column ranges merged by exceljs, comment authors, style indices) so only
 * observable content, layout and formatting are compared.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { reportWorkbook, TEST_ORDER } from '../../src/reports/index.js';
import type { Report } from '../../src/reports/types.js';
import { FIXTURE_DATA_DIRECTORY, reportFixture } from '../helpers/reports-fixtures.js';

const PYTHON = '/home/rwang/upstream/autobench/.venv/bin/python';
const PYTHON_SOURCE = '/home/rwang/upstream/autobench/src';
const referenceAvailable = existsSync(PYTHON) && existsSync(PYTHON_SOURCE);

/** Cell text, normalised the way openpyxl reports it. */
function cellValue(sheet: ExcelJS.Worksheet, address: string): string | number | null {
  const raw = sheet.getCell(address).value;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' || typeof raw === 'number') return raw;
  throw new Error(`unexpected cell value at ${address}: ${JSON.stringify(raw)}`);
}

/** Comment text of a cell, or `null` when it has none. */
function commentText(sheet: ExcelJS.Worksheet, address: string): string | null {
  const note = sheet.getCell(address).note;
  if (note === undefined || note === null) return null;
  if (typeof note === 'string') return note;
  return note.texts?.map((part) => part.text).join('') ?? null;
}

const NOTE_GROUPING =
  'Each machine / system / benchmark is treated as one test group; its formal rounds are treated as individual runs. Warmup is excluded.';
const NOTE_MISSING_INDEX =
  'Missing scores are shown as N/A; only valid scores are used in the aggregation.';

describe('reportWorkbook', () => {
  let directory = '';

  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'ab-report-workbook-'));
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** Render a report and read the resulting workbook back from disk. */
  async function render(
    report: Report,
    name = 'report',
  ): Promise<{ buffer: Buffer; book: ExcelJS.Workbook }> {
    const buffer = await reportWorkbook(report);
    const file = path.join(directory, `${name}.xlsx`);
    writeFileSync(file, buffer);
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(file);
    return { buffer, book };
  }

  function sheet(book: ExcelJS.Workbook, name: string): ExcelJS.Worksheet {
    const found = book.getWorksheet(name);
    if (found === undefined) throw new Error(`missing worksheet ${name}`);
    return found;
  }

  it('keeps one detail sheet per profile and drops the template examples', async () => {
    const { buffer, book } = await render(reportFixture(), 'sheets');
    expect(buffer.length).toBeGreaterThan(0);
    expect(book.worksheets.map((worksheet) => worksheet.name)).toEqual([
      'Summary',
      '1 parallel copy',
      '8 parallel copies',
    ]);
    expect(book.getWorksheet('64 parallel copies')).toBeUndefined();

    for (const name of ['1 parallel copy', '8 parallel copies']) {
      const detail = sheet(book, name);
      const view = detail.views[0];
      expect(view?.state).toBe('frozen');
      if (view?.state === 'frozen') {
        expect(view.ySplit).toBe(3);
        expect(view.topLeftCell).toBe('A4');
      }
      expect(detail.autoFilter).toBe('A3:N3');
      expect(detail.pageSetup.margins?.left).toBeCloseTo(0.7);
      expect(detail.pageSetup.margins?.top).toBeCloseTo(0.75);
    }
    // The summary has no filter and no frozen pane in the template.
    const summary = sheet(book, 'Summary');
    expect(summary.autoFilter).toBeUndefined();
    expect(summary.views[0]?.state).toBe('normal');
  });

  it('fills the summary header, run list, overall table and notes', async () => {
    const { book } = await render(reportFixture(), 'summary');
    const summary = sheet(book, 'Summary');

    expect(cellValue(summary, 'A1')).toBe('UnixBench Performance Comparison');
    expect(cellValue(summary, 'A3')).toBe('Test data');
    expect(cellValue(summary, 'B3')).toBe(FIXTURE_DATA_DIRECTORY);
    expect(cellValue(summary, 'A4')).toBe('Baseline');
    expect(cellValue(summary, 'B4')).toBe('Group 0');
    expect(cellValue(summary, 'A5')).toBe('Test groups');
    expect(cellValue(summary, 'B5')).toBe(13);
    // Blank separator rows are preserved.
    expect(cellValue(summary, 'A6')).toBeNull();

    expect(cellValue(summary, 'A7')).toBe('Run Summary');
    expect(cellValue(summary, 'A8')).toBe('Test Group');
    expect(cellValue(summary, 'B8')).toBe('Discovered Runs');
    expect(cellValue(summary, 'C8')).toBe('Parsed Runs');
    for (let index = 0; index < 13; index += 1) {
      const row = 9 + index;
      expect(cellValue(summary, `A${row}`)).toBe(`Group ${index}`);
      expect(cellValue(summary, `B${row}`)).toBe(2);
      expect(cellValue(summary, `C${row}`)).toBe(index === 0 ? 2 : 1);
    }
    expect(summary.columnCount).toBe(3);

    expect(cellValue(summary, 'A23')).toBe('Overall Score');
    expect(cellValue(summary, 'A24')).toBe('Test Group');
    expect(cellValue(summary, 'B24')).toBe('1 parallel copy');
    expect(cellValue(summary, 'C24')).toBe('8 parallel copies');
    expect(cellValue(summary, 'A25')).toBe('Group 0');
    expect(cellValue(summary, 'B25')).toBe('100.00 (0.00%)');
    expect(cellValue(summary, 'C25')).toBe('100.00 (0.00%)');
    expect(cellValue(summary, 'B26')).toBe('90.00 (-10.00%)');
    expect(cellValue(summary, 'A37')).toBe('Group 12');

    expect(cellValue(summary, 'A39')).toBe('Detailed Results');
    expect(cellValue(summary, 'A40')).toBe('Orientation');
    expect(cellValue(summary, 'A42')).toBe('Parsing Notes');
    expect(cellValue(summary, 'A43')).toBe(NOTE_GROUPING);
    expect(cellValue(summary, 'A45')).toBe(
      'Score aggregation: arithmetic mean. Format: score (vs baseline).',
    );
    expect(cellValue(summary, 'A46')).toBe(NOTE_MISSING_INDEX);
    expect(cellValue(summary, 'A48')).toBe('Warnings');
    expect(cellValue(summary, 'A49')).toBe('No warnings.');
  });

  it('keeps the template formatting of the title, header and note rows', async () => {
    const { book } = await render(reportFixture(), 'styles');
    const summary = sheet(book, 'Summary');

    const title = summary.getCell('A1');
    expect(title.font?.size).toBe(14);
    expect(title.font?.bold).toBe(true);

    // The section titles keep the template's light-blue fill.
    const sectionFill = summary.getCell('A7').fill;
    expect(sectionFill?.type).toBe('pattern');
    expect(sectionFill?.type === 'pattern' ? sectionFill.fgColor?.argb : undefined).toBe(
      'FFD9EAF7',
    );
    expect(summary.getCell('A7').font?.size).toBe(14);

    const header = summary.getCell('A8');
    expect(header.font?.color?.argb).toBe('FFFFFFFF');
    expect(header.font?.bold).toBe(true);
    const headerFill = header.fill;
    expect(headerFill?.type).toBe('pattern');
    expect(headerFill?.type === 'pattern' ? headerFill.fgColor?.argb : undefined).toBe('FF5B9BD5');
    expect(header.alignment?.vertical).toBe('middle');
    expect(header.alignment?.wrapText).toBe(true);

    // Group rows reuse the template's plain style: no fill, no bold text.
    expect(summary.getCell('A9').font?.bold).not.toBe(true);
    const plainFill = summary.getCell('A9').fill;
    expect(plainFill?.type === 'pattern' ? plainFill.pattern : undefined).toBeUndefined();
  });

  it('sizes the summary blocks for 1, 13 and 15 groups', async () => {
    for (const groups of [1, 13, 15]) {
      const { book } = await render(reportFixture({ groups }), `resize-${groups}`);
      const summary = sheet(book, 'Summary');
      // The template is laid out for 13 groups; the offset shifts every later
      // block, preserving the template's blank separator rows.
      expect(cellValue(summary, `A${10 + groups}`)).toBe('Overall Score');
      expect(cellValue(summary, `A${13 + 2 * groups}`)).toBe('Detailed Results');
      expect(cellValue(summary, `A${16 + 2 * groups}`)).toBe('Parsing Notes');
      expect(cellValue(summary, `A${22 + 2 * groups}`)).toBe('Warnings');
      expect(cellValue(summary, 'B5')).toBe(groups);
      expect(cellValue(summary, `A${8 + groups}`)).toBe(`Group ${groups - 1}`);
      // The overall table header and its first data row shift with the offset.
      expect(cellValue(summary, `A${11 + groups}`)).toBe('Test Group');
      expect(cellValue(summary, `B${11 + groups}`)).toBe('1 parallel copy');
      expect(cellValue(summary, `A${12 + groups}`)).toBe('Group 0');
      expect(cellValue(summary, `B${12 + groups}`)).toBe('100.00 (0.00%)');
      expect(cellValue(summary, `A${23 + 2 * groups}`)).toBe('No warnings.');

      for (const name of book.worksheets.slice(1).map((worksheet) => worksheet.name)) {
        const detail = sheet(book, name);
        // One "Test Case" column plus one column per group.
        expect(detail.columnCount).toBe(groups + 1);
        expect(cellValue(detail, 'A3')).toBe('Test Case');
        expect(cellValue(detail, `${String.fromCharCode(65 + groups)}3`)).toBe(
          `Group ${groups - 1}`,
        );
      }
    }
  });

  it('writes one detail row per test case with the score comments', async () => {
    const { book } = await render(reportFixture(), 'detail');
    const detail = sheet(book, '1 parallel copy');

    expect(cellValue(detail, 'A1')).toBe('Detailed Results - 1 parallel copy');
    expect(cellValue(detail, 'A2')).toBe(
      'Each score is the arithmetic mean of the valid runs for that test case and profile.',
    );
    expect(cellValue(detail, 'A3')).toBe('Test Case');
    expect(cellValue(detail, 'B3')).toBe('Group 0');
    expect(detail.getCell('B3').font?.color?.argb).toBe('FFFFFFFF');

    for (const [index, name] of TEST_ORDER.entries()) {
      expect(cellValue(detail, `A${4 + index}`)).toBe(name);
    }
    // Names outside TEST_ORDER follow it, in report order.
    expect(cellValue(detail, 'A16')).toBe('=SUM(1,2)');
    expect(cellValue(detail, 'A17')).toBeNull();

    // A missing value is reported as N/A with a zero valid-run count.
    expect(cellValue(detail, 'B8')).toBe('N/A');
    expect(commentText(detail, 'B8')).toBe('Valid runs: 0/2');
    // A partial index keeps the plain score in the cell and the flag in the note.
    expect(cellValue(detail, 'B10')).toBe('90.00 (-10.00%)');
    expect(commentText(detail, 'B10')).toBe('Valid runs: 1/2; Partial Index');
    expect(cellValue(detail, 'C4')).toBe('100.00 (0.00%)');
    expect(commentText(detail, 'C4')).toBe('Valid runs: 2/2');
    // Formula-looking names stay text and are never evaluated.
    expect(detail.getCell('A16').type).toBe(ExcelJS.ValueType.String);
  });

  it('uses the profile column count for the detail filter', async () => {
    const { book } = await render(reportFixture({ groups: 3, copies: [1] }), 'detail-filter');
    const detail = sheet(book, '1 parallel copy');
    expect(detail.autoFilter).toBe('A3:D3');
    expect(detail.columnCount).toBe(4);
  });

  it('drops the overall table for the RESULT metric', async () => {
    const { book } = await render(reportFixture({ metric: 'result' }), 'result');
    const summary = sheet(book, 'Summary');

    // The whole "Overall Score" block is removed: title, header and value rows.
    const values: Array<string | number | null> = [];
    summary.eachRow({ includeEmpty: true }, (row) => {
      row.eachCell({ includeEmpty: true }, (cell) => {
        values.push(typeof cell.value === 'string' ? cell.value : null);
      });
    });
    expect(values).not.toContain('Overall Score');
    expect(values).not.toContain('1 parallel copy');

    expect(cellValue(summary, 'A3')).toBe('Test data');
    expect(cellValue(summary, 'A9')).toBe('Group 0');
    expect(cellValue(summary, 'A23')).toBe('Detailed Results');
    expect(cellValue(summary, 'A26')).toBe('Parsing Notes');
    expect(cellValue(summary, 'A27')).toBe(NOTE_GROUPING);
    expect(cellValue(summary, 'A28')).toBe('Per-test values come from the final RESULT column.');
    expect(cellValue(summary, 'A29')).toBe(
      'RESULT aggregation: arithmetic mean. Format: value (vs baseline).',
    );
    expect(cellValue(summary, 'A30')).toBe('Missing RESULT values are shown as N/A.');
    expect(cellValue(summary, 'A32')).toBe('Warnings');
    expect(cellValue(summary, 'A33')).toBe('No warnings.');

    const detail = sheet(book, '1 parallel copy');
    expect(cellValue(detail, 'A2')).toBe(
      'Each RESULT value is the arithmetic mean of the valid runs for that test case and profile.',
    );
  });

  it('names the median aggregation in the notes', async () => {
    const { book } = await render(reportFixture({ aggregation: 'median' }), 'median');
    const summary = sheet(book, 'Summary');
    expect(cellValue(summary, 'A45')).toBe(
      'Score aggregation: median. Format: score (vs baseline).',
    );
    const detail = sheet(book, '1 parallel copy');
    expect(cellValue(detail, 'A2')).toBe(
      'Each score is the median of the valid runs for that test case and profile.',
    );
  });

  it('writes every warning below the Warnings title', async () => {
    const { book } = await render(
      reportFixture({ groups: 3, warnings: ['first warning', 'second warning'] }),
      'warnings',
    );
    const summary = sheet(book, 'Summary');
    // Warnings follow the template's 22 + 2 * groups layout.
    expect(cellValue(summary, 'A28')).toBe('Warnings');
    expect(cellValue(summary, 'A29')).toBe('first warning');
    expect(cellValue(summary, 'A30')).toBe('second warning');
  });

  it('can be read back as a valid workbook', async () => {
    const report = reportFixture({ groups: 15, copies: [1, 4, 64] });
    const first = await reportWorkbook(report);
    const file = path.join(directory, 'roundtrip.xlsx');
    writeFileSync(file, first);

    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(file);
    expect(book.worksheets.map((worksheet) => worksheet.name)).toEqual([
      'Summary',
      '1 parallel copy',
      '4 parallel copies',
      '64 parallel copies',
    ]);
    expect(sheet(book, '64 parallel copies').autoFilter).toBe('A3:P3');
  });
});

/** One worksheet as normalised by openpyxl, for the Python differential test. */
interface NormalizedSheet {
  dimension: string;
  freeze: string | null;
  filter: string | null;
  widths: Record<string, number>;
  cells: Record<string, { value: string | number | null; comment: string | null; style: string[] }>;
}

const PYTHON_SCRIPT = `
import json, sys
from openpyxl import load_workbook
from openpyxl.utils import column_index_from_string

sys.path.insert(0, ${JSON.stringify(PYTHON_SOURCE)})
from autobench.reports import report_workbook

payload = json.load(sys.stdin)
report = payload["report"]

with open(payload["python_path"], "wb") as handle:
    handle.write(report_workbook(report))

def normalise(path):
    book = load_workbook(path)
    sheets = {}
    for sheet in book:
        cells = {}
        for row in sheet.iter_rows():
            for cell in row:
                if cell.value is None and not cell.has_style and cell.comment is None:
                    continue
                font = cell.font
                fill = cell.fill
                border = cell.border
                alignment = cell.alignment

                def color_rgb(color):
                    """Explicit non-black RGB only.

                    openpyxl writes the default font with an explicit
                    FF000000, exceljs inherits the theme colour instead; both
                    render as black, so they normalise to the same value.
                    """
                    if color is None:
                        return None
                    try:
                        rgb = color.rgb
                    except (TypeError, ValueError):
                        return None
                    if not isinstance(rgb, str) or rgb in ("FF000000", "00000000"):
                        return None
                    return rgb

                style = [
                    font.name, font.size, bool(font.bold), bool(font.italic),
                    color_rgb(font.color),
                    fill.patternType,
                    color_rgb(fill.fgColor),
                    alignment.horizontal, alignment.vertical, bool(alignment.wrapText),
                    cell.number_format,
                    border.left.style, border.right.style, border.top.style, border.bottom.style,
                ]
                cells[cell.coordinate] = {
                    "value": cell.value,
                    "comment": cell.comment.text if cell.comment is not None else None,
                    # Stringified so None / bool / colour values compare stably.
                    "style": [None if item is None else str(item) for item in style],
                }
        widths = {}
        for key, dimension in sheet.column_dimensions.items():
            first = dimension.min or column_index_from_string(key)
            last = dimension.max or first
            for index in range(first, last + 1):
                if dimension.width is not None:
                    widths[str(index)] = dimension.width
        sheets[sheet.title] = {
            "dimension": sheet.calculate_dimension(),
            "freeze": sheet.freeze_panes,
            "filter": sheet.auto_filter.ref if sheet.auto_filter.ref else None,
            "widths": widths,
            "cells": cells,
        }
    return {"names": book.sheetnames, "sheets": sheets}

json.dump(
    {"python": normalise(payload["python_path"]), "typescript": normalise(payload["typescript_path"])},
    sys.stdout,
    ensure_ascii=False,
)
`;

interface NormalizedWorkbook {
  names: string[];
  sheets: Record<string, NormalizedSheet>;
}

describe.skipIf(!referenceAvailable)('reportWorkbook parity with Python', () => {
  let directory = '';

  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'ab-report-workbook-diff-'));
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** Render with both implementations and compare every observable cell. */
  async function compare(report: Report, name: string): Promise<void> {
    const pythonPath = path.join(directory, `${name}-python.xlsx`);
    const typescriptPath = path.join(directory, `${name}-typescript.xlsx`);
    writeFileSync(typescriptPath, await reportWorkbook(report));
    const output = execFileSync(PYTHON, ['-c', PYTHON_SCRIPT], {
      input: JSON.stringify({ report, python_path: pythonPath, typescript_path: typescriptPath }),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = JSON.parse(output) as {
      python: NormalizedWorkbook;
      typescript: NormalizedWorkbook;
    };
    expect(parsed.typescript).toEqual(parsed.python);
  }

  it('matches the reference workbook for 13 groups', async () => {
    await compare(reportFixture(), 'thirteen');
  });

  it('matches the reference workbook for 1 group', async () => {
    await compare(reportFixture({ groups: 1, copies: [1] }), 'one');
  });

  it('matches the reference workbook for 15 groups and three profiles', async () => {
    // Also covers profiles that reuse the "64 parallel copies" template and the
    // widened example columns beyond column 14.
    await compare(reportFixture({ groups: 15, copies: [1, 4, 64] }), 'fifteen');
  });

  it('matches the reference workbook for the RESULT metric', async () => {
    await compare(reportFixture({ metric: 'result' }), 'result');
  });

  it('matches the reference workbook for the median aggregation', async () => {
    await compare(reportFixture({ aggregation: 'median' }), 'median');
  });

  it('matches the reference workbook with warnings', async () => {
    await compare(
      reportFixture({ groups: 3, warnings: ['first warning', 'second warning'] }),
      'warnings',
    );
  });
});
