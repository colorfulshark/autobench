/**
 * YAML compatibility layer.
 *
 * AutoBench previously read configuration with PyYAML's `safe_load`, which
 * implements YAML 1.1 boolean aliases (`yes`/`no`/`on`/`off`), sexagesimal
 * numbers, leading-zero octal integers and legacy 1.1 float spellings.
 * The `yaml` package defaults to YAML 1.2 and would turn `boot_entry: 0001`
 * into the number 1 or read `no` as a string, so documents are parsed with the
 * failsafe schema and scalar resolution is reimplemented here to match PyYAML.
 */

import YAML, {
  isMap,
  isPair,
  isScalar,
  isSeq,
  type Document,
  type Node,
  type Pair,
  type Scalar,
  type YAMLMap,
} from 'yaml';
import { ConfigurationFieldError } from '../../shared/errors.js';

/** PyYAML `safe_load` scalar resolution for plain (unquoted) scalars. */
const BOOL_TRUE = new Set(['yes', 'Yes', 'YES', 'true', 'True', 'TRUE', 'on', 'On', 'ON']);
const BOOL_FALSE = new Set(['no', 'No', 'NO', 'false', 'False', 'FALSE', 'off', 'Off', 'OFF']);
const NULLS = new Set(['~', 'null', 'Null', 'NULL', '']);
const INT_DECIMAL = /^[-+]?(?:0|[1-9][0-9_]*)$/;
const INT_OCTAL = /^[-+]?0[0-7_]+$/;
const INT_HEX = /^[-+]?0x[0-9a-fA-F_]+$/;
const INT_BINARY = /^[-+]?0b[0-1_]+$/;
const INT_SEXAGESIMAL = /^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+$/;
const FLOAT_DECIMAL = /^[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+]?[0-9]+)?$/;
const FLOAT_EXPONENT = /^[-+]?[0-9][0-9_]*(?:[eE][-+]?[0-9]+)$/;
const FLOAT_DOT_LEADING = /^[-+]?\.[0-9_]+(?:[eE][-+]?[0-9]+)?$/;
const FLOAT_SEXAGESIMAL = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*$/;
const FLOAT_INF = /^[-+]?\.(?:inf|Inf|INF)$/;
const FLOAT_NAN = /^\.(?:nan|NaN|NAN)$/;
const TIMESTAMP =
  /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2}[Tt ][0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/;

export type YamlScalar = string | number | boolean | null;
export type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };

export interface YamlSyntaxIssue {
  message: string;
  line: number;
  column: number;
}

export class YamlConfigError extends ConfigurationFieldError {
  constructor(message: string, line?: number, column?: number) {
    super(message, [], 'yaml_syntax', line, column);
  }
}

/** Resolve one plain scalar exactly as PyYAML's SafeLoader would. */
export function resolvePlainScalar(text: string): YamlScalar {
  if (NULLS.has(text)) return null;
  if (BOOL_TRUE.has(text)) return true;
  if (BOOL_FALSE.has(text)) return false;
  if (INT_DECIMAL.test(text)) return Number(text.replace(/_/g, ''));
  if (INT_OCTAL.test(text))
    return Number.parseInt(text.replace(/_/g, '').replace(/^([-+]?)0/, '$1'), 8);
  if (INT_HEX.test(text)) return Number(text.replace(/_/g, ''));
  if (INT_BINARY.test(text)) return Number.parseInt(text.replace(/_/g, '').slice(2), 2);
  if (INT_SEXAGESIMAL.test(text)) return sexagesimal(text.replace(/_/g, ''));
  if (FLOAT_INF.test(text)) return text.startsWith('-') ? -Infinity : Infinity;
  if (FLOAT_NAN.test(text)) return Number.NaN;
  if (FLOAT_DECIMAL.test(text) || FLOAT_EXPONENT.test(text) || FLOAT_DOT_LEADING.test(text)) {
    return Number(text.replace(/_/g, ''));
  }
  if (FLOAT_SEXAGESIMAL.test(text)) return sexagesimal(text.replace(/_/g, ''));
  if (TIMESTAMP.test(text)) {
    // PyYAML safe_load returns datetime objects, which JSON/YAML encoding later
    // renders as ISO strings. Config documents expect plain strings.
    return text;
  }
  return text;
}

function sexagesimal(text: string): number {
  const negative = text.startsWith('-');
  const digits = text.replace(/^[-+]/, '');
  let total = 0;
  for (const part of digits.split(':')) total = total * 60 + Number(part);
  return negative ? -total : total;
}

/**
 * Convert a parsed failsafe node into plain data, resolving plain scalars with
 * PyYAML rules. Duplicate mapping keys are rejected like PyYAML's constructor.
 */
function convertNode(
  node: Node | null,
  path: Array<string | number>,
  text: string,
  encountered: Set<Node>,
): YamlValue {
  if (!node) return null;
  if (isScalar(node)) {
    const scalar = node as Scalar;
    if (scalar.type === 'BLOCK_LITERAL' || scalar.type === 'BLOCK_FOLDED') {
      return typeof scalar.value === 'string' ? scalar.value : stringifyScalarValue(scalar.value);
    }
    if (scalar.type !== 'PLAIN') return (scalar.value ?? null) as YamlScalar;
    return resolvePlainScalar(stringifyScalarValue(scalar.value));
  }
  if (isSeq(node)) {
    if (encountered.has(node)) {
      throw new YamlConfigError('配置不支持循环 YAML 引用');
    }
    encountered.add(node);
    const values = node.items.map((item, index) =>
      convertNode(item as Node | null, [...path, index], text, encountered),
    );
    encountered.delete(node);
    return values;
  }
  if (isMap(node)) {
    if (encountered.has(node)) {
      throw new YamlConfigError('配置不支持循环 YAML 引用');
    }
    encountered.add(node);
    const mapping = node as YAMLMap;
    const out: { [key: string]: YamlValue } = {};
    const seen = new Set<string>();
    for (const pair of mapping.items as Pair[]) {
      const keyNode = pair.key as Node | null;
      if (!isScalar(keyNode)) {
        throw new YamlConfigError('配置字段名必须是字符串', ...positionOf(keyNode));
      }
      const rawKey = stringifyScalarValue((keyNode as Scalar).value);
      const key =
        isScalar(keyNode) && (keyNode as Scalar).type === 'PLAIN'
          ? String(resolvePlainScalar(rawKey))
          : rawKey;
      if (seen.has(key)) {
        throw new YamlConfigError(`duplicate key ${JSON.stringify(key)}`, ...positionOf(keyNode));
      }
      seen.add(key);
      out[key] = convertNode(pair.value as Node | null, [...path, key], text, encountered);
    }
    encountered.delete(node);
    return out;
  }
  return null;
}

function positionOf(node: Node | null): [number, number] {
  const position = (node as { range?: [number, number, number] } | null)?.range;
  return position ? [position[1] + 1, position[2] + 1] : [0, 0];
}

export interface ParsedYamlDocument {
  document: YamlValue;
  /** Source text, kept for diagnostics-free round trips. */
  text: string;
}

/** Parse YAML text the way the Python controller's `yaml.safe_load` did. */
export function parseYaml(text: string): ParsedYamlDocument {
  let document: Document.Parsed;
  try {
    document = YAML.parseDocument(text, {
      schema: 'failsafe',
      uniqueKeys: false,
      prettyErrors: true,
    }) as Document.Parsed;
  } catch (error) {
    throw yamlSyntaxError(error);
  }
  if (document.errors.length > 0) {
    throw yamlSyntaxError(document.errors[0]);
  }
  const value = convertNode(document.contents as Node | null, [], text, new Set());
  return { document: value, text };
}

function yamlSyntaxError(error: unknown): YamlConfigError {
  const source = error as {
    message?: string;
    linePos?: Array<{ line: number; col: number } | undefined>;
  };
  const position = source.linePos?.[0];
  const message = (source.message ?? 'YAML 格式错误').split('\n')[0] ?? 'YAML 格式错误';
  if (position) {
    return new YamlConfigError(`YAML 格式错误：${message}`, position.line, position.col);
  }
  return new YamlConfigError(`YAML 格式错误：${message}`);
}

/** Convert plain data back into YAML with PyYAML-compatible block style. */
export function stringifyYaml(value: unknown): string {
  return YAML.stringify(value ?? null, {
    sortMapEntries: false,
    lineWidth: 0,
    blockQuote: 'literal',
  });
}

export interface YamlDocumentNodeOptions {
  /** Paths whose multi-line scalars should use the literal block style. */
  literalPaths?: string[];
}

/**
 * Serialize a document, rendering `init_command`-style multi-line strings as
 * literal blocks so the Web editor keeps them readable.
 */
export function stringifyDocument(value: unknown, options: YamlDocumentNodeOptions = {}): string {
  const document = new YAML.Document({ version: '1.2' });
  document.contents = document.createNode(value) as Node;
  const literalPaths = new Set(options.literalPaths ?? []);
  const walk = (node: Node | null | undefined, path: string[]): void => {
    if (!node) return;
    if (isScalar(node)) {
      const scalar = node as Scalar;
      if (
        literalPaths.has(path.join('.')) &&
        typeof scalar.value === 'string' &&
        scalar.value.includes('\n')
      ) {
        scalar.type = 'BLOCK_LITERAL';
      }
      return;
    }
    if (isSeq(node)) {
      node.items.forEach((item, index) => walk(item as Node | null, [...path, String(index)]));
      return;
    }
    if (isMap(node)) {
      for (const pair of node.items as Pair[]) {
        const key = isScalar(pair.key) ? stringifyScalarValue((pair.key as Scalar).value) : '';
        walk(pair.value as Node | null, [...path, key]);
      }
    }
  };
  walk(document.contents as Node, []);
  void isPair;
  return document.toString({ lineWidth: 0 });
}

/** True when the value is a plain mapping (never a list or scalar). */
export function isYamlMapping(value: YamlValue): value is { [key: string]: YamlValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Convert a raw YAML scalar payload into text before PyYAML-style resolution. */
function stringifyScalarValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return JSON.stringify(value) ?? '';
}
