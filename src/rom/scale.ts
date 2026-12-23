// A ROM's collision scale, read from its code.
//
// "Extended boundaries" hacks store collision at world size in the ROM and
// shrink it as it loads, so it fits the engine's ±8192 partition: their
// read_surface_data (surface_load.c) loads each vertex coordinate as an s16
// and shifts it right before using it —
//     lh  s0, 0(t)      ...nine loads...
//     sra s0, s0, 2     ...nine shifts, back to back...
// — then the queries undo it (find_floor returns height × 4, positions are
// shifted down before every lookup). Seen in Treasure World Dream Edition
// (2026-12-02: nine `sra …, 2` at RAM 0x80382CA8; a vanilla build has
// none there, and the live game measured 4× on that ROM).
//
// Object placements can't tell the scale: they are in world units, like the
// collision as stored in the ROM. The code is the only witness.

/** Where the engine segment is in a US ROM and in RAM. Hacks keep it. */
const ENGINE_ROM = 0x0f5580;
const ENGINE_RAM = 0x80378800;
const ENGINE_SIZE = 0x13490;

export interface CollisionScale {
  /** Right shift applied to every loaded vertex coordinate (0 = none). */
  shift: number;
  /** World units per collision unit: 1 << shift. */
  scale: number;
  /** RAM address of the shifts, when found (for the record). */
  at: number | null;
}

/** Where the engine segment sits in an RDRAM image. */
export const ENGINE_IN_RDRAM = ENGINE_RAM & 0x1fffffff;

/** The shift read_surface_data applies to vertex coordinates, found as a run
 * of nine back-to-back `sra rX, rX, k` (same register in and out, same k).
 * `engineAt` = where the engine segment is in `rom`: by default a ROM's
 * place for it; ENGINE_IN_RDRAM for an RDRAM image. */
export function detectCollisionScale(rom: Uint8Array, engineAt = ENGINE_ROM): CollisionScale {
  const end = Math.min(rom.length, engineAt + ENGINE_SIZE) - 4;
  const sraK = (o: number): number => {
    const w = ((rom[o] << 24) | (rom[o + 1] << 16) | (rom[o + 2] << 8) | rom[o + 3]) >>> 0;
    // SPECIAL (op 0), funct SRA (3), rs 0, rd == rt.
    if (w >>> 26 !== 0 || (w & 63) !== 3 || ((w >>> 21) & 31) !== 0) return -1;
    if (((w >>> 11) & 31) !== ((w >>> 16) & 31)) return -1;
    return (w >>> 6) & 31;
  };
  for (let o = engineAt; o + 9 * 4 <= end; o += 4) {
    const k = sraK(o);
    if (k < 1 || k > 4) continue;
    let n = 1;
    while (n < 9 && sraK(o + n * 4) === k) n++;
    if (n === 9) return { shift: k, scale: 1 << k, at: ENGINE_RAM + (o - engineAt) };
  }
  return { shift: 0, scale: 1, at: null };
}
