// What the game would draw for an object, worked out from the object itself:
// its model's graph nodes and its animation, as rendering_graph_node.c walks
// them. The game skips objects that are off its screen or too far from Mario;
// this is how they are drawn anyway.

import { findNodeOfType, showsUpClose } from "../graph";
import { resolveAddr, type Ram } from "../ram";
import type { StillPiece } from "./frame";
import { billboardAt, multiply, readFloatMatrix, rotateXyz, rotateZxy, scaled } from "./matrix";
import type { Mat4 } from "./state";

const OBJECT_POOL = 0x8033d488;
const OBJECT_COUNT = 240;
const OBJECT_SIZE = 0x260;
const CURRENT_AREA_INDEX = 0x8033baca;

// struct Object / GraphNodeObject offsets.
const OFF = {
  graphFlags: 0x02,
  model: 0x14,
  area: 0x18,
  angle: 0x1a,
  pos: 0x20,
  scale: 0x2c,
  animYTrans: 0x3a,
  anim: 0x3c,
  animFrame: 0x40,
  active: 0x74,
  flags: 0x8c,
  marioDistance: 0x15c,
  drawingDistance: 0x19c,
  animState: 0xf0,
  collision: 0x218,
  transform: 0x21c,
};

const RENDER_ACTIVE = 0x01;
const RENDER_BILLBOARD = 0x04;
const RENDER_INVISIBLE = 0x10;
const RENDER_HAS_ANIMATION = 0x20;

const OBJ_ACTIVE = 0x01;
const OBJ_FAR_AWAY = 0x02;
const OBJ_IN_OTHER_ROOM = 0x08;

/** geo_switch_anim_state (US): the object's own oAnimState picks the case. */
const SWITCH_ANIM_STATE = 0x8029db48;

/** oFlags: drawn by its transform rather than its position and angle. */
const THROW_FROM_TRANSFORM = 1 << 11;

/** Addresses of the current area's objects that are there to be seen. One the game has
 * hidden on purpose is left out; one it dropped for being far away or in
 * another room is not. */
export function shownObjects(ram: Ram): number[] {
  const out: number[] = [];
  if (!ram.ok(OBJECT_POOL, OBJECT_COUNT * OBJECT_SIZE)) return out;
  const area = ram.s16(CURRENT_AREA_INDEX);
  for (let i = 0; i < OBJECT_COUNT; i++) {
    const o = OBJECT_POOL + i * OBJECT_SIZE;
    const active = ram.s16(o + OFF.active);
    if (!(active & OBJ_ACTIVE) || ram.s8(o + OFF.area) !== area) continue;
    const gfx = ram.s16(o + OFF.graphFlags);
    if (gfx & RENDER_INVISIBLE) continue;
    if (!(gfx & RENDER_ACTIVE)) {
      // Solid objects are dropped by load_object_collision_model, which
      // leaves no flag, only the distances it went by.
      const tooFar =
        ram.u32(o + OFF.collision) !== 0 &&
        ram.f32(o + OFF.marioDistance) >= ram.f32(o + OFF.drawingDistance);
      if (!tooFar && !(active & (OBJ_FAR_AWAY | OBJ_IN_OTHER_ROOM))) continue;
    }
    if (!ram.ok(ram.u32(o + OFF.model), 0x18)) continue;
    out.push(o);
  }
  return out;
}

/** The screen's tilt (GraphNodeCamera.roll), which billboards share. */
export function cameraRoll(ram: Ram): number {
  const node = findNodeOfType(ram, 0x114, 0x3c);
  return node === null ? 0 : ram.s16(node + 0x38);
}

const enum Anim { none, all, vertical, lateral, still, rotation }

/** The display lists object `o` is made of, each with its model-to-eye
 * matrix. Shadows and lists made by code are left out. */
export function objectPieces(
  ram: Ram,
  segs: readonly number[],
  o: number,
  camera: Mat4,
  roll: number,
): StillPiece[] {
  const out: StillPiece[] = [];
  const vec = (at: number): number[] => [ram.s16(at), ram.s16(at + 2), ram.s16(at + 4)];
  const floats = (at: number): number[] => [ram.f32(at), ram.f32(at + 4), ram.f32(at + 8)];
  const gfx = ram.s16(o + OFF.graphFlags);
  const size = floats(o + OFF.scale);
  const pos = floats(o + OFF.pos);

  let root: Mat4;
  if (ram.u32(o + OFF.flags) & THROW_FROM_TRANSFORM) {
    root = multiply(readFloatMatrix(ram, o + OFF.transform), camera);
  } else if (gfx & RENDER_BILLBOARD) root = billboardAt(camera, pos, roll);
  else root = multiply(rotateZxy(pos, vec(o + OFF.angle)), camera);
  root = scaled(root, size);
  if (!root.every(Number.isFinite)) return out;

  // The animation: per part, (count, first) pairs into a table of values.
  let kind = Anim.none;
  let frame = 0;
  let index = 0;
  let values = 0;
  let stretch = 1;
  const anim = ram.u32(o + OFF.anim);
  if (gfx & RENDER_HAS_ANIMATION && ram.ok(anim, 0x18)) {
    const flags = ram.s16(anim);
    kind = flags & 8 ? Anim.vertical : flags & 16 ? Anim.lateral : flags & 64 ? Anim.still : Anim.all;
    frame = ram.s16(o + OFF.animFrame);
    values = resolveAddr(ram.u32(anim + 0x0c), segs as number[]);
    index = resolveAddr(ram.u32(anim + 0x10), segs as number[]);
    const div = ram.s16(anim + 2);
    if (div !== 0) stretch = ram.s16(o + OFF.animYTrans) / div;
  }
  const next = (): number => {
    if (!ram.ok(index, 4)) return 0;
    const count = ram.u16(index);
    const at = values + 2 * (ram.u16(index + 2) + (frame < count ? frame : count - 1));
    index += 4;
    return ram.ok(at, 2) ? ram.s16(at) : 0;
  };
  const animate = (t: number[]): number[] => {
    if (kind === Anim.none) return [0, 0, 0];
    if (kind !== Anim.rotation) {
      for (let k = 0; k < 3; k++) {
        const used = kind === Anim.all || (kind === Anim.lateral && k !== 1) || (kind === Anim.vertical && k === 1);
        if (used) t[k] += next() * stretch;
        else index += 4;
      }
      kind = Anim.rotation;
    }
    return [next(), next(), next()];
  };

  let budget = 2000;
  const walk = (first: number, m: Mat4, only: number | null, depth: number): void => {
    let node = first;
    for (let i = 0; depth < 32 && budget-- > 0 && ram.ok(node, 0x24); i++) {
      if ((only === null || i === only) && ram.s16(node + 2) & RENDER_ACTIVE) visit(node, m, depth);
      node = ram.u32(node + 8);
      if (node === first) return;
    }
  };
  const visit = (node: number, m: Mat4, depth: number): void => {
    const type = ram.u16(node);
    let own = m;
    let dl = 0;
    let only: number | null = null;
    switch (type) {
      case 0x00b: // level of detail: as seen from up close
        if (!showsUpClose(ram.s16(node + 0x14), ram.s16(node + 0x16))) return;
        break;
      case 0x10c: // switch
        // The node belongs to the model, which every object of its kind
        // shares: the case it holds is that of whichever was drawn last (the
        // first one before any was). A ! box's colour is its own to say.
        if (ram.u32(node + 0x14) === SWITCH_ANIM_STATE) {
          only = ram.u32(o + OFF.animState) | 0;
          if (only >= ram.s16(node + 0x1c)) only = 0; // as the game does
        } else only = ram.s16(node + 0x1e);
        break;
      case 0x015: // translate + rotate
        own = multiply(rotateXyz(vec(node + 0x18), vec(node + 0x1e)), m);
        dl = ram.u32(node + 0x14);
        break;
      case 0x016: // translate
        own = multiply(rotateXyz(vec(node + 0x18), [0, 0, 0]), m);
        dl = ram.u32(node + 0x14);
        break;
      case 0x017: // rotate
        own = multiply(rotateXyz([0, 0, 0], vec(node + 0x18)), m);
        dl = ram.u32(node + 0x14);
        break;
      case 0x019: { // animated part
        const t = vec(node + 0x18);
        const r = animate(t);
        own = multiply(rotateXyz(t, r), m);
        dl = ram.u32(node + 0x14);
        break;
      }
      case 0x01a: // billboard
        own = scaled(billboardAt(m, vec(node + 0x18), roll), size);
        dl = ram.u32(node + 0x14);
        break;
      case 0x01b: // display list
        dl = ram.u32(node + 0x14);
        break;
      case 0x01c: { // scale
        const s = ram.f32(node + 0x18);
        own = scaled(m, [s, s, s]);
        dl = ram.u32(node + 0x14);
        break;
      }
    }
    if (dl !== 0) out.push({ addr: dl, layer: (ram.u16(node + 2) >> 8) & 0xff, eye: own });
    const children = ram.u32(node + 0x10);
    if (children !== 0) walk(children, own, only, depth + 1);
  };
  // The model hangs under the object without being its child.
  walk(ram.u32(o + OFF.model), root, 0, 0);
  // Whatever hangs under the object itself (Mario's or a held object's parts).
  const extra = ram.u32(o + 0x10);
  if (extra !== 0) walk(extra, root, null, 0);
  return out;
}


