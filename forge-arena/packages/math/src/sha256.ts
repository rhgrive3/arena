/**
 * Pure TypeScript FIPS 180-4 SHA-256 implementation.
 *
 * Works identically across Browser main thread, Web Workers, and Node.js
 * with zero dependency on Node-only `crypto`.
 * Provides both synchronous (pure TS) and asynchronous (Web Crypto when
 * available, pure TS fallback) APIs, plus built-in FIPS 180-4 self-test
 * vectors and Web Crypto parity verification.
 */

// First 32 bits of the fractional parts of the cube roots of the first 64 primes
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// Initial hash values H(0): first 32 bits of the fractional parts of the square roots of the first 8 primes
const H_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const HEX_CHARS = '0123456789abcdef';
const STRICT_HEX_RE = /^[0-9a-fA-F]*$/;
const UTF8_ENCODER = new TextEncoder();

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS[(b >>> 4) & 0x0f]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error(`Invalid hex string length: ${hex.length}`);
  }
  if (!STRICT_HEX_RE.test(hex)) {
    throw new Error('Invalid hex string: contains non-hexadecimal characters');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === 'string' ? UTF8_ENCODER.encode(input) : input;
}

/**
 * Streaming FIPS 180-4 SHA-256 hasher (synchronous, pure TypeScript).
 */
export class Sha256Hasher {
  private readonly h = new Uint32Array(H_INIT);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockOffset = 0;
  private totalBytes = 0;
  private finalized = false;

  update(input: Uint8Array | string): this {
    if (this.finalized) {
      throw new Error('Sha256Hasher already finalized');
    }
    const data = toBytes(input);
    let offset = 0;
    this.totalBytes += data.length;

    if (this.blockOffset > 0) {
      const needed = 64 - this.blockOffset;
      if (data.length < needed) {
        this.block.set(data, this.blockOffset);
        this.blockOffset += data.length;
        return this;
      }
      this.block.set(data.subarray(0, needed), this.blockOffset);
      this.compress(this.block, 0);
      this.blockOffset = 0;
      offset = needed;
    }

    while (offset + 64 <= data.length) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < data.length) {
      const remaining = data.length - offset;
      this.block.set(data.subarray(offset), 0);
      this.blockOffset = remaining;
    }

    return this;
  }

  digest(): Uint8Array {
    if (this.finalized) {
      throw new Error('Sha256Hasher already finalized');
    }
    this.finalized = true;

    // Pad with 0x80
    this.block[this.blockOffset++] = 0x80;

    // If not enough room for 8-byte length, zero-fill and compress
    if (this.blockOffset > 56) {
      this.block.fill(0, this.blockOffset, 64);
      this.compress(this.block, 0);
      this.blockOffset = 0;
    }

    // Zero-fill up to byte 56
    this.block.fill(0, this.blockOffset, 56);

    // 64-bit big-endian bit length (totalBytes * 8)
    const highBits = Math.floor(this.totalBytes / 0x20000000) >>> 0;
    const lowBits = (this.totalBytes << 3) >>> 0;

    this.block[56] = (highBits >>> 24) & 0xff;
    this.block[57] = (highBits >>> 16) & 0xff;
    this.block[58] = (highBits >>> 8) & 0xff;
    this.block[59] = highBits & 0xff;
    this.block[60] = (lowBits >>> 24) & 0xff;
    this.block[61] = (lowBits >>> 16) & 0xff;
    this.block[62] = (lowBits >>> 8) & 0xff;
    this.block[63] = lowBits & 0xff;

    this.compress(this.block, 0);

    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      const word = this.h[i]!;
      out[i * 4] = (word >>> 24) & 0xff;
      out[i * 4 + 1] = (word >>> 16) & 0xff;
      out[i * 4 + 2] = (word >>> 8) & 0xff;
      out[i * 4 + 3] = word & 0xff;
    }
    return out;
  }

  digestHex(): string {
    return bytesToHex(this.digest());
  }

  private compress(buf: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        ((buf[j]! << 24) |
          (buf[j + 1]! << 16) |
          (buf[j + 2]! << 8) |
          buf[j + 3]!) >>>
        0;
    }

    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = this.h[0]!;
    let b = this.h[1]!;
    let c = this.h[2]!;
    let d = this.h[3]!;
    let e = this.h[4]!;
    let f = this.h[5]!;
    let g = this.h[6]!;
    let h = this.h[7]!;

    for (let i = 0; i < 64; i++) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + K[i]! + w[i]!) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0]! + a) >>> 0;
    this.h[1] = (this.h[1]! + b) >>> 0;
    this.h[2] = (this.h[2]! + c) >>> 0;
    this.h[3] = (this.h[3]! + d) >>> 0;
    this.h[4] = (this.h[4]! + e) >>> 0;
    this.h[5] = (this.h[5]! + f) >>> 0;
    this.h[6] = (this.h[6]! + g) >>> 0;
    this.h[7] = (this.h[7]! + h) >>> 0;
  }
}

/**
 * Synchronous pure-TS SHA-256 returning 32 raw bytes.
 */
export function sha256Bytes(input: Uint8Array | string): Uint8Array {
  return new Sha256Hasher().update(input).digest();
}

/**
 * Synchronous pure-TS SHA-256 returning 64 lowercase hex characters.
 */
export function sha256Hex(input: Uint8Array | string): string {
  return bytesToHex(sha256Bytes(input));
}

/**
 * Asynchronous SHA-256 using Web Crypto (`globalThis.crypto.subtle`) when
 * available, falling back to pure TypeScript FIPS 180-4.
 * Bit-identical across Browser, Web Worker, and Node.js.
 */
export async function sha256BytesAsync(input: Uint8Array | string): Promise<Uint8Array> {
  const data = toBytes(input);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    // Copy into an ArrayBuffer-backed view so SharedArrayBuffer / subarrays never fail subtle.digest
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const digestBuf = await subtle.digest('SHA-256', copy.buffer);
    return new Uint8Array(digestBuf);
  }
  return sha256Bytes(data);
}

/**
 * Asynchronous SHA-256 returning 64 lowercase hex characters.
 */
export async function sha256HexAsync(input: Uint8Array | string): Promise<string> {
  return bytesToHex(await sha256BytesAsync(input));
}

export interface Sha256TestVector {
  readonly name: string;
  readonly input: string;
  readonly expectedHex: string;
}

/**
 * Standard NIST FIPS 180-4 / RFC 6234 SHA-256 test vectors.
 */
export const SHA256_TEST_VECTORS: readonly Sha256TestVector[] = [
  {
    name: 'empty',
    input: '',
    expectedHex: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  {
    name: 'abc (NIST B.1)',
    input: 'abc',
    expectedHex: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  },
  {
    name: '448-bit (NIST B.2)',
    input: 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    expectedHex: '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  },
  {
    name: '896-bit (NIST B.3)',
    input:
      'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
    expectedHex: 'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1',
  },
  {
    name: '64-byte exact block boundary',
    input: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    expectedHex: 'a8ae6e6ee929abea3afcfc5258c8ccd6f85273e0d4626d26c7279f3250f77c8e',
  },
];

// Expected SHA-256 for 1,000,000 repetitions of 'a' (NIST B.4)
export const SHA256_ONE_MILLION_A_HEX =
  'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0';

/**
 * Runs all standard FIPS 180-4 test vectors (including 1,000,000 x 'a' chunked streaming).
 */
export function verifySha256SelfTest(includeOneMillionA = true): {
  ok: boolean;
  checked: number;
  failures: string[];
} {
  const failures: string[] = [];
  let checked = 0;

  for (const vec of SHA256_TEST_VECTORS) {
    checked++;
    const actual = sha256Hex(vec.input);
    if (actual !== vec.expectedHex) {
      failures.push(`${vec.name}: expected ${vec.expectedHex}, got ${actual}`);
    }
  }

  if (includeOneMillionA) {
    checked++;
    const hasher = new Sha256Hasher();
    const chunk = new Uint8Array(1000).fill(0x61); // 'a'
    for (let i = 0; i < 1000; i++) {
      hasher.update(chunk);
    }
    const actual = hasher.digestHex();
    if (actual !== SHA256_ONE_MILLION_A_HEX) {
      failures.push(`1M x 'a': expected ${SHA256_ONE_MILLION_A_HEX}, got ${actual}`);
    }
  }

  return { ok: failures.length === 0, checked, failures };
}

/**
 * Verifies pure-TS SHA-256 matches `globalThis.crypto.subtle` bit-for-bit.
 * When Web Crypto is unavailable, returns `{ available: false, matches: false, ... }`.
 */
export async function verifySha256WebCryptoParity(
  sample: Uint8Array = UTF8_ENCODER.encode('FORGE-ARENA-P0-DETERMINISM-CHECK'),
): Promise<{
  available: boolean;
  matches: boolean;
  pureTsHex: string;
  webCryptoHex: string | null;
}> {
  const pureTsHex = sha256Hex(sample);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return { available: false, matches: false, pureTsHex, webCryptoHex: null };
  }
  const webCryptoHex = await sha256HexAsync(sample);
  return {
    available: true,
    matches: pureTsHex === webCryptoHex,
    pureTsHex,
    webCryptoHex,
  };
}
