// Macro objects: the second way a level places objects, beside OBJECT
// commands. An area's MACRO_OBJECTS list is a run of 10-byte entries
//     u16 (yaw / 2.8125° << 9) | (preset + 31), s16 x, y, z, u16 params
// ended by a value under 31 (MACRO_OBJECT_END is 0x001E) or 0xFFFF. The preset
// indexes the game's MacroObjectPresets table — { behaviour, s16 model,
// s16 param } — so the entry itself never names a behaviour. Vanilla levels
// and levels built like them place most of their coins, ! boxes and many
// enemies this way. Macro objects exist in every act (spawn_macro_objects
// has no act test).

import type { ScriptObject } from "../objects/levelScript";

export interface MacroPreset {
  /** Segmented behaviour address (0x13xxxxxx). */
  behavior: number;
  model: number;
  param: number;
}

const u32 = (b: Uint8Array, o: number): number =>
  ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u16 = (b: Uint8Array, o: number): number => (b[o] << 8) | b[o + 1];
const s16 = (b: Uint8Array, o: number): number => (u16(b, o) << 16) >> 16;

/** The vanilla table's size: hacks seen so far all keep it (US ROM 0xEC7E0). */
const VANILLA_PRESETS = 366;
/** Fewer consecutive entries than this is some other table. */
const MIN_PRESETS = 300;
const YELLOW_COIN_MODEL = 0x74;
/** A list longer than this is a misread. */
const MAX_ENTRIES = 0x1000;

/** Find MacroObjectPresets in the ROM's code: a run of 8-byte entries, each a
 * bank-0x13 behaviour with a byte-sized model and param, starting with the
 * yellow coin. Null when the ROM has none (a decomp build, say). */
export function findMacroPresets(rom: Uint8Array): MacroPreset[] | null {
  const entryOk = (o: number): boolean =>
    o + 8 <= rom.length && rom[o] === 0x13 && u16(rom, o + 4) < 0x100 && u16(rom, o + 6) < 0x100;
  const limit = Math.min(rom.length, 0x400000) - 8;
  for (let o = 0x1000; o <= limit; o += 4) {
    if (!entryOk(o) || u16(rom, o + 4) !== YELLOW_COIN_MODEL) continue;
    let n = 0;
    while (n < 0x200 && entryOk(o + n * 8)) n++;
    if (n < MIN_PRESETS) continue;
    const presets: MacroPreset[] = [];
    for (let i = 0; i < Math.max(n, VANILLA_PRESETS) && entryOk(o + i * 8); i++) {
      const e = o + i * 8;
      presets.push({ behavior: u32(rom, e), model: u16(rom, e + 4), param: u16(rom, e + 6) });
    }
    return presets;
  }
  return null;
}

/** convert_rotation (macro_special_objects.c): a byte angle in the engine's
 * units, its quarter turns rounded to exact. */
export function convertRotation(byteAngle: number): number {
  let r = (byteAngle & 0xff) << 8;
  if (r === 0x3f00) r = 0x4000;
  if (r === 0x7f00) r = 0x8000;
  if (r === 0xbf00) r = 0xc000;
  if (r === 0xff00) r = 0;
  return (r << 16) >> 16;
}

/** Read a macro object list as the objects it spawns. Null when the bytes
 * there aren't a macro list (an unknown preset, or no end in sight). */
export function readMacroObjects(
  bytes: Uint8Array,
  pos: number,
  presets: MacroPreset[],
  area: number,
): ScriptObject[] | null {
  const out: ScriptObject[] = [];
  for (let i = 0; i < MAX_ENTRIES; i++) {
    const o = pos + i * 10;
    if (o + 2 > bytes.length) return null;
    const head = u16(bytes, o);
    if (head === 0xffff) return out;
    const preset = (head & 0x1ff) - 31;
    if (preset < 0) return out;
    if (o + 10 > bytes.length || preset >= presets.length) return null;
    const p = presets[preset];
    let params = u16(bytes, o + 8);
    // spawn_macro_objects: a preset param replaces the entry's low byte.
    if (p.param !== 0) params = (params & 0xff00) | (p.param & 0xff);
    // A respawn byte of 0xFF marks an object already collected for good.
    if (params >>> 8 === 0xff) continue;
    out.push({
      area,
      acts: 0x1f,
      model: p.model,
      pos: { x: s16(bytes, o + 2), y: s16(bytes, o + 4), z: s16(bytes, o + 6) },
      behParams: (((params & 0xff) << 16) | (params & 0xff00)) >>> 0,
      behavior: p.behavior,
      // A byte angle (convert_rotation), stored halved.
      yaw: (((head >> 9) & 0x7f) << 1) * (360 / 256),
      angle: [0, convertRotation(((head >> 9) & 0x7f) << 1), 0],
    });
  }
  return null;
}
