/**
 * JSON helpers that preserve the numeric semantics of the Python controller.
 *
 * Remote build manifests carry `st_mtime_ns` values above Number.MAX_SAFE_INTEGER
 * (for example 1750000000123456789). A plain JSON.parse/JSON.stringify round trip
 * would silently rewrite those values, making unchanged files look modified on
 * every sync. Values outside the safe range are therefore materialised as BigInt
 * and written back as plain integer literals.
 */

export type JsonScalar = string | number | bigint | boolean | null;
export type JsonValue = JsonScalar | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const NEG_SAFE = -SAFE;

/** Parse JSON while keeping out-of-range integers exact (as BigInt). */
export function parseJsonLossless(text: string): JsonValue {
  return new LosslessParser(text).parse();
}

class LosslessParser {
  private index = 0;

  constructor(private readonly text: string) {}

  parse(): JsonValue {
    const value = this.value();
    this.ws();
    if (this.index !== this.text.length) this.fail('unexpected trailing data');
    return value;
  }

  private fail(message: string): never {
    throw new SyntaxError(`lossless JSON: ${message} at offset ${this.index}`);
  }

  private ws(): void {
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') this.index += 1;
      else return;
    }
  }

  private value(): JsonValue {
    this.ws();
    const ch = this.text[this.index];
    if (ch === '{') return this.object();
    if (ch === '[') return this.array();
    if (ch === '"') return this.string();
    if (ch === 't') return this.literal('true', true);
    if (ch === 'f') return this.literal('false', false);
    if (ch === 'n') return this.literal('null', null);
    return this.number();
  }

  private literal<T extends JsonScalar>(word: string, value: T): T {
    if (this.text.slice(this.index, this.index + word.length) !== word) {
      this.fail(`expected ${word}`);
    }
    this.index += word.length;
    return value;
  }

  private number(): number | bigint {
    const start = this.index;
    if (this.text[this.index] === '-') this.index += 1;
    while (this.index < this.text.length && /[0-9]/.test(this.text[this.index] ?? '')) {
      this.index += 1;
    }
    let integral = true;
    if (this.text[this.index] === '.') {
      integral = false;
      this.index += 1;
      while (this.index < this.text.length && /[0-9]/.test(this.text[this.index] ?? '')) {
        this.index += 1;
      }
    }
    if (this.text[this.index] === 'e' || this.text[this.index] === 'E') {
      integral = false;
      this.index += 1;
      if (this.text[this.index] === '+' || this.text[this.index] === '-') this.index += 1;
      while (this.index < this.text.length && /[0-9]/.test(this.text[this.index] ?? '')) {
        this.index += 1;
      }
    }
    const raw = this.text.slice(start, this.index);
    if (raw === '' || raw === '-') this.fail('invalid number');
    if (integral && /^-?\d+$/.test(raw)) {
      const asBig = BigInt(raw);
      if (asBig > SAFE || asBig < NEG_SAFE) return asBig;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) && !integral) {
      this.fail('non-finite number');
    }
    return parsed;
  }

  private string(): string {
    this.index += 1;
    let out = '';
    while (this.index < this.text.length) {
      const ch = this.text[this.index] ?? '';
      if (ch === '"') {
        this.index += 1;
        return out;
      }
      if (ch === '\\') {
        this.index += 1;
        const esc = this.text[this.index] ?? '';
        this.index += 1;
        switch (esc) {
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case '/':
            out += '/';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'u': {
            const hex = this.text.slice(this.index, this.index + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('invalid unicode escape');
            out += String.fromCharCode(Number.parseInt(hex, 16));
            this.index += 4;
            break;
          }
          default:
            this.fail('invalid escape');
        }
        continue;
      }
      out += ch;
      this.index += 1;
    }
    this.fail('unterminated string');
  }

  private array(): JsonValue[] {
    this.index += 1;
    const out: JsonValue[] = [];
    this.ws();
    if (this.text[this.index] === ']') {
      this.index += 1;
      return out;
    }
    for (;;) {
      out.push(this.value());
      this.ws();
      const ch = this.text[this.index];
      if (ch === ',') {
        this.index += 1;
        continue;
      }
      if (ch === ']') {
        this.index += 1;
        return out;
      }
      this.fail('expected , or ]');
    }
  }

  private object(): JsonObject {
    this.index += 1;
    const out: JsonObject = {};
    this.ws();
    if (this.text[this.index] === '}') {
      this.index += 1;
      return out;
    }
    for (;;) {
      this.ws();
      if (this.text[this.index] !== '"') this.fail('expected object key');
      const key = this.string();
      this.ws();
      if (this.text[this.index] !== ':') this.fail('expected :');
      this.index += 1;
      Object.defineProperty(out, key, {
        value: this.value(),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.ws();
      const ch = this.text[this.index];
      if (ch === ',') {
        this.index += 1;
        continue;
      }
      if (ch === '}') {
        this.index += 1;
        return out;
      }
      this.fail('expected , or }');
    }
  }
}

/** Serialize JSON, writing BigInt values as plain integer literals. */
export function stringifyJsonLossless(value: unknown, space?: number): string {
  const encode = (input: unknown, indent: string): string => {
    if (input === null) return 'null';
    if (input === undefined) return 'null';
    switch (typeof input) {
      case 'bigint':
        return input.toString();
      case 'number':
        return Number.isFinite(input) ? String(input) : 'null';
      case 'boolean':
        return input ? 'true' : 'false';
      case 'string':
        return JSON.stringify(input);
      default:
        break;
    }
    const nextIndent = indent + (space ? ' '.repeat(space) : '');
    if (Array.isArray(input)) {
      if (input.length === 0) return '[]';
      const items = input.map((item) => encode(item, nextIndent));
      if (!space) return `[${items.join(',')}]`;
      return `[\n${items.map((item) => nextIndent + item).join(',\n')}\n${indent}]`;
    }
    if (input instanceof Map) {
      return encode(Object.fromEntries(input), indent);
    }
    if (typeof input === 'object') {
      const entries = Object.entries(input as Record<string, unknown>).filter(
        ([, item]) => item !== undefined,
      );
      if (entries.length === 0) return '{}';
      const items = entries.map(
        ([key, item]) => JSON.stringify(key) + ':' + (space ? ' ' : '') + encode(item, nextIndent),
      );
      if (!space) return `{${items.join(',')}}`;
      return `{\n${items.map((item) => nextIndent + item).join(',\n')}\n${indent}}`;
    }
    return 'null';
  };
  return encode(value, '');
}

/**
 * Python's `json.dumps(value, sort_keys=True, ensure_ascii=False)` for the plain
 * data shapes used by fingerprints. Compact separators and no ASCII escaping.
 */
export function pyJsonDumps(value: unknown): string {
  const encode = (input: unknown): string => {
    if (input === null || input === undefined) return 'null';
    if (typeof input === 'bigint') return input.toString();
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) throw new TypeError('non-finite number');
      if (Number.isInteger(input)) return String(input);
      return pyFloatRepr(input);
    }
    if (typeof input === 'boolean') return input ? 'true' : 'false';
    if (typeof input === 'string') return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map((item) => encode(item)).join(', ')}]`;
    const record = input as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}: ${encode(record[key])}`).join(', ')}}`;
  };
  return encode(value);
}

function pyFloatRepr(value: number): string {
  // Python prints floats in shortest round-trip form; JavaScript does too except
  // that it drops a trailing ".0" and uses a different exponent spelling.
  const text = String(value);
  if (/[.eE]/.test(text)) return text.replace('e', 'e');
  return `${text}.0`;
}

/** Convert lossless JSON (with BigInt) into a structure JSON.stringify accepts. */
export function toPlainJson<T = unknown>(value: unknown): T {
  if (typeof value === 'bigint') return Number(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => toPlainJson(item)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = toPlainJson(item);
    return out as T;
  }
  return value as T;
}
