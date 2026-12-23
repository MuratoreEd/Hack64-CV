// Run a level's script straight from a ROM file, the way the game does when
// it enters the level, and keep what the viewer needs: each area's collision
// data, geo layout and object placements, plus the segments they live in.
//
// How a level is reached (US layout, kept by every hack tool seen so far):
//   - the main-scripts segment 0x15 is loaded by an EXECUTE /
//     EXIT_AND_EXECUTE somewhere in the intro / menu scripts. Its entry loads
//     the segments every level shares (Mario, behaviours, common models), then
//     JUMP_LINKs to the level table: GET(level) followed by one
//     JUMP_IF(level == N, target) per level, each target an EXECUTE of that
//     level's own script.
//   - the level's script loads its segments (LOAD_RAW, or LOAD_MIO0 /
//     LOAD_MIO0_TEXTURE, compressed), registers models, then declares each
//     AREA with its TERRAIN (collision), MACRO_OBJECTS and OBJECTs, and ends in
//     the CALL_LOOP that runs the level.
//
// Only what a level script does to memory is modelled: segments, the
// control flow between script commands, and the register JUMP_IF / SKIP_IF
// test. Commands that act on the running game (sleep, music, transitions,
// CALL) are stepped over.

import { decompress, isCompressed } from "./romImage";
import type { ScriptObject } from "../objects/levelScript";
import { readMacroObjects, type MacroPreset } from "./macro";

/** A command at a resolved place: the bytes it's in and where. */
interface Code {
  bytes: Uint8Array;
  pos: number;
}

export interface RomArea {
  index: number;
  /** Segmented address of the area's geo layout. */
  geo: number;
  /** Segmented address of the area's collision data, null when it has none. */
  terrain: number | null;
  /** Segmented address of the area's per-surface room bytes (ROOMS). */
  rooms: number | null;
  /** Segmented address of the area's macro object list. */
  macroObjects: number | null;
  /** The segment table as it stands while this area is loaded: the level's
   * segments, plus whatever the area brings itself (see areaBank). */
  segments: Map<number, Uint8Array>;
}

export interface RomLevel {
  level: number;
  areas: RomArea[];
  /** Every placement in the level, all areas, all acts: OBJECT commands,
   * then each area's macro objects (when the presets are known). */
  objects: ScriptObject[];
  /** Segment number -> its bytes, as the level left them. */
  segments: Map<number, Uint8Array>;
  /** Model id -> segmented geo layout (LOAD_MODEL_FROM_GEO) or display list
   * (LOAD_MODEL_FROM_DL), shared models included. */
  models: Map<number, { geo?: number; dl?: number; layer?: number }>;
  /** The script's MARIO_POS, if it has one. Not where Mario appears when
   * he enters the course (that's the entry warp's object, see
   * romSession.romEntrySpawn): hack tools leave it at Bob-omb Battlefield's
   * in every level. */
  marioStart: { area: number; yaw: number; pos: { x: number; y: number; z: number } } | null;
  /** Every WARP_NODE / PAINTING_WARP_NODE, all areas. */
  warpNodes: RomWarpNode[];
  /** Things that didn't go to plan, for the user and for debugging. */
  warnings: string[];
}

export interface RomWarpNode {
  area: number;
  id: number;
  destLevel: number;
  destArea: number;
  destNode: number;
}

const CMD = {
  EXECUTE: 0x00,
  EXIT_AND_EXECUTE: 0x01,
  EXIT: 0x02,
  JUMP: 0x05,
  JUMP_LINK: 0x06,
  RETURN: 0x07,
  JUMP_LINK_PUSH_ARG: 0x08,
  JUMP_N_TIMES: 0x09,
  LOOP_BEGIN: 0x0a,
  LOOP_UNTIL: 0x0b,
  JUMP_IF: 0x0c,
  JUMP_LINK_IF: 0x0d,
  SKIP_IF: 0x0e,
  SKIP: 0x0f,
  SKIP_NOP: 0x10,
  CALL_LOOP: 0x12,
  SET_REG: 0x13,
  LOAD_RAW: 0x17,
  LOAD_MIO0: 0x18,
  LOAD_MIO0_TEXTURE: 0x1a,
  AREA: 0x1f,
  END_AREA: 0x20,
  LOAD_MODEL_FROM_DL: 0x21,
  LOAD_MODEL_FROM_GEO: 0x22,
  OBJECT: 0x24,
  WARP_NODE: 0x26,
  PAINTING_WARP_NODE: 0x27,
  MARIO_POS: 0x2b,
  TERRAIN: 0x2e,
  ROOMS: 0x2f,
  MACRO_OBJECTS: 0x39,
  GET_OR_SET: 0x3c,
} as const;

/** The last command id the game knows (vanilla 0x3C; hack tools add a few). */
const CMD_MAX = 0x3f;
const MAX_STEPS = 50000;
const MAX_DEPTH = 16;
/** A segment bigger than this is a misread ROM range, not data. */
const MAX_SEGMENT = 0x1000000;

const u32 = (b: Uint8Array, o: number): number =>
  ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const s16 = (b: Uint8Array, o: number): number => (((b[o] << 8) | b[o + 1]) << 16) >> 16;

/** US: where the main-scripts segment is loaded from when nothing better is
 * found. */
const US_MAIN_SCRIPTS = { start: 0x2abca0, end: 0x2ac6b0, entry: 0x15000000 };

/** The main-scripts segment: found from the EXECUTE that loads it (the menu
 * scripts hold one or more), else the US default. */
export function findMainScripts(rom: Uint8Array): { start: number; end: number; entry: number } {
  const limit = Math.min(rom.length, 0x1200000) - 16;
  for (let o = 0; o <= limit; o += 4) {
    if (
      (rom[o] === CMD.EXECUTE || rom[o] === CMD.EXIT_AND_EXECUTE) &&
      rom[o + 1] === 0x10 && rom[o + 2] === 0 && rom[o + 3] === 0x15
    ) {
      const start = u32(rom, o + 4);
      const end = u32(rom, o + 8);
      const entry = u32(rom, o + 12);
      if (start < end && end <= rom.length && end - start < 0x10000 && entry >>> 24 === 0x15) {
        return { start, end, entry };
      }
    }
  }
  return US_MAIN_SCRIPTS;
}

/** Level numbers the ROM's level table dispatches on, in table order. */
export function listRomLevels(rom: Uint8Array): number[] {
  const main = findMainScripts(rom);
  const seg = rom.subarray(main.start, main.end);
  const levels: number[] = [];
  // JUMP_IF(EQ, N, 0x15xxxxxx) whose target EXECUTEs a script.
  for (let o = 0; o + 12 <= seg.length; o += 4) {
    if (seg[o] !== CMD.JUMP_IF || seg[o + 1] !== 0x0c || seg[o + 2] !== 2) continue;
    const level = u32(seg, o + 4);
    const target = u32(seg, o + 8);
    if (level === 0 || level > 0xff || target >>> 24 !== 0x15) continue;
    const t = target & 0xffffff;
    if (t + 16 > seg.length) continue;
    if (seg[t] !== CMD.EXECUTE && seg[t] !== CMD.EXIT_AND_EXECUTE) continue;
    if (!levels.includes(level)) levels.push(level);
  }
  return levels;
}

/** Run level `level`'s script out of `rom`. Returns null when the ROM has no
 * such level. `macroPresets` (findMacroPresets) lets the areas' macro object
 * lists be read too. */
export function loadRomLevel(
  rom: Uint8Array,
  level: number,
  macroPresets: MacroPreset[] | null = null,
): RomLevel | null {
  const segments = new Map<number, Uint8Array>();
  const warnings: string[] = [];
  const skipped: string[] = [];
  const areas: RomArea[] = [];
  const objects: ScriptObject[] = [];
  const models = new Map<number, { geo?: number; dl?: number; layer?: number }>();
  let marioStart: RomLevel["marioStart"] = null;
  const warpNodes: RomWarpNode[] = [];

  const loadSegment = (seg: number, start: number, end: number): boolean => {
    if (seg >= 0x20 || start >= end || end > rom.length || end - start > MAX_SEGMENT) {
      // Hacks leave placeholder loads (a "no skybox" 0x0A load from a RAM
      // address, say) that the game survives because nothing reads them.
      skipped.push(`segment ${seg.toString(16)}: ${start.toString(16)}-${end.toString(16)}`);
      return false;
    }
    let bytes = rom.subarray(start, end);
    // Some tools keep LOAD_MIO0 but store the data raw, others pack data a
    // LOAD_RAW points at: go by the bytes, not the command.
    if (isCompressed(bytes)) {
      const out = decompress(bytes);
      if (!out) {
        warnings.push(`segment ${seg.toString(16)}: corrupt compressed data at ${start.toString(16)}`);
        return false;
      }
      bytes = out;
    }
    segments.set(seg, bytes);
    return true;
  };

  const resolve = (addr: number): Code | null => {
    const seg = addr >>> 24;
    const bytes = segments.get(seg);
    const off = addr & 0xffffff;
    if (!bytes || off >= bytes.length) return null;
    return { bytes, pos: off };
  };

  const main = findMainScripts(rom);
  if (!loadSegment(0x15, main.start, main.end)) return null;
  if (!listRomLevels(rom).includes(level)) return null;

  // Interpreter state.
  let reg = 0;
  const vars = (v: number): number => (v === 3 ? level : v === 4 ? 1 : 0);
  const stack: Code[] = [];
  let pc: Code | null = resolve(main.entry);
  let area = -1;
  let curArea: RomArea | null = null;
  let steps = 0;
  /** Whether execution reached this level's own script (past the table). */
  let inLevel = false;

  const test = (op: number, arg: number): boolean => {
    switch (op) {
      case 0: return (reg & arg) !== 0;
      case 1: return (reg & arg) === 0;
      case 2: return reg === arg;
      case 3: return reg !== arg;
      case 4: return reg < arg;
      case 5: return reg <= arg;
      case 6: return reg > arg;
      case 7: return reg >= arg;
      default: return false;
    }
  };

  while (pc && steps++ < MAX_STEPS) {
    const { bytes } = pc;
    let pos = pc.pos;
    if (pos + 4 > bytes.length) {
      warnings.push(`script ran off its segment at +${pos.toString(16)}`);
      break;
    }
    const type = bytes[pos];
    const size = bytes[pos + 1];
    if (type > CMD_MAX || size < 4 || size % 4 !== 0 || pos + size > bytes.length) {
      warnings.push(`unreadable command ${type.toString(16)} size ${size} at +${pos.toString(16)}`);
      break;
    }
    const next: Code = { bytes, pos: pos + size };
    let jump: Code | null | undefined; // undefined = fall through

    switch (type) {
      case CMD.EXECUTE:
      case CMD.EXIT_AND_EXECUTE: {
        // Some tools write a segment past the 32 the game has (Clumsy Whim:
        // 0x20) with the entry point in the segment really meant.
        const seg = bytes[pos + 3] < 0x20 ? bytes[pos + 3] : u32(bytes, pos + 12) >>> 24;
        // The main loop runs the act-select menu (segment 0x14) before the
        // level table: a detour that never reaches a level.
        if (!inLevel && seg === 0x14) break;
        if (!loadSegment(seg, u32(bytes, pos + 4), u32(bytes, pos + 8))) {
          jump = null;
          break;
        }
        if (seg !== 0x15) inLevel = true;
        if (type === CMD.EXECUTE) {
          if (stack.length >= MAX_DEPTH) { jump = null; break; }
          stack.push(next);
        } else stack.length = 0;
        jump = resolve(u32(bytes, pos + 12));
        break;
      }
      case CMD.EXIT:
      case CMD.RETURN:
        jump = stack.pop() ?? null;
        break;
      case CMD.JUMP:
        jump = resolve(u32(bytes, pos + 4));
        break;
      case CMD.JUMP_LINK:
      case CMD.JUMP_LINK_PUSH_ARG:
        if (type === CMD.JUMP_LINK_PUSH_ARG || stack.length >= MAX_DEPTH) break;
        stack.push(next);
        jump = resolve(u32(bytes, pos + 4));
        break;
      case CMD.JUMP_IF:
      case CMD.JUMP_LINK_IF:
        if (size >= 12 && test(bytes[pos + 2], u32(bytes, pos + 4))) {
          if (type === CMD.JUMP_LINK_IF) {
            if (stack.length >= MAX_DEPTH) break;
            stack.push(next);
          }
          jump = resolve(u32(bytes, pos + 8));
        }
        break;
      case CMD.SKIP_IF:
        // Skips commands up to the next SKIP_NOP when the test passes.
        if (test(bytes[pos + 2], size >= 8 ? u32(bytes, pos + 4) : 0)) {
          let p = pos + size;
          while (p + 4 <= bytes.length && bytes[p] !== CMD.SKIP_NOP && bytes[p + 1] >= 4) p += bytes[p + 1];
          jump = { bytes, pos: p };
        }
        break;
      case CMD.SKIP: {
        let p = pos + size;
        while (p + 4 <= bytes.length && bytes[p] !== CMD.SKIP_NOP && bytes[p + 1] >= 4) p += bytes[p + 1];
        jump = { bytes, pos: p };
        break;
      }
      case CMD.SET_REG:
        reg = s16(bytes, pos + 2);
        break;
      case CMD.GET_OR_SET:
        if (bytes[pos + 2] === 1) reg = vars(bytes[pos + 3]);
        break;
      case CMD.CALL_LOOP:
        // The level is set up and running: everything it loads is loaded.
        if (inLevel) jump = null;
        break;
      case CMD.LOAD_RAW:
      case CMD.LOAD_MIO0:
      case CMD.LOAD_MIO0_TEXTURE:
        loadSegment(bytes[pos + 3], u32(bytes, pos + 4), u32(bytes, pos + 8));
        break;
      case CMD.LOAD_MODEL_FROM_DL:
        // 21 08 <(layer << 12) | model : u16> <display list>
        {
          const v = (bytes[pos + 2] << 8) | bytes[pos + 3];
          models.set(v & 0xfff, { dl: u32(bytes, pos + 4), layer: v >>> 12 });
        }
        break;
      case CMD.LOAD_MODEL_FROM_GEO:
        models.set(((bytes[pos + 2] << 8) | bytes[pos + 3]) & 0xfff, { geo: u32(bytes, pos + 4) });
        break;
      case CMD.AREA:
        area = bytes[pos + 2];
        curArea = {
          index: area,
          geo: u32(bytes, pos + 4),
          terrain: null,
          rooms: null,
          macroObjects: null,
          segments: segments, // replaced once the script is done
        };
        areas.push(curArea);
        break;
      case CMD.END_AREA:
        area = -1;
        curArea = null;
        break;
      case CMD.TERRAIN:
        if (curArea) curArea.terrain = u32(bytes, pos + 4);
        break;
      case CMD.ROOMS:
        if (curArea) curArea.rooms = u32(bytes, pos + 4);
        break;
      case CMD.MACRO_OBJECTS:
        if (curArea) curArea.macroObjects = u32(bytes, pos + 4);
        break;
      case CMD.OBJECT:
        if (area >= 0 && size >= 24) {
          objects.push({
            area,
            acts: bytes[pos + 2],
            model: bytes[pos + 3],
            pos: { x: s16(bytes, pos + 4), y: s16(bytes, pos + 6), z: s16(bytes, pos + 8) },
            behParams: u32(bytes, pos + 16),
            behavior: u32(bytes, pos + 20),
            yaw: s16(bytes, pos + 12),
            // level_cmd_place_object: degrees * 0x8000 / 180, in C int maths.
            angle: [
              Math.trunc((s16(bytes, pos + 10) * 0x8000) / 180),
              Math.trunc((s16(bytes, pos + 12) * 0x8000) / 180),
              Math.trunc((s16(bytes, pos + 14) * 0x8000) / 180),
            ],
          });
        }
        break;
      case CMD.WARP_NODE:
      case CMD.PAINTING_WARP_NODE:
        if (area >= 0 && size >= 8) {
          warpNodes.push({
            area,
            id: bytes[pos + 2],
            destLevel: bytes[pos + 3],
            destArea: bytes[pos + 4],
            destNode: bytes[pos + 5],
          });
        }
        break;
      case CMD.MARIO_POS:
        if (size >= 12) {
          marioStart = {
            area: bytes[pos + 2],
            yaw: s16(bytes, pos + 4),
            pos: { x: s16(bytes, pos + 6), y: s16(bytes, pos + 8), z: s16(bytes, pos + 10) },
          };
        }
        break;
      default:
        break; // sleep, music, warps, transitions, CALL, ...: no effect here
    }

    if (jump === undefined) pc = next;
    else if (jump === null) pc = null;
    else pc = jump;
  }
  if (steps >= MAX_STEPS) warnings.push("script didn't settle (step budget spent)");
  if (!inLevel) warnings.push("never reached the level's own script");
  if (!inLevel && skipped.length) warnings.push(`skipped loads: ${skipped.join(", ")}`);

  for (const a of areas) {
    a.segments = new Map(segments);
    const bank = areaBank(rom, segments.get(0x19), a.index);
    if (
      bank && a.terrain !== null && a.terrain >>> 24 === 0x0e &&
      !isCollisionAt(segments.get(0x0e), a.terrain) && isCollisionAt(bank, a.terrain)
    ) {
      a.segments.set(0x0e, bank);
    }
    if (macroPresets && a.macroObjects !== null) {
      // The script turns the pointer into a RAM address as it runs, so the
      // list is in the segment as the script left it; failing that, the
      // area's own bank (older ROM Manager levels).
      const read = (segs: Map<number, Uint8Array>): ScriptObject[] | null => {
        const bytes = segs.get(a.macroObjects! >>> 24);
        const off = a.macroObjects! & 0xffffff;
        return bytes && off < bytes.length ? readMacroObjects(bytes, off, macroPresets, a.index) : null;
      };
      const macros = read(segments) ?? read(a.segments);
      if (macros) objects.push(...macros);
      else warnings.push(`area ${a.index}'s macro objects couldn't be read`);
    }
  }

  return { level, areas, objects, segments, models, marioStart, warpNodes, warnings };
}

/** Where a per-area data bank lives, in levels built by older SM64 ROM
 * Manager versions: the level's script segment (0x19) keeps a table at
 * +0x5F00, one 16-byte entry per area index, of ROM [start, end) ranges. The
 * hack's own code loads the area's range into segment 0x0E when the area
 * loads — after the script has used 0x0E for the area's object list. Null
 * when there is no plausible entry (newer ROM Manager levels keep everything
 * in one big 0x0E bank instead). */
function areaBank(rom: Uint8Array, seg19: Uint8Array | undefined, area: number): Uint8Array | null {
  const at = 0x5f00 + area * 0x10;
  if (!seg19 || at + 8 > seg19.length) return null;
  const start = u32(seg19, at);
  const end = u32(seg19, at + 4);
  if (start === 0 || start >= end || end > rom.length || end - start > MAX_SEGMENT) return null;
  return rom.subarray(start, end);
}

/** Whether collision data (a vertex block: 0x0040, count) starts at `addr`
 * in `bytes`. */
function isCollisionAt(bytes: Uint8Array | undefined, addr: number): boolean {
  const off = addr & 0xffffff;
  if (!bytes || off + 4 > bytes.length) return false;
  return bytes[off] === 0 && bytes[off + 1] === 0x40 && ((bytes[off + 2] << 8) | bytes[off + 3]) > 0;
}

/** Read bytes at a segmented address, as an area sees memory. */
export function segmentBytes(area: RomArea, addr: number): { bytes: Uint8Array; pos: number } | null {
  const bytes = area.segments.get(addr >>> 24);
  const off = addr & 0xffffff;
  return bytes && off < bytes.length ? { bytes, pos: off } : null;
}
