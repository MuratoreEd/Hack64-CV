// One game frame at a time: apply what changed to the memory mirror, read the
// surface pool, Mario and the objects out of it, and report them — in that
// order, all of one moment, and only what is news.

import { Ram } from "../gfx/ram";
import { parseSurface, type Surface } from "../collision/surface";
import { SURFACE_FLAG_DYNAMIC, SURFACE_OFFSETS, SURFACE_STRUCT_SIZE } from "../collision/constants";
import { MIN_IMAGE, readObjects, readPoolRef, readState, type PoolRef } from "./gameState";
import type { ObjectsMessage, StateMessage } from "./protocol";
import { RamMirror, type RamFrame } from "./ramFrame";

export interface FrameHandlers {
  /** The surface pool changed. `staticsSame`: only object surfaces did; the
   * level's are the very Surface objects of the last call, and come first. */
  onSurfaces(surfaces: Surface[], staticsSame: boolean): void;
  /** Every frame. `coherent` false: read while the game may have been in the
   * middle of something, or with no level loaded (the surfaces are then still
   * the last level's), so not to be held against it. */
  onState(state: StateMessage, coherent: boolean): void;
  /** A copy of the memory (canonical big-endian), after requestSnapshot(). */
  onRdram(bytes: Uint8Array): void;
  /** The active objects in the level, when anything about them changed. `key`
   * is their content as text: equal keys, equal lists. */
  onObjects?(objects: ObjectsMessage, key: string): void;
  /** The frame has been reported in full; the live memory it came from (good
   * only until the next one). */
  onFrame?(mirror: RamMirror, ram: Ram): void;
}

/** How many unfinished frames to let pass before settling for one. */
const SNAPSHOT_PATIENCE = 4;

export class LiveFrames {
  private mirror = new RamMirror();
  private ram: Ram | null = null;
  // Wall-classification cutoff for parsing (CollisionProfile.wallThreshold).
  // Detected live: when the verdict changes the pool is re-classified at once
  // rather than waiting for it to change.
  private wallThreshold: number | undefined;
  private pool: PoolRef | null = null;
  private surfaces: Surface[] = [];
  /** How many of `surfaces` are the level's: they are loaded once and come
   * first; the objects' are rewritten behind them every frame. */
  private statics = 0;
  /** The pool bytes `surfaces` was parsed from. */
  private parsed = new Uint8Array(0);
  private objectsKey = "";
  private wantSnapshot = false;
  private snapshotWaited = 0;

  constructor(private handlers: FrameHandlers) {}

  /** Forget everything: another bridge, or the same one from the start. */
  reset(): void {
    this.mirror = new RamMirror();
    this.ram = null;
    this.pool = null;
    this.surfaces = [];
    this.statics = 0;
    this.parsed = new Uint8Array(0);
    this.objectsKey = "";
  }

  get hasPool(): boolean {
    return this.pool !== null;
  }

  get rawPool(): { buffer: ArrayBuffer; count: number; base: number } | null {
    if (!this.pool) return null;
    return { buffer: this.parsed.slice().buffer, count: this.pool.count, base: this.pool.base };
  }

  requestSnapshot(): void {
    this.wantSnapshot = true;
    this.snapshotWaited = 0;
  }

  setWallThreshold(threshold: number): void {
    if (threshold === this.wallThreshold) return;
    this.wallThreshold = threshold;
    if (!this.pool) return;
    this.parse(0);
    this.handlers.onSurfaces(this.surfaces, false);
  }

  take(frame: RamFrame): void {
    if (!this.mirror.apply(frame)) return;
    const bytes = this.mirror.bytes;
    if (bytes.length < MIN_IMAGE) return;
    if (this.ram?.bytes !== bytes) this.ram = new Ram(bytes);
    const ram = this.ram;
    const inLevel = this.takePool(ram);
    this.handlers.onState(readState(ram), this.mirror.coherent && inLevel);
    if (this.handlers.onObjects) {
      const objects = readObjects(ram);
      const key = JSON.stringify(objects);
      if (key !== this.objectsKey) {
        this.objectsKey = key;
        this.handlers.onObjects(objects, key);
      }
    }
    // A finished frame if one comes along soon; some engines never show one.
    if (this.wantSnapshot && (this.mirror.coherent || ++this.snapshotWaited > SNAPSHOT_PATIENCE)) {
      this.wantSnapshot = false;
      this.handlers.onRdram(bytes.slice());
    }
    this.handlers.onFrame?.(this.mirror, ram);
  }

  /** Bring `surfaces` up to date with the pool, parsing as little as the
   * change allows. False when the memory holds none right now. */
  private takePool(ram: Ram): boolean {
    const ref = readPoolRef(ram);
    if (!ref) return false; // mid-load: keep the last good one
    const was = this.pool;
    const size = ref.count * SURFACE_STRUCT_SIZE;
    const moved = !was || was.base !== ref.base || was.count !== ref.count;
    if (!moved && !this.mirror.changed(ref.base, size)) return true;
    const at = (ref.base & 0x1fffffff) >>> 0;
    const now = size > 0 ? this.mirror.bytes.subarray(at, at + size) : new Uint8Array(0);
    const staticSize = this.statics * SURFACE_STRUCT_SIZE;
    const staticsSame =
      !!was && was.base === ref.base && this.statics > 0 && ref.count >= this.statics &&
      sameBytes(now, this.parsed, 0, staticSize) &&
      (ref.count === this.statics || isDynamic(now, this.statics));
    if (staticsSame && !moved && sameBytes(now, this.parsed, staticSize, size)) return true;
    this.pool = ref;
    this.parsed = now.slice();
    this.parse(staticsSame ? this.statics : 0);
    this.handlers.onSurfaces(this.surfaces, staticsSame);
    return true;
  }

  /** Parse the pool from surface `from` on, keeping the ones before it. */
  private parse(from: number): void {
    const { count, base } = this.pool!;
    const view = new DataView(this.parsed.buffer);
    const opts = { baseAddress: base, wallThreshold: this.wallThreshold };
    const out = this.surfaces.slice(0, from);
    for (let i = from; i < count; i++) out.push(parseSurface(view, i * SURFACE_STRUCT_SIZE, i, opts));
    this.surfaces = out;
    if (from === 0) {
      let n = 0;
      while (n < count && !isDynamic(this.parsed, n)) n++;
      this.statics = n;
    }
  }
}

const isDynamic = (pool: Uint8Array, i: number): boolean =>
  (pool[i * SURFACE_STRUCT_SIZE + SURFACE_OFFSETS.flags] & SURFACE_FLAG_DYNAMIC) !== 0;

function sameBytes(a: Uint8Array, b: Uint8Array, from: number, to: number): boolean {
  if (a.length < to || b.length < to) return false;
  for (let i = from; i < to; i++) if (a[i] !== b[i]) return false;
  return true;
}
