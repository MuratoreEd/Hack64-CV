// An area's collision data → the static surface pool the game builds from it.
//
// A faithful port of load_area_terrain / load_static_surfaces /
// read_surface_data (surface_load.c), including the arithmetic: the cross
// product is s32 integer maths (it wraps), everything after it is f32. The
// output is pool BYTES in the game's own struct Surface layout, in the order
// the game allocates them, so it goes through parseSurfacePool exactly like a
// pool read from a running game — same parse, same classification options.
//
// Collision data is a stream of s16:
//   0x40 n  v0x v0y v0z ...            vertices (replaces the current set)
//   t  n  (a b c [force]) * n          n surfaces of type t (t < 0x40 or >= 0x65)
//   0x41                               continue (nothing)
//   0x43 n  (preset x y z [extra]) * n special objects
//   0x44 n  (id x0 x1 z0 z1 y) * n     environment (water/gas) boxes
//   0x42                               end

import {
  SURFACE_FLAG_NO_CAM_COLLISION,
  SURFACE_FLAG_X_PROJECTION,
  SURFACE_OFFSETS,
  SURFACE_STRUCT_SIZE,
  WALL_X_PROJECTION_THRESHOLD,
} from "../collision/constants";

const LOAD_VERTICES = 0x40;
const LOAD_CONTINUE = 0x41;
const LOAD_END = 0x42;
const LOAD_OBJECTS = 0x43;
const LOAD_ENVIRONMENT = 0x44;

/** Surface types that carry a 4th value per triangle (surface_has_force). */
export const FORCE_TYPES = new Set([0x04, 0x0e, 0x24, 0x25, 0x27, 0x2c, 0x2d]);
/** Surface types the camera ignores (surf_has_no_cam_collision). */
export const NO_CAM_TYPES = new Set([0x76, 0x77, 0x78, 0x7a]);
/** The widest wall cutoff any supported engine uses (Frame's patch): the
 * x-projection flag only matters on walls, so it is set wherever some profile
 * could call the surface a wall. */
const WIDEST_WALL_THRESHOLD = 0.05;

/** Read only this many surfaces: a vanilla static pool holds 2300 (7000 in
 * many hacks); a runaway stream is a misread pointer. */
const MAX_SURFACES = 60000;

const f = Math.fround;

/** A water / gas / toxic box (load_environmental_regions). */
export interface EnvironmentBox {
  id: number;
  x0: number;
  x1: number;
  z0: number;
  z1: number;
  y: number;
}

/** A special object (spawn_special_objects): a preset from the ROM's table. */
export interface SpecialObject {
  preset: number;
  pos: { x: number; y: number; z: number };
  /** Yaw and parameters, as many as the preset's type reads. */
  extra: number[];
}

export interface AreaTerrain {
  /** Pool bytes: `count` struct Surfaces. */
  pool: ArrayBuffer;
  count: number;
  specials: SpecialObject[];
  environment: EnvironmentBox[];
  /** Why loading stopped early, if it did. Surfaces up to there are kept. */
  error: string | null;
}

/** How many s16 a special object of each SPTYPE reads after its preset id
 * and position: none, yaw, yaw + params, three, yaw (default params). */
const SPTYPE_EXTRA = [0, 1, 2, 3, 1];

/** preset id -> SPTYPE, from the ROM's special-object preset table. */
export type SpecialPresetTypes = Map<number, number>;

/**
 * Load an area's collision data the way the game does.
 *
 * `bytes`/`pos`: where the data is. `rooms`: the area's room bytes (ROOMS),
 * one per surface in load order, or null. `presets`: special-object preset
 * types; without them, loading stops at the first special-object block
 * (after all the surfaces, in every level seen). `shift`: the right shift an
 * extended-boundaries engine applies to every vertex coordinate as it loads
 * (scale.ts; 0 for a vanilla engine).
 */
export function loadAreaTerrain(
  bytes: Uint8Array,
  pos: number,
  rooms: { bytes: Uint8Array; pos: number } | null,
  presets: SpecialPresetTypes | null,
  shift = 0,
): AreaTerrain {
  const out: number[][] = []; // per surface: the fields to write
  const specials: SpecialObject[] = [];
  const environment: EnvironmentBox[] = [];
  let error: string | null = null;
  let dropped = 0;
  let p = pos;
  let roomAt = rooms?.pos ?? 0;
  let verts = -1; // byte offset of the current vertex array
  let numVerts = 0;
  const end = bytes.length;
  const read = (): number => {
    if (p + 2 > end) throw new Error("collision data ran off its segment");
    const v = (((bytes[p] << 8) | bytes[p + 1]) << 16) >> 16;
    p += 2;
    return v;
  };

  try {
    for (;;) {
      const cmd = read();
      if (cmd < LOAD_VERTICES || cmd >= 0x65) {
        const type = cmd;
        const n = read() & 0xffff;
        const hasForce = FORCE_TYPES.has(type);
        const flags = NO_CAM_TYPES.has(type) ? SURFACE_FLAG_NO_CAM_COLLISION : 0;
        if (verts < 0) throw new Error("surfaces before any vertices");
        for (let i = 0; i < n; i++) {
          let room = 0;
          if (rooms) {
            room = roomAt < rooms.bytes.length ? (rooms.bytes[roomAt] << 24) >> 24 : 0;
            roomAt++;
          }
          const ia = read() & 0xffff;
          const ib = read() & 0xffff;
          const ic = read() & 0xffff;
          const force = hasForce ? read() : 0;
          // The game doesn't check indices against the vertex count: an index
          // past it reads whatever memory follows. Within the data we can do
          // the same; past its end we can't know what the game read, so that
          // one triangle is left out (and reported).
          if (verts + Math.max(ia, ib, ic) * 6 + 6 > end) {
            dropped++;
            continue;
          }
          const s = surfaceFields(vertexReader(bytes, verts), ia, ib, ic, shift);
          if (!s) continue; // degenerate: the game drops it
          out.push([type, force, flags | s.xProj, room, ...s.fields]);
          if (out.length > MAX_SURFACES) throw new Error("too many surfaces");
        }
      } else if (cmd === LOAD_VERTICES) {
        numVerts = read() & 0xffff;
        verts = p;
        p += numVerts * 6;
        if (p > end) throw new Error("vertex block ran off its segment");
      } else if (cmd === LOAD_CONTINUE) {
        continue;
      } else if (cmd === LOAD_END) {
        break;
      } else if (cmd === LOAD_OBJECTS) {
        const n = read() & 0xffff;
        for (let i = 0; i < n; i++) {
          const preset = read() & 0xff;
          const x = read();
          const y = read();
          const z = read();
          const type = presets?.get(preset);
          if (type === undefined) {
            throw new Error(
              presets
                ? `special object preset ${preset} isn't in the ROM's table`
                : "special objects, and the ROM's preset table wasn't found",
            );
          }
          const extra: number[] = [];
          for (let k = 0; k < (SPTYPE_EXTRA[type] ?? 0); k++) extra.push(read());
          specials.push({ preset, pos: { x, y, z }, extra });
        }
      } else if (cmd === LOAD_ENVIRONMENT) {
        const n = read() & 0xffff;
        for (let i = 0; i < n; i++) {
          const id = read();
          const x0 = read();
          const x1 = read();
          const z0 = read();
          const z1 = read();
          const y = read();
          environment.push({ id, x0, x1, z0, z1, y });
        }
      } else {
        throw new Error(`unknown collision command 0x${cmd.toString(16)}`);
      }
    }
  } catch (e) {
    error = `${e instanceof Error ? e.message : String(e)} (at +0x${(p - pos).toString(16)})`;
  }

  if (dropped > 0) {
    const note = `${dropped} triangle${dropped === 1 ? "" : "s"} with a vertex index past the data left out`;
    error = error ? `${error}; ${note}` : note;
  }
  return { pool: encodeSurfaceRows(out), count: out.length, specials, environment, error };
}

/** Vertex `i`'s coordinate `k` (0 x, 1 y, 2 z), as the s16 the game loads. */
export type VertexReader = (i: number, k: number) => number;

/** A collision data vertex block at byte `verts`: s16 x, y, z per vertex. */
function vertexReader(bytes: Uint8Array, verts: number): VertexReader {
  return (i, k) => {
    const at = verts + i * 6 + k * 2;
    return (((bytes[at] << 8) | bytes[at + 1]) << 16) >> 16;
  };
}

/** One surface as the loaders build it: type, force, flags, room, the
 * read_surface_data fields (surfaceFields), then optionally the owning
 * object pointer (struct Surface.object; absent or 0 = level geometry). */
export type SurfaceRow = number[];

/** Write surface rows as pool bytes in the game's struct Surface layout. */
export function encodeSurfaceRows(rows: readonly SurfaceRow[]): ArrayBuffer {
  const pool = new ArrayBuffer(rows.length * SURFACE_STRUCT_SIZE);
  const view = new DataView(pool);
  const o = SURFACE_OFFSETS;
  rows.forEach((s, i) => {
    const at = i * SURFACE_STRUCT_SIZE;
    view.setInt16(at + o.type, s[0]);
    view.setInt16(at + o.force, s[1]);
    view.setUint8(at + o.flags, s[2]);
    view.setInt8(at + o.room, s[3]);
    view.setInt16(at + o.lowerY, s[4]);
    view.setInt16(at + o.upperY, s[5]);
    const vo = [o.vertex1, o.vertex2, o.vertex3];
    for (let v = 0; v < 3; v++) {
      view.setInt16(at + vo[v], s[6 + v * 3]);
      view.setInt16(at + vo[v] + 2, s[7 + v * 3]);
      view.setInt16(at + vo[v] + 4, s[8 + v * 3]);
    }
    view.setFloat32(at + o.normalX, s[15]);
    view.setFloat32(at + o.normalY, s[16]);
    view.setFloat32(at + o.normalZ, s[17]);
    view.setFloat32(at + o.originOffset, s[18]);
    view.setUint32(at + o.object, (s[19] ?? 0) >>> 0);
  });
  return pool;
}

/** read_surface_data: the fields of one surface, or null when the triangle is
 * degenerate (the game allocates nothing for it). fields = lowerY, upperY,
 * the 9 vertex coordinates, normal x/y/z, originOffset. Level and object
 * collision share it: `vertex` reads the collision data's own vertex block
 * for the level, the transformed vertices for an object. */
export function surfaceFields(
  vertex: VertexReader,
  ia: number,
  ib: number,
  ic: number,
  shift: number,
): { fields: number[]; xProj: number } | null {
  // lh, then (extended boundaries) sra by `shift`: floor division.
  const v = (i: number, k: number): number => vertex(i, k) >> shift;
  const x1 = v(ia, 0), y1 = v(ia, 1), z1 = v(ia, 2);
  const x2 = v(ib, 0), y2 = v(ib, 1), z2 = v(ib, 2);
  const x3 = v(ic, 0), y3 = v(ic, 1), z3 = v(ic, 2);

  // (v2 - v1) x (v3 - v2), in s32 (wrapping), then converted to f32.
  let nx = f((Math.imul(y2 - y1, z3 - z2) - Math.imul(z2 - z1, y3 - y2)) | 0);
  let ny = f((Math.imul(z2 - z1, x3 - x2) - Math.imul(x2 - x1, z3 - z2)) | 0);
  let nz = f((Math.imul(x2 - x1, y3 - y2) - Math.imul(y2 - y1, x3 - x2)) | 0);
  let mag = f(Math.sqrt(f(f(f(nx * nx) + f(ny * ny)) + f(nz * nz))));

  const minY = Math.min(y1, y2, y3);
  const maxY = Math.max(y1, y2, y3);
  if (mag < 0.0001) return null;
  mag = f(1.0 / mag);
  nx = f(nx * mag);
  ny = f(ny * mag);
  nz = f(nz * mag);
  const originOffset = -f(f(f(nx * x1) + f(ny * y1)) + f(nz * z1));

  // add_surface_to_cell sets this on walls (|ny| at or under the cutoff).
  const xProj =
    Math.abs(ny) <= WIDEST_WALL_THRESHOLD &&
    (nx < -WALL_X_PROJECTION_THRESHOLD || nx > WALL_X_PROJECTION_THRESHOLD)
      ? SURFACE_FLAG_X_PROJECTION
      : 0;
  return {
    fields: [
      // lowerY / upperY are s16 in the struct: the game stores them truncated.
      ((minY - 5) << 16) >> 16,
      ((maxY + 5) << 16) >> 16,
      x1, y1, z1, x2, y2, z2, x3, y3, z3,
      nx, ny, nz, originOffset,
    ],
    xProj,
  };
}

/**
 * Find the special-object preset table in the game's code (it has moved in
 * hacks that rebuilt the code, so it's found by shape, not address). Each
 * entry is 8 bytes: preset id, SPTYPE (0-4), default param, model, behaviour
 * pointer (NULL or a bank-0x13 segmented address). The vanilla table counts
 * its ids up from 0 with no gaps for a long run; that run is the signature.
 */
export function findSpecialPresets(rom: Uint8Array): SpecialPresetTypes | null {
  const table = findSpecialPresetTable(rom);
  return table && new Map([...table].map(([id, e]) => [id, e.type]));
}

/** A special-object preset: what a special object of that id spawns. */
export interface SpecialPreset {
  /** SPTYPE: what the object reads after its position. */
  type: number;
  defParam: number;
  model: number;
  /** Segmented behaviour address (0x13xxxxxx), 0 for none. */
  behavior: number;
}

/** The special-object preset table (see findSpecialPresets), entry by id. */
export function findSpecialPresetTable(rom: Uint8Array): Map<number, SpecialPreset> | null {
  const limit = Math.min(rom.length, 0x400000) - 8;
  const entryOk = (o: number): boolean => {
    if (rom[o + 1] > 4) return false;
    const bhv = ((rom[o + 4] << 24) | (rom[o + 5] << 16) | (rom[o + 6] << 8) | rom[o + 7]) >>> 0;
    return bhv === 0 || bhv >>> 24 === 0x13;
  };
  for (let o = 0x1000; o <= limit; o += 4) {
    if (rom[o] !== 0 || !entryOk(o)) continue;
    let n = 0;
    while (o + n * 8 + 8 <= rom.length && rom[o + n * 8] === n && entryOk(o + n * 8)) n++;
    if (n < 32) continue;
    // Past the counting run the table carries on with whatever ids it has
    // (vanilla: up to 0x89, then a 0xFF terminator).
    const table = new Map<number, SpecialPreset>();
    for (let e = o; e + 8 <= rom.length && table.size < 256; e += 8) {
      if (!entryOk(e)) break;
      if (!table.has(rom[e])) {
        table.set(rom[e], {
          type: rom[e + 1],
          defParam: rom[e + 2],
          model: rom[e + 3],
          behavior: ((rom[e + 4] << 24) | (rom[e + 5] << 16) | (rom[e + 6] << 8) | rom[e + 7]) >>> 0,
        });
      }
      if (rom[e] === 0xff) break;
    }
    return table;
  }
  return null;
}
