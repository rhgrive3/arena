import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MAX_JSON_BYTES,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  MAX_NUMBER_EXPONENT,
  MAX_NUMBER_TOKEN_LEN,
  VALIDATION_ERROR_CODES,
  escapeJsonPointerToken,
  formatJsonPointer,
  getRawNumberAtPointer,
  parseBoundedJson,
  parseJsonPointer,
  resolveAstPointer,
  unescapeJsonPointerToken,
} from '@forge-arena/protocol';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const encoder = new TextEncoder();

describe('bounded-json parser (P1 syntax boundary)', () => {
  describe('exported constants', () => {
    it('matches Spec 3.2 and 7 hard limits', () => {
      expect(MAX_JSON_BYTES).toBe(512 * 1024);
      expect(MAX_JSON_DEPTH).toBe(32);
      expect(MAX_JSON_NODES).toBe(20_000);
      expect(MAX_NUMBER_TOKEN_LEN).toBe(64);
      expect(MAX_NUMBER_EXPONENT).toBe(100);
    });
  });

  describe('byte length boundary (512 KiB)', () => {
    it('accepts Uint8Array of exactly 512 KiB (524,288 bytes)', () => {
      const payload = `"${'a'.repeat(MAX_JSON_BYTES - 2)}"`;
      const bytes = encoder.encode(payload);
      expect(bytes.byteLength).toBe(MAX_JSON_BYTES);

      const res = parseBoundedJson(bytes);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.byteLength).toBe(MAX_JSON_BYTES);
        expect(res.rawBytes.byteLength).toBe(MAX_JSON_BYTES);
        expect(res.value).toBe('a'.repeat(MAX_JSON_BYTES - 2));
        expect(res.nodeCount).toBe(1);
        expect(res.maxDepth).toBe(1);
      }
    });

    it('rejects Uint8Array of 512 KiB + 1 byte (524,289 bytes)', () => {
      const payload = `"${'a'.repeat(MAX_JSON_BYTES - 1)}"`;
      const bytes = encoder.encode(payload);
      expect(bytes.byteLength).toBe(MAX_JSON_BYTES + 1);

      const res = parseBoundedJson(bytes);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe('JSON_SIZE_LIMIT');
      }
    });

    it('accepts string of exactly 512 KiB UTF-8 bytes and rejects 512 KiB + 1 byte', () => {
      const okStr = `"${'b'.repeat(MAX_JSON_BYTES - 2)}"`;
      const okRes = parseBoundedJson(okStr);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.byteLength).toBe(MAX_JSON_BYTES);
      }

      const tooBigAscii = `"${'b'.repeat(MAX_JSON_BYTES - 1)}"`;
      const tooBigRes = parseBoundedJson(tooBigAscii);
      expect(tooBigRes.ok).toBe(false);
      if (!tooBigRes.ok) {
        expect(tooBigRes.diagnostics[0]?.code).toBe('JSON_SIZE_LIMIT');
      }

      // Multi-byte UTF-8: each 'あ' is 3 bytes in UTF-8, 1 code unit in UTF-16.
      // 174,762 * 3 + 2 = 524,288 bytes exactly!
      const okMultibyte = `"${'あ'.repeat(174_762)}"`;
      expect(encoder.encode(okMultibyte).byteLength).toBe(MAX_JSON_BYTES);
      const okMbRes = parseBoundedJson(okMultibyte);
      expect(okMbRes.ok).toBe(true);

      // 174,763 * 3 + 2 = 524,291 bytes (> 512 KiB) while length < 524,288
      const tooBigMultibyte = `"${'あ'.repeat(174_763)}"`;
      expect(tooBigMultibyte.length).toBeLessThan(MAX_JSON_BYTES);
      expect(encoder.encode(tooBigMultibyte).byteLength).toBeGreaterThan(MAX_JSON_BYTES);
      const tooBigMbRes = parseBoundedJson(tooBigMultibyte);
      expect(tooBigMbRes.ok).toBe(false);
      if (!tooBigMbRes.ok) {
        expect(tooBigMbRes.diagnostics[0]?.code).toBe('JSON_SIZE_LIMIT');
      }
    });
  });

  describe('BOM and UTF-8 validation', () => {
    it('rejects UTF-8 BOM (EF BB BF) in Uint8Array', () => {
      const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]); // BOM + "{}"
      const res = parseBoundedJson(withBom);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe('JSON_BOM_FORBIDDEN');
      }
    });

    it('rejects leading U+FEFF in string input', () => {
      const res = parseBoundedJson('\uFEFF{}');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe('JSON_BOM_FORBIDDEN');
      }
    });

    it('rejects invalid UTF-8 byte sequences with fatal decode', () => {
      const invalidSequences: Uint8Array[] = [
        new Uint8Array([0x22, 0xff, 0x22]), // invalid lead byte 0xFF
        new Uint8Array([0x22, 0xc0, 0xaf, 0x22]), // overlong '/'
        new Uint8Array([0x22, 0xe2, 0x82, 0x22]), // truncated 3-byte sequence
        new Uint8Array([0x22, 0xed, 0xa0, 0x80, 0x22]), // UTF-8 encoded high surrogate U+D800
        new Uint8Array([0x22, 0x80, 0x22]), // stray continuation byte
      ];

      for (const seq of invalidSequences) {
        const res = parseBoundedJson(seq);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0]?.code).toBe('JSON_UTF8_INVALID');
        }
      }
    });
  });

  describe('depth boundary (MAX_JSON_DEPTH = 32)', () => {
    it('accepts nested arrays at depth 32 and rejects depth 33', () => {
      const depth32 = '['.repeat(32) + ']'.repeat(32);
      const okRes = parseBoundedJson(depth32);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.maxDepth).toBe(32);
        expect(okRes.nodeCount).toBe(32);
      }

      const depth33 = '['.repeat(33) + ']'.repeat(33);
      const failRes = parseBoundedJson(depth33);
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.diagnostics[0]?.code).toBe('JSON_DEPTH_LIMIT');
      }
    });

    it('accepts nested objects at depth 32 and rejects depth 33', () => {
      const makeNestedObj = (depth: number): string =>
        '{"a":'.repeat(depth - 1) + '{}' + '}'.repeat(depth - 1);

      const okRes = parseBoundedJson(makeNestedObj(32));
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.maxDepth).toBe(32);
      }

      const failRes = parseBoundedJson(makeNestedObj(33));
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.diagnostics[0]?.code).toBe('JSON_DEPTH_LIMIT');
      }
    });

    it('counts scalar children toward depth (31 arrays + scalar = 32 pass, 32 arrays + scalar = 33 fail)', () => {
      const okScalar = '['.repeat(31) + '1' + ']'.repeat(31);
      const okRes = parseBoundedJson(okScalar);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.maxDepth).toBe(32);
      }

      const failScalar = '['.repeat(32) + '1' + ']'.repeat(32);
      const failRes = parseBoundedJson(failScalar);
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.diagnostics[0]?.code).toBe('JSON_DEPTH_LIMIT');
      }
    });
  });

  describe('node count boundary (MAX_JSON_NODES = 20,000)', () => {
    it('accepts array with exactly 20,000 nodes (1 array + 19,999 scalars) and rejects 20,001', () => {
      const okJson = '[' + Array.from({ length: 19_999 }, () => '0').join(',') + ']';
      const okRes = parseBoundedJson(okJson);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.nodeCount).toBe(20_000);
        expect(okRes.maxDepth).toBe(2);
      }

      const failJson = '[' + Array.from({ length: 20_000 }, () => '0').join(',') + ']';
      const failRes = parseBoundedJson(failJson);
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.diagnostics[0]?.code).toBe('JSON_NODE_LIMIT');
      }
    });

    it('counts each object member key + value toward total node count', () => {
      // Root object (1) + 9,999 members * 2 (key + scalar) = 19,999 nodes -> wrapped in array => 20,000 nodes
      const members9999 = Array.from({ length: 9_999 }, (_, i) => `"k${i}":0`).join(',');
      const exact20k = `[ {${members9999}} ]`; // 1 (arr) + 1 (obj) + 19,998 = 20,000
      const okRes = parseBoundedJson(exact20k);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.nodeCount).toBe(20_000);
      }

      // Adding one more scalar to the array makes 20,001 nodes
      const over20k = `[ {${members9999}}, 0 ]`;
      const failRes = parseBoundedJson(over20k);
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.diagnostics[0]?.code).toBe('JSON_NODE_LIMIT');
      }

      // Adding one more member to root object (1 + 10,000 * 2 = 20,001) fails on the 10,000th value
      const members10000 = Array.from({ length: 10_000 }, (_, i) => `"k${i}":0`).join(',');
      const objOver = `{${members10000}}`;
      const objFail = parseBoundedJson(objOver);
      expect(objFail.ok).toBe(false);
      if (!objFail.ok) {
        expect(objFail.diagnostics[0]?.code).toBe('JSON_NODE_LIMIT');
      }
    });
  });

  describe('duplicate keys and prototype safety', () => {
    it('rejects plain duplicate keys with JSON_DUPLICATE_KEY and exact JSON Pointer path', () => {
      const res = parseBoundedJson('{"a": 1, "b": 2, "a": 3}');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe('JSON_DUPLICATE_KEY');
        expect(res.diagnostics[0]?.path).toBe('/a');
      }
    });

    it('rejects escape-decoded duplicate keys (\\u0061 vs a)', () => {
      const res1 = parseBoundedJson('{"\\u0061": 1, "a": 2}');
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.diagnostics[0]?.code).toBe('JSON_DUPLICATE_KEY');
        expect(res1.diagnostics[0]?.path).toBe('/a');
      }

      const res2 = parseBoundedJson('{"a": 1, "\\u0061": 2}');
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.diagnostics[0]?.code).toBe('JSON_DUPLICATE_KEY');
        expect(res2.diagnostics[0]?.path).toBe('/a');
      }

      // Surrogate pair escape vs literal astral character
      const res3 = parseBoundedJson('{"\\uD83D\\uDE80": 1, "🚀": 2}');
      expect(res3.ok).toBe(false);
      if (!res3.ok) {
        expect(res3.diagnostics[0]?.code).toBe('JSON_DUPLICATE_KEY');
      }
    });

    it('rejects duplicate __proto__ keys and handles single __proto__/constructor safely', () => {
      const dupProto = parseBoundedJson('{"__proto__": 1, "__proto__": 2}');
      expect(dupProto.ok).toBe(false);
      if (!dupProto.ok) {
        expect(dupProto.diagnostics[0]?.code).toBe('JSON_DUPLICATE_KEY');
        expect(dupProto.diagnostics[0]?.path).toBe('/__proto__');
      }

      const safeProto = parseBoundedJson(
        '{"__proto__": {"polluted": true}, "constructor": 42, "toString": "ok"}',
      );
      expect(safeProto.ok).toBe(true);
      if (safeProto.ok) {
        const obj = safeProto.value as Record<string, unknown>;
        expect(Object.getPrototypeOf(obj)).toBeNull();
        expect(obj['__proto__']).toEqual({ polluted: true });
        expect(obj['constructor']).toBe(42);
        expect(obj['toString']).toBe('ok');
        expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      }
    });
  });

  describe('strings, control characters, and surrogates', () => {
    it('decodes valid escapes and surrogate pairs accurately', () => {
      const res = parseBoundedJson(
        '"hello\\n\\t\\r\\b\\f\\\\\\/\\"\\u0041\\uD83D\\uDE80"',
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toBe('hello\n\t\r\b\f\\/"A🚀');
      }
    });

    it('rejects unescaped control characters U+0000..U+001F', () => {
      for (const code of [0x00, 0x07, 0x08, 0x09, 0x0a, 0x0d, 0x1f]) {
        const res = parseBoundedJson(`"a${String.fromCharCode(code)}b"`);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0]?.code).toBe('JSON_PARSE_ERROR');
        }
      }
    });

    it('rejects lone high surrogate, lone low surrogate, reversed pair, and double high surrogate', () => {
      const invalidEscapeStrings = [
        '"\\uD800"', // lone high at end
        '"\\uD83Dabc"', // lone high followed by plain text
        '"\\uD800\\n"', // lone high followed by non-\u escape
        '"\\uDC00"', // lone low
        '"\\uDE00abc"', // lone low followed by text
        '"\\uDC00\\uD800"', // reversed pair
        '"\\uD800\\uD801"', // high followed by high
        '"\\uD800\\u0041"', // high followed by BMP escape
      ];

      for (const input of invalidEscapeStrings) {
        const res = parseBoundedJson(input);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0]?.code).toBe('JSON_SURROGATE_INVALID');
        }
      }
    });

    it('rejects raw lone surrogates in JS string input', () => {
      const loneHigh = `"${String.fromCharCode(0xd800)}"`;
      const loneLow = `"${String.fromCharCode(0xdc00)}"`;
      const reversed = `"${String.fromCharCode(0xdc00, 0xd800)}"`;

      for (const input of [loneHigh, loneLow, reversed]) {
        const res = parseBoundedJson(input);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0]?.code).toBe('JSON_SURROGATE_INVALID');
        }
      }
    });

    it('rejects lone surrogates near the 512 KiB boundary as JSON_SURROGATE_INVALID (not JSON_SIZE_LIMIT)', () => {
      // 524,288 code units total: TextEncoder would turn the lone surrogate into 3-byte U+FFFD
      // (yielding 524,290 bytes > 512 KiB) if encoding ran before surrogate validation.
      const asciiNearBoundary = `"${'a'.repeat(MAX_JSON_BYTES - 3)}${String.fromCharCode(0xd800)}"`;
      expect(asciiNearBoundary.length).toBe(MAX_JSON_BYTES);
      expect(encoder.encode(asciiNearBoundary).byteLength).toBeGreaterThan(MAX_JSON_BYTES);
      const resAscii = parseBoundedJson(asciiNearBoundary);
      expect(resAscii.ok).toBe(false);
      if (!resAscii.ok) {
        expect(resAscii.diagnostics[0]?.code).toBe('JSON_SURROGATE_INVALID');
      }

      // Multibyte near 512 KiB boundary: 174,762 * 3 + 2 = 524,288 bytes + lone surrogate
      const multibyteNearBoundary = `"${'あ'.repeat(174_762)}${String.fromCharCode(0xdc00)}"`;
      expect(encoder.encode(multibyteNearBoundary).byteLength).toBeGreaterThan(MAX_JSON_BYTES);
      const resMultibyte = parseBoundedJson(multibyteNearBoundary);
      expect(resMultibyte.ok).toBe(false);
      if (!resMultibyte.ok) {
        expect(resMultibyte.diagnostics[0]?.code).toBe('JSON_SURROGATE_INVALID');
      }
    });

    it('rejects oversized string (> 512 KiB, e.g. 600 KiB) with trailing lone surrogate immediately as JSON_SIZE_LIMIT', () => {
      const oversizedWithTrailingSurrogate = `"${'a'.repeat(600 * 1024)}${String.fromCharCode(0xd800)}"`;
      expect(oversizedWithTrailingSurrogate.length).toBeGreaterThan(MAX_JSON_BYTES);
      const res = parseBoundedJson(oversizedWithTrailingSurrogate);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe('JSON_SIZE_LIMIT');
      }
    });

    it('exposes all required stable validation error codes in VALIDATION_ERROR_CODES', () => {
      const requiredCodes = [
        'JSON_SIZE_LIMIT',
        'JSON_UTF8_INVALID',
        'JSON_BOM_FORBIDDEN',
        'JSON_SURROGATE_INVALID',
        'JSON_DEPTH_LIMIT',
        'JSON_NODE_LIMIT',
        'JSON_DUPLICATE_KEY',
        'JSON_NUMBER_LENGTH_LIMIT',
        'JSON_NUMBER_EXPONENT_LIMIT',
        'JSON_PARSE_ERROR',
        'SCHEMA_INVALID',
        'UNKNOWN_KEY',
        'ID_INVALID',
        'DUPLICATE_ID',
        'REF_NOT_FOUND',
        'REF_KIND_MISMATCH',
        'NAME_INVALID',
        'QUAT_INVALID',
        'NON_FINITE_NUMBER',
        'DIMENSION_RANGE',
        'BATTERY_REQUIRED',
        'BATTERY_LIMIT',
        'COMPUTER_REQUIRED',
        'COMPUTER_LIMIT',
        'MOTOR_UNATTACHED',
        'PART_LIMIT',
        'BODY_LIMIT',
        'COLLIDER_LIMIT',
        'JOINT_LIMIT',
        'ACTUATOR_LIMIT',
        'SENSOR_LIMIT',
        'MASS_LIMIT',
        'MIN_BODY_MASS',
        'MASS_RATIO_LIMIT',
        'COST_LIMIT',
        'POWER_LIMIT',
        'ENVELOPE_LIMIT',
        'DYNAMIC_RADIUS_LIMIT',
        'DISCONNECTED',
        'JOINT_CYCLE',
        'ANCHOR_MISMATCH',
        'SURFACE_GAP',
        'AXIS_MISMATCH',
        'OVERLAP',
        'S1_GEOMETRY_INVALID',
        'S1_SWEEP_OVERLAP',
        'SPRING_UNSTABLE',
        'VM_ERROR',
        'INVALID_DESIGN',
        'NUMERICAL_FAILURE',
        'CATALOG_HASH_MISMATCH',
        'RULESET_UNSUPPORTED',
      ] as const;

      const codeSet = new Set<string>(VALIDATION_ERROR_CODES);
      for (const code of requiredCodes) {
        expect(codeSet.has(code)).toBe(true);
      }
    });
  });

  describe('number tokens, exponents, -0 normalization, and raw preservation', () => {
    it('accepts 64-character number token and rejects 65-character number token', () => {
      const token64 = '0.' + '1'.repeat(62);
      expect(token64.length).toBe(64);
      const okRes = parseBoundedJson(token64);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.ast.kind).toBe('number');
        if (okRes.ast.kind === 'number') {
          expect(okRes.ast.raw).toBe(token64);
        }
      }

      const token65 = '0.' + '1'.repeat(63);
      expect(token65.length).toBe(65);
      const failRes = parseBoundedJson(token65);
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.diagnostics[0]?.code).toBe('JSON_NUMBER_TOKEN_LIMIT');
      }
    });

    it('accepts exponents +/-100 and rejects +/-101', () => {
      for (const okToken of ['1e100', '1e+100', '1e-100', '1E100', '1E-100', '0e100']) {
        const res = parseBoundedJson(okToken);
        expect(res.ok).toBe(true);
        if (res.ok && res.ast.kind === 'number') {
          expect(res.ast.raw).toBe(okToken);
        }
      }

      for (const badToken of ['1e101', '1e+101', '1e-101', '1E101', '1E-101', '0e101', '1e9999']) {
        const res = parseBoundedJson(badToken);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0]?.code).toBe('JSON_NUMBER_TOKEN_LIMIT');
        }
      }
    });

    it('normalizes -0 to +0 while preserving raw decimal token in AST', () => {
      for (const negZeroToken of ['-0', '-0.0', '-0.000', '-0e0', '-0e100', '-0e-100']) {
        const res = parseBoundedJson(negZeroToken);
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(Object.is(res.value, 0)).toBe(true);
          expect(Object.is(res.value, -0)).toBe(false);
          expect(res.ast.kind).toBe('number');
          if (res.ast.kind === 'number') {
            expect(Object.is(res.ast.value, 0)).toBe(true);
            expect(res.ast.raw).toBe(negZeroToken);
          }
        }
      }
    });

    it('preserves exact raw decimal tokens for general numbers', () => {
      const res = parseBoundedJson('{"a": 0.65, "b": 1e-6, "c": -12.3400E+2}');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(getRawNumberAtPointer(res.ast, '/a')).toBe('0.65');
        expect(getRawNumberAtPointer(res.ast, '/b')).toBe('1e-6');
        expect(getRawNumberAtPointer(res.ast, '/c')).toBe('-12.3400E+2');
      }
    });

    it('rejects malformed numbers and non-JSON numeric literals', () => {
      const invalidNumbers = [
        '01',
        '-01',
        '00',
        '+1',
        '.5',
        '1.',
        '1e',
        '1e+',
        '1e-',
        '-',
        'NaN',
        'Infinity',
        '-Infinity',
      ];
      for (const bad of invalidNumbers) {
        const res = parseBoundedJson(bad);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0]?.code).toBe('JSON_PARSE_ERROR');
        }
      }
    });
  });

  describe('RFC 8259 strict syntax checks', () => {
    it('rejects trailing commas, trailing tokens, empty input, comments, and non-RFC whitespace', () => {
      const invalidInputs = [
        '',
        '   \t\r\n  ',
        '[1,]',
        '{"a":1,}',
        'true false',
        '{} []',
        '// comment\n{}',
        '/* comment */ {}',
        "{'a': 1}",
        '{a: 1}',
        '\u00A0{}', // NBSP is not RFC 8259 whitespace
        '"\\a"', // invalid escape
        '"\\u123"', // truncated unicode escape
        '"\\u123G"', // non-hex unicode escape
        'undefined',
      ];

      for (const input of invalidInputs) {
        const res = parseBoundedJson(input);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0]?.code).toBe('JSON_PARSE_ERROR');
        }
      }
    });
  });

  describe('JSON Pointer and AST helpers', () => {
    it('escapes, unescapes, formats, and resolves RFC 6901 JSON Pointers', () => {
      expect(escapeJsonPointerToken('a/b~c')).toBe('a~1b~0c');
      expect(unescapeJsonPointerToken('a~1b~0c')).toBe('a/b~c');
      expect(unescapeJsonPointerToken('bad~2escape')).toBeNull();
      expect(unescapeJsonPointerToken('trailing~')).toBeNull();

      expect(formatJsonPointer([])).toBe('');
      expect(formatJsonPointer(['joints', 0, 'a/b', 'c~d'])).toBe('/joints/0/a~1b/c~0d');
      expect(parseJsonPointer('')).toEqual([]);
      expect(parseJsonPointer('/joints/0/a~1b/c~0d')).toEqual(['joints', '0', 'a/b', 'c~d']);
      expect(parseJsonPointer('missing-slash')).toBeNull();

      const res = parseBoundedJson('{"a/b": [10, {"c~d": 0.25}], "__proto__": 99}');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(resolveAstPointer(res.ast, '')?.kind).toBe('object');
        expect(getRawNumberAtPointer(res.ast, '/a~1b/0')).toBe('10');
        expect(getRawNumberAtPointer(res.ast, '/a~1b/1/c~0d')).toBe('0.25');
        expect(getRawNumberAtPointer(res.ast, '/__proto__')).toBe('99');
        expect(resolveAstPointer(res.ast, '/toString')).toBeUndefined();
        expect(resolveAstPointer(res.ast, '/a~1b/01')).toBeUndefined(); // leading zero index invalid
        expect(resolveAstPointer(res.ast, '/a~1b/99')).toBeUndefined();
      }
    });
  });

  describe('Reference Rover fixture', () => {
    it('parses fixtures/machines/reference-rover.json from Uint8Array and string', () => {
      const fixturePath = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
      const rawBuf = fs.readFileSync(fixturePath);
      const rawBytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
      const rawText = fs.readFileSync(fixturePath, 'utf-8');

      const fromBytes = parseBoundedJson(rawBytes);
      expect(fromBytes.ok).toBe(true);
      if (!fromBytes.ok) {
        return;
      }

      const fromString = parseBoundedJson(rawText);
      expect(fromString.ok).toBe(true);
      if (!fromString.ok) {
        return;
      }

      expect(fromBytes.byteLength).toBe(rawBytes.byteLength);
      expect(fromString.byteLength).toBe(rawBytes.byteLength);
      expect(fromBytes.nodeCount).toBe(fromString.nodeCount);
      expect(fromBytes.maxDepth).toBe(fromString.maxDepth);
      expect(fromBytes.nodeCount).toBeGreaterThan(100);
      expect(fromBytes.nodeCount).toBeLessThanOrEqual(MAX_JSON_NODES);
      expect(fromBytes.maxDepth).toBeLessThanOrEqual(MAX_JSON_DEPTH);

      // Differential check against standard JSON.parse
      const expectedValue: unknown = JSON.parse(rawText);
      expect(fromBytes.value).toEqual(expectedValue);
      expect(fromString.value).toEqual(expectedValue);

      // Verify AST & raw decimal tokens on Reference Rover
      expect(resolveAstPointer(fromBytes.ast, '/name')).toMatchObject({
        kind: 'string',
        value: 'Reference Rover',
      });
      expect(getRawNumberAtPointer(fromBytes.ast, '/parts/0/size/0')).toBe('0.3');
      expect(resolveAstPointer(fromBytes.ast, '/controller/registers')?.kind).toBe('number');
    });
  });

  describe('protocol purity audit', () => {
    it('uses no forbidden globals, node imports, or JSON.parse in bounded-json.ts', () => {
      const srcPath = path.join(REPO_ROOT, 'packages/protocol/src/bounded-json.ts');
      const source = fs.readFileSync(srcPath, 'utf-8');
      const withoutComments = source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/.*$/gm, '$1');

      expect(withoutComments).not.toMatch(/\bJSON\.parse\b/);
      expect(withoutComments).not.toMatch(/\bwindow\b/);
      expect(withoutComments).not.toMatch(/\bdocument\b/);
      expect(withoutComments).not.toMatch(/['"]three['"]/);
      expect(withoutComments).not.toMatch(/['"]node:/);
      expect(withoutComments).not.toMatch(/\bDate\.now\b/);
      expect(withoutComments).not.toMatch(/\bperformance\.now\b/);
      expect(withoutComments).not.toMatch(/\bMath\.random\b/);
    });
  });
});
