// What the viewer reads out of the game's memory every frame: Mario, the
// surface pool, the objects. Everything comes from one RDRAM image (the live
// mirror, or a snapshot the bridge's tools take), so it all belongs to one
// moment.

import { Ram } from "../gfx/ram";
import { SURFACE_OFFSETS, SURFACE_STRUCT_SIZE } from "../collision/constants";
import type { ObjectRecord, ObjectsMessage, StateMessage } from "./protocol";

// SM64 US symbol addresses (KSEG0), from sm64.us.map.
const US = {
  gCurrLevelNum: 0x8032ddf8, // s16
  gCurrAreaIndex: 0x8033baca, // s16
  gMarioStates: 0x8033b170, // struct MarioState
  gSurfacesAllocated: 0x80361170, // s32
  sSurfacePool: 0x8038ee9c, // struct Surface* (pointer)
  gCurrentArea: 0x8032ddcc, // struct Area*
} as const;

// struct MarioState field offsets (US), from include/types.h.
const MARIO = {
  pos: 0x3c, // Vec3f
  wall: 0x60, // struct Surface*
  ceil: 0x64, // struct Surface*
  floor: 0x68, // struct Surface*
  ceilHeight: 0x6c, // f32
  floorHeight: 0x70, // f32
} as const;

/** Highest address any of the readers here touches outside the pool: an
 * image shorter than this has no game in it. */
export const MIN_IMAGE = 0x400000;

/** Area.terrainType, and its value for slides. */
const AREA_TERRAIN = 2;
const TERRAIN_SLIDE = 6;

export function readState(ram: Ram): StateMessage {
  const m = US.gMarioStates;
  const area = ram.u32(US.gCurrentArea);
  return {
    type: "state",
    level: ram.s16(US.gCurrLevelNum),
    area: ram.s16(US.gCurrAreaIndex),
    pos: {
      x: ram.f32(m + MARIO.pos),
      y: ram.f32(m + MARIO.pos + 4),
      z: ram.f32(m + MARIO.pos + 8),
    },
    floorAddr: ram.u32(m + MARIO.floor),
    ceilAddr: ram.u32(m + MARIO.ceil),
    wallAddr: ram.u32(m + MARIO.wall),
    floorHeight: ram.f32(m + MARIO.floorHeight),
    ceilHeight: ram.f32(m + MARIO.ceilHeight),
    surfaceCount: ram.u32(US.gSurfacesAllocated) | 0,
    slide: ram.ok(area, 4) && (ram.s16(area + AREA_TERRAIN) & 7) === TERRAIN_SLIDE,
  };
}

/** Where the surface pool is. */
export interface PoolRef {
  count: number;
  /** KSEG0 address of the first surface. */
  base: number;
}

/** Far more surfaces than any pool holds: past this the count is garbage. */
const MAX_SURFACES = 100000;

/** The current surface pool, or null while its anchors don't describe one:
 * mid level load, or on the title screen, the count and pointer can be
 * garbage. Callers keep the last good pool instead. */
export function readPoolRef(ram: Ram): PoolRef | null {
  const count = ram.u32(US.gSurfacesAllocated) | 0;
  const base = ram.u32(US.sSurfacePool);
  if (count < 0 || count > MAX_SURFACES) return null;
  if (count === 0) return { count, base };
  if (base < 0x80000000 || base >= 0x80800000) return null;
  if (!ram.ok(base, count * SURFACE_STRUCT_SIZE)) return null;
  // In the menus the count and pointer outlive the level while its memory is
  // used for other things. Everything the engine files as a surface has a unit
  // normal, so a sample tells.
  for (let i = 0; i < POOL_SAMPLES; i++) {
    const s = base + Math.floor((i * (count - 1)) / (POOL_SAMPLES - 1)) * SURFACE_STRUCT_SIZE;
    const n = s + SURFACE_OFFSETS.normalX;
    const mag = Math.hypot(ram.f32(n), ram.f32(n + 4), ram.f32(n + 8));
    if (!(mag > 0.99 && mag < 1.01)) return null;
  }
  return { count, base };
}

const POOL_SAMPLES = 16;

// gObjectPool (US): 240 struct Object slots of 0x260 bytes. Offsets from
// include/types.h; the layout and the address were checked against a running
// hack (behaviour pointers resolve into segment 0x13, positions are sane).
const OBJECTS = {
  pool: 0x8033d488,
  count: 240,
  size: 0x260,
  activeFlags: 0x74, // s16; bit 0 = ACTIVE_FLAG_ACTIVE
  pos: 0xa0, // oPosX/Y/Z, f32 x3
  behParams: 0x188, // oBehParams, u32
  behavior: 0x20c, // const BehaviorScript* (KSEG0)
  model: 0x14, // header.gfx.sharedChild, struct GraphNode* (KSEG0)
  interact: 0x130, // oInteractType, u32
  gfxFlags: 0x02, // header.gfx.node.flags, s16 (GRAPH_RENDER_*)
  // What the game needs to load the object's collision
  // (load_object_collision_model): its model, pose and transform.
  collisionData: 0x218, // s16* (KSEG0), 0 = not solid
  transform: 0x21c, // Mat4, 16 f32 row-major
  throwMatrix: 0x50, // header.gfx.throwMatrix: NULL until a transform is built
  scale: 0x2c, // header.gfx.scale, f32 x3
  faceAngle: 0xd0, // oFaceAnglePitch/Yaw/Roll, s32 x3
  collisionDistance: 0x194, // oCollisionDistance, f32
} as const;
const US_SEGMENT_TABLE = 0x8033b400; // uintptr_t[32], physical offsets
const US_CURR_COURSE_NUM = 0x8033bac6; // s16
const US_CURR_ACT_NUM = 0x8033bac8; // s16
const BEHAVIOR_SEGMENT = 0x13;
// gLoadedGraphNodes (US): a pointer to the model-id → graph node table. Its
// MODEL_STAR entry was checked live against the bhvStar objects' sharedChild
// (and MODEL_TRANSPARENT_STAR against the red-coin star marker), 2026-11-17.
const US_LOADED_GRAPH_NODES = 0x8032ddc4;
const MODEL_STAR = 0x7a;

/** The active objects. Positions are rounded to 1/100 unit: nothing downstream
 * needs more, and an object jittering in the last float bits is not a change. */
export function readObjects(ram: Ram): ObjectsMessage {
  const objects: ObjectRecord[] = [];
  const coord = (off: number): number => {
    const v = ram.f32(off);
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
  };
  const f32s = (off: number, n: number): number[] => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const v = ram.f32(off + i * 4);
      out.push(Number.isFinite(v) ? v : 0);
    }
    return out;
  };
  for (let slot = 0; slot < OBJECTS.count; slot++) {
    const o = OBJECTS.pool + slot * OBJECTS.size;
    if ((ram.s16(o + OBJECTS.activeFlags) & 1) === 0) continue;
    const record: ObjectRecord = [
      slot,
      ram.u32(o + OBJECTS.behavior),
      coord(o + OBJECTS.pos),
      coord(o + OBJECTS.pos + 4),
      coord(o + OBJECTS.pos + 8),
      ram.u32(o + OBJECTS.behParams),
      ram.u32(o + OBJECTS.model),
      ram.u32(o + OBJECTS.interact),
      ram.u16(o + OBJECTS.gfxFlags),
    ];
    const data = ram.u32(o + OBJECTS.collisionData);
    if (data !== 0) {
      const angle = (i: number): number => ram.s16(o + OBJECTS.faceAngle + i * 4 + 2);
      record[9] = {
        d: data,
        p: f32s(o + OBJECTS.pos, 3) as [number, number, number],
        a: [angle(0), angle(1), angle(2)],
        s: f32s(o + OBJECTS.scale, 3) as [number, number, number],
        m: ram.u32(o + OBJECTS.throwMatrix) !== 0 ? f32s(o + OBJECTS.transform, 16) : null,
        r: f32s(o + OBJECTS.collisionDistance, 1)[0],
      };
    }
    objects.push(record);
  }
  const table = ram.u32(US_LOADED_GRAPH_NODES);
  return {
    type: "objects",
    course: ram.s16(US_CURR_COURSE_NUM),
    act: ram.s16(US_CURR_ACT_NUM),
    behaviorBase: ram.u32(US_SEGMENT_TABLE + BEHAVIOR_SEGMENT * 4),
    starModel: table >>> 24 === 0x80 && ram.ok(table, (MODEL_STAR + 1) * 4) ? ram.u32(table + MODEL_STAR * 4) : 0,
    objects,
  };
}
