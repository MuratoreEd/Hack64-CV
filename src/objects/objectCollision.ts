// Object collision: the surfaces a solid object (a box, a platform, a hack's
// custom piece of scenery) adds to the surface pool.
//
// A port of load_object_collision_model, transform_object_vertices and
// load_object_surfaces (surface_load.c), arithmetic included:
//   - the object's collision data is `0x40 n (x y z)*n` vertices, then
//     `type n (a b c [force])*n` surface blocks until a 0x41;
//   - each vertex goes through the object's transform with its scale applied
//     (obj_apply_scale_to_matrix: matrix row r times scale[r]) in f32, and is
//     stored as an s16 — `(s16)(vx*m00 + vy*m10 + vz*m20 + m30)`, truncated;
//   - those s16 vertices then go through read_surface_data like level
//     geometry does, extended-boundaries shift included (the shift lives in
//     read_surface_data, which both loaders share);
//   - every surface is flagged dynamic and owned by its object.
//
// The game only does this while Mario is within the object's collision
// distance (oCollisionDistance, usually 1000) — which is why a live pool has
// object surfaces only near Mario. Here it is done for every object, because
// any of them is in range once Mario walks up to it.
//
// The transform: the game builds o->transform from oPos and oFaceAngle the
// first time it loads the object's collision (throwMatrix still NULL) and
// never again — moving objects keep it current themselves. So a live object
// whose collision has been loaded brings its own matrix, and only one that
// hasn't needs one built (mtxf_rotate_zxy_and_translate, with the game's own
// sine table).

import { FORCE_TYPES, NO_CAM_TYPES, encodeSurfaceRows, surfaceFields, type SurfaceRow } from "../rom/terrain";
import { parseSurfacePool, type Surface } from "../collision/surface";
import { SURFACE_FLAG_DYNAMIC } from "../collision/constants";

const LOAD_VERTICES = 0x40;
const LOAD_CONTINUE = 0x41;
/** The game's vertex buffer holds 200 vertices with no bounds check; past
 * that it writes over its own stack. Anything far past it is a misread. */
const MAX_VERTICES = 0x1000;
const MAX_SURFACES = 0x3fff;

/** Where generated object surfaces are numbered from: not RDRAM (KSEG2), so
 * they can't be mistaken for a pool address the game reported. */
export const OBJECT_SURFACE_BASE = 0xc0000000;
/** And their pool indices: clear of any real pool's (≤ 100000 surfaces). */
export const OBJECT_SURFACE_INDEX_BASE = 0x100000;
/** Each object's surfaces are numbered in a block of their own (its slot's),
 * so a surface keeps its address while its object moves, and results that
 * name it stay readable while others come and go. */
export const OBJECT_SURFACE_STRIDE = 0x4000;

/** US gSineTable (gCosineTable = +0x400 entries); 0x1400 f32. */
export const US_SINE_TABLE = 0x80386000;
export const SINE_TABLE_LENGTH = 0x1400;

const f = Math.fround;

/** Read the game's sine table out of an RDRAM image (canonical big-endian,
 * index 0 = 0x80000000). Null when what's there isn't a sine table. */
export function readSineTable(rdram: Uint8Array): Float32Array | null {
  const at = US_SINE_TABLE & 0x1fffffff;
  if (at + SINE_TABLE_LENGTH * 4 > rdram.length) return null;
  const view = new DataView(rdram.buffer, rdram.byteOffset, rdram.byteLength);
  const table = new Float32Array(SINE_TABLE_LENGTH);
  for (let i = 0; i < SINE_TABLE_LENGTH; i++) {
    const v = view.getFloat32(at + i * 4);
    // Every entry within float error of the sine it stands for.
    if (!(Math.abs(v - Math.sin((i * 2 * Math.PI) / 4096)) < 1e-6)) return null;
    table[i] = v;
  }
  return table;
}

/** The sine table computed: identical to the game's in all but 2 of 5120
 * entries (by one float step), for when RAM doesn't have one. */
export function computedSineTable(): Float32Array {
  const table = new Float32Array(SINE_TABLE_LENGTH);
  for (let i = 0; i < SINE_TABLE_LENGTH; i++) table[i] = Math.sin((i * 2 * Math.PI) / 4096);
  return table;
}

const sins = (t: Float32Array, a: number): number => t[(a & 0xffff) >>> 4];
const coss = (t: Float32Array, a: number): number => t[((a & 0xffff) >>> 4) + 0x400];

/** A Mat4 as the game stores it: 16 f32, row-major (m[row][col] at
 * row * 4 + col). Points are row vectors: p' = p · M. */
export type Mat4 = number[];

/** mtxf_rotate_zxy_and_translate (math_util.c), the transform
 * obj_build_transform_from_pos_and_angle builds from oPos and oFaceAngle.
 * `angle` = [pitch, yaw, roll] in the engine's 0x10000-per-turn units. */
export function rotateZxyAndTranslate(
  pos: readonly number[],
  angle: readonly number[],
  sine: Float32Array,
): Mat4 {
  const sx = sins(sine, angle[0]);
  const cx = coss(sine, angle[0]);
  const sy = sins(sine, angle[1]);
  const cy = coss(sine, angle[1]);
  const sz = sins(sine, angle[2]);
  const cz = coss(sine, angle[2]);
  return [
    f(f(cy * cz) + f(f(sx * sy) * sz)),
    f(cx * sz),
    f(f(-sy * cz) + f(f(sx * cy) * sz)),
    0,
    f(f(-cy * sz) + f(f(sx * sy) * cz)),
    f(cx * cz),
    f(f(sy * sz) + f(f(sx * cy) * cz)),
    0,
    f(cx * sy),
    f(-sx),
    f(cx * cy),
    0,
    f(pos[0]),
    f(pos[1]),
    f(pos[2]),
    1,
  ];
}

/** obj_apply_scale_to_matrix: row r times scale[r]; the translation row is
 * left alone. */
export function applyScale(m: Mat4, scale: readonly number[]): Mat4 {
  const out = m.slice();
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) out[r * 4 + c] = f(m[r * 4 + c] * scale[r]);
  }
  return out;
}

/** Where and how an object stands, in world units. */
export interface ObjectPose {
  /** oPosX/Y/Z. */
  pos: readonly number[];
  /** oFaceAnglePitch/Yaw/Roll, engine units. */
  angle: readonly number[];
  /** header.gfx.scale. */
  scale: readonly number[];
  /** o->transform when the game has built it (throwMatrix set): used as is.
   * Absent = build it from pos and angle, as the game will on first load. */
  matrix?: Mat4 | null;
}

/** One object whose collision is to be loaded. */
export interface ObjectCollisionInput {
  /** What its surfaces' `object` field holds: the object's address in a live
   * game, a stand-in id for a ROM placement. */
  owner: number;
  /** Which numbering block its surfaces get (OBJECT_SURFACE_STRIDE): the
   * object's slot. Absent = its position in the list. */
  slot?: number;
  /** The collision data: `bytes[at]` is where o->collisionData points (the
   * 0x40 that opens the vertex block). */
  bytes: Uint8Array;
  at: number;
  pose: ObjectPose;
}

/** The object's transform with its scale applied — the matrix
 * transform_object_vertices multiplies by. */
export function objectMatrix(pose: ObjectPose, sine: Float32Array): Mat4 {
  const base = pose.matrix ?? rotateZxyAndTranslate(pose.pos, pose.angle, sine);
  return applyScale(base, pose.scale);
}

/** f32 → s32 the way trunc.w.s does it (out of range: 0x7FFFFFFF), then the
 * (s16) cast. */
function toS16(v: number): number {
  const w = Number.isFinite(v) && v > -2147483649 && v < 2147483648 ? Math.trunc(v) : 0x7fffffff;
  return (w << 16) >> 16;
}

export interface ObjectCollisionRows {
  rows: SurfaceRow[];
  /** Why loading stopped early, if it did (surfaces up to there are kept). */
  error: string | null;
}

/** load_object_collision_model for one object: its surface rows (owner
 * included), in the order the game allocates them. */
export function loadObjectCollision(
  input: ObjectCollisionInput,
  sine: Float32Array,
  shift = 0,
): ObjectCollisionRows {
  const { bytes } = input;
  const m = objectMatrix(input.pose, sine);
  const rows: SurfaceRow[] = [];
  let p = input.at;
  const read = (): number => {
    if (p + 2 > bytes.length) throw new Error("collision data ran off its segment");
    const v = (((bytes[p] << 8) | bytes[p + 1]) << 16) >> 16;
    p += 2;
    return v;
  };
  try {
    // collisionData++: the game skips the 0x40 without looking at it.
    if (read() !== LOAD_VERTICES) throw new Error("collision data doesn't start with vertices");
    const n = read() & 0xffff;
    if (n > MAX_VERTICES) throw new Error(`${n} vertices`);
    const verts = new Int16Array(n * 3);
    for (let i = 0; i < n; i++) {
      const vx = read();
      const vy = read();
      const vz = read();
      for (let c = 0; c < 3; c++) {
        verts[i * 3 + c] = toS16(
          f(f(f(f(vx * m[c]) + f(vy * m[4 + c])) + f(vz * m[8 + c])) + m[12 + c]),
        );
      }
    }
    const vertex = (i: number, k: number): number => {
      // Past the vertices the game reads whatever follows in its buffer; we
      // can't know what that was, so such a triangle is dropped (below).
      return verts[i * 3 + k];
    };
    for (let guard = 0; ; guard++) {
      if (guard > MAX_SURFACES) throw new Error("no end to the surface list");
      const type = read();
      if (type === LOAD_CONTINUE) break;
      const count = read() & 0xffff;
      const hasForce = FORCE_TYPES.has(type);
      const flags = (NO_CAM_TYPES.has(type) ? 0x02 : 0) | SURFACE_FLAG_DYNAMIC;
      for (let i = 0; i < count; i++) {
        const ia = read() & 0xffff;
        const ib = read() & 0xffff;
        const ic = read() & 0xffff;
        const force = hasForce ? read() : 0;
        if (Math.max(ia, ib, ic) >= n) continue;
        const s = surfaceFields(vertex, ia, ib, ic, shift);
        if (!s) continue; // degenerate: the game allocates nothing
        // The DDD warp's room-5 special case is the only non-zero room.
        rows.push([type, force, flags | s.xProj, 0, ...s.fields, input.owner >>> 0]);
        if (rows.length > MAX_SURFACES) throw new Error("too many surfaces");
      }
    }
    return { rows, error: null };
  } catch (e) {
    return { rows, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface ObjectSurfaces {
  surfaces: Surface[];
  /** Objects whose data couldn't be read in full: owner → why. */
  errors: Map<number, string>;
}

/** Load every object's collision into one dynamic surface list, each
 * object's numbered in its own block from `baseAddress` / `baseIndex`.
 * `wallThreshold` classifies them like the level's surfaces
 * (CollisionProfile.wallThreshold). */
export function buildObjectSurfaces(
  inputs: readonly ObjectCollisionInput[],
  sine: Float32Array,
  opts: { shift?: number; wallThreshold?: number; baseAddress?: number; baseIndex?: number } = {},
): ObjectSurfaces {
  const surfaces: Surface[] = [];
  const errors = new Map<number, string>();
  const baseAddress = opts.baseAddress ?? OBJECT_SURFACE_BASE;
  const baseIndex = opts.baseIndex ?? OBJECT_SURFACE_INDEX_BASE;
  inputs.forEach((input, i) => {
    const r = loadObjectCollision(input, sine, opts.shift ?? 0);
    if (r.error) errors.set(input.owner >>> 0, r.error);
    if (r.rows.length === 0) return;
    const block = (input.slot ?? i) * OBJECT_SURFACE_STRIDE;
    const parsed = parseSurfacePool(encodeSurfaceRows(r.rows), r.rows.length, {
      baseAddress: (baseAddress + block * 0x30) >>> 0,
      wallThreshold: opts.wallThreshold,
    });
    for (const s of parsed) {
      s.index += baseIndex + block;
      surfaces.push(s);
    }
  });
  return { surfaces, errors };
}

/** A cheap identity for a set of object surfaces (geometry, types, owners):
 * what decides whether anything that depends on them must be redone. */
export function objectSurfacesKey(surfaces: readonly Surface[]): string {
  let h = 0x811c9dc5;
  const mix = (v: number): void => {
    h = Math.imul(h ^ (v & 0xffff), 0x01000193);
    h = Math.imul(h ^ (v >>> 16), 0x01000193);
  };
  for (const s of surfaces) {
    for (const v of s.vertices) {
      mix(v[0]);
      mix(v[1]);
      mix(v[2]);
    }
    mix(s.type);
    mix(s.object);
  }
  return `${surfaces.length}:${(h >>> 0).toString(16)}`;
}
