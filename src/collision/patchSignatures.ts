// Identify Frame's collision patch from the ROM's own CODE in an RDRAM snapshot.
//
// FramePerfection's SM64CollisionPatcher edits fixed US ROM offsets and checks
// the bytes it expects before touching them, so the same offsets — mapped into
// RAM — tell us afterwards what it did:
//
//   - find_wall_collisions calls find_wall_collisions_from_list twice (dynamic
//     and static lists). The patcher re-points those two JALs at its own routine,
//     injected into expansion RAM ("frauber space", 0x80400000+). We look for
//     JALs near the expected call sites, like the patcher does, and confirm a
//     redirected call really lands on the patch's routine by its first bytes.
//   - add_surface_to_cell loads its wall threshold from two rodata doubles
//     (±0.01); the patcher rewrites them to ±0.05.
//
// Separately from the patcher, find_floor_from_list / find_ceil_from_list are
// read for their SELECTION rule (selectionRule below): some hacks rewrite the
// floor loop to keep scanning and take the highest floor instead of the
// first one in the cell's list.
//
// find_floor's own bounds check gives the level boundary (boundaryLimit), and
// read_surface_data's vertex shift the world scale (rom/scale.ts).
//
// The engine segment is loaded from ROM 0x0F5580 at RAM 0x80378800 (US), so
// ROM offset r lives at RAM 0x80378800 + (r - 0x0F5580). Anything we don't
// recognise returns null — a relocated or differently-patched ROM falls back
// to the partition walk in patchDetect.ts rather than being guessed at.

import type { FloorSelect, WallModel } from "./profile";
import { VANILLA_LEVEL_BOUNDARY_MAX } from "./constants";
import { ENGINE_IN_RDRAM, detectCollisionScale } from "../rom/scale";

const ENGINE_RAM = 0x80378800;
const ENGINE_ROM = 0x0f5580;
const ramOf = (rom: number): number => ENGINE_RAM + (rom - ENGINE_ROM);

/** Where the patcher expects the first JAL (ROM 0xFDD18) and how far it looks
 * around it for hacks whose code shifted (±0x400). */
const JAL_SEARCH_CENTER = ramOf(0x0fdd18);
const JAL_SEARCH_RANGE = 0x400;
/** The extra call to the OLD routine the patcher adds on extended-boundary
 * ROMs (its camera "band-aid", ROM 0xFDD8C) — skipped, as the patcher does. */
const BAND_AID_JAL = ramOf(0x0fdd8c);
/** Vanilla find_wall_collisions_from_list. */
const VANILLA_WALL_ROUTINE = 0x80380690;

/** The first 13 instructions of the patch's injected routine, identical in its
 * regular- and extended-boundary builds (Program.cs byte tables). */
const FRAME_ROUTINE_PROLOGUE = [
  0x27bdff20, 0xafbf0054, 0xafb30050, 0xafb2004c, 0xafb10048, 0xafb00044,
  0xf7be0038, 0xf7bc0030, 0xf7ba0028, 0xf7b80020, 0xf7b60018, 0xf7b40010,
  0xc4aa0010,
];

/** add_surface_to_cell's threshold doubles (ROM 0x108930 / 0x108938). */
const THRESHOLD_ADDR = ramOf(0x108930);
/** Where some hacks (King Boo's Revenge 1) keep them instead (ROM 0xFFCB0). */
const ALT_THRESHOLD_ADDR = ramOf(0x0ffcb0);

export interface PatchSignatures {
  /** Which wall routine find_wall_collisions calls, or null if unrecognised. */
  walls: WallModel | null;
  /** The wall threshold in the rodata the game loads, or null. */
  wallThreshold: number | null;
  /** How find_floor_from_list picks among a cell's floors, or null. */
  floorSelect: FloorSelect | null;
  /** How find_ceil_from_list picks among a cell's ceilings, or null. */
  ceilSelect: FloorSelect | null;
  /** World units per collision unit (extended-boundary engines: 4), or null. */
  scale: number | null;
  /** LEVEL_BOUNDARY_MAX in collision units, or null. */
  boundary: number | null;
}

/** Vanilla US find_ceil_from_list / find_floor_from_list. Every hack seen
 * (31 local ROMs, 2026-12-02) keeps both where they are, rewritten or not. */
const CEIL_FROM_LIST = 0x80381038;
const FLOOR_FROM_LIST = 0x8038156c;
/** find_floor's bounds check (US), the same in every hack seen: x > -max,
 * x < max, z > -max, z < max, each as an `slti at, reg, imm`. */
const FLOOR_BOUND_CHECKS = [0x80381978, 0x80381984, 0x8038199c, 0x803819a8];
/** lui at, 0xC29C: the -78.0f of the 78-unit buffer both loops test. */
const LUI_MINUS_78 = 0x3c01c29c;

export function detectPatchSignatures(rdram: Uint8Array): PatchSignatures {
  const view = new DataView(rdram.buffer, rdram.byteOffset, rdram.byteLength);
  const has = (addr: number, len: number): boolean =>
    ((addr & 0x1fffffff) >>> 0) + len <= rdram.length;
  const u32 = (addr: number): number => view.getUint32((addr & 0x1fffffff) >>> 0) >>> 0;
  const f64 = (addr: number): number => view.getFloat64((addr & 0x1fffffff) >>> 0);

  // --- wall routine ---
  let vanillaCalls = 0;
  let frameCalls = 0;
  const lo = JAL_SEARCH_CENTER - JAL_SEARCH_RANGE;
  const hi = JAL_SEARCH_CENTER + JAL_SEARCH_RANGE;
  if (has(hi, 4)) {
    for (let a = lo; a < hi; a += 4) {
      if (a === BAND_AID_JAL) continue;
      const w = u32(a);
      if (w >>> 26 !== 3) continue; // JAL
      const target = (0x80000000 | ((w & 0x03ffffff) << 2)) >>> 0;
      if (target === VANILLA_WALL_ROUTINE) vanillaCalls++;
      else if (target >= 0x80400000 && isFrameRoutine(target)) frameCalls++;
    }
  }
  function isFrameRoutine(addr: number): boolean {
    if (!has(addr, FRAME_ROUTINE_PROLOGUE.length * 4)) return false;
    return FRAME_ROUTINE_PROLOGUE.every((w, i) => u32(addr + i * 4) === w);
  }
  const walls: WallModel | null =
    frameCalls > 0 && vanillaCalls === 0
      ? "frame"
      : vanillaCalls > 0 && frameCalls === 0
        ? "vanilla"
        : null;

  // --- wall threshold ---
  const pair = (addr: number): [number, number] | null =>
    has(addr, 16) ? [f64(addr), f64(addr + 8)] : null;
  const is = (p: [number, number] | null, t: number): boolean =>
    p !== null && p[0] === t && p[1] === -t;
  const main = pair(THRESHOLD_ADDR);
  const alt = pair(ALT_THRESHOLD_ADDR);
  let wallThreshold: number | null = null;
  if (is(alt, 0.05) || is(main, 0.05)) wallThreshold = 0.05;
  // The alternate location in its unpatched form holds +0.0001 / -0.01: an
  // asymmetric threshold the profile can't express, so say nothing rather
  // than read the unused vanilla constants next door.
  else if (alt !== null && alt[0] === 1e-4 && alt[1] === -0.01) wallThreshold = null;
  else if (is(main, 0.01)) wallThreshold = 0.01;

  const select = (addr: number): FloorSelect | null => selectionRule(u32, has, addr);
  const limit = boundaryLimit(u32, has);
  const shifted = detectCollisionScale(rdram, ENGINE_IN_RDRAM);
  // No shift found means scale 1 only when the bounds check is vanilla's too:
  // an extended engine that scales some other way must not pass for 1x.
  const scale =
    shifted.shift > 0 ? shifted.scale : limit === VANILLA_LEVEL_BOUNDARY_MAX ? 1 : null;
  return {
    walls,
    wallThreshold,
    floorSelect: select(FLOOR_FROM_LIST),
    ceilSelect: select(CEIL_FROM_LIST),
    scale,
    boundary: limit !== null && scale !== null ? limit / scale : null,
  };
}

/**
 * The limit find_floor compares x and z against, in WORLD units: 8192 in
 * vanilla. Extended-boundary engines take the position before scaling it down
 * and test the whole s16 range (-32768 / 32767, which is 8192 collision units
 * at 4x). All four checks must agree; anything else is null.
 */
function boundaryLimit(
  u32: (addr: number) => number,
  has: (addr: number, len: number) => boolean,
): number | null {
  const imm: number[] = [];
  for (const a of FLOOR_BOUND_CHECKS) {
    if (!has(a, 4)) return null;
    const w = u32(a);
    if (w >>> 26 !== 0x0a || ((w >>> 16) & 31) !== 1) return null; // slti at, ...
    imm.push((w << 16) >> 16);
  }
  const [loX, hiX, loZ, hiZ] = imm;
  if (loX !== loZ || hiX !== hiZ) return null;
  if (hiX === 0x7fff && loX === -0x8000) return 0x8000;
  // `x <= -max` compiles to `x < -max + 1`.
  return hiX > 0 && loX === -hiX + 1 ? hiX : null;
}

/**
 * Read a find_*_from_list loop for its selection rule.
 *
 * Vanilla tests each surface in the cell's list (containment, then the
 * 78-unit buffer) and, at the first one that passes, stores it and BRANCHES
 * OUT of the loop: first in list wins. The rewritten floor loop seen in ten
 * of the user's hacks (Peach's Ruby, Integration of Fragments, ...) instead
 * compares each passing height against a running best (a second c.lt.s),
 * stores the better one and goes ON round the loop: the highest wins.
 *
 * So, between the -78.0f load and the loop's backward branch: an
 * unconditional branch past the loop = "first"; none, with the extra
 * comparison = "extreme"; anything else = null (not recognised).
 */
function selectionRule(
  u32: (addr: number) => number,
  has: (addr: number, len: number) => boolean,
  start: number,
): FloorSelect | null {
  if (!has(start, 0x600) || u32(start) >>> 16 !== 0x27bd) return null; // addiu sp, sp, -n
  let end = start + 4;
  while (end < start + 0x600 && u32(end) !== 0x03e00008) end += 4; // jr ra
  let lui = -1;
  let back = -1;
  for (let a = start; a < end; a += 4) {
    const w = u32(a);
    if (w === LUI_MINUS_78 && lui < 0) lui = a;
    if (lui >= 0 && w >>> 26 === 0x05 && (w & 0x8000) !== 0) back = a; // bne, backwards
  }
  if (lui < 0 || back < 0) return null;
  let exits = 0;
  let compares = 0;
  for (let a = lui; a < back; a += 4) {
    const w = u32(a);
    if (w >>> 16 === 0x1000) {
      // beq zero, zero: where to?
      const target = a + 4 + (((w & 0xffff) << 16) >> 14);
      if (target > back) exits++;
    }
    if ((w & 0xffe0003f) === 0x4600003c) compares++; // c.lt.s
  }
  if (exits > 0) return "first";
  if (compares >= 2) return "extreme";
  return null;
}
