// JSON as the contract requires it. The counterpart of StrictJson, CanonicalJson and ContractJson.FormatTimestamp
// in SubZeroDev.PluginKit.Json; the shared vectors under tests/vectors hold the two to the same answers.
import { createHash } from 'node:crypto';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [member: string]: JsonValue };

/** The deepest nesting a strict parse accepts, as in the .NET reader. */
export const maxJsonDepth = 128;

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Parses RFC 8259 JSON and nothing more: no comments, no trailing commas, no byte order mark, and a
 * duplicate member name refused, since two readers could otherwise see two different documents. Bytes
 * must be well-formed UTF-8. Throws a SyntaxError naming the offset of the first problem.
 */
export function parseStrictJson(input: string | Uint8Array): JsonValue {
  let text: string;
  if (typeof input === 'string') {
    text = input;
  } else {
    try {
      text = utf8.decode(input);
    } catch {
      throw new SyntaxError('JSON text is not well-formed UTF-8.');
    }
  }
  return new StrictParser(text).document();
}

/** As parseStrictJson, returning undefined instead of throwing. */
export function tryParseStrictJson(input: string | Uint8Array): JsonValue | undefined {
  try {
    return parseStrictJson(input);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

class StrictParser {
  private position = 0;

  constructor(private readonly text: string) {}

  document(): JsonValue {
    this.whitespace();
    const value = this.value(0);
    this.whitespace();
    if (this.position !== this.text.length) {
      this.fail('Unexpected data after the JSON value');
    }
    return value;
  }

  private value(depth: number): JsonValue {
    const c = this.text[this.position];
    switch (c) {
      case '{':
        return this.object(depth + 1);
      case '[':
        return this.array(depth + 1);
      case '"':
        return this.string();
      case 't':
        return this.literal('true', true);
      case 'f':
        return this.literal('false', false);
      case 'n':
        return this.literal('null', null);
      default:
        return this.number();
    }
  }

  private object(depth: number): JsonValue {
    this.enter(depth);
    const result: { [member: string]: JsonValue } = {};
    this.position++;
    this.whitespace();
    if (this.text[this.position] === '}') {
      this.position++;
      return result;
    }

    for (;;) {
      if (this.text[this.position] !== '"') {
        this.fail('Expected a member name');
      }
      const at = this.position;
      const name = this.string();
      if (Object.hasOwn(result, name)) {
        this.position = at;
        this.fail(`Duplicate member '${name}'`);
      }
      this.whitespace();
      this.expect(':');
      this.whitespace();
      // defineProperty, not assignment: a member named __proto__ is data, never the prototype.
      Object.defineProperty(result, name, { value: this.value(depth), enumerable: true, writable: true, configurable: true });
      this.whitespace();
      if (this.text[this.position] === ',') {
        this.position++;
        this.whitespace();
        continue;
      }
      this.expect('}');
      return result;
    }
  }

  private array(depth: number): JsonValue {
    this.enter(depth);
    const result: JsonValue[] = [];
    this.position++;
    this.whitespace();
    if (this.text[this.position] === ']') {
      this.position++;
      return result;
    }

    for (;;) {
      result.push(this.value(depth));
      this.whitespace();
      if (this.text[this.position] === ',') {
        this.position++;
        this.whitespace();
        continue;
      }
      this.expect(']');
      return result;
    }
  }

  private string(): string {
    this.position++;
    let result = '';
    let start = this.position;
    for (;;) {
      if (this.position >= this.text.length) {
        this.fail('Unterminated string');
      }
      const code = this.text.charCodeAt(this.position);
      if (code === 0x22) {
        result += this.text.slice(start, this.position);
        this.position++;
        return result;
      }
      if (code < 0x20) {
        this.fail('Control character in a string');
      }
      if (code !== 0x5c) {
        this.position++;
        continue;
      }

      result += this.text.slice(start, this.position);
      const escape = this.text[this.position + 1];
      this.position += 2;
      switch (escape) {
        case '"':
          result += '"';
          break;
        case '\\':
          result += '\\';
          break;
        case '/':
          result += '/';
          break;
        case 'b':
          result += '\b';
          break;
        case 'f':
          result += '\f';
          break;
        case 'n':
          result += '\n';
          break;
        case 'r':
          result += '\r';
          break;
        case 't':
          result += '\t';
          break;
        case 'u': {
          const hex = this.text.slice(this.position, this.position + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            this.fail('Invalid \\u escape');
          }
          result += String.fromCharCode(Number.parseInt(hex, 16));
          this.position += 4;
          break;
        }
        default:
          this.position -= 2;
          this.fail('Invalid escape');
      }
      start = this.position;
    }
  }

  private number(): number {
    NUMBER.lastIndex = this.position;
    const match = NUMBER.exec(this.text);
    if (match === null) {
      this.fail('Unexpected character');
    }
    this.position += match[0].length;
    return Number(match[0]);
  }

  private literal<T extends JsonValue>(word: string, value: T): T {
    if (!this.text.startsWith(word, this.position)) {
      this.fail('Unexpected character');
    }
    this.position += word.length;
    return value;
  }

  private enter(depth: number): void {
    if (depth > maxJsonDepth) {
      this.fail(`Nesting deeper than ${maxJsonDepth}`);
    }
  }

  private expect(c: string): void {
    if (this.text[this.position] !== c) {
      this.fail(`Expected '${c}'`);
    }
    this.position++;
  }

  private whitespace(): void {
    for (;;) {
      const c = this.text[this.position];
      if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') {
        return;
      }
      this.position++;
    }
  }

  private fail(message: string): never {
    throw new SyntaxError(`${message} at offset ${this.position}.`);
  }
}

/**
 * RFC 8785 JSON Canonicalization Scheme: object members sorted by UTF-16 code unit, no insignificant
 * whitespace, ECMAScript number and string serialization. Accepts what parseStrictJson returns, and plain
 * objects and arrays built in code; a member whose value is undefined is left out, as JSON.stringify does.
 */
export function canonicalize(value: unknown): string {
  const parts: string[] = [];
  write(parts, value, []);
  return parts.join('');
}

/** The canonical form as UTF-8 bytes. */
export function canonicalizeToUtf8(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}

/** Lowercase hex SHA-256 of the canonical UTF-8 bytes: the contract's descriptor digest. */
export function canonicalSha256Hex(value: unknown): string {
  return createHash('sha256').update(canonicalizeToUtf8(value)).digest('hex');
}

/** ECMAScript Number::toString for a finite number; negative zero is "0". */
export function formatCanonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new RangeError('Non-finite numbers have no JSON form.');
  }
  return value === 0 ? '0' : String(value);
}

function write(parts: string[], value: unknown, path: object[]): void {
  switch (typeof value) {
    case 'string':
      // Well-formed JSON.stringify: control characters as \u00xx (or their short escapes), lone surrogates escaped.
      parts.push(JSON.stringify(value));
      return;
    case 'number':
      parts.push(formatCanonicalNumber(value));
      return;
    case 'boolean':
      parts.push(value ? 'true' : 'false');
      return;
    case 'object':
      break;
    default:
      throw new TypeError(`Cannot canonicalize a ${typeof value} value.`);
  }

  if (value === null) {
    parts.push('null');
    return;
  }
  if (path.includes(value)) {
    throw new TypeError('Cannot canonicalize a cyclic value.');
  }
  path.push(value);

  if (Array.isArray(value)) {
    parts.push('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) {
        parts.push(',');
      }
      if (value[i] === undefined) {
        throw new TypeError('Cannot canonicalize an undefined array element.');
      }
      write(parts, value[i], path);
    }
    parts.push(']');
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Only plain objects and arrays can be canonicalized.');
    }

    const record = value as Record<string, unknown>;
    // The default sort compares UTF-16 code units, which is the order RFC 8785 requires.
    const names = Object.keys(record).filter((name) => record[name] !== undefined).sort();
    parts.push('{');
    names.forEach((name, i) => {
      if (i > 0) {
        parts.push(',');
      }
      parts.push(JSON.stringify(name), ':');
      write(parts, record[name], path);
    });
    parts.push('}');
  }

  path.pop();
}

/**
 * Formats an instant the way the contract's timestamps require: UTC with a `Z` suffix and seven fractional
 * digits, as the .NET packages write them. JavaScript dates hold milliseconds, so the last four are zero.
 */
export function formatTimestamp(value: Date): string {
  const time = value.getTime();
  if (Number.isNaN(time)) {
    throw new RangeError('Invalid date.');
  }
  const year = value.getUTCFullYear();
  if (year < 1 || year > 9999) {
    throw new RangeError('Timestamps are limited to the years 0001 to 9999.');
  }
  return `${value.toISOString().slice(0, -1)}0000Z`;
}
