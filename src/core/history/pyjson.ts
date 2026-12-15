/**
 * Python-compatible JSON encoding for history fingerprints and snapshots.
 *
 * The controller wrote fingerprints with
 * `json.dumps(value, sort_keys=True, ensure_ascii=False)` and snapshots with
 * `json.dump(value, ..., ensure_ascii=False, indent=2)`. Python encodes floats
 * through `repr()`, which prints integer-valued floats with a trailing `.0`
 * (`60.0`) and switches to exponent notation outside `1e-4 .. 1e16`
 * (`1e-05`, `1e+16`). JavaScript has one number type and its `String()`
 * formatting thresholds differ, so fingerprints mark floats explicitly with
 * {@link PyFloat}; snapshots treat every number as a float because all numeric
 * values stored there (event times and run creation stamps) come from SQLite
 * REAL columns, i.e. Python floats.
 */

/** An explicitly float-typed number, encoded like Python's `float` repr. */
export class PyFloat {
  constructor(readonly value: number) {}
}

export type PyValue = null | boolean | string | number | PyFloat | PyValue[] | PyObject;

export interface PyObject {
  [key: string]: PyValue | undefined;
}

/**
 * The characters Python's `str.strip()` removes for the Unicode white-space
 * category plus the ASCII record separators \x1c-\x1f that `str.isspace()`
 * accepts. Built from code points so no control character appears in a pattern.
 */
const PY_WHITESPACE_CODES = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
  0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f,
  0x205f, 0x3000,
];
const PY_WHITESPACE = new Set(PY_WHITESPACE_CODES.map((code) => String.fromCodePoint(code)));

/** Python `str.strip()` with no arguments. */
export function pyStrip(value: string): string {
  const characters = Array.from(value);
  let start = 0;
  let end = characters.length;
  while (start < end && PY_WHITESPACE.has(characters[start] ?? '')) start += 1;
  while (end > start && PY_WHITESPACE.has(characters[end - 1] ?? '')) end -= 1;
  return characters.slice(start, end).join('');
}

/**
 * Python's `repr(float)` for finite values: shortest round-trip digits, fixed
 * notation for exponents -4..15 and scientific notation outside that range.
 */
export function pyReprFloat(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError('non-finite number');
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const negative = value < 0;
  const magnitude = Math.abs(value);
  // toExponential() without an argument yields the shortest round-trip digits.
  const [mantissa = '', exponentText = '0'] = magnitude.toExponential().split('e');
  const exponent = Number.parseInt(exponentText, 10);
  const digits = mantissa.replace('.', '');
  let text: string;
  if (exponent >= -4 && exponent <= 15) {
    if (exponent >= 0) {
      if (digits.length <= exponent + 1) {
        text = `${digits}${'0'.repeat(exponent + 1 - digits.length)}.0`;
      } else {
        text = `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
      }
    } else {
      text = `0.${'0'.repeat(-exponent - 1)}${digits}`;
    }
  } else {
    const head = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const sign = exponent >= 0 ? '+' : '-';
    text = `${head}e${sign}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }
  return negative ? `-${text}` : text;
}

/** Compare strings the way Python compares `str` (by code point, not UTF-16 unit). */
export function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0) ?? 0);
  const rightPoints = Array.from(right, (character) => character.codePointAt(0) ?? 0);
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftPoints[index] ?? 0;
    const b = rightPoints[index] ?? 0;
    if (a !== b) return a - b;
  }
  return leftPoints.length - rightPoints.length;
}

function encodeNumber(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError('non-finite number');
  // A JavaScript integer is a Python int unless the caller marked it as float.
  return Number.isInteger(value) ? String(value) : pyReprFloat(value);
}

function encode(value: PyValue): string {
  if (value === null) return 'null';
  if (value instanceof PyFloat) return pyReprFloat(value.value);
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return encodeNumber(value);
    case 'string':
      return JSON.stringify(value);
    default:
      break;
  }
  if (Array.isArray(value)) return `[${value.map((item) => encode(item)).join(', ')}]`;
  const keys = Object.keys(value).sort(compareCodePoints);
  const items: string[] = [];
  for (const key of keys) {
    const item = value[key];
    if (item === undefined) continue;
    items.push(`${JSON.stringify(key)}: ${encode(item)}`);
  }
  return `{${items.join(', ')}}`;
}

/**
 * Python `json.dumps(value, sort_keys=True, ensure_ascii=False)` for the data
 * shapes used by the history fingerprint identity array.
 */
export function encodePyJson(value: PyValue): string {
  return encode(value);
}

function encodePretty(value: unknown, level: number): string {
  const indent = '  '.repeat(level);
  const inner = '  '.repeat(level + 1);
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number');
    // Snapshot numbers come from SQLite REAL columns, i.e. Python floats.
    return pyReprFloat(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => `${inner}${encodePretty(item, level + 1)}`);
    return `[\n${items.join(',\n')}\n${indent}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined);
    if (keys.length === 0) return '{}';
    const items = keys.map(
      (key) => `${inner}${JSON.stringify(key)}: ${encodePretty(record[key], level + 1)}`,
    );
    return `{\n${items.join(',\n')}\n${indent}}`;
  }
  return 'null';
}

/**
 * Python `json.dump(value, file, ensure_ascii=False, indent=2)` output,
 * including its float formatting and its lack of a trailing newline.
 */
export function pyJsonIndent2(value: unknown): string {
  return encodePretty(value, 0);
}

/**
 * Python `json.dumps(value)` (insertion order, default separators) with explicit
 * float typing via {@link PyFloat}. Used for columns whose Python producer kept
 * dictionary insertion order, such as `run_merges.sources`.
 */
export function pyJsonCompactOrdered(value: PyValue): string {
  const encodeOrdered = (input: PyValue): string => {
    if (input === null) return 'null';
    if (input instanceof PyFloat) return pyReprFloat(input.value);
    if (typeof input === 'boolean') return input ? 'true' : 'false';
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) throw new TypeError('non-finite number');
      return Number.isInteger(input) ? String(input) : pyReprFloat(input);
    }
    if (typeof input === 'string') return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map((item) => encodeOrdered(item)).join(', ')}]`;
    const record = input as PyObject;
    const items: string[] = [];
    for (const key of Object.keys(record)) {
      const item = record[key];
      if (item === undefined) continue;
      items.push(`${JSON.stringify(key)}: ${encodeOrdered(item)}`);
    }
    return `{${items.join(', ')}}`;
  };
  return encodeOrdered(value);
}
