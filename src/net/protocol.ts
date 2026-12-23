// Wire protocol shared by the bridge (Node) and the viewer (browser).
// Kept dependency-free so the bridge can `import type` it (erased at runtime).
//
// The game itself travels as binary messages (ramFrame.ts): the memory pages
// that changed, once per game frame. The viewer keeps a copy of the memory and
// reads everything out of it (gameState.ts), in the shapes described here.
// The rest is JSON.

export const BRIDGE_DEFAULT_PORT = 8081;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Mario and the level, this frame (readState), including the oracle pointers
 * for validating our reimplemented collision queries against the game's own
 * results. */
export interface StateMessage {
  type: "state";
  level: number;
  area: number;
  pos: Vec3;
  /** KSEG0 addresses of the surfaces the game currently has Mario on/against
   * (0 if none). Compared against our findFloor/findCeil/findWall in P2. */
  floorAddr: number;
  ceilAddr: number;
  wallAddr: number;
  floorHeight: number;
  ceilHeight: number;
  surfaceCount: number;
  /** The area is a slide (its terrain type): any slope is slippery. */
  slide?: boolean;
}

/** Whether the bridge currently has Project64. Sent on connect and whenever it
 * changes: the packaged exe serves the viewer before the emulator is running
 * (and after it closes), and otherwise a viewer that connected then would see
 * "connected" and no data, with nothing to say why. */
export interface BridgeMessage {
  type: "bridge";
  attached: boolean;
  /** When not attached: what the bridge is waiting for, in plain words. */
  detail: string;
}

/** One live object slot: `[slot, behavior, x, y, z, behParams, model,
 * interact, gfxFlags, collision?]`. `behavior` is the KSEG0 address of the object's
 * behaviour script (Object.behavior), the position is in world units,
 * `behParams` is the raw u32 (oBehParams). `model` is the graph node attached
 * to it (header.gfx.sharedChild, KSEG0; 0 = none), `gfxFlags` whether that is
 * drawn at all (header.gfx.node.flags, GRAPH_RENDER_*), `interact` its
 * oInteractType — what it looks like and what touching it does, to tell a
 * fake star from a real one. */
export type ObjectRecord = [
  number, number, number, number, number, number, number?, number?, number?,
  ObjectCollisionInfo?,
];

/** What a solid object (o->collisionData set) needs for the viewer to load
 * its collision the way the game does, for objects far from Mario too (the
 * game only loads it within oCollisionDistance). Exact f32 values. */
export interface ObjectCollisionInfo {
  /** o->collisionData (KSEG0): the model, in RDRAM. */
  d: number;
  /** oPosX/Y/Z. */
  p: [number, number, number];
  /** oFaceAnglePitch/Yaw/Roll, as s16. */
  a: [number, number, number];
  /** header.gfx.scale. */
  s: [number, number, number];
  /** o->transform (16 f32, row-major) once the game has built it
   * (header.gfx.throwMatrix set), else null. */
  m: number[] | null;
  /** oCollisionDistance: how near Mario must be for the game to load it. */
  r: number;
}

/** The active objects in gObjectPool (readObjects). The viewer picks out stars and red coins by behaviour script
 * (src/objects/collectibles.ts). */
export interface ObjectsMessage {
  type: "objects";
  /** gCurrCourseNum — which course's star names apply. */
  course: number;
  /** gCurrActNum (1-6; 0 outside the main courses) — which of the level's
   * act-specific objects the game loaded. */
  act: number;
  /** sSegmentTable[0x13]: physical offset of the behaviour-script segment, to
   * turn `behavior` back into the segmented address a behaviour is known by. */
  behaviorBase: number;
  /** gLoadedGraphNodes[MODEL_STAR]: the graph node a star is drawn with, to
   * recognise an object that only looks like one. 0 when unknown. */
  starModel?: number;
  objects: ObjectRecord[];
}

/** Bytes of the cartridge ROM, read out of the emulator's memory (answer to
 * a RomRequestMessage). The level's object placements can live only there. */
export interface RomMessage {
  type: "rom";
  offset: number;
  length: number;
  /** base64 of `length` bytes; empty when the bridge can't provide them (no
   * ROM image found in the emulator, or the range is outside it). */
  base64: string;
}

/** How drawing walls in the game is going, to the viewer that asked for it, on
 * change. `off` only when another viewer has taken over. */
export interface WallsStatus {
  type: "walls";
  /** off; looking for memory nothing uses; ready, with nothing to draw for
   * the level the game is in; drawing; given up (see `detail`). */
  state: "off" | "searching" | "waiting" | "on" | "failed";
  /** When failed: why, in plain words. */
  detail: string;
  /** Pieces drawn, and pieces there are. */
  shown: number;
  total: number;
}

/** What became of a TeleportMessage. */
export interface TeleportResult {
  type: "teleport";
  id: number;
  ok: boolean;
  /** When not: why, a sentence in plain words. */
  detail: string;
  /** Where Mario was before, to put him back (when ok). */
  from: Vec3 | null;
}

export type ServerMessage = BridgeMessage | RomMessage | WallsStatus | TeleportResult;

/** A RamFrame has been taken in. The bridge keeps few of them on the way at
 * once, so a viewer that is busy is sent the newest state when it is ready
 * rather than a queue of old ones. */
export interface AckMessage {
  type: "ack";
  seq: number;
}

/** Ask the bridge for a range of the ROM (RomMessage). */
export interface RomRequestMessage {
  type: "rom";
  offset: number;
  length: number;
}

/** Flat pieces of wall in one colour: twelve whole numbers each, x, y, z of
 * four corners in order round the edge, in the game's world units. */
export interface WallGroup {
  /** 0xRRGGBB. */
  color: number;
  quads: number[];
}

/** Draw these walls inside the game, in this level and area; or, `on` false,
 * stop. A shape and a colour is all a viewer can say: where in the game's
 * memory anything goes, and what is written there, is the bridge's business.
 * The walls go away when the viewer that asked for them does. */
export interface WallsMessage {
  type: "walls";
  on: boolean;
  level: number;
  area: number;
  groups: WallGroup[];
}

/** Put Mario down here (world units), if the game is in this level and area
 * and he can be moved right now. Answered with a TeleportResult. */
export interface TeleportMessage {
  type: "teleport";
  /** Comes back in the answer. */
  id: number;
  level: number;
  area: number;
  pos: Vec3;
}

export type ClientMessage = AckMessage | RomRequestMessage | WallsMessage | TeleportMessage;
