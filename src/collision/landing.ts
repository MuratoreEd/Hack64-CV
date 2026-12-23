// Where Mario would end up if he were put down at a spot in the level, and
// whether that is a good idea. Asked with the game's own queries (partition),
// so floors that aren't where they look, and ceilings that reach further than
// they look, count the way they do in the game.
//
// What it can't know: moving things, and hazards a hack adds with code of its
// own. Enemies are looked for apart from this (objects/enemies.ts).

import type { Vec3 } from "../net/protocol";
import { SURFACE_CAMERA_BOUNDARY, SURFACE_FLAG_DYNAMIC, SURFACE_INTANGIBLE } from "./constants";
import type { SpatialPartition } from "./partition";
import { worldToCollision } from "./queries";
import { SurfaceKind, type Surface } from "./surface";

export interface Landing {
  verdict: "safe" | "risky" | "impossible";
  /** Where he'd stand, world units (null when there is no floor for him). */
  pos: Vec3 | null;
  /** What is wrong with it, a sentence each. */
  reasons: string[];
  /** Fine, but worth knowing. */
  note: string;
  /** What could hurt him nearby: worth a warning, not a question. */
  alert?: string;
}

/** World units (mario.c). */
const MARIO_HEIGHT = 160;
const WALL_CHECKS = [[60, 50], [30, 24]] as const; // offset, radius

export const NO_FLOOR: Landing = {
  verdict: "impossible",
  pos: null,
  reasons: ["There's no floor here, so the game can't hold Mario."],
  note: "",
};

/** What a floor of this type does to Mario (surface_terrains.h). */
export function floorHazard(type: number): string | null {
  switch (type) {
    case 0x01: return "This is lava.";
    case 0x0a: return "This is a death plane: Mario dies as soon as he's near it.";
    case 0x38: return "This is a death plane with wind: Mario dies as soon as he's near it.";
    case 0x21: case 0x25: return "This is shallow quicksand.";
    case 0x22: case 0x24: return "This is deep quicksand: Mario sinks and dies unless he gets out fast.";
    case 0x23: case 0x2d: return "This is instant quicksand: it kills Mario at once.";
    case 0x26: case 0x27: return "This is quicksand.";
    case 0x2c: return "Wind blows here, and can push Mario off.";
    case 0x1b: case 0x1c: case 0x1d: case 0x1e: case 0x32:
      return "This floor is a warp: it takes Mario somewhere else.";
  }
  // PAINTING_WARP_D3 and on: 45 of them (get_painting_warp_node).
  return type >= 0xd3 && type < 0xd3 + 45 ? "This floor is a warp: it takes Mario somewhere else." : null;
}

/** The normal.y at or under which Mario slides (mario_floor_is_slippery). */
function slideLimit(type: number, slideLevel: boolean): number {
  if (slideLevel) return 0.9998477; // 1 degree, whatever the floor
  switch (type) {
    case 0x15: case 0x37: return 0; // not slippery
    case 0x14: case 0x2a: case 0x35: case 0x79: return 0.9396926; // 20
    case 0x13: case 0x2e: case 0x36: case 0x73: case 0x74: case 0x75: case 0x78:
      return 0.9848077; // 10
    default: return 0.7880108; // 38
  }
}

/** Put Mario down at `at` (world units), or on the first floor below it. */
export function judgeLanding(
  partition: SpatialPartition,
  scale: number,
  at: Vec3,
  slideLevel = false,
): Landing {
  let { x, y, z } = at;
  const floorUnder = () => {
    const [cx, cz] = [worldToCollision(x, scale), worldToCollision(z, scale)];
    let hit = partition.findFloor(cx, worldToCollision(y, scale), cz);
    // Asked again from where he'd then stand, as the game does every frame:
    // it may prefer a floor a little higher up.
    for (let i = 0; i < 4 && hit.surface; i++) {
      const again = partition.findFloor(cx, worldToCollision(hit.height * scale, scale), cz);
      if (!again.surface || again.surface === hit.surface) break;
      hit = again;
    }
    return hit;
  };
  let floor = floorUnder();
  // Walls push him out; from there it may be another floor.
  for (let i = 0; i < 4 && floor.surface; i++) {
    y = floor.height * scale;
    const [x0, z0] = [x, z];
    for (const [offset, radius] of WALL_CHECKS) {
      const w = partition.findWallCollisions(x / scale, y / scale, z / scale, offset / scale, radius / scale);
      [x, z] = [w.x * scale, w.z * scale];
    }
    if (Math.hypot(x - x0, z - z0) < 0.5) break;
    floor = floorUnder();
  }
  const s = floor.surface;
  if (!s) return NO_FLOOR;
  y = floor.height * scale + 0; // no -0

  const reasons: string[] = [];
  const hazard = floorHazard(s.type);
  if (hazard) reasons.push(hazard);
  const ceil = partition.findCeil(
    worldToCollision(x, scale), Math.trunc(floor.height + 80), worldToCollision(z, scale),
  );
  if (ceil.surface && (ceil.height - floor.height) * scale < MARIO_HEIGHT) {
    reasons.push("Mario doesn't fit: the game has a ceiling (or an invisible wall) right above the floor.");
  }
  if (s.normal.y <= slideLimit(s.type, slideLevel)) {
    reasons.push("It's too steep or slippery to stand on: Mario would slide off.");
  }
  return {
    verdict: reasons.length ? "risky" : "safe",
    pos: { x, y, z },
    reasons,
    note: s.flags & SURFACE_FLAG_DYNAMIC ? "On an object, which may move." : "",
  };
}

/** The spot a line of sight (collision units) ends at: the first surface that
 * faces it, or for a wall or ceiling the space right in front. World units;
 * null when it hits nothing. */
export function spotInSight(
  surfaces: Iterable<Surface>,
  scale: number,
  origin: Vec3,
  dir: Vec3,
  shows: (kind: SurfaceKind) => boolean = () => true,
): Vec3 | null {
  let best = Infinity;
  let hit: Surface | null = null;
  for (const s of surfaces) {
    const n = s.normal;
    const facing = dir.x * n.x + dir.y * n.y + dir.z * n.z;
    if (facing >= -1e-9) continue; // seen from behind, or edge on
    if (s.type === SURFACE_CAMERA_BOUNDARY || s.type === SURFACE_INTANGIBLE || !shows(s.kind)) continue;
    const [a, b, c] = s.vertices;
    const t = ((a[0] - origin.x) * n.x + (a[1] - origin.y) * n.y + (a[2] - origin.z) * n.z) / facing;
    if (t <= 0 || t >= best) continue;
    const p = [origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t];
    // Inside when on the same side of all three edges.
    const side = (u: readonly number[], v: readonly number[]): number => {
      const [ex, ey, ez] = [v[0] - u[0], v[1] - u[1], v[2] - u[2]];
      const [px, py, pz] = [p[0] - u[0], p[1] - u[1], p[2] - u[2]];
      return (ey * pz - ez * py) * n.x + (ez * px - ex * pz) * n.y + (ex * py - ey * px) * n.z;
    };
    const [d, e, f] = [side(a, b), side(b, c), side(c, a)];
    if (!((d >= 0 && e >= 0 && f >= 0) || (d <= 0 && e <= 0 && f <= 0))) continue;
    best = t;
    hit = s;
  }
  if (!hit) return null;
  const off = hit.kind === SurfaceKind.Floor ? 0 : 50 / scale;
  return {
    x: (origin.x + dir.x * best + hit.normal.x * off) * scale,
    y: (origin.y + dir.y * best + hit.normal.y * off) * scale,
    z: (origin.z + dir.z * best + hit.normal.z * off) * scale,
  };
}
