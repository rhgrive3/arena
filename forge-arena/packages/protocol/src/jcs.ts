/**
 * RFC 8785 (JCS - JSON Canonicalization Scheme) compatible serializer.
 *
 * - Object keys sorted in ascending UTF-16 code unit order (RFC 8785 Section 3.2.3).
 * - Own enumerable properties only (`Object.keys`); prototype chain is never traversed.
 * - IEEE 754 `-0` normalized to `0`; `NaN` and `±Infinity` rejected.
 * - Numbers formatted with ECMAScript ES2015+ `Number.prototype.toString()` shortest form.
 * - Strings escaped per RFC 8785 Section 3.2.2.2 (lowercase `\u00xx` for control chars,
 *   verbatim non-ASCII, lone surrogates rejected).
 * - Recursion depth guard (`maxDepth = 128` by default) and non-plain object rejection
 *   (`Date`, `Map`, `Set`, `RegExp`, TypedArray/DataView/ArrayBuffer, boxed primitives).
 */

import { normalizeZero } from '@forge-arena/math';

const HEX_LOWER = '0123456789abcdef';

/** Default maximum nesting depth for JCS serialization (CV-11). */
export const JCS_MAX_DEPTH = 128;

export interface SerializeJcsOptions {
  readonly maxDepth?: number;
}

/**
 * Compare two strings by ascending UTF-16 code unit order (RFC 8785 Section 3.2.3).
 */
export function compareUtf16CodeUnits(a: string, b: string): number {
  const len = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) {
      return ca - cb;
    }
  }
  return a.length - b.length;
}

/**
 * Reject non-plain built-in objects that have no valid RFC 8785 JSON representation.
 */
function assertSerializableObject(value: object): void {
  if (
    value instanceof Date ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof RegExp ||
    value instanceof Error ||
    value instanceof Promise ||
    value instanceof WeakMap ||
    value instanceof WeakSet ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Number ||
    value instanceof String ||
    value instanceof Boolean
  ) {
    const tag = Object.prototype.toString.call(value);
    throw new TypeError(`JCS does not support non-plain object: ${tag}`);
  }
}

/**
 * Serialize a JS string according to RFC 8785 Section 3.2.2.2.
 * Rejects lone UTF-16 surrogates.
 */
function serializeJcsString(str: string): string {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);

    // Detect lone surrogates
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) {
        throw new RangeError('JCS string contains a trailing high surrogate');
      }
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        throw new RangeError('JCS string contains an unpaired high surrogate');
      }
      out += str[i]! + str[i + 1]!;
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new RangeError('JCS string contains an unpaired low surrogate');
    }

    switch (code) {
      case 0x08:
        out += '\\b';
        break;
      case 0x09:
        out += '\\t';
        break;
      case 0x0a:
        out += '\\n';
        break;
      case 0x0c:
        out += '\\f';
        break;
      case 0x0d:
        out += '\\r';
        break;
      case 0x22:
        out += '\\"';
        break;
      case 0x5c:
        out += '\\\\';
        break;
      default:
        if (code < 0x20) {
          out +=
            '\\u00' +
            HEX_LOWER[(code >>> 4) & 0x0f]! +
            HEX_LOWER[code & 0x0f]!;
        } else {
          out += str[i]!;
        }
        break;
    }
  }
  out += '"';
  return out;
}

function serializeJcsNumber(num: number): string {
  if (!Number.isFinite(num)) {
    throw new RangeError(`JCS does not permit non-finite number: ${String(num)}`);
  }
  const normalized = normalizeZero(num);
  return String(normalized);
}

function serializeValue(
  value: unknown,
  seen: Set<object>,
  depth: number,
  maxDepth: number,
): string {
  if (value === null) {
    return 'null';
  }

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return serializeJcsNumber(value);
    case 'string':
      return serializeJcsString(value);
    case 'object':
      break;
    default:
      throw new TypeError(`JCS does not support value of type: ${typeof value}`);
  }

  if (depth > maxDepth) {
    throw new RangeError(`JCS maximum nesting depth (${maxDepth}) exceeded`);
  }

  if (seen.has(value)) {
    throw new TypeError('JCS cannot serialize circular structure');
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      let out = '[';
      for (let i = 0; i < value.length; i++) {
        if (i > 0) {
          out += ',';
        }
        out += serializeValue(value[i], seen, depth + 1, maxDepth);
      }
      out += ']';
      return out;
    }

    assertSerializableObject(value);

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareUtf16CodeUnits);

    let out = '{';
    let written = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const propVal = record[key];
      if (propVal === undefined) {
        continue;
      }
      if (written > 0) {
        out += ',';
      }
      out += serializeJcsString(key);
      out += ':';
      out += serializeValue(propVal, seen, depth + 1, maxDepth);
      written++;
    }
    out += '}';
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Serialize any JSON-compatible value to an RFC 8785 canonical JSON string.
 */
export function serializeJcs(value: unknown, options?: SerializeJcsOptions): string {
  const maxDepth = options?.maxDepth ?? JCS_MAX_DEPTH;
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new RangeError(`JCS maxDepth must be a positive integer, got ${String(maxDepth)}`);
  }
  return serializeValue(value, new Set<object>(), 1, maxDepth);
}
