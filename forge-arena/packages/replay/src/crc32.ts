/**
 * Standard IEEE 802.3 CRC-32 (reflected polynomial 0xEDB88320).
 * Pure TypeScript, table-driven, unsigned 32-bit output, zero external dependencies.
 */

const CRC32_POLYNOMIAL = 0xedb88320;

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? CRC32_POLYNOMIAL ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Update a running CRC-32 accumulator (pass `0xffffffff` initially, then XOR with `0xffffffff` when done).
 */
export function crc32Update(
  runningCrc: number,
  data: Uint8Array,
  offset = 0,
  length = data.length - offset,
): number {
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > data.length
  ) {
    throw new RangeError(
      `Invalid CRC32 slice: offset=${offset}, length=${length}, bufferLength=${data.length}`,
    );
  }
  let crc = runningCrc >>> 0;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return crc;
}

/**
 * Compute standard IEEE 802.3 CRC-32 over `data[offset .. offset + length)`.
 * Returns an unsigned 32-bit integer (`>>> 0`).
 */
export function crc32(
  data: Uint8Array,
  offset = 0,
  length = data.length - offset,
): number {
  return (crc32Update(0xffffffff, data, offset, length) ^ 0xffffffff) >>> 0;
}
