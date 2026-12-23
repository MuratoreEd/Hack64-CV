// Walk the current area's graph-node tree in RDRAM and collect the static
// terrain display lists. Node layouts from decomp include/types.h:
//   struct GraphNode { s16 type; s16 flags; prev; next; parent; children; }
// (0x14 bytes; children is a circular doubly-linked list via `next`).
// Display-list-carrying node types store the DL pointer at +0x14 — but ONLY
// non-functional types (0x100 flag types keep a function pointer there).
//
// Validated live (bridge/scripts/probeGfx.ts): this hack's terrain is plain
// GRAPH_NODE_TYPE_DISPLAY_LIST (0x1b) nodes under the area root.

import { Ram } from "./ram";
import { multiply, rotateXyz, scaled } from "./frame/matrix";
import type { Mat4 } from "./frame/state";
import { WALLS_TAG, WALLS_TAG_AT } from "../ingame/tag";

/** US address of gCurrentArea (struct Area*) — validated live; the Area's
 * GraphNodeRoot pointer sits at +0x04. (The gAreas array candidate at
 * 0x8033a090 read garbage — do not use it.) */
export const US_GCURRENT_AREA = 0x8032ddcc;

const KSEG0 = (a: number): boolean => a >= 0x80000000 && a < 0x80800000;

// Non-functional node types whose struct carries a display list at +0x14.
const DL_TYPES = new Set([
  0x015, // TRANSLATION_ROTATION
  0x016, // TRANSLATION
  0x017, // ROTATION
  0x019, // ANIMATED_PART
  0x01a, // BILLBOARD
  0x01b, // DISPLAY_LIST
  0x01c, // SCALE
]);

const TYPE_OBJECT = 0x018;
// GRAPH_NODE_TYPE_BACKGROUND = 0x02C | GRAPH_NODE_TYPE_FUNCTIONAL (0x100).
const TYPE_BACKGROUND = 0x12c;
// GRAPH_NODE_TYPE_PERSPECTIVE = 0x003 | GRAPH_NODE_TYPE_FUNCTIONAL.
const TYPE_PERSPECTIVE = 0x103;

export interface AreaDisplayList {
  /** DL address as stored (may be segmented 0xSSxxxxxx). */
  addr: number;
  /** Drawing layer (flags >> 8): 1-3 opaque/decal, 4 alpha, 5+ transparent. */
  layer: number;
  /** Where the list goes in the world: row vectors, row-major 4x4, as the
   * game builds it. Absent for one drawn where it is, as most terrain is. */
  place?: Mat4;
}

/** Whether a level-of-detail node (from `min` to `max` away) shows up close:
 * the most detailed version is the one worth looking at. */
export function showsUpClose(min: number, max: number): boolean {
  return min <= 100 && max > 100;
}

/** One list per place: rooms joined by a doorway are often listed under
 * several cases of the room switch, and drawn twice they'd be twice as
 * solid. */
export function withoutRepeats(lists: AreaDisplayList[]): AreaDisplayList[] {
  const seen = new Set<string>();
  return lists.filter((l) => {
    const key = `${l.addr}:${l.layer}:${l.place?.join() ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Collect the terrain display lists of the currently loaded area. Objects
 * (type 0x018) are skipped — they move every frame and have their own models —
 * as are functional nodes (backgrounds, generated lists) and nodes switched
 * off. A level's own switches pick the room Mario is in; all are kept.
 * Returns null when the snapshot doesn't contain a loaded area. */
export function collectAreaDisplayLists(ram: Ram): AreaDisplayList[] | null {
  if (!ram.ok(US_GCURRENT_AREA, 4)) return null;
  const areaPtr = ram.u32(US_GCURRENT_AREA);
  if (!KSEG0(areaPtr) || !ram.ok(areaPtr, 0x3c)) return null;
  const root = ram.u32(areaPtr + 4);
  // ram.ok, not just KSEG0: a 4 MB snapshot ends at 0x80400000, and a stale
  // pointer above that used to throw out of the read instead of reading "no".
  if (!KSEG0(root) || !ram.ok(root, 0x18)) return null;
  if ((ram.s16(root) & 0xffff) !== 0x001) return null;

  const out: AreaDisplayList[] = [];
  const visited = new Set<number>();

  const vec = (at: number): number[] =>
    ram.ok(at, 6) ? [ram.s16(at), ram.s16(at + 2), ram.s16(at + 4)] : [0, 0, 0];
  const walk = (node: number, depth: number, parent: Mat4 | undefined): void => {
    if (!KSEG0(node) || !ram.ok(node, 0x18)) return;
    if (visited.has(node) || visited.size > 20000 || depth > 40) return;
    visited.add(node);

    const type = ram.s16(node) & 0xffff;
    const flags = ram.s16(node + 2) & 0xffff;
    if (type === TYPE_OBJECT) return; // dynamic objects: not terrain
    if (ram.ok(node, WALLS_TAG_AT + 4) && ram.u32(node + WALLS_TAG_AT) === WALLS_TAG) return; // ours
    if (!(flags & 1)) return; // GRAPH_RENDER_ACTIVE
    if (type === 0x00b && !showsUpClose(ram.s16(node + 0x14), ram.s16(node + 0x16))) return;
    let place = parent;
    if (type === 0x015) place = under(rotateXyz(vec(node + 0x18), vec(node + 0x1e)), parent);
    else if (type === 0x016 || type === 0x019 || type === 0x01a) {
      place = under(rotateXyz(vec(node + 0x18), [0, 0, 0]), parent);
    } else if (type === 0x017) place = under(rotateXyz([0, 0, 0], vec(node + 0x18)), parent);
    else if (type === 0x01c && ram.ok(node + 0x18, 4)) place = scaledBy(ram.f32(node + 0x18), parent);

    if (DL_TYPES.has(type)) {
      const dl = ram.u32(node + 0x14);
      if (dl !== 0) out.push({ addr: dl, layer: (flags >> 8) & 0xff, ...(place && { place }) });
    }

    const first = ram.u32(node + 0x10); // children
    if (!KSEG0(first)) return;
    let child = first;
    for (let i = 0; i < 1024; i++) {
      walk(child, depth + 1, place);
      child = ram.u32(child + 8); // next sibling (circular)
      if (child === first || !KSEG0(child)) break;
    }
  };
  walk(root, 0, undefined);
  return withoutRepeats(out);
}

const IDENTITY = rotateXyz([0, 0, 0], [0, 0, 0]);

/** A node's own matrix under its parent's; undefined while nothing moves. */
export function under(own: Mat4, parent: Mat4 | undefined): Mat4 | undefined {
  if (own.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-9)) return parent;
  return parent ? multiply(own, parent) : own;
}

export function scaledBy(s: number, parent: Mat4 | undefined): Mat4 | undefined {
  return s === 1 || !Number.isFinite(s) ? parent : scaled(parent ?? IDENTITY, [s, s, s]);
}

/** DFS the current area's graph for the first node of `type` whose struct is
 * at least `size` bytes readable. Shared by the background/perspective node
 * lookups; returns the node address or null. */
export function findNodeOfType(ram: Ram, type: number, size: number): number | null {
  if (!ram.ok(US_GCURRENT_AREA, 4)) return null;
  const areaPtr = ram.u32(US_GCURRENT_AREA);
  if (!KSEG0(areaPtr) || !ram.ok(areaPtr, 0x3c)) return null;
  const root = ram.u32(areaPtr + 4);
  // ram.ok, not just KSEG0: a 4 MB snapshot ends at 0x80400000, and a stale
  // pointer above that used to throw out of the read instead of reading "no".
  if (!KSEG0(root) || !ram.ok(root, 0x18)) return null;
  if ((ram.s16(root) & 0xffff) !== 0x001) return null;

  const visited = new Set<number>();
  const walk = (node: number, depth: number): number | null => {
    if (!KSEG0(node) || !ram.ok(node, Math.max(size, 0x18))) return null;
    if (visited.has(node) || visited.size > 20000 || depth > 40) return null;
    visited.add(node);
    const nodeType = ram.s16(node) & 0xffff;
    if (nodeType === type) return node;
    if (nodeType === TYPE_OBJECT) return null;
    const first = ram.u32(node + 0x10);
    if (!KSEG0(first)) return null;
    let child = first;
    for (let i = 0; i < 1024; i++) {
      const found = walk(child, depth + 1);
      if (found !== null) return found;
      child = ram.u32(child + 8);
      if (child === first || !KSEG0(child)) break;
    }
    return null;
  };
  return walk(root, 0);
}

export interface BackgroundNode {
  /** GraphNodeFunc (geo_skybox_main for textured skies; 0 = solid color). */
  func: number;
  /** Skybox id when func is set, else an RGBA5551 fill color. */
  background: number;
}

/** Find the area's GEO_BACKGROUND node (struct GraphNodeBackground: FnGraphNode
 * at +0x14, s32 background at +0x18). Returns null when the snapshot has no
 * loaded area or the graph carries no background node. */
export function findBackgroundNode(ram: Ram): BackgroundNode | null {
  const node = findNodeOfType(ram, TYPE_BACKGROUND, 0x1c);
  if (node === null) return null;
  return { func: ram.u32(node + 0x14), background: ram.u32(node + 0x18) };
}

export interface PerspectiveNode {
  /** Vertical field of view in degrees. */
  fov: number;
  /** Near / far clipping planes (world units). */
  near: number;
  far: number;
}

/** Find the GEO_CAMERA_FRUSTUM node (struct GraphNodePerspective: FnGraphNode,
 * s32 unused @+0x18, f32 fov @+0x1C, s16 near @+0x20, s16 far @+0x22).
 * Values are sanity-checked — a garbage read returns null so callers fall
 * back to the vanilla defaults instead of nonsense planes. */
export function findPerspectiveNode(ram: Ram): PerspectiveNode | null {
  const node = findNodeOfType(ram, TYPE_PERSPECTIVE, 0x24);
  if (node === null) return null;
  const fov = ram.f32(node + 0x1c);
  const near = ram.s16(node + 0x20);
  const far = ram.s16(node + 0x22);
  if (!Number.isFinite(fov) || fov <= 1 || fov >= 179) return null;
  if (near <= 0 || far <= near) return null;
  return { fov, near, far };
}
