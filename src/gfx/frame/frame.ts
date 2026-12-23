// From a finished frame's memory to its scene: find the display list the game
// has just written, find the camera it was drawn with, and run it.

import { collectAreaDisplayLists, findNodeOfType, type AreaDisplayList } from "../graph";
import type { LevelSource } from "../level";
import { Ram, readSegmentTable, resolveAddr } from "../ram";
import { FrameInterpreter } from "./interpret";
import { cameraRoll, objectPieces, shownObjects } from "./objects";
import { LAYER_RENDER_MODE } from "./material";
import { identity, isRigid, multiply, readFixedMatrix, readFloatMatrix, sameMatrix, rotateXyz } from "./matrix";
import { FrameVertices, type FrameScene, type Mat4 } from "./state";

// gGlobalTimer, gDisplayListHead and gGfxPools[2] (US), as in
// bridge/src/frameWatch.ts: this frame's list starts its pool.
const TIMER = 0x8032d5d4;
const LIST_HEAD = 0x8033b06c;
const POOLS = [0x80207d00, 0x80214550];
const POOL_SIZE = 0xc800;

/** GRAPH_NODE_TYPE_CAMERA, functional. matrixPtr at +0x34. */
const TYPE_CAMERA = 0x114;

/** The frame's list, or null when the engine doesn't keep it where SM64 does
 * (or the memory was not read between frames). */
export function findFrameList(ram: Ram): { start: number; head: number; end: number } | null {
  if (!ram.ok(LIST_HEAD, 4)) return null;
  const start = POOLS[ram.u32(TIMER) & 1];
  const head = ram.u32(LIST_HEAD);
  if (head <= start + 16 || head > start + POOL_SIZE || head & 7) return null;
  if (ram.u32(head - 8) >>> 24 !== 0xb8) return null;
  return { start, head, end: start + POOL_SIZE };
}

/** The matrix the level itself is drawn through. The camera's graph node
 * points at the matrix the game worked out; the list holds the version the
 * RSP was given, which is the exact one. */
export function findCamera(ram: Ram, list: { start: number; head: number }): Mat4 | null {
  const node = findNodeOfType(ram, TYPE_CAMERA, 0x3c);
  const at = node === null ? 0 : ram.u32(node + 0x34);
  const wanted = at >= 0x80000000 && ram.ok(at, 64) ? readFloatMatrix(ram, at) : null;
  let first: Mat4 | null = null;
  let perspective = false;
  for (let pc = list.start; pc < list.head; pc += 8) {
    const w0 = ram.u32(pc);
    if (w0 >>> 24 !== 0x01) continue;
    const m = ram.u32(pc + 4);
    const addr = m >>> 24 >= 0x80 ? m : (0x80000000 | m) >>> 0;
    if (!ram.ok(addr, 64)) continue;
    const how = (w0 >>> 16) & 0xff;
    const mtx = readFixedMatrix(ram, addr);
    if (how & 1) {
      // A multiply only rolls the screen.
      if (how & 2) perspective = Math.abs(mtx[11]) > 1e-6;
      continue;
    }
    if (!perspective || !isRigid(mtx)) continue;
    if (wanted && sameMatrix(mtx, wanted)) return mtx;
    first ??= mtx;
  }
  return wanted && isRigid(wanted) ? wanted : first;
}

/** Interpret the frame the memory holds. Null when it holds none. */
export function interpretFrame(ram: Ram, vertices?: FrameVertices): FrameScene | null {
  const list = findFrameList(ram);
  if (!list) return null;
  const camera = findCamera(ram, list);
  const run = new FrameInterpreter(ram, readSegmentTable(ram), {
    camera,
    pool: { base: list.start, end: list.end },
    vertices,
  });
  run.run(list.start);
  return run.scene;
}

/** A display list to draw outside any frame: a piece of the level where the
 * level puts it, or a part of an object with its whole matrix to the eye. */
export interface StillPiece extends AreaDisplayList {
  eye?: Mat4;
  /** Part of an object, not of the level (see FrameDraw.object). */
  object?: boolean;
}

/** Interpret lists the game isn't drawing right now, each as if it had been
 * reached through the camera on its own layer. Needs no camera to place them;
 * `camera` only decides where the light falls. */
export function interpretStill(
  ram: Ram,
  segs: readonly number[],
  pieces: readonly StillPiece[],
  camera: Mat4,
  vertices?: FrameVertices,
): FrameScene {
  const run = new FrameInterpreter(ram, segs, { camera, vertices });
  for (const layer of [...new Set(pieces.map((p) => p.layer))].sort((a, b) => a - b)) {
    for (const p of pieces) {
      if (p.layer !== layer) continue;
      const mode = LAYER_RENDER_MODE[layer] ?? LAYER_RENDER_MODE[1];
      run.assumeWorld(mode, p.eye ?? (p.place ? multiply(p.place, camera) : camera));
      const from = run.scene.draws.length;
      run.run(p.addr, run.addressOf(p.addr));
      if (p.object) for (let i = from; i < run.scene.draws.length; i++) run.scene.draws[i].object = true;
    }
  }
  return run.scene;
}

/** What is in the level but not in a frame: the rooms Mario isn't in, and the
 * objects off the game's screen or too far from him. */
export interface Unseen {
  /** The same scene as long as the rooms are the same ones. */
  rooms: FrameScene | null;
  objects: FrameScene | null;
}

export class UnseenFinder {
  private rooms: FrameScene | null = null;
  private roomsKey = "";
  private readonly vertices = new FrameVertices();

  /** Interpret what `frame`, just made from `ram`, leaves out. */
  find(ram: Ram, frame: FrameScene): Unseen {
    const { camera } = frame;
    if (!camera) return { rooms: null, objects: null };
    const segs = readSegmentTable(ram);
    const at = (addr: number): number => resolveAddr(addr, segs) >>> 0;
    /** Per list the game drew: where it put it. */
    const drawn = new Map<number, Mat4[]>();
    for (const d of frame.draws) {
      if (d.space !== "world" || d.source === 0) continue;
      const seen = drawn.get(d.source);
      if (seen) seen.push(d.modelview);
      else drawn.set(d.source, [d.modelview]);
    }

    const missing = (collectAreaDisplayLists(ram) ?? []).filter((l) => !drawn.has(at(l.addr)));
    const key = missing.map((l) => `${at(l.addr)}:${l.layer}`).join();
    if (key !== this.roomsKey) {
      this.roomsKey = key;
      this.rooms = missing.length > 0 ? interpretStill(ram, segs, missing, camera) : null;
    }

    const roll = cameraRoll(ram);
    const pieces: StillPiece[] = [];
    for (const o of shownObjects(ram)) {
      const parts = objectPieces(ram, segs, o, camera, roll);
      // One part in the frame, and the game has drawn it.
      const shown = parts.some((p) =>
        drawn.get(at(p.addr))?.some((m) => Math.hypot(m[12] - p.eye![12], m[13] - p.eye![13], m[14] - p.eye![14]) < 2),
      );
      if (!shown) pieces.push(...parts);
    }
    this.vertices.count = 0;
    const objects = pieces.length > 0 ? interpretStill(ram, segs, pieces, camera, this.vertices) : null;
    return { rooms: this.rooms, objects };
  }

  /** Forget the rooms: what they were read from may be gone. */
  reset(): void {
    this.rooms = null;
    this.roomsKey = "";
  }
}

/** A level with no game to draw it: every list where the level puts it. */
export function interpretLevel(source: LevelSource): FrameScene {
  const pieces = source.objects ? [...source.pieces, ...source.objects.pieces] : source.pieces;
  const scene = interpretStill(source.ram, source.segs, pieces, STILL_CAMERA);
  // guPerspective's depth terms; only fog uses them.
  const near = source.perspective?.near ?? 100;
  const far = source.perspective?.far ?? 12800;
  const p = identity();
  p[10] = (near + far) / (near - far);
  p[11] = -1;
  p[14] = (2 * near * far) / (near - far);
  p[15] = 0;
  scene.projection = p;
  return scene;
}

/** The game lights things from beside its camera, so a still needs one:
 * looking a little down and a little sideways. */
export const STILL_CAMERA = rotateXyz([0, 0, 0], [0x0c00, 0x0800, 0]);
