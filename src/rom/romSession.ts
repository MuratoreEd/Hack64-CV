// A ROM file opened for viewing: what's in it (levels, names, engine), and
// one area of one level loaded the way the game would load it.
//
// The live viewer learns the engine (Frame's patch), the star names and the
// world scale from RDRAM. For a ROM those pieces are put where the game would
// have them — the code segments at their RAM addresses, the text segment
// unpacked behind a segment table entry — in a stand-in RDRAM image, so the
// same detectors read them unchanged.

import { decompress, isCompressed, normalizeRom, romHeaderName } from "./romImage";
import {
  listRomLevels,
  loadRomLevel,
  segmentBytes,
  type RomArea,
  type RomLevel,
  type RomWarpNode,
} from "./levelScript";
import { walkGeoLayout } from "./geo";
import { buildModelFrom, type LevelModel } from "../gfx/level";
import { multiply } from "../gfx/frame/matrix";
import { STILL_CAMERA } from "../gfx/frame/frame";
import { OBJECT_SCRATCH, placeObjects, type FloorFinder, type PlacedObject } from "./objectModels";
import {
  findSpecialPresetTable,
  loadAreaTerrain,
  type AreaTerrain,
  type SpecialObject,
  type SpecialPreset,
  type SpecialPresetTypes,
} from "./terrain";
import { detectCollisionScale, type CollisionScale } from "./scale";
import { convertRotation, findMacroPresets, type MacroPreset } from "./macro";
import { readBehaviorCollision, type BehaviorCollision } from "./behavior";
import { detectPatchSignatures, type PatchSignatures } from "../collision/patchSignatures";
import { readStarNames, decodeText, type StarNames } from "../objects/starNames";
import { Ram, US_SEGMENT_TABLE } from "../gfx/ram";
import { actsInclude, type ScriptObject } from "../objects/levelScript";
import type { AreaDisplayList } from "../gfx/graph";
import { computedSineTable, readSineTable, rotateZxyAndTranslate } from "../objects/objectCollision";

/** Vanilla level number -> course number (gLevelToCourseNumTable) and name.
 * Course 0 = not a course (castle, Bowser fights). */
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
  25: [25, "Ending"], // a course to the game, and hacks build levels here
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
  /** The special-object presets in full (model and behaviour too). */
  specialPresets: Map<number, SpecialPreset> | null;
  /** MacroObjectPresets, for the areas' macro object lists. */
  macroPresets: MacroPreset[] | null;
  starNames: StarNames | null;
  /** The stand-in RDRAM: code at its RAM addresses, the text segment. */
  ram: Uint8Array;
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
  for (const load of findFixedDmaLoads(rom)) copy(load);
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
  const specialPresets = findSpecialPresetTable(rom);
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
    presets: specialPresets && new Map([...specialPresets].map(([id, e]) => [id, e.type])),
    specialPresets,
    macroPresets: findMacroPresets(rom),
    starNames,
    ram,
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

/** US dma_read(dest, srcStart, srcEnd). Hacks keep the main code where it is. */
const DMA_READ = 0x80278504;

/**
 * ROM ranges the game's code copies to a fixed RAM address with dma_read
 * and constant arguments:
 *     lui a0, hi(dest); lui a1, hi(start); jal dma_read; lui a2, hi(end)
 * (an addiu may follow each lui). ROM Manager hacks load a block of
 * relocated object collision this way — Peach's Ruby and Treasure World
 * Dream Edition: ROM 0x7D0000-0x800000 to RAM 0x805F0000, which objects then
 * point at with segment-0 addresses. Vanilla has no such call.
 */
export function findFixedDmaLoads(rom: Uint8Array): { rom: number; ram: number; size: number }[] {
  const word = (o: number): number =>
    ((rom[o] << 24) | (rom[o + 1] << 16) | (rom[o + 2] << 8) | rom[o + 3]) >>> 0;
  const jal = (0x03 << 26) | ((DMA_READ & 0x0fffffff) >>> 2);
  const out: { rom: number; ram: number; size: number }[] = [];
  for (const r of [MAIN_CODE, EXT_CODE]) {
    const end = Math.min(rom.length, r.rom + r.size) - 8;
    for (let o = r.rom + 24; o <= end; o += 4) {
      if (word(o) !== jal >>> 0) continue;
      const reg: Record<number, number> = {};
      // The arguments are set in the few instructions before the jal and in
      // its delay slot.
      for (let k = -6; k <= 1; k++) {
        if (k === 0) continue;
        const w = word(o + k * 4);
        const op = w >>> 26;
        const rt = (w >>> 16) & 31;
        const rs = (w >>> 21) & 31;
        if (rt < 4 || rt > 6) continue;
        if (op === 0x0f) reg[rt] = ((w & 0xffff) << 16) >>> 0;
        else if ((op === 0x09 || op === 0x0d) && rs === rt && reg[rt] !== undefined) {
          reg[rt] = op === 0x09 ? (reg[rt] + ((w << 16) >> 16)) >>> 0 : (reg[rt] | (w & 0xffff)) >>> 0;
        } else delete reg[rt];
      }
      const dest = reg[4];
      const start = reg[5];
      const stop = reg[6];
      if (dest === undefined || start === undefined || stop === undefined) continue;
      if (dest >>> 24 !== 0x80 || start >= stop || stop > rom.length || stop - start > 0x200000) continue;
      if ((dest & 0xffffff) + (stop - start) > 0x800000) continue;
      out.push({ rom: start, ram: dest & 0xffffff, size: stop - start });
    }
  }
  return out;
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
  /** The level's warp nodes, all areas. */
  warpNodes: RomWarpNode[];
  /** The area as the script left it (segments, geo layout), for the model. */
  source: RomArea | null;
  /** The level's models, by id (for the static pieces the model draws). */
  models: RomLevel["models"];
  /** Problems worth telling the user about. */
  warnings: string[];
}

/** Load one area of one level. `area` null = the first area the script
 * defines (where Mario starts, when the script says). */
export function loadRomArea(info: RomInfo, level: number, area: number | null): RomAreaLoad | null {
  const L = loadRomLevel(info.rom, level, info.macroPresets);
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
    warpNodes: L.warpNodes,
    source: a ?? null,
    models: L.models,
    warnings,
  };
}

/** The warp node a course is entered through: every painting, pipe and
 * hole into a course lands on node 0x0A, in vanilla and in hacks alike. */
export const ENTRY_WARP_NODE = 0x0a;

/** The game's sWarpBhvSpawnTable (US): the behaviors an object can have and
 * still be a warp node's spawn point (load_obj_warp_nodes links an object to
 * the node its second behavior param names only if its behavior is here). */
const WARP_SPAWN_BEHAVIORS = new Set([
  0x13000afc, // bhvDoorWarp
  0x13003e3c, // bhvStar
  0x13000720, // bhvExitPodiumWarp
  0x13000780, // bhvWarp
  0x130007a0, // bhvWarpPipe
  0x1300075c, // bhvFadingWarp
  0x13002f60, // bhvInstantActiveWarp
  0x13002f64, // bhvAirborneWarp
  0x13002f68, // bhvHardAirKnockBackWarp
  0x13002f6c, // bhvSpinAirborneCircleWarp
  0x13002f70, // bhvDeathWarp
  0x13002f74, // bhvSpinAirborneWarp
  0x13002f78, // bhvFlyingWarp
  0x13002f94, // bhvSwimmingWarp
  0x13002f7c, // bhvPaintingStarCollectWarp
  0x13002f80, // bhvPaintingDeathWarp
  0x13002f88, // bhvAirborneStarCollectWarp
  0x13002f84, // bhvAirborneDeathWarp
  0x13002f8c, // bhvLaunchStarCollectWarp
  0x13002f90, // bhvLaunchDeathWarp
]);

/** Where Mario appears on entering the course into this area and act: the
 * object the game links to the entry warp node (the last one placed wins,
 * as in load_obj_warp_nodes). Null when the area has no such node or object
 * (a hub, say); MARIO_POS is the best guess then. */
export function romEntrySpawn(
  load: RomAreaLoad,
  act: number,
): { pos: { x: number; y: number; z: number }; yaw: number } | null {
  const node = load.warpNodes.find((n) => n.area === load.area && n.id === ENTRY_WARP_NODE);
  if (!node) return null;
  let spawn: ScriptObject | null = null;
  for (const o of load.objects) {
    if (
      o.area === load.area &&
      actsInclude(o.acts, act) &&
      ((o.behParams >>> 16) & 0xff) === node.id &&
      WARP_SPAWN_BEHAVIORS.has(o.behavior)
    ) {
      spawn = o;
    }
  }
  return spawn ? { pos: spawn.pos, yaw: spawn.yaw ?? 0 } : null;
}

/** The area's textured model with its objects: its geo layout walked and its display lists
 * drawn through a stand-in RDRAM holding the area's segments, the way the
 * live view reads them out of the game's. Null when the area draws nothing;
 * a geo layout that can't be followed to its end adds to `warnings`.
 * `findFloor` puts the objects down that drop to the floor. */
export function buildRomAreaModel(
  info: RomInfo,
  load: RomAreaLoad,
  act: number,
  findFloor: FloorFinder | null = null,
): LevelModel | null {
  const area = load.source;
  if (!area) return null;
  // Code and text first, as openRom placed them, then each segment.
  let size = info.ram.length;
  const placed: [number, Uint8Array][] = [];
  for (const [seg, bytes] of area.segments) {
    placed.push([seg, bytes]);
    size += (bytes.length + 15) & ~15;
  }
  const scratch = (size + 15) & ~15;
  const bytes = new Uint8Array(scratch + OBJECT_SCRATCH);
  bytes.set(info.ram);
  // A segment the area doesn't load points past the end: reads from it fail
  // instead of landing in the code.
  const segs = new Array<number>(32).fill(bytes.length);
  segs[2] = TEXT_RAM;
  let at = info.ram.length;
  for (const [seg, data] of placed) {
    bytes.set(data, at);
    segs[seg] = at;
    at += (data.length + 15) & ~15;
  }
  const ram = new Ram(bytes);
  const graph = walkGeoLayout(ram, segs, area.geo);
  const problem = graph.error && `geo layout: ${graph.error}`;
  if (problem && !load.warnings.includes(problem)) load.warnings.push(problem);
  graph.displayLists.push(...staticPieces(info, load, act, ram, segs));
  const model = buildModelFrom(ram, segs, graph);
  if (model) {
    model.source.objects = placeObjects(
      placedObjects(info, load, act),
      {
        ram, segs, models: load.models, findFloor,
        scratch: 0x80000000 + scratch,
        segment: segmentLookup(info, area),
      },
      STILL_CAMERA,
    );
  }
  return model;
}

/** Bytes by segment, as the area's objects see them. Segment 0 (and KSEG0
 * addresses) is RAM itself: the stand-in RDRAM, which holds the hack's own
 * code region and the blocks its code loads there. */
const segmentLookup = (info: RomInfo, area: RomArea) => (seg: number): Uint8Array | undefined =>
  seg === 0 || seg === 0x80 ? info.ram : area.segments.get(seg);

/** What the area places in act `act`, except its static scenery (which is
 * part of the level: staticPieces). */
function placedObjects(info: RomInfo, load: RomAreaLoad, act: number): PlacedObject[] {
  const out: PlacedObject[] = [];
  for (const o of load.objects) {
    if (o.area !== load.area || o.behavior === BHV_STATIC_OBJECT || !actsInclude(o.acts, act)) continue;
    out.push({ ...o, angle: o.angle ?? [0, 0, 0] });
  }
  for (const sp of load.terrain?.specials ?? []) {
    const preset = info.specialPresets?.get(sp.preset);
    if (!preset || preset.behavior === BHV_STATIC_OBJECT) continue;
    const param = preset.type === 2 ? sp.extra[1] ?? 0 : preset.type === 4 ? preset.defParam : 0;
    out.push({
      model: preset.model,
      behavior: preset.behavior,
      behParams: ((param & 0xff) << 16) >>> 0,
      pos: sp.pos,
      angle: [0, specialYaw(preset, sp), 0],
    });
  }
  return out;
}

/** Stand-in owner ids for a ROM's placements (struct Surface.object of their
 * collision): this base + the placement's index in RomObjectCollision. */
export const ROM_OBJECT_OWNER_BASE = 0xd0000000;

/** One solid object placed in the loaded area, as it spawns. */
export interface RomSolidObject {
  owner: number;
  behavior: number;
  model: number;
  /** World units, as placed (before any DROP_TO_FLOOR). */
  pos: { x: number; y: number; z: number };
  angle: [number, number, number];
  scale: number;
  /** The behaviour drops it to the floor below before it runs. */
  dropToFloor: boolean;
  /** Where its collision data is. */
  bytes: Uint8Array;
  at: number;
}

export interface RomObjectCollision {
  objects: RomSolidObject[];
  /** Solid placements whose collision model couldn't be found. */
  unreadable: number;
}

/**
 * The area's solid objects in act `act`: every placement whose behaviour
 * script loads a collision model (LOAD_COLLISION_DATA), with the pose it
 * spawns in. What the objects' C code does after spawning (moving, picking
 * another model) isn't seen from a ROM.
 */
export function romObjectCollision(info: RomInfo, load: RomAreaLoad, act: number): RomObjectCollision {
  const area = load.source;
  const objects: RomSolidObject[] = [];
  let unreadable = 0;
  if (!area) return { objects, unreadable };
  const segment = segmentLookup(info, area);
  const cache = new Map<number, BehaviorCollision | null>();
  const place = (
    behavior: number,
    model: number,
    pos: RomSolidObject["pos"],
    angle: [number, number, number],
  ): void => {
    if (!behavior) return;
    let b = cache.get(behavior);
    if (b === undefined) {
      b = readBehaviorCollision(behavior, segment);
      cache.set(behavior, b);
    }
    if (!b || b.collision === null) return;
    const bytes = segment(b.collision >>> 24);
    const at = b.collision & (b.collision >>> 24 === 0x80 ? 0x1fffffff : 0xffffff);
    if (!bytes || at + 4 > bytes.length || bytes[at] !== 0 || bytes[at + 1] !== 0x40) {
      unreadable++;
      return;
    }
    objects.push({
      owner: (ROM_OBJECT_OWNER_BASE + objects.length) >>> 0,
      behavior,
      model,
      pos,
      angle,
      scale: b.scale,
      dropToFloor: b.dropToFloor,
      bytes,
      at,
    });
  };
  for (const o of load.objects) {
    if (o.area !== load.area || !actsInclude(o.acts, act)) continue;
    place(o.behavior, o.model, o.pos, o.angle ?? [0, 0, 0]);
  }
  for (const sp of load.terrain?.specials ?? []) {
    const preset = info.specialPresets?.get(sp.preset);
    if (!preset) continue;
    place(preset.behavior, preset.model, sp.pos, [0, specialYaw(preset, sp), 0]);
  }
  return { objects, unreadable };
}

/** The yaw a special object spawns with, engine units: SPTYPE 1, 2 and 4 read
 * a byte angle first; 0 and 3 spawn unrotated. */
function specialYaw(preset: SpecialPreset, sp: SpecialObject): number {
  return preset.type === 1 || preset.type === 2 || preset.type === 4
    ? convertRotation(sp.extra[0] ?? 0)
    : 0;
}

/** bhvStaticObject: scenery with nothing to do. Levels built like the
 * original game draw much of their stage this way (Bowser in the Dark World,
 * Rainbow Ride: nearly all of it), placed as special objects in the
 * collision data or as OBJECTs. The live view leaves objects out because
 * the game draws them itself; from a ROM, without these, those stages are
 * mostly missing. */
const BHV_STATIC_OBJECT = 0x13002a48;

/** The display lists of the area's static scenery, each placed where its
 * object stands, by the same matrix its collision is placed by. */
export function staticPieces(
  info: RomInfo,
  load: RomAreaLoad,
  act: number,
  ram: Ram,
  segs: number[],
): AreaDisplayList[] {
  const placed: { model: number; pos: { x: number; y: number; z: number }; angle: readonly number[] }[] = [];
  for (const o of load.objects) {
    if (o.area !== load.area || o.behavior !== BHV_STATIC_OBJECT || !actsInclude(o.acts, act)) continue;
    placed.push({ model: o.model, pos: o.pos, angle: o.angle ?? [0, 0, 0] });
  }
  for (const sp of load.terrain?.specials ?? []) {
    const preset = info.specialPresets?.get(sp.preset);
    if (!preset || preset.behavior !== BHV_STATIC_OBJECT) continue;
    placed.push({ model: preset.model, pos: sp.pos, angle: [0, specialYaw(preset, sp), 0] });
  }
  const out: AreaDisplayList[] = [];
  const sine = readSineTable(info.ram) ?? computedSineTable();
  for (const p of placed) {
    const m = load.models.get(p.model);
    if (!m) continue;
    const place = Float64Array.from(
      rotateZxyAndTranslate([p.pos.x, p.pos.y, p.pos.z], p.angle, sine),
    );
    if (m.dl !== undefined) out.push({ addr: m.dl, layer: m.layer ?? 1, place });
    else if (m.geo !== undefined) {
      for (const dl of walkGeoLayout(ram, segs, m.geo).displayLists) {
        out.push({ ...dl, place: dl.place ? multiply(dl.place, place) : place });
      }
    }
  }
  return out;
}
