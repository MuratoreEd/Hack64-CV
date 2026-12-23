// The objects a ROM's area places, as they look before anything has happened:
// each with its model, the first frame of its animation and its size.
//
// Nothing runs a ROM, so there is no object to ask. Instead each placement is
// written into the stand-in RDRAM the way the game would have it (a struct
// Object, its model as graph nodes) and handed to objectPieces, the walk that
// draws a running game's objects.
//
// A behaviour's script says most of how its object looks (behavior.ts); the
// rest its C code does, which isn't read. LOOKS has what that code does for
// the original game's objects, by behaviour address, from decomp's
// src/game/behaviors. An object a hack brings of its own shows up as its
// script alone has it.

import type { Ram } from "../gfx/ram";
import { resolveAddr } from "../gfx/ram";
import type { StillPiece } from "../gfx/frame/frame";
import { objectPieces } from "../gfx/frame/objects";
import { multiply, rotateZxy } from "../gfx/frame/matrix";
import type { Mat4 } from "../gfx/frame/state";
import { readBehaviorLook, type BehaviorLook, type SegmentLookup } from "./behavior";
import { walkGeoLayout, type GeoNode } from "./geo";
import type { RomLevel } from "./levelScript";

export interface PlacedObject {
  model: number;
  behavior: number;
  behParams: number;
  pos: { x: number; y: number; z: number };
  /** Pitch, yaw, roll, 0x10000 a turn. */
  angle: readonly number[];
}

/** The floor below a point, in world units; null: none. */
export type FloorFinder = (x: number, y: number, z: number) => number | null;

/** An object another one puts somewhere around it. */
interface Spawn {
  model: number;
  behavior: number;
  /** Relative to the one that spawns it, turned with it. */
  at: readonly number[];
  params?: number;
  scale?: number;
  /** Its own angles, instead of its parent's. */
  angle?: readonly number[];
  /** Put down on the floor, or not there at all without one. */
  onFloor?: boolean;
}

/** What an object's C code makes of its looks. */
interface Look {
  hidden?: boolean;
  scale?: number | readonly [number, number, number];
  animState?: number;
  animation?: number;
  graphYOffset?: number;
  /** Raises the object itself. */
  up?: number;
  model?: number;
  spawns?: Spawn[];
}

const MODEL = {
  capSwitchBase: 0x56,
  boo: 0x54,
  pokeyHead: 0x54,
  pokeyPart: 0x55,
  wigglerBody: 0x58,
  yellowCoin: 0x74,
  breakableBox: 0x81,
  goomba: 0xc0,
  seaweed: 0xc1,
  checkerboard: 0xca,
  purpleSwitch: 0xcf,
};

const BHV = {
  mrIBody: 0x1300008c,
  capSwitchBase: 0x130001ac,
  coinFormationSpawn: 0x130008d0,
  checkerboardPart: 0x13001b88,
  ghostHuntBoo: 0x13002804,
  seaweed: 0x13003134,
  pokeyPart: 0x13004668,
  goomba: 0x1300472c,
  wigglerBody: 0x130048e0,
};

/** Children that are there but not to be seen (yet). */
const UNSEEN_CHILDREN = new Set([
  0x1300142c, // bhvPiranhaPlantBubble: only while it sleeps
  0x13000888, // bhvCoinInsideBoo
]);

const sin = (a: number): number => Math.sin((a * Math.PI) / 0x8000);
const cos = (a: number): number => Math.cos((a * Math.PI) / 0x8000);

/** spawn_coin_in_formation. The third byte of the parameters marks coins
 * already collected. */
function coinFormation(params: number): Spawn[] {
  const kind = (params >>> 16) & 0xff;
  const collected = (params >>> 8) & 0xff;
  const arrow = [[0, -150], [0, -50], [0, 50], [0, 150], [-50, 100], [-100, 50], [50, 100], [100, 50]];
  const out: Spawn[] = [];
  for (let i = 0; i < 8; i++) {
    if (collected & (1 << i)) continue;
    let at: number[] = [0, 0, 0];
    let onFloor = true;
    switch (kind & 7) {
      case 0: // a line along the ground
        if (i > 4) continue;
        at = [0, 0, 160 * (i - 2)];
        break;
      case 1: // a line going up
        if (i > 4) continue;
        at = [0, 128 * i, 0];
        onFloor = false;
        break;
      case 2: // a ring on the ground
        at = [sin(i << 13) * 300, 0, cos(i << 13) * 300];
        break;
      case 3: // a ring standing up
        at = [cos(i << 13) * 200, sin(i << 13) * 200 + 200, 0];
        onFloor = false;
        break;
      case 4:
        at = [arrow[i][0], 0, arrow[i][1]];
        break;
    }
    if (kind & 0x10) onFloor = false; // flying
    out.push({ model: MODEL.yellowCoin, behavior: BHV.coinFormationSpawn, at: at.map(Math.trunc), onFloor });
  }
  return out;
}

/** bhv_goomba_triplet_spawner_update. */
function goombaGroup(params: number): Spawn[] {
  const kind = (params >>> 16) & 0xff;
  const step = Math.trunc(0x10000 / (((kind & 0xfc) >> 2) + 3));
  const out: Spawn[] = [];
  for (let angle = 0, flag = 0x100; angle < 0xffff; angle += step, flag <<= 1) {
    if (params & flag) continue; // killed for good
    out.push({
      model: MODEL.goomba,
      behavior: BHV.goomba,
      at: [Math.trunc(500 * cos(angle)), 0, Math.trunc(500 * sin(angle))],
      params: (kind & 3) << 16,
    });
  }
  return out;
}

const seaweed = (yaw: number, pitch: number, roll: number, scale: number): Spawn => ({
  model: MODEL.seaweed, behavior: BHV.seaweed, at: [0, 0, 0], angle: [pitch, yaw, roll], scale,
});

const hidden = (): Look => ({ hidden: true });
const shown = (scale?: number): (() => Look) => () => ({ hidden: false, scale });
const size = (scale: number): (() => Look) => () => ({ scale });
const purpleSwitch = (): Look => ({ scale: 1.5, model: MODEL.purpleSwitch });

/** By behaviour (US): what its code does, given the object's second
 * behaviour parameter and all four. */
const LOOKS = new Map<number, (param: number, params: number) => Look>([
  [0x13000054, (p) => ({ scale: p + 1 })], // bhvMrI
  [0x130001cc, (p) => ({ // bhvCapSwitch
    scale: 0.5, animState: p, up: 71,
    spawns: [{ model: MODEL.capSwitchBase, behavior: BHV.capSwitchBase, at: [0, -71, 0], scale: 0.5 }],
  })],
  [0x130001f4, () => ({ animation: 5 })], // bhvKingBobomb
  [0x13000528, size(2)], // bhvChuckya
  [0x130005b4, (p) => (p === 1 ? { scale: 1.5 } : {})], // bhvRotatingPlatform
  [0x130008ec, (_, params) => ({ spawns: coinFormation(params) })], // bhvCoinFormation
  [0x13000dd8, hidden], // bhvWaterMist2: lies on the water, which only a game draws
  [0x13001468, purpleSwitch], // bhvFloorSwitchAnimatesObject
  [0x13001478, purpleSwitch], // bhvFloorSwitchGrills
  [0x13001484, purpleSwitch], // bhvFloorSwitchHardcodedModel
  [0x130014ac, purpleSwitch], // bhvFloorSwitchHiddenObjects
  [0x130014bc, hidden], // bhvHiddenObject: until its switch is pressed
  [0x130014e0, (p) => ({ animState: 1, scale: p === 3 ? 1.5 : 1 })], // bhvBreakableBox
  [0x13001548, size(2)], // bhvHeaveHo
  [0x13001650, () => ({ scale: 0.5, model: MODEL.breakableBox })], // bhvJumpingBox
  [0x13001850, () => ({ animation: 12 })], // bhvBowser: idle
  [0x13001b70, (p, params) => { // bhvCheckerboardElevatorGroup
    const big = (params >>> 24) & 1;
    const apart = big ? 235 : 145;
    return {
      spawns: [0, 1].map((i) => ({
        model: MODEL.checkerboard, behavior: BHV.checkerboardPart, params: big << 24,
        at: [0, i * (p || 65) * 10, i ? apart : -apart],
      })),
    };
  }],
  [BHV.checkerboardPart, (_, params) => ({ scale: params >>> 24 ? [1.2, 2, 1.2] : [0.7, 1.5, 0.7] })],
  [0x13002250, (p) => ({ scale: 2, animState: p <= 2 ? p : 3 })], // bhvExclamationBox
  [0x13002558, hidden], // bhvPurpleSwitchHiddenBoxes
  [0x13002568, size(3)], // bhvBlueCoinSwitch
  [0x13002588, hidden], // bhvHiddenBlueCoin
  [0x130026d4, size(2)], // bhvBooInCastle
  [0x13002710, size(2)], // bhvBooWithCage
  [0x13002768, size(3)], // bhvBalconyBigBoo
  [0x1300277c, size(3)], // bhvMerryGoRoundBigBoo
  [0x13002790, size(3)], // bhvGhostHuntBigBoo
  [0x130027d0, () => ({ // bhvCourtyardBooTriplet
    spawns: [[0, 50, 0], [210, 110, 210], [-210, 70, -210]].map((at) => ({
      model: MODEL.boo, behavior: BHV.ghostHuntBoo, at,
    })),
  })],
  [0x13002bb8, size(2)], // bhvWhompKingBoss
  [0x13003158, () => ({ // bhvSeaweedBundle
    spawns: [
      seaweed(14523, 5500, 9600, 1),
      seaweed(41800, 6102, 0, 0.8),
      seaweed(40500, 8700, 4100, 0.8),
      seaweed(57236, 9500, 0, 1.2),
    ],
  })],
  [0x130033ec, hidden], // bhvHoot: until he is woken
  [0x13003694, hidden], // bhvBigBullyWithMinions: until they're gone
  [0x130039a0, hidden], // bhvMoneybag: poses as a coin
  [0x13003ce4, () => ({ scale: 0.4, graphYOffset: 72 })], // bhvSnowmansBottom
  [0x13003d0c, size(0.7)], // bhvSnowmansHead
  [0x130040ec, hidden], // bhvHidden1Up
  [0x13004148, hidden], // bhvHidden1UpInPole
  [0x13004370, size(2.5)], // bhvMantaRay
  [0x13004580, (p) => (p === 4 ? { scale: 0.8 } : p >= 2 ? { scale: 3 } : {})], // bhvKoopa
  [0x13004634, () => ({ // bhvPokey: its head, then its body
    spawns: [0, 1, 2, 3, 4].map((i) => ({
      model: i === 0 ? MODEL.pokeyHead : MODEL.pokeyPart,
      behavior: BHV.pokeyPart, at: [0, 480 - 120 * i, 0], scale: 3,
    })),
  })],
  [BHV.pokeyPart, () => ({ graphYOffset: 66 })],
  [0x13004698, size(1)], // bhvSwoop: grows as Mario comes near
  [BHV.goomba, (p) => ({ scale: [1.5, 3.5, 0.5][p & 3] ?? 1.5 })],
  [0x13004770, (_, params) => ({ spawns: goombaGroup(params) })], // bhvGoombaTripletSpawner
  // These three hide until Mario is near; a picture is better with them.
  [0x1300478c, shown()], // bhvChainChomp
  [0x13004898, () => ({ // bhvWigglerHead, its body trailing straight behind
    hidden: false,
    spawns: [1, 2, 3].map((i) => ({ model: MODEL.wigglerBody, behavior: BHV.wigglerBody, at: [0, 0, -140 * i] })),
  })],
  [0x13004954, hidden], // bhvCameraLakitu: only in the intro
  [0x13005120, (p, params) => ({ hidden: false, scale: params >>> 16 === 1 || p === 1 ? 2 : 0.5 })], // bhvFirePiranhaPlant
  [0x13005440, () => ({ scale: [1, 1.5, 1] })], // bhvClamShell
]);

const TYPE_DISPLAY_LIST = 0x01b;
/** Room for one graph node of any kind objectPieces reads. */
const NODE_SIZE = 0x28;
const OBJECT_SIZE = 0x260;
/** How much memory placeObjects writes in. */
export const OBJECT_SCRATCH = 0x80000;

const RENDER_ACTIVE = 0x01;
const RENDER_BILLBOARD = 0x04;
const RENDER_HAS_ANIMATION = 0x20;

export interface ObjectModels {
  pieces: StillPiece[];
  /** How many objects are drawn. */
  count: number;
}

/**
 * The display lists of every object in `placed`, seen through `camera`.
 * `ram` and `segs` hold the area as buildRomAreaModel sets it up, with
 * OBJECT_SCRATCH bytes at `scratch` (KSEG0) to work in.
 */
export function placeObjects(
  placed: readonly PlacedObject[],
  area: {
    ram: Ram;
    segs: number[];
    scratch: number;
    models: RomLevel["models"];
    segment: SegmentLookup;
    findFloor: FloorFinder | null;
  },
  camera: Mat4,
): ObjectModels {
  const { ram, segs, scratch, models, segment, findFloor } = area;
  const mem = new DataView(ram.bytes.buffer, ram.bytes.byteOffset, ram.bytes.byteLength);
  const at = (addr: number): number => addr & 0x1fffffff;
  const out: ObjectModels = { pieces: [], count: 0 };
  let free = scratch + OBJECT_SIZE;
  const end = scratch + OBJECT_SCRATCH;

  /** A model as graph nodes: the address of its first, 0 when it has none. */
  const graphs = new Map<number, number>();
  const graphOf = (id: number): number => {
    let root = graphs.get(id);
    if (root === undefined) graphs.set(id, (root = buildGraph(id)));
    return root;
  };
  const buildGraph = (id: number): number => {
    const m = models.get(id);
    if (!m) return 0;
    const nodes: GeoNode[] =
      m.geo !== undefined
        ? walkGeoLayout(ram, segs, m.geo).nodes
        : [{
            type: TYPE_DISPLAY_LIST, parent: null, dl: m.dl ?? 0, layer: m.layer ?? 1,
            translation: [0, 0, 0], rotation: [0, 0, 0], scale: 1, range: [0, 0], func: 0,
          }];
    if (nodes.length === 0 || free + nodes.length * NODE_SIZE > end) return 0;
    const first = free;
    const addresses = new Map<GeoNode, number>();
    /** Per parent: its children so far, first and last. */
    const children = new Map<GeoNode | null, { first: number; last: number }>();
    for (const n of nodes) {
      const node = free;
      free += NODE_SIZE;
      const o = at(node);
      const vec = (to: number, v: readonly number[]): void => v.forEach((x, i) => mem.setInt16(o + to + i * 2, x));
      mem.setUint16(o, n.type);
      mem.setUint16(o + 2, (n.layer << 8) | RENDER_ACTIVE);
      if (n.type === 0x00b) vec(0x14, n.range);
      else mem.setUint32(o + 0x14, n.type === 0x10c ? n.func : n.dl);
      if (n.type === 0x10c) vec(0x1c, [n.range[0], 0]);
      else if (n.type === 0x01c) mem.setFloat32(o + 0x18, n.scale);
      else if (n.type === 0x017) vec(0x18, n.rotation);
      else vec(0x18, [...n.translation, ...n.rotation]);
      // Siblings go round in a ring; the parent points at the first.
      addresses.set(n, node);
      const before = children.get(n.parent);
      mem.setUint32(o + 8, before?.first ?? node);
      if (before) mem.setUint32(at(before.last) + 8, node);
      else if (n.parent) mem.setUint32(at(addresses.get(n.parent)!) + 0x10, node);
      children.set(n.parent, { first: before?.first ?? node, last: node });
    }
    return first;
  };

  const looks = new Map<number, BehaviorLook | null>();
  const lookOf = (behavior: number): BehaviorLook | null => {
    let l = looks.get(behavior);
    if (l === undefined) looks.set(behavior, (l = behavior ? readBehaviorLook(behavior, segment) : null));
    return l;
  };

  const place = (o: PlacedObject, scale: number | null, depth: number): void => {
    const script = lookOf(o.behavior);
    const code = LOOKS.get(o.behavior)?.((o.behParams >>> 16) & 0xff, o.behParams) ?? {};
    const pos = [o.pos.x, o.pos.y, o.pos.z];
    if (script?.dropToFloor) pos[1] = findFloor?.(pos[0], pos[1] + 200, pos[2]) ?? pos[1];
    script?.move.forEach((d, i) => (pos[i] += d));
    pos[1] += code.up ?? 0;

    const s = code.scale ?? scale ?? script?.scale ?? 1;
    const sizes = typeof s === "number" ? [s, s, s] : s;
    if (!(code.hidden ?? script?.hidden)) {
      const up = code.graphYOffset ?? script?.graphYOffset ?? 0;
      draw(o, code, script, [pos[0], pos[1] + up, pos[2]], sizes);
    }

    if (depth >= 4) return;
    for (const c of script?.children ?? []) {
      if (UNSEEN_CHILDREN.has(c.behavior)) continue;
      if (c.behavior === BHV.mrIBody) {
        // The iris sits on the front of the eye, as big as it is.
        const m = rotateZxy(pos, o.angle);
        const [x, y, z] = [0, 1, 2].map((k) => m[12 + k] + m[8 + k] * 100 * sizes[1]);
        place({ ...o, ...c, behParams: 0, pos: { x, y: y + 100 * sizes[1], z } }, sizes[0], depth + 1);
      } else place({ ...o, ...c, behParams: 0, pos: { x: pos[0], y: pos[1], z: pos[2] } }, null, depth + 1);
    }
    const around = rotateZxy(pos, o.angle);
    for (const c of code.spawns ?? []) {
      const m = multiply(rotateZxy(c.at, [0, 0, 0]), around);
      let y = m[13];
      if (c.onFloor && findFloor) {
        const floor = findFloor(m[12], y + 300, m[14]);
        if (floor === null) continue;
        y = floor;
      }
      place(
        {
          model: c.model, behavior: c.behavior, behParams: c.params ?? 0,
          pos: { x: m[12], y, z: m[14] }, angle: c.angle ?? o.angle,
        },
        c.scale ?? null,
        depth + 1,
      );
    }
  };

  const draw = (
    o: PlacedObject,
    code: Look,
    script: BehaviorLook | null,
    pos: readonly number[],
    scale: readonly number[],
  ): void => {
    const graph = graphOf(code.model ?? script?.model ?? o.model);
    if (graph === 0) return;
    const b = at(scratch);
    ram.bytes.fill(0, b, b + OBJECT_SIZE);
    // An object with animations plays one from its first step on.
    let anim = 0;
    if (script?.animations) {
      const entry = resolveAddr(script.animations, segs) + 4 * (code.animation ?? script.animation);
      if (ram.ok(entry, 4)) anim = resolveAddr(ram.u32(entry), segs);
      if (!ram.ok(anim, 0x18)) anim = 0;
    }
    mem.setUint16(
      b + 0x02,
      RENDER_ACTIVE | (script?.billboard ? RENDER_BILLBOARD : 0) | (anim ? RENDER_HAS_ANIMATION : 0),
    );
    mem.setUint32(b + 0x14, graph);
    o.angle.forEach((a, i) => mem.setInt16(b + 0x1a + i * 2, a));
    pos.forEach((v, i) => mem.setFloat32(b + 0x20 + i * 4, v));
    scale.forEach((v, i) => mem.setFloat32(b + 0x2c + i * 4, v));
    mem.setUint32(b + 0x3c, anim);
    if (anim) mem.setInt16(b + 0x40, Math.max(0, ram.s16(anim + 4)));
    mem.setInt32(b + 0xf0, Math.max(0, code.animState ?? script?.animState ?? 0));
    const pieces = objectPieces(ram, segs, scratch, camera, 0);
    if (pieces.length === 0) return;
    out.count++;
    for (const p of pieces) out.pieces.push({ ...p, object: true });
  };

  for (const o of placed) place(o, null, 0);
  return out;
}
