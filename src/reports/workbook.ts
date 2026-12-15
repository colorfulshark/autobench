/**
 * Excel export of a UnixBench comparison report.
 *
 * The workbook is not authored from scratch: `templates/unixbench.xlsx` carries
 * the column layout, frozen panes, filters, page setup and every fill/font the
 * report is expected to keep. This module only resizes the two 13-group example
 * blocks, copies the two detail templates into one sheet per profile, and writes
 * the report values, mirroring `report_workbook` in `autobench/reports.py`.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { TEST_ORDER } from './index.js';
import type { ProfileReport, Report, ScoreCell } from './types.js';

const TEMPLATE = 'unixbench.xlsx';
/** Number of example groups the template blocks are laid out for. */
const EXAMPLE_GROUPS = 13;

/**
 * Resolve the bundled template both from `src/reports/` (vitest, `tsx`) and from
 * `dist/reports/` (packaged build), where it also sits two levels below the
 * repository root.
 */
function templatePath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.join(here, '..', '..', 'templates', TEMPLATE);
  return candidate;
}

/** Shapes of the private `Worksheet.model` fields this module edits. */
interface CellModelLike {
  address?: string;
  type?: number;
  value?: unknown;
  style?: Partial<ExcelJS.Style>;
  text?: string;
  comment?: unknown;
}

interface RowModelLike {
  number: number;
  cells: CellModelLike[];
  min?: number;
  max?: number;
  height?: number;
  style?: Partial<ExcelJS.Style>;
  hidden?: boolean;
  outlineLevel?: number;
  collapsed?: boolean;
}

interface ColModelLike {
  min: number;
  max: number;
  width: number;
  style?: Partial<ExcelJS.Style>;
  isCustomWidth?: boolean;
  hidden?: boolean;
  outlineLevel?: number;
  collapsed?: boolean;
}

interface SheetModelLike extends ExcelJS.WorksheetModel {
  rows: RowModelLike[];
  cols?: ColModelLike[];
  merges: string[];
  mergeCells?: unknown;
}

function sheetModel(sheet: ExcelJS.Worksheet): SheetModelLike {
  return structuredClone(sheet.model as unknown as SheetModelLike);
}

function applySheetModel(sheet: ExcelJS.Worksheet, model: SheetModelLike): void {
  sheet.model = model as unknown as ExcelJS.WorksheetModel;
}

/** `B` -> 2, `AA` -> 27. */
function columnIndex(address: string | undefined): number {
  const letters = /^[A-Z]+/.exec(address ?? '')?.[0] ?? '';
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index;
}

/** 2 -> `B`, 27 -> `AA`. */
function columnLetter(index: number): string {
  let remaining = index;
  let letters = '';
  while (remaining > 0) {
    const digit = (remaining - 1) % 26;
    letters = String.fromCharCode(65 + digit) + letters;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return letters;
}

/** Highest occupied column of a sheet, i.e. openpyxl's `max_column`. */
function maxColumnOf(sheet: ExcelJS.Worksheet): number {
  let max = 0;
  for (const row of sheetModel(sheet).rows) {
    for (const cell of row.cells) max = Math.max(max, columnIndex(cell.address));
  }
  return max;
}

/**
 * Delete every cell to the right of `lastColumn`, plus the column definitions
 * that start beyond it. This replaces openpyxl's `delete_cols`, keeping each
 * surviving column's own width instead of resetting it to a default.
 */
function trimColumns(sheet: ExcelJS.Worksheet, lastColumn: number): void {
  const model = sheetModel(sheet);
  for (const row of model.rows) {
    row.cells = row.cells.filter((cell) => columnIndex(cell.address) <= lastColumn);
  }
  if (model.cols !== undefined) {
    model.cols = model.cols
      .filter((column) => column.min <= lastColumn)
      .map((column) => ({ ...column, max: Math.min(column.max, lastColumn) }));
  }
  applySheetModel(sheet, model);
}

/**
 * Write a value into a cell. Strings stay text (so a literal `=SUM(1,2)` is not
 * turned into a formula), and the optional style replaces the template style.
 */
function write(
  sheet: ExcelJS.Worksheet,
  row: number,
  column: number,
  value: string | number | null,
  style?: Partial<ExcelJS.Style>,
): ExcelJS.Cell {
  const cell = sheet.getCell(row, column);
  cell.value = value;
  if (style !== undefined) cell.style = structuredClone(style);
  return cell;
}

/**
 * Write a comparison cell: the visible "score (vs baseline)" text without the
 * ` [Partial]` suffix, with the sample counts kept in the cell comment. Both
 * partial markers stay visible to API consumers via the comment instead of
 * changing the template's number format.
 */
function score(
  sheet: ExcelJS.Worksheet,
  row: number,
  column: number,
  data: ScoreCell,
): ExcelJS.Cell {
  const cell = write(sheet, row, column, data.display.replace(/ \[Partial\]$/, ''));
  cell.note =
    `Valid runs: ${data.valid_runs}/${data.planned_runs}` + (data.partial ? '; Partial Index' : '');
  return cell;
}

/** Clone a detail template model under its final sheet name. */
function cloneDetailModel(source: ExcelJS.Worksheet, name: string): SheetModelLike {
  const model = sheetModel(source);
  return { ...model, name };
}

/**
 * Resize one of the two 13-group example blocks. `insert_rows`/`delete_rows`
 * are applied from the bottom upward so the earlier block never shifts the
 * coordinates of the later one, exactly like the reference implementation.
 */
function resizeBlock(sheet: ExcelJS.Worksheet, first: number, count: number): void {
  if (count < EXAMPLE_GROUPS) {
    sheet.spliceRows(first + count, EXAMPLE_GROUPS - count);
    return;
  }
  if (count > EXAMPLE_GROUPS) {
    const blanks: unknown[][] = Array.from({ length: count - EXAMPLE_GROUPS }, () => []);
    sheet.spliceRows(first + EXAMPLE_GROUPS, 0, ...blanks);
  }
}

/**
 * Fill the `Summary` sheet: run summary, overall comparison table, parsing notes
 * and warnings. Coordinates are derived from the group count because the
 * template is laid out for exactly thirteen groups.
 */
function fillSummary(
  sheet: ExcelJS.Worksheet,
  report: Report,
  method: string,
  isIndex: boolean,
): void {
  const groups = report.groups;
  const profiles = report.profiles;
  const count = groups.length;
  const offset = count - EXAMPLE_GROUPS;

  resizeBlock(sheet, 25, count);
  resizeBlock(sheet, 9, count);

  const overallHeader = 24 + offset;
  const overallFirst = 25 + offset;
  const notesFirst = 43 + 2 * offset;
  const warningsFirst = 49 + 2 * offset;

  write(sheet, 3, 2, report.data_directory ?? report.run_id);
  const baseline = groups.find((group) => group.id === report.baseline);
  write(sheet, 4, 2, baseline?.label ?? report.baseline);
  write(sheet, 5, 2, count);

  for (const [index, group] of groups.entries()) {
    const row = 9 + index;
    write(sheet, row, 1, group.label);
    write(sheet, row, 2, group.discovered_runs);
    write(sheet, row, 3, group.parsed_runs);
  }

  if (isIndex) {
    const headerStyle = structuredClone(sheet.getCell(overallHeader, 1).style);
    for (const [index, profile] of profiles.entries()) {
      write(sheet, overallHeader, 2 + index, profile.label, headerStyle);
    }
    // Profiles no longer present leave their template header cell blank.
    const plainStyle = structuredClone(sheet.getCell(3, 1).style);
    for (let column = profiles.length + 2; column < 4; column += 1) {
      write(sheet, overallHeader, column, null, plainStyle);
    }
    for (const [index, group] of groups.entries()) {
      const row = overallFirst + index;
      write(sheet, row, 1, group.label);
      for (const [profileIndex, profile] of profiles.entries()) {
        const data = profile.overall[group.id];
        if (data === undefined) continue;
        score(sheet, row, 2 + profileIndex, data);
      }
    }
    for (let column = 4; column < profiles.length + 2; column += 1) {
      sheet.getColumn(column).width = sheet.getColumn(3).width;
    }
  }

  write(
    sheet,
    notesFirst,
    1,
    'Each machine / system / benchmark is treated as one test group; its formal rounds are treated as individual runs. Warmup is excluded.',
  );
  write(sheet, notesFirst + 2, 1, `Score aggregation: ${method}. Format: score (vs baseline).`);
  write(
    sheet,
    notesFirst + 3,
    1,
    'Missing scores are shown as N/A; only valid scores are used in the aggregation.',
  );

  const warnings = report.warnings.length > 0 ? report.warnings : ['No warnings.'];
  for (const [index, warning] of warnings.entries()) {
    write(sheet, warningsFirst + index, 1, warning);
  }

  if (!isIndex) {
    write(sheet, notesFirst + 1, 1, 'Per-test values come from the final RESULT column.');
    write(sheet, notesFirst + 2, 1, `RESULT aggregation: ${method}. Format: value (vs baseline).`);
    write(sheet, notesFirst + 3, 1, 'Missing RESULT values are shown as N/A.');
    // The RESULT metric has no overall comparison table, so the whole block
    // (title, header, separator and value rows) is dropped.
    sheet.spliceRows(overallHeader - 1, count + 3);
  }
}

/** Fill one `Detailed Results` sheet for a single profile. */
function fillDetail(
  sheet: ExcelJS.Worksheet,
  report: Report,
  profile: ProfileReport,
  method: string,
  isIndex: boolean,
): void {
  const groups = report.groups;
  const count = groups.length;

  write(sheet, 1, 1, `Detailed Results - ${profile.label}`);
  write(
    sheet,
    2,
    1,
    isIndex
      ? `Each score is the ${method} of the valid runs for that test case and profile.`
      : `Each RESULT value is the ${method} of the valid runs for that test case and profile.`,
  );

  const headerStyle = structuredClone(sheet.getCell('B3').style);
  const lastColumn = count + 1;
  const currentMax = maxColumnOf(sheet);
  if (lastColumn < currentMax) trimColumns(sheet, lastColumn);

  for (const [index, group] of groups.entries()) {
    const column = 2 + index;
    write(sheet, 3, column, group.label, headerStyle);
    // The template's widest example columns are too narrow for long labels.
    if (column > 14) sheet.getColumn(column).width = 32;
  }

  const tests = new Map(profile.tests.map((test) => [test.name, test]));
  const names: string[] = [...TEST_ORDER];
  for (const test of profile.tests) {
    if (!(TEST_ORDER as readonly string[]).includes(test.name)) names.push(test.name);
  }

  for (const [index, name] of names.entries()) {
    const row = 4 + index;
    write(sheet, row, 1, name);
    for (const [groupIndex, group] of groups.entries()) {
      const data = tests.get(name)?.values[group.id] ?? {
        mean: null,
        score: null,
        valid_runs: 0,
        planned_runs: group.planned_runs,
        partial: false,
        change_percent: null,
        display: 'N/A',
      };
      score(sheet, row, 2 + groupIndex, data);
    }
  }

  sheet.autoFilter = `A3:${columnLetter(lastColumn)}3`;
}

/**
 * Render the report as an `.xlsx` workbook built from the bundled template.
 *
 * The returned buffer is a complete workbook: one `Summary` sheet plus one
 * `Detailed Results` sheet per profile, in report order.
 */
export async function reportWorkbook(report: Report): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(templatePath());

  const summary = book.getWorksheet('Summary');
  if (summary === undefined) throw new Error('报表模板缺少 Summary 工作表');
  const sources = book.worksheets.slice(1);
  if (sources.length < 2) throw new Error('报表模板缺少明细工作表');

  const isIndex = report.metric === 'index';
  const method = report.aggregation === 'median' ? 'median' : 'arithmetic mean';

  // Clone the detail templates first: copying a sheet requires the source to
  // still exist, while the exported workbook keeps only the clones.
  const models = report.profiles.map((profile) => {
    const source = profile.copies === 1 ? sources[0] : sources[1];
    if (source === undefined) throw new Error('报表模板缺少明细工作表');
    return cloneDetailModel(source, profile.label);
  });
  for (const source of sources) book.removeWorksheet(source.id);
  // The template's `_FilterDatabase` names point at the removed example sheets;
  // each generated sheet carries its own autoFilter instead.
  book.definedNames.model = [];

  const details = report.profiles.map((profile, index) => {
    const sheet = book.addWorksheet(profile.label);
    const model = models[index];
    if (model !== undefined) applySheetModel(sheet, model);
    return sheet;
  });

  fillSummary(summary, report, method, isIndex);
  for (const [index, profile] of report.profiles.entries()) {
    const sheet = details[index];
    if (sheet === undefined) continue;
    fillDetail(sheet, report, profile, method, isIndex);
  }

  const buffer = await book.xlsx.writeBuffer();
  return Buffer.from(new Uint8Array(buffer));
}
