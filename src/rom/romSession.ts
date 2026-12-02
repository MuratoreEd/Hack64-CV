// A ROM file opened for viewing: what's in it (levels, names, engine), and
// one area of one level loaded the way the game would load it.
//
// The live viewer learns the engine (Frame's patch), the star names and the
// world scale from RDRAM. For a ROM those pieces are put where the game would
// have them — the code segments at their RAM addresses, the text segment
// unpacked behind a segment table entry — in a stand-in RDRAM image, so the
// same detectors read them unchanged.

import { decompress, isCompressed, normalizeRom, romHeaderName } from "./romImage";
import { listRomLevels, loadRomLevel, segmentBytes, type RomLevel } from "./levelScript";
import { findSpecialPresets, loadAreaTerrain, type AreaTerrain, type SpecialPresetTypes } from "./terrain";
import { detectCollisionScale, type CollisionScale } from "./scale";
import { detectPatchSignatures, type PatchSignatures } from "../collision/patchSignatures";
import { readStarNames, decodeText, type StarNames } from "../objects/starNames";
import { Ram, US_SEGMENT_TABLE } from "../gfx/ram";
import type { ScriptObject } from "../objects/levelScript";

/** Vanilla level number -> course number (gLevelToCourseNumTable) and name.
 * Course 0 = not a course (castle, Bowser fights, ending). */
const LEVELS: Record<number, [number, string]> = {
  4: [5, "Big Boo's Haunt"],
  5: [4, "Cool, Cool Mountain"],
  6: [0, "Castle Inside"],
  7: [6, "Hazy Maze Cave"],
  8: [8, "Shifting Sand Land"],
  9: [1, "Bob-omb Battlefield"],
  10: [10, "Snowman's Land"],
  11: [11, "Wet-Dry World"],
  12: [3, "Jolly Roger Bay"],
  13: [13, "Tiny-Huge Island"],
  14: [14, "Tick Tock Clock"],
  15: [15, "Rainbow Ride"],
  16: [0, "Castle Grounds"],
  17: [16, "Bowser in the Dark World"],
  18: [22, "Vanish Cap under the Moat"],
  19: [17, "Bowser in the Fire Sea"],
  20: [24, "Secret Aquarium"],
  21: [18, "Bowser in the Sky"],
  22: [7, "Lethal Lava Land"],
  23: [9, "Dire, Dire Docks"],
  24: [2, "Whomp's Fortress"],
  25: [0, "Ending"],
  26: [0, "Castle Courtyard"],
  27: [19, "Peach's Secret Slide"],
  28: [20, "Cavern of the Metal Cap"],
  29: [21, "Tower of the Wing Cap"],
  30: [0, "Bowser 1 (fight)"],
  31: [23, "Wing Mario over the Rainbow"],
  33: [0, "Bowser 2 (fight)"],
  34: [0, "Bowser 3 (fight)"],
  36: [12, "Tall, Tall Mountain"],
};

/** The course a level number belongs to (0 = none). */
export const courseOfLevel = (level: number): number => LEVELS[level]?.[0] ?? 0;

/** US: segment 2 (menu text, MIO0) and where the code segments sit. */
const US_SEGMENT2_ROM = 0x108a40;
const US_COURSE_NAME_TABLE = 0x02010f68;
const MAIN_CODE = { rom: 0x1000, ram: 0x246000, size: 0xf4580 };
const ENGINE_CODE = { rom: 0xf5580, ram: 0x378800, size: 0x13490 };
/** Hack tools load their own code from ROM 0x1200000 to RAM 0x80400000. */
const EXT_CODE = { rom: 0x1200000, ram: 0x400000, size: 0x200000 };
/** Where the stand-in RDRAM keeps the unpacked text segment. */
const TEXT_RAM = 0x700000;

export interface RomLevelEntry {
  level: number;
  course: number;
  /** For the picker: the hack's course name when it has one, else the
   * vanilla level's. */
  label: string;
}

export interface RomInfo {
  fileName: string;
  headerName: string;
  rom: Uint8Array;
  levels: RomLevelEntry[];
  scale: CollisionScale;
  signatures: PatchSignatures;
  presets: SpecialPresetTypes | null;
  starNames: StarNames | null;
}

/** Open a ROM file's bytes. Throws with a message for the user when it isn't
 * a ROM this can read. */
export function openRom(bytes: Uint8Array, fileName: string): RomInfo {
  const rom = normalizeRom(bytes);
  if (!rom) throw new Error("not an N64 ROM (unrecognised header)");
  const levelNums = listRomLevels(rom);
  if (levelNums.length === 0) throw new Error("no SM64 level table found (not a US SM64 ROM?)");

  const ram = new Uint8Array(0x800000);
  const copy = (r: { rom: number; ram: number; size: number }): void => {
    if (r.rom >= rom.length) return;
    ram.set(rom.subarray(r.rom, Math.min(rom.length, r.rom + r.size)), r.ram);
  };
  copy(MAIN_CODE);
  copy(ENGINE_CODE);
  copy(EXT_CODE);
  // Text: segment 2, unpacked, behind its segment-table entry.
  const seg2 = findSegment2(rom);
  const packed = rom.subarray(seg2.start, seg2.end);
  const text = isCompressed(packed) ? decompress(packed) : packed.length > 0 ? packed : null;
  const view = new DataView(ram.buffer);
  for (let i = 0; i < 32; i++) view.setUint32((US_SEGMENT_TABLE & 0xffffff) + i * 4, 0);
  if (text && TEXT_RAM + text.length <= ram.length) {
    ram.set(text, TEXT_RAM);
    view.setUint32((US_SEGMENT_TABLE & 0xffffff) + 2 * 4, TEXT_RAM);
  }

  const starNames = text ? readStarNames(ram) : null;
  const courseNames = text ? readCourseNames(ram) : null;
  const levels = levelNums
    .map((level): RomLevelEntry => {
      const [course, vanilla] = LEVELS[level] ?? [0, `Level ${level}`];
      const hack = course >= 1 ? courseNames?.[course - 1] : undefined;
      return { level, course, label: hack ? hack : vanilla };
    })
    .sort((a, b) => (a.course || 99) - (b.course || 99) || a.level - b.level);

  return {
    fileName,
    headerName: romHeaderName(rom),
    rom,
    levels,
    scale: detectCollisionScale(rom),
    signatures: detectPatchSignatures(ram),
    presets: findSpecialPresets(rom),
    starNames,
  };
}

/** Where segment 2 (the text) is in the ROM, from the game's own call
 *     lui a1, hi(start); lui a2, hi(end); addiu a2, lo(end); addiu a1, lo(start)
 *     jal load_segment_decompress; addiu a0, zero, 2
 * in setup_game_memory. ROM Manager hacks move the text (Treasure World,
 * Endless Journey: 0x800000) and leave the vanilla copy behind, so the fixed
 * US address would read the wrong names — or nothing. */
export function findSegment2(rom: Uint8Array): { start: number; end: number } {
  const word = (o: number): number =>
    ((rom[o] << 24) | (rom[o + 1] << 16) | (rom[o + 2] << 8) | rom[o + 3]) >>> 0;
  const end = Math.min(rom.length, MAIN_CODE.rom + MAIN_CODE.size) - 4;
  for (let o = MAIN_CODE.rom + 24; o <= end; o += 4) {
    if (word(o) !== 0x24040002 || word(o - 4) >>> 26 !== 3) continue; // a0 = 2 in a jal's delay slot
    const reg: Record<number, number> = {};
    for (let k = 6; k >= 2; k--) {
      const w = word(o - k * 4);
      const op = w >>> 26;
      const rt = (w >>> 16) & 31;
      const rs = (w >>> 21) & 31;
      if (rt !== 5 && rt !== 6) continue;
      if (op === 0x0f) reg[rt] = (w & 0xffff) << 16;
      else if (op === 0x09 && rs === rt && reg[rt] !== undefined) {
        reg[rt] = (reg[rt] + ((w << 16) >> 16)) >>> 0;
      }
    }
    const start = reg[5];
    const stop = reg[6];
    if (start === undefined || stop === undefined) continue;
    if (start < stop && stop <= rom.length && stop - start <= 0x100000) return { start, end: stop };
  }
  return { start: US_SEGMENT2_ROM, end: US_SEGMENT2_ROM + 0x20000 };
}

/** The course-name table (25 courses + the castle's secret stars), cleaned of
 * the leading course number the game prints in its menus. */
function readCourseNames(rdram: Uint8Array): string[] | null {
  const ram = new Ram(rdram);
  const table = TEXT_RAM + (US_COURSE_NAME_TABLE & 0xffffff);
  const names: string[] = [];
  for (let i = 0; i < 25; i++) {
    const ptr = ram.u32(0x80000000 + table + i * 4);
    if (ptr >>> 24 !== 2) return null;
    const s = decodeText(ram, 0x80000000 + TEXT_RAM + (ptr & 0xffffff));
    if (s === null) return null;
    names.push(s.replace(/^\s*\d+\s*/, "").trim());
  }
  return names;
}

export interface RomAreaLoad {
  level: number;
  area: number;
  /** The level's areas, in script order. */
  areas: number[];
  /** Every placement in the level (all areas and acts). */
  objects: ScriptObject[];
  terrain: AreaTerrain | null;
  marioStart: RomLevel["marioStart"];
  /** Problems worth telling the user about. */
  warnings: string[];
}

/** Load one area of one level. `area` null = the first area the script
 * defines (where Mario starts, when the script says). */
export function loadRomArea(info: RomInfo, level: number, area: number | null): RomAreaLoad | null {
  const L = loadRomLevel(info.rom, level);
  if (!L) return null;
  const areas = L.areas.map((a) => a.index);
  const want = area ?? L.marioStart?.area ?? areas[0];
  const a = L.areas.find((x) => x.index === want) ?? L.areas[0];
  const warnings = [...L.warnings];
  let terrain: AreaTerrain | null = null;
  if (!a) warnings.push("the level defines no areas");
  else if (a.terrain === null) warnings.push(`area ${a.index} has no collision`);
  else {
    const at = segmentBytes(a, a.terrain);
    if (!at) warnings.push(`area ${a.index}'s collision isn't in any loaded segment`);
    else {
      const rooms = a.rooms !== null ? segmentBytes(a, a.rooms) : null;
      terrain = loadAreaTerrain(at.bytes, at.pos, rooms, info.presets, info.scale.shift);
      if (terrain.error) warnings.push(`collision: ${terrain.error}`);
    }
  }
  return {
    level,
    area: a?.index ?? want ?? 1,
    areas,
    objects: L.objects,
    terrain,
    marioStart: L.marioStart,
    warnings,
  };
}
