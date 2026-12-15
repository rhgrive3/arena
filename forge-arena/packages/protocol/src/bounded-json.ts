/**
 * RFC 8259 compliant bounded JSON parser for FORGE ARENA (Spec 3.2, 7, 12, CF05, CF08).
 *
 * Enforces hard syntax boundaries in real time during parsing without relying on
 * standard JSON.parse or allocating unbounded intermediate structures.
 */

export const MAX_JSON_BYTES = 512 * 1024; // 524,288 bytes (512 KiB)
export const MAX_JSON_DEPTH = 32;
export const MAX_JSON_NODES = 20_000;
export const MAX_NUMBER_TOKEN_LEN = 64;
export const MAX_NUMBER_EXPONENT = 100;

export type BoundedJsonErrorCode =
  | 'JSON_SIZE_LIMIT'
  | 'JSON_BOM_FORBIDDEN'
  | 'JSON_UTF8_INVALID'
  | 'JSON_DEPTH_LIMIT'
  | 'JSON_NODE_LIMIT'
  | 'JSON_DUPLICATE_KEY'
  | 'JSON_SURROGATE_INVALID'
  | 'JSON_NUMBER_TOKEN_LIMIT'
  | 'JSON_PARSE_ERROR';

export interface BoundedJsonDiagnostic {
  readonly code: BoundedJsonErrorCode;
  readonly path: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface BoundedJsonSpan {
  readonly start: number;
  readonly end: number;
}

export interface BoundedJsonNullNode {
  readonly kind: 'null';
  readonly value: null;
  readonly span: BoundedJsonSpan;
}

export interface BoundedJsonBooleanNode {
  readonly kind: 'boolean';
  readonly value: boolean;
  readonly span: BoundedJsonSpan;
}

export interface BoundedJsonNumberNode {
  readonly kind: 'number';
  readonly value: number;
  readonly raw: string;
  readonly span: BoundedJsonSpan;
}

export interface BoundedJsonStringNode {
  readonly kind: 'string';
  readonly value: string;
  readonly span: BoundedJsonSpan;
}

export interface BoundedJsonArrayNode {
  readonly kind: 'array';
  readonly items: readonly BoundedJsonAstNode[];
  readonly span: BoundedJsonSpan;
}

export interface BoundedJsonObjectEntry {
  readonly key: string;
  readonly keySpan: BoundedJsonSpan;
  readonly value: BoundedJsonAstNode;
}

export interface BoundedJsonObjectNode {
  readonly kind: 'object';
  readonly entries: readonly BoundedJsonObjectEntry[];
  readonly properties: ReadonlyMap<string, BoundedJsonAstNode>;
  readonly span: BoundedJsonSpan;
}

export type BoundedJsonAstNode =
  | BoundedJsonNullNode
  | BoundedJsonBooleanNode
  | BoundedJsonNumberNode
  | BoundedJsonStringNode
  | BoundedJsonArrayNode
  | BoundedJsonObjectNode;

export interface BoundedJsonSuccess {
  readonly ok: true;
  readonly value: unknown;
  readonly ast: BoundedJsonAstNode;
  readonly byteLength: number;
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly rawBytes: Uint8Array;
}

export interface BoundedJsonFailure {
  readonly ok: false;
  readonly diagnostics: readonly BoundedJsonDiagnostic[];
}

export type BoundedJsonParseResult = BoundedJsonSuccess | BoundedJsonFailure;

class ParseAbort extends Error {
  readonly diagnostic: BoundedJsonDiagnostic;

  constructor(diagnostic: BoundedJsonDiagnostic) {
    super(diagnostic.message);
    this.name = 'ParseAbort';
    this.diagnostic = diagnostic;
  }
}

/**
 * Escapes a single RFC 6901 JSON Pointer reference token (`~` -> `~0`, `/` -> `~1`).
 */
export function escapeJsonPointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * Unescapes a single RFC 6901 JSON Pointer reference token.
 * Returns `null` if the token contains an invalid `~` escape sequence.
 */
export function unescapeJsonPointerToken(token: string): string | null {
  let out = '';
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i);
    if (ch === 0x7e /* '~' */) {
      if (i + 1 >= token.length) {
        return null;
      }
      const next = token.charCodeAt(i + 1);
      if (next === 0x30 /* '0' */) {
        out += '~';
      } else if (next === 0x31 /* '1' */) {
        out += '/';
      } else {
        return null;
      }
      i += 1;
    } else {
      out += token.charAt(i);
    }
  }
  return out;
}

/**
 * Formats path segments into an RFC 6901 JSON Pointer string.
 * Empty segment list yields `""` (root).
 */
export function formatJsonPointer(segments: readonly (string | number)[]): string {
  if (segments.length === 0) {
    return '';
  }
  let out = '';
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === undefined) {
      continue;
    }
    out += '/' + escapeJsonPointerToken(String(seg));
  }
  return out;
}

/**
 * Parses an RFC 6901 JSON Pointer into decoded reference tokens.
 * Returns `null` if the pointer is syntactically invalid.
 */
export function parseJsonPointer(pointer: string): readonly string[] | null {
  if (pointer === '') {
    return [];
  }
  if (pointer.charCodeAt(0) !== 0x2f /* '/' */) {
    return null;
  }
  const rawTokens = pointer.slice(1).split('/');
  const decoded: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i];
    if (raw === undefined) {
      return null;
    }
    const token = unescapeJsonPointerToken(raw);
    if (token === null) {
      return null;
    }
    decoded.push(token);
  }
  return decoded;
}

const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;

/**
 * Resolves an RFC 6901 JSON Pointer against a parsed `BoundedJsonAstNode`.
 * Uses prototype-safe `Map` lookup for objects and strict RFC 6901 index rules for arrays.
 */
export function resolveAstPointer(
  root: BoundedJsonAstNode,
  pointer: string,
): BoundedJsonAstNode | undefined {
  const tokens = parseJsonPointer(pointer);
  if (tokens === null) {
    return undefined;
  }
  let current: BoundedJsonAstNode = root;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      return undefined;
    }
    if (current.kind === 'object') {
      const next = current.properties.get(token);
      if (next === undefined) {
        return undefined;
      }
      current = next;
    } else if (current.kind === 'array') {
      if (!ARRAY_INDEX_RE.test(token)) {
        return undefined;
      }
      const idx = Number(token);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= current.items.length) {
        return undefined;
      }
      const next = current.items[idx];
      if (next === undefined) {
        return undefined;
      }
      current = next;
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Returns the raw decimal token string for a number node at the given RFC 6901 JSON Pointer,
 * or `undefined` if the pointer does not resolve to a number node.
 */
export function getRawNumberAtPointer(
  root: BoundedJsonAstNode,
  pointer: string,
): string | undefined {
  const node = resolveAstPointer(root, pointer);
  if (node !== undefined && node.kind === 'number') {
    return node.raw;
  }
  return undefined;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function findLoneSurrogateIndex(text: string): number {
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < len && isLowSurrogate(text.charCodeAt(i + 1))) {
        i += 1;
      } else {
        return i;
      }
    } else if (isLowSurrogate(code)) {
      return i;
    }
  }
  return -1;
}

function hexDigitValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) {
    return code - 0x30;
  }
  if (code >= 0x41 && code <= 0x46) {
    return code - 0x41 + 10;
  }
  if (code >= 0x61 && code <= 0x66) {
    return code - 0x61 + 10;
  }
  return -1;
}

function isRfc8259Whitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

class BoundedJsonParser {
  private readonly src: string;
  private readonly len: number;
  private pos = 0;
  private nodeCount = 0;
  private maxDepth = 0;
  private readonly pathStack: (string | number)[] = [];

  constructor(src: string) {
    this.src = src;
    this.len = src.length;
  }

  parse(): {
    value: unknown;
    ast: BoundedJsonAstNode;
    nodeCount: number;
    maxDepth: number;
  } {
    this.skipWhitespace();
    if (this.pos >= this.len) {
      this.abort('JSON_PARSE_ERROR', 'Unexpected end of JSON input', {
        offset: this.pos,
      });
    }

    const result = this.parseValue(1);
    this.skipWhitespace();

    if (this.pos < this.len) {
      this.abort(
        'JSON_PARSE_ERROR',
        `Unexpected trailing character at offset ${this.pos}`,
        { offset: this.pos },
      );
    }

    return {
      value: result.value,
      ast: result.ast,
      nodeCount: this.nodeCount,
      maxDepth: this.maxDepth,
    };
  }

  private currentPath(): string {
    return formatJsonPointer(this.pathStack);
  }

  private abort(
    code: BoundedJsonErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    pathOverride?: string,
  ): never {
    throw new ParseAbort({
      code,
      path: pathOverride ?? this.currentPath(),
      message,
      details,
    });
  }

  private incrementNodeCount(kind: string): void {
    this.nodeCount += 1;
    if (this.nodeCount > MAX_JSON_NODES) {
      this.abort(
        'JSON_NODE_LIMIT',
        `JSON node count exceeded limit of ${MAX_JSON_NODES}`,
        {
          nodeCount: this.nodeCount,
          limitNodes: MAX_JSON_NODES,
          kind,
          offset: this.pos,
        },
      );
    }
  }

  private skipWhitespace(): void {
    while (this.pos < this.len && isRfc8259Whitespace(this.src.charCodeAt(this.pos))) {
      this.pos += 1;
    }
  }

  private parseValue(depth: number): { value: unknown; ast: BoundedJsonAstNode } {
    if (depth > MAX_JSON_DEPTH) {
      this.abort(
        'JSON_DEPTH_LIMIT',
        `JSON nesting depth ${depth} exceeded limit of ${MAX_JSON_DEPTH}`,
        {
          depth,
          limitDepth: MAX_JSON_DEPTH,
          offset: this.pos,
        },
      );
    }
    if (depth > this.maxDepth) {
      this.maxDepth = depth;
    }

    if (this.pos >= this.len) {
      this.abort('JSON_PARSE_ERROR', 'Unexpected end of JSON input while expecting value', {
        offset: this.pos,
      });
    }

    const ch = this.src.charCodeAt(this.pos);
    switch (ch) {
      case 0x7b /* '{' */:
        return this.parseObject(depth);
      case 0x5b /* '[' */:
        return this.parseArray(depth);
      case 0x22 /* '"' */: {
        this.incrementNodeCount('string');
        const start = this.pos;
        const str = this.parseStringRaw();
        return {
          value: str,
          ast: {
            kind: 'string',
            value: str,
            span: { start, end: this.pos },
          },
        };
      }
      case 0x74 /* 't' */:
        return this.parseTrue();
      case 0x66 /* 'f' */:
        return this.parseFalse();
      case 0x6e /* 'n' */:
        return this.parseNull();
      default:
        if (ch === 0x2d /* '-' */ || isDigit(ch)) {
          return this.parseNumber();
        }
        this.abort(
          'JSON_PARSE_ERROR',
          `Unexpected character '${this.src.charAt(this.pos)}' at offset ${this.pos}`,
          { offset: this.pos },
        );
    }
  }

  private parseObject(depth: number): { value: unknown; ast: BoundedJsonObjectNode } {
    this.incrementNodeCount('object');
    const start = this.pos;
    this.pos += 1; // consume '{'
    this.skipWhitespace();

    const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const seenKeys = new Set<string>();
    const entries: BoundedJsonObjectEntry[] = [];
    const properties = new Map<string, BoundedJsonAstNode>();

    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x7d /* '}' */) {
      this.pos += 1;
      return {
        value: obj,
        ast: {
          kind: 'object',
          entries,
          properties,
          span: { start, end: this.pos },
        },
      };
    }

    while (true) {
      if (this.pos >= this.len) {
        this.abort('JSON_PARSE_ERROR', 'Unterminated object: expected string key', {
          offset: this.pos,
        });
      }
      if (this.src.charCodeAt(this.pos) !== 0x22 /* '"' */) {
        this.abort(
          'JSON_PARSE_ERROR',
          `Expected property name string at offset ${this.pos}`,
          { offset: this.pos },
        );
      }

      // Spec 3.2: each object member name counts as 1 node.
      this.incrementNodeCount('member_key');
      const keyStart = this.pos;
      const key = this.parseStringRaw();
      const keyEnd = this.pos;

      if (seenKeys.has(key)) {
        const dupPath = formatJsonPointer([...this.pathStack, key]);
        this.abort(
          'JSON_DUPLICATE_KEY',
          `Duplicate object key "${key}"`,
          { key, offset: keyStart },
          dupPath,
        );
      }
      seenKeys.add(key);

      this.skipWhitespace();
      if (this.pos >= this.len || this.src.charCodeAt(this.pos) !== 0x3a /* ':' */) {
        this.abort(
          'JSON_PARSE_ERROR',
          `Expected ':' after object key at offset ${this.pos}`,
          { offset: this.pos, key },
        );
      }
      this.pos += 1; // consume ':'
      this.skipWhitespace();

      this.pathStack.push(key);
      const memberVal = this.parseValue(depth + 1);
      this.pathStack.pop();

      Object.defineProperty(obj, key, {
        value: memberVal.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      entries.push({
        key,
        keySpan: { start: keyStart, end: keyEnd },
        value: memberVal.ast,
      });
      properties.set(key, memberVal.ast);

      this.skipWhitespace();
      if (this.pos >= this.len) {
        this.abort('JSON_PARSE_ERROR', "Unterminated object: expected ',' or '}'", {
          offset: this.pos,
        });
      }
      const sep = this.src.charCodeAt(this.pos);
      if (sep === 0x7d /* '}' */) {
        this.pos += 1;
        break;
      }
      if (sep === 0x2c /* ',' */) {
        this.pos += 1;
        this.skipWhitespace();
        continue;
      }
      this.abort(
        'JSON_PARSE_ERROR',
        `Expected ',' or '}' in object at offset ${this.pos}`,
        { offset: this.pos },
      );
    }

    return {
      value: obj,
      ast: {
        kind: 'object',
        entries,
        properties,
        span: { start, end: this.pos },
      },
    };
  }

  private parseArray(depth: number): { value: unknown; ast: BoundedJsonArrayNode } {
    this.incrementNodeCount('array');
    const start = this.pos;
    this.pos += 1; // consume '['
    this.skipWhitespace();

    const arr: unknown[] = [];
    const items: BoundedJsonAstNode[] = [];

    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x5d /* ']' */) {
      this.pos += 1;
      return {
        value: arr,
        ast: {
          kind: 'array',
          items,
          span: { start, end: this.pos },
        },
      };
    }

    let index = 0;
    while (true) {
      this.pathStack.push(index);
      const elem = this.parseValue(depth + 1);
      this.pathStack.pop();

      arr.push(elem.value);
      items.push(elem.ast);
      index += 1;

      this.skipWhitespace();
      if (this.pos >= this.len) {
        this.abort('JSON_PARSE_ERROR', "Unterminated array: expected ',' or ']'", {
          offset: this.pos,
        });
      }
      const sep = this.src.charCodeAt(this.pos);
      if (sep === 0x5d /* ']' */) {
        this.pos += 1;
        break;
      }
      if (sep === 0x2c /* ',' */) {
        this.pos += 1;
        this.skipWhitespace();
        continue;
      }
      this.abort(
        'JSON_PARSE_ERROR',
        `Expected ',' or ']' in array at offset ${this.pos}`,
        { offset: this.pos },
      );
    }

    return {
      value: arr,
      ast: {
        kind: 'array',
        items,
        span: { start, end: this.pos },
      },
    };
  }

  private parseStringRaw(): string {
    // Assumes this.src.charCodeAt(this.pos) === '"'
    this.pos += 1;
    let out = '';
    let chunkStart = this.pos;

    while (this.pos < this.len) {
      const code = this.src.charCodeAt(this.pos);

      if (code === 0x22 /* '"' */) {
        if (this.pos > chunkStart) {
          out += this.src.slice(chunkStart, this.pos);
        }
        this.pos += 1;
        return out;
      }

      if (code === 0x5c /* '\\' */) {
        if (this.pos > chunkStart) {
          out += this.src.slice(chunkStart, this.pos);
        }
        this.pos += 1;
        if (this.pos >= this.len) {
          this.abort('JSON_PARSE_ERROR', 'Unterminated escape sequence in string', {
            offset: this.pos,
          });
        }
        const esc = this.src.charCodeAt(this.pos);
        switch (esc) {
          case 0x22 /* '"' */:
            out += '"';
            this.pos += 1;
            break;
          case 0x5c /* '\\' */:
            out += '\\';
            this.pos += 1;
            break;
          case 0x2f /* '/' */:
            out += '/';
            this.pos += 1;
            break;
          case 0x62 /* 'b' */:
            out += '\b';
            this.pos += 1;
            break;
          case 0x66 /* 'f' */:
            out += '\f';
            this.pos += 1;
            break;
          case 0x6e /* 'n' */:
            out += '\n';
            this.pos += 1;
            break;
          case 0x72 /* 'r' */:
            out += '\r';
            this.pos += 1;
            break;
          case 0x74 /* 't' */:
            out += '\t';
            this.pos += 1;
            break;
          case 0x75 /* 'u' */: {
            const escapeStart = this.pos - 1;
            this.pos += 1;
            const unit = this.parseHex4();
            if (isLowSurrogate(unit)) {
              this.abort(
                'JSON_SURROGATE_INVALID',
                `Lone low surrogate escape \\u${unit.toString(16).padStart(4, '0')}`,
                { codeUnit: unit, offset: escapeStart },
              );
            }
            if (isHighSurrogate(unit)) {
              if (
                this.pos + 1 >= this.len ||
                this.src.charCodeAt(this.pos) !== 0x5c /* '\\' */ ||
                this.src.charCodeAt(this.pos + 1) !== 0x75 /* 'u' */
              ) {
                this.abort(
                  'JSON_SURROGATE_INVALID',
                  `Lone high surrogate escape \\u${unit.toString(16).padStart(4, '0')}`,
                  { codeUnit: unit, offset: escapeStart },
                );
              }
              this.pos += 2; // consume '\u'
              const lowUnit = this.parseHex4();
              if (!isLowSurrogate(lowUnit)) {
                this.abort(
                  'JSON_SURROGATE_INVALID',
                  `High surrogate \\u${unit.toString(16).padStart(4, '0')} followed by non-low surrogate \\u${lowUnit.toString(16).padStart(4, '0')}`,
                  { high: unit, low: lowUnit, offset: escapeStart },
                );
              }
              out += String.fromCharCode(unit, lowUnit);
            } else {
              out += String.fromCharCode(unit);
            }
            break;
          }
          default:
            this.abort(
              'JSON_PARSE_ERROR',
              `Invalid escape sequence '\\${this.src.charAt(this.pos)}' at offset ${this.pos - 1}`,
              { offset: this.pos - 1 },
            );
        }
        chunkStart = this.pos;
        continue;
      }

      if (code <= 0x1f) {
        this.abort(
          'JSON_PARSE_ERROR',
          `Unescaped control character U+${code.toString(16).toUpperCase().padStart(4, '0')} in string at offset ${this.pos}`,
          { codeUnit: code, offset: this.pos },
        );
      }

      this.pos += 1;
    }

    this.abort('JSON_PARSE_ERROR', 'Unterminated string literal', {
      offset: this.pos,
    });
  }

  private parseHex4(): number {
    if (this.pos + 4 > this.len) {
      this.abort('JSON_PARSE_ERROR', 'Incomplete \\uXXXX unicode escape sequence', {
        offset: this.pos,
      });
    }
    let value = 0;
    for (let i = 0; i < 4; i += 1) {
      const d = hexDigitValue(this.src.charCodeAt(this.pos + i));
      if (d < 0) {
        this.abort(
          'JSON_PARSE_ERROR',
          `Invalid hex digit in \\uXXXX escape at offset ${this.pos + i}`,
          { offset: this.pos + i },
        );
      }
      value = (value << 4) | d;
    }
    this.pos += 4;
    return value;
  }

  private parseNumber(): { value: number; ast: BoundedJsonNumberNode } {
    this.incrementNodeCount('number');
    const start = this.pos;
    const maxEnd = start + MAX_NUMBER_TOKEN_LEN;

    const advanceChecked = (): void => {
      this.pos += 1;
      if (this.pos > maxEnd) {
        this.abort(
          'JSON_NUMBER_TOKEN_LIMIT',
          `Number token length exceeded limit of ${MAX_NUMBER_TOKEN_LEN} characters`,
          { limitLength: MAX_NUMBER_TOKEN_LEN, offset: start },
        );
      }
    };

    // Optional leading minus
    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x2d /* '-' */) {
      advanceChecked();
    }

    // Integer part
    if (this.pos >= this.len) {
      this.abort('JSON_PARSE_ERROR', 'Invalid number: unexpected end of input', {
        offset: start,
      });
    }

    const firstDigit = this.src.charCodeAt(this.pos);
    if (firstDigit === 0x30 /* '0' */) {
      advanceChecked();
      if (this.pos < this.len && isDigit(this.src.charCodeAt(this.pos))) {
        this.abort('JSON_PARSE_ERROR', 'Invalid number: leading zeros are not allowed', {
          offset: start,
        });
      }
    } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
      advanceChecked();
      while (this.pos < this.len && isDigit(this.src.charCodeAt(this.pos))) {
        advanceChecked();
      }
    } else {
      this.abort('JSON_PARSE_ERROR', `Invalid number at offset ${start}`, {
        offset: start,
      });
    }

    // Optional fractional part
    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x2e /* '.' */) {
      advanceChecked();
      if (this.pos >= this.len || !isDigit(this.src.charCodeAt(this.pos))) {
        this.abort('JSON_PARSE_ERROR', 'Invalid number: expected digit after decimal point', {
          offset: this.pos,
        });
      }
      while (this.pos < this.len && isDigit(this.src.charCodeAt(this.pos))) {
        advanceChecked();
      }
    }

    // Optional exponent part
    if (
      this.pos < this.len &&
      (this.src.charCodeAt(this.pos) === 0x65 /* 'e' */ ||
        this.src.charCodeAt(this.pos) === 0x45 /* 'E' */)
    ) {
      advanceChecked();
      let expSign = 1;
      if (this.pos < this.len) {
        const signChar = this.src.charCodeAt(this.pos);
        if (signChar === 0x2b /* '+' */) {
          advanceChecked();
        } else if (signChar === 0x2d /* '-' */) {
          expSign = -1;
          advanceChecked();
        }
      }
      if (this.pos >= this.len || !isDigit(this.src.charCodeAt(this.pos))) {
        this.abort('JSON_PARSE_ERROR', 'Invalid number: expected digit in exponent', {
          offset: this.pos,
        });
      }
      let expMagnitude = 0;
      while (this.pos < this.len && isDigit(this.src.charCodeAt(this.pos))) {
        const digit = this.src.charCodeAt(this.pos) - 0x30;
        advanceChecked();
        expMagnitude = expMagnitude * 10 + digit;
        if (expMagnitude > MAX_NUMBER_EXPONENT) {
          this.abort(
            'JSON_NUMBER_TOKEN_LIMIT',
            `Number exponent magnitude exceeded limit of ${MAX_NUMBER_EXPONENT}`,
            {
              exponentSign: expSign,
              limitExponent: MAX_NUMBER_EXPONENT,
              offset: start,
            },
          );
        }
      }
    }

    const raw = this.src.slice(start, this.pos);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      this.abort(
        'JSON_NUMBER_TOKEN_LIMIT',
        `Non-finite number token "${raw}"`,
        { raw, offset: start },
      );
    }

    // Normalize -0 to +0 while preserving the exact raw decimal token in the AST.
    const normalized = Object.is(parsed, -0) ? 0 : parsed;
    return {
      value: normalized,
      ast: {
        kind: 'number',
        value: normalized,
        raw,
        span: { start, end: this.pos },
      },
    };
  }

  private parseTrue(): { value: true; ast: BoundedJsonBooleanNode } {
    this.incrementNodeCount('boolean');
    const start = this.pos;
    if (this.src.startsWith('true', this.pos)) {
      this.pos += 4;
      return {
        value: true,
        ast: {
          kind: 'boolean',
          value: true,
          span: { start, end: this.pos },
        },
      };
    }
    this.abort('JSON_PARSE_ERROR', `Invalid literal at offset ${start}`, {
      offset: start,
    });
  }

  private parseFalse(): { value: false; ast: BoundedJsonBooleanNode } {
    this.incrementNodeCount('boolean');
    const start = this.pos;
    if (this.src.startsWith('false', this.pos)) {
      this.pos += 5;
      return {
        value: false,
        ast: {
          kind: 'boolean',
          value: false,
          span: { start, end: this.pos },
        },
      };
    }
    this.abort('JSON_PARSE_ERROR', `Invalid literal at offset ${start}`, {
      offset: start,
    });
  }

  private parseNull(): { value: null; ast: BoundedJsonNullNode } {
    this.incrementNodeCount('null');
    const start = this.pos;
    if (this.src.startsWith('null', this.pos)) {
      this.pos += 4;
      return {
        value: null,
        ast: {
          kind: 'null',
          value: null,
          span: { start, end: this.pos },
        },
      };
    }
    this.abort('JSON_PARSE_ERROR', `Invalid literal at offset ${start}`, {
      offset: start,
    });
  }
}

function fail(
  code: BoundedJsonErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  path = '',
): BoundedJsonFailure {
  return {
    ok: false,
    diagnostics: [{ code, path, message, details }],
  };
}

/**
 * Parses UTF-8 bytes or a string as a single RFC 8259 JSON value subject to
 * FORGE ARENA's hard syntax boundaries (512 KiB, depth 32, 20,000 nodes,
 * no BOM, fatal UTF-8, no lone surrogates, no duplicate keys, bounded numbers).
 */
export function parseBoundedJson(input: Uint8Array | string): BoundedJsonParseResult {
  let text: string;
  let rawBytes: Uint8Array;

  if (input instanceof Uint8Array) {
    // 1. Byte length guard before decoding
    if (input.byteLength > MAX_JSON_BYTES) {
      return fail(
        'JSON_SIZE_LIMIT',
        `JSON input size ${input.byteLength} bytes exceeds limit of ${MAX_JSON_BYTES} bytes`,
        { byteLength: input.byteLength, limitBytes: MAX_JSON_BYTES },
      );
    }

    // 2. Reject UTF-8 BOM (EF BB BF)
    if (
      input.byteLength >= 3 &&
      input[0] === 0xef &&
      input[1] === 0xbb &&
      input[2] === 0xbf
    ) {
      return fail('JSON_BOM_FORBIDDEN', 'UTF-8 BOM (EF BB BF) is not allowed', {
        byteLength: input.byteLength,
      });
    }

    // 3. Fatal UTF-8 decode
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    try {
      text = decoder.decode(input);
    } catch {
      return fail('JSON_UTF8_INVALID', 'Input contains invalid UTF-8 byte sequence', {
        byteLength: input.byteLength,
      });
    }

    rawBytes = input.slice();
  } else {
    // 1. O(1) fast pre-check: any valid UTF-16 string encodes to at least `input.length` UTF-8
    // bytes, so strings exceeding MAX_JSON_BYTES code units are rejected immediately without
    // scanning multi-megabyte inputs for lone surrogates.
    if (input.length > MAX_JSON_BYTES) {
      return fail(
        'JSON_SIZE_LIMIT',
        `JSON input length exceeds limit of ${MAX_JSON_BYTES} bytes`,
        { codeUnitLength: input.length, limitBytes: MAX_JSON_BYTES },
      );
    }

    // 2. Reject lone surrogates BEFORE TextEncoder().encode() so strings within the 512 KiB
    // code-unit budget (including at the 512 KiB boundary) are never silently expanded to
    // 3-byte U+FFFD and misclassified as JSON_SIZE_LIMIT.
    const loneSurrogateIdx = findLoneSurrogateIndex(input);
    if (loneSurrogateIdx >= 0) {
      return fail(
        'JSON_SURROGATE_INVALID',
        `Input string contains a lone surrogate at offset ${loneSurrogateIdx}`,
        {
          offset: loneSurrogateIdx,
          codeUnit: input.charCodeAt(loneSurrogateIdx),
        },
      );
    }

    // 3. Exact UTF-8 byte length check
    const encoder = new TextEncoder();
    rawBytes = encoder.encode(input);
    if (rawBytes.byteLength > MAX_JSON_BYTES) {
      return fail(
        'JSON_SIZE_LIMIT',
        `JSON input size ${rawBytes.byteLength} bytes exceeds limit of ${MAX_JSON_BYTES} bytes`,
        { byteLength: rawBytes.byteLength, limitBytes: MAX_JSON_BYTES },
      );
    }

    // 4. Reject leading BOM (U+FEFF)
    if (input.length > 0 && input.charCodeAt(0) === 0xfeff) {
      return fail('JSON_BOM_FORBIDDEN', 'Leading UTF-16/UTF-8 BOM (U+FEFF) is not allowed');
    }

    text = input;
  }

  try {
    const parser = new BoundedJsonParser(text);
    const parsed = parser.parse();
    return {
      ok: true,
      value: parsed.value,
      ast: parsed.ast,
      byteLength: rawBytes.byteLength,
      nodeCount: parsed.nodeCount,
      maxDepth: parsed.maxDepth,
      rawBytes,
    };
  } catch (err) {
    if (err instanceof ParseAbort) {
      return {
        ok: false,
        diagnostics: [err.diagnostic],
      };
    }
    throw err;
  }
}
