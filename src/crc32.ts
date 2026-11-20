// Fast, zero-dependency IEEE 802.3 CRC32 implementation using 256-entry lookup table

const CRC_TABLE = new Uint32Array(256);

for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32Update(previousCrc: number, chunk: Uint8Array): number {
  let crc = previousCrc ^ (-1);
  for (let i = 0; i < chunk.length; i++) {
    crc = CRC_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ (-1)) >>> 0;
}

export function crc32(data: Uint8Array): number {
  return crc32Update(0, data);
}

export function formatCrc32Hex(crc: number): string {
  return (crc >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function computePartsCrc32(parts: BlobPart[]): string {
  let c = 0xffffffff;
  for (const part of parts) {
    let u8: Uint8Array;
    if (part instanceof Uint8Array) {
      u8 = part;
    } else if (part instanceof ArrayBuffer) {
      u8 = new Uint8Array(part);
    } else if (ArrayBuffer.isView(part)) {
      u8 = new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
    } else {
      continue;
    }
    for (let i = 0; i < u8.length; i++) {
      c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    }
  }
  const finalCrc = (c ^ (-1)) >>> 0;
  return formatCrc32Hex(finalCrc);
}

