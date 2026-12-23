// A minimal ZIP writer: stored entries (no compression, which PNGs wouldn't
// gain from anyway), enough to hand a level's textures over as one download.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** The bytes of a ZIP archive holding `entries`, uncompressed. */
export function buildZip(entries: ZipEntry[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const files = entries.map((e) => ({ ...e, nameBytes: enc.encode(e.name), crc: crc32(e.data) }));
  let localSize = 0;
  let centralSize = 0;
  for (const f of files) {
    localSize += 30 + f.nameBytes.length + f.data.length;
    centralSize += 46 + f.nameBytes.length;
  }
  const out = new Uint8Array(localSize + centralSize + 22);
  const v = new DataView(out.buffer);
  // 1980-01-01 00:00 in DOS format: the earliest a ZIP can say.
  const DOS_DATE = (0 << 9) | (1 << 5) | 1;
  let at = 0;
  const offsets: number[] = [];
  for (const f of files) {
    offsets.push(at);
    v.setUint32(at, 0x04034b50, true);
    v.setUint16(at + 4, 20, true); // version needed
    v.setUint16(at + 6, 0x0800, true); // UTF-8 names
    v.setUint16(at + 8, 0, true); // stored
    v.setUint16(at + 10, 0, true);
    v.setUint16(at + 12, DOS_DATE, true);
    v.setUint32(at + 14, f.crc, true);
    v.setUint32(at + 18, f.data.length, true);
    v.setUint32(at + 22, f.data.length, true);
    v.setUint16(at + 26, f.nameBytes.length, true);
    v.setUint16(at + 28, 0, true);
    out.set(f.nameBytes, at + 30);
    out.set(f.data, at + 30 + f.nameBytes.length);
    at += 30 + f.nameBytes.length + f.data.length;
  }
  const centralAt = at;
  files.forEach((f, i) => {
    v.setUint32(at, 0x02014b50, true);
    v.setUint16(at + 4, 20, true); // version made by
    v.setUint16(at + 6, 20, true);
    v.setUint16(at + 8, 0x0800, true);
    v.setUint16(at + 10, 0, true);
    v.setUint16(at + 12, 0, true);
    v.setUint16(at + 14, DOS_DATE, true);
    v.setUint32(at + 16, f.crc, true);
    v.setUint32(at + 20, f.data.length, true);
    v.setUint32(at + 24, f.data.length, true);
    v.setUint16(at + 28, f.nameBytes.length, true);
    // extra, comment, disk, internal attrs, external attrs: all zero
    v.setUint32(at + 42, offsets[i], true);
    out.set(f.nameBytes, at + 46);
    at += 46 + f.nameBytes.length;
  });
  v.setUint32(at, 0x06054b50, true);
  v.setUint16(at + 8, files.length, true);
  v.setUint16(at + 10, files.length, true);
  v.setUint32(at + 12, at - centralAt, true);
  v.setUint32(at + 16, centralAt, true);
  return out;
}
