// A cartridge ROM as the game sees it: big-endian bytes, plus the two
// decompressors SM64 data can be packed with.
//
// ROM dumps come in three byte orders, told apart by the first word:
//   .z64  80 37 12 40  big-endian (native)
//   .v64  37 80 40 12  each 16-bit half swapped
//   .n64  40 12 37 80  each 32-bit word reversed (what PJ64 holds in memory)

const Z64 = 0x80371240;
const V64 = 0x37804012;
const N64 = 0x40123780;

/** The ROM in native big-endian order, or null when the bytes aren't an N64
 * ROM in any of the three orders. Never modifies `bytes`. */
export function normalizeRom(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 0x1000) return null;
  const magic = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  if (magic === Z64) return bytes;
  const out = new Uint8Array(bytes.length & ~3);
  if (magic === V64) {
    for (let i = 0; i + 1 < out.length; i += 2) {
      out[i] = bytes[i + 1];
      out[i + 1] = bytes[i];
    }
    return out;
  }
  if (magic === N64) {
    for (let i = 0; i + 3 < out.length; i += 4) {
      out[i] = bytes[i + 3];
      out[i + 1] = bytes[i + 2];
      out[i + 2] = bytes[i + 1];
      out[i + 3] = bytes[i];
    }
    return out;
  }
  return null;
}

/** The internal name in the ROM header (0x20, 20 bytes, space padded). */
export function romHeaderName(rom: Uint8Array): string {
  let s = "";
  for (let i = 0x20; i < 0x34 && i < rom.length; i++) {
    const c = rom[i];
    if (c === 0) break;
    s += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : "?";
  }
  return s.trim();
}

const be32 = (b: Uint8Array, o: number): number =>
  ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const be16 = (b: Uint8Array, o: number): number => (b[o] << 8) | b[o + 1];

/** Largest output a decompressor will produce: a bad header can't make it
 * allocate the moon. Whole SM64 segments are well under this. */
const MAX_DECOMPRESSED = 0x800000;

/** Whether `data` starts with a MIO0 or Yay0 header. */
export function isCompressed(data: Uint8Array): boolean {
  if (data.length < 16) return false;
  const tag = String.fromCharCode(data[0], data[1], data[2], data[3]);
  return tag === "MIO0" || tag === "Yay0";
}

/** Unpack a MIO0 block (what vanilla SM64's LOAD_MIO0 reads) or a Yay0 block
 * (what decomp-built hacks use in its place). Returns null on anything
 * malformed instead of throwing or reading out of bounds. */
export function decompress(data: Uint8Array): Uint8Array | null {
  if (!isCompressed(data)) return null;
  const size = be32(data, 4);
  if (size === 0 || size > MAX_DECOMPRESSED) return null;
  const yay0 = data[0] === 0x59; // 'Y'
  const out = new Uint8Array(size);
  let layout = 16;
  // MIO0: back-references at +8, literal bytes at +12.
  // Yay0: back-references ("link") at +8, literals and long counts ("chunk") at +12.
  let refs = be32(data, 8);
  let lits = be32(data, 12);
  let bits = 0;
  let word = 0;
  let o = 0;
  while (o < size) {
    if (bits === 0) {
      if (layout + 4 > data.length) return null;
      word = be32(data, layout);
      layout += 4;
      bits = 32;
    }
    const literal = (word & 0x80000000) !== 0;
    word = (word << 1) >>> 0;
    bits--;
    if (literal) {
      if (lits >= data.length) return null;
      out[o++] = data[lits++];
      continue;
    }
    if (refs + 2 > data.length) return null;
    const v = be16(data, refs);
    refs += 2;
    const dist = (v & 0xfff) + 1;
    let len: number;
    if (yay0) {
      const n = v >>> 12;
      if (n === 0) {
        if (lits >= data.length) return null;
        len = data[lits++] + 0x12;
      } else len = n + 2;
    } else len = (v >>> 12) + 3;
    if (dist > o) return null;
    for (let i = 0; i < len && o < size; i++, o++) out[o] = out[o - dist];
  }
  return out;
}
