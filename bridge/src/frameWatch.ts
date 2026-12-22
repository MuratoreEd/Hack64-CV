// Read the game's memory once per game frame, at a moment when it holds still.
//
// SM64's loop (game_loop.c): pick the frame's display-list pool from
// gGlobalTimer's low bit, run the level script (objects, Mario, collision),
// build the master display list, end it, then wait for the display and bump
// gGlobalTimer. So the frame is finished, and its memory stays put until the
// next tick, exactly when gDisplayListHead stands just past the list's closing
// commands (gDPFullSync, gSPEndDisplayList) inside this frame's pool. The
// game's work takes the emulator a few milliseconds; it idles the rest of the
// 33 ms frame. Reading then gives surfaces, Mario, objects and the very
// display list that drew them, all of one frame.
//
// Addresses are US; every hack looked at (33 of 34 ROMs) has the same pool
// selection code. Where the pattern never shows (another engine, a level
// loading, the emulator paused mid-frame) memory is still read, just less
// often and marked not coherent.

import { PAGE, encodeRamFrame } from "../../src/net/ramFrame.js";
import type { Rdram } from "./rdram.js";

const US_GLOBAL_TIMER = 0x8032d5d4;
const US_DISPLAY_LIST_HEAD = 0x8033b06c;
/** gGfxPools[2]: buffer (0xC800) + spTask, and how far apart they are. */
const US_GFX_POOLS = 0x80207d00;
const GFX_POOL_STRIDE = 0xc850;
const GFX_POOL_SIZE = 0xc800;

/** With no finished frame for this long, read anyway. */
const STALE_MS = 250;
/** What PageLog compares first, before going page by page. */
const BLOCK = PAGE * 16;
const NOTHING = Buffer.alloc(PAGE);
/** A read that straddled a tick is tried again at once, this often. */
const TRIES = 3;

export interface FrameProbe {
  timer: number;
  head: number;
  /** The frame's display list is finished: nothing moves until the tick. */
  finished: boolean;
}

/** Is the game between finishing a frame and starting the next? */
export function probeFrame(readU32s: (addr: number, count: number) => number[]): FrameProbe {
  const [timer] = readU32s(US_GLOBAL_TIMER, 1);
  const [head] = readU32s(US_DISPLAY_LIST_HEAD, 1);
  const pool = US_GFX_POOLS + (timer & 1) * GFX_POOL_STRIDE;
  let finished = false;
  if (head >= pool + 16 && head <= pool + GFX_POOL_SIZE && head % 8 === 0) {
    const [sync, , end] = readU32s(head - 16, 3);
    finished = sync === 0xe9000000 && end === 0xb8000000;
  }
  return { timer, head, finished };
}

/** The last memory image read, and when each page of it last changed, so any
 * viewer can be told what it missed however far behind it is. */
export class PageLog {
  seq = 0;
  gameFrame = 0;
  coherent = false;
  /** A finished frame has been seen: the game makes its picture the way we
   * know. */
  everFinished = false;
  private image: Buffer;
  private spare: Buffer;
  private readonly changedAt: Uint32Array;
  /** And the time then (Date.now()), for emptySince. */
  private readonly changedTime: Float64Array;
  /** Pages that have never held anything but zero needn't be sent. */
  private readonly everSet: Uint8Array;

  constructor(readonly size: number) {
    this.image = Buffer.alloc(size);
    this.spare = Buffer.alloc(size);
    this.changedAt = new Uint32Array(size / PAGE);
    this.everSet = new Uint8Array(size / PAGE);
    this.changedTime = new Float64Array(size / PAGE).fill(Infinity);
  }

  /** Take in a new image: `read` fills a buffer, and returns whether the
   * result is to be used. */
  update(
    read: (into: Buffer) => boolean,
    gameFrame: number,
    coherent: boolean,
    now = Date.now(),
  ): boolean {
    const next = this.spare;
    if (!read(next)) return false;
    if (this.seq++ === 0) this.changedTime.fill(now); // known from here on
    const differs = (from: number, to: number): boolean =>
      next.compare(this.image, from, to, from, to) !== 0;
    // Most of memory never changes: rule it out in big pieces.
    for (let at = 0; at < this.size; at += BLOCK) {
      if (!differs(at, at + BLOCK)) continue;
      for (let from = at; from < at + BLOCK; from += PAGE) {
        if (!differs(from, from + PAGE)) continue;
        this.changedAt[from / PAGE] = this.seq;
        this.everSet[from / PAGE] = 1;
        this.changedTime[from / PAGE] = now;
      }
    }
    this.spare = this.image;
    this.image = next;
    this.gameFrame = gameFrame;
    this.coherent = coherent;
    this.everFinished ||= coherent;
    return true;
  }

  /** Whether whole pages [from, to) have been all zero, untouched, since
   * `time`, as far as the images show. */
  emptySince(from: number, to: number, time: number): boolean {
    for (let p = from / PAGE; p < to / PAGE; p++) if (this.changedTime[p] > time) return false;
    for (let at = from; at < to; at += PAGE) {
      if (this.image.compare(NOTHING, 0, PAGE, at, at + PAGE) !== 0) return false;
    }
    return true;
  }

  /** The message that brings a viewer from `since` (0 = nothing) to now. */
  message(since: number, canonicalize: (bytes: Buffer) => void): Uint8Array {
    const full = since === 0;
    const pages: number[] = [];
    for (let p = 0; p < this.changedAt.length; p++) {
      if (full ? this.everSet[p] : this.changedAt[p] > since) pages.push(p);
    }
    return encodeRamFrame(
      {
        seq: this.seq,
        gameFrame: this.gameFrame,
        ramSize: this.size,
        full,
        coherent: this.coherent,
      },
      pages,
      (p, into) => {
        into.set(this.image.subarray(p * PAGE, (p + 1) * PAGE));
        canonicalize(Buffer.from(into.buffer, into.byteOffset, into.length));
      },
    );
  }
}

/** Follows one attached game. */
export class FrameWatch {
  readonly log: PageLog;
  private lastTimer = -1;
  private lastRead = -Infinity;

  constructor(private rd: Rdram) {
    let size = 0x800000;
    try {
      rd.readBytes(0x80000000 + size - 4, 4);
    } catch {
      size = 0x400000; // no expansion pak
    }
    this.log = new PageLog(size);
  }

  private probe(): FrameProbe {
    return probeFrame((addr, count) => {
      const b = this.rd.readBytes(addr, count * 4);
      return Array.from({ length: count }, (_, i) => b.readUInt32BE(i * 4));
    });
  }

  /** Read memory if there is a new frame to be had (or `force`). True when
   * the log has something new. Throws when the emulator is gone. */
  poll(now: number, force = false): boolean {
    const before = this.probe();
    const stale = force || now - this.lastRead > STALE_MS;
    if (!stale && !(before.finished && before.timer !== this.lastTimer)) return false;
    for (let i = 0, p = before; i < TRIES; i++) {
      const start = p;
      const last = i === TRIES - 1;
      const took = this.log.update(
        (into) => {
          this.rd.readRawInto(into);
          p = this.probe();
          return (start.finished && p.finished && p.timer === start.timer) || (stale && last);
        },
        start.timer,
        start.finished,
        now,
      );
      if (took) {
        // The last resort may have straddled a tick after all.
        if (!(p.finished && p.timer === start.timer)) this.log.coherent = false;
        this.lastTimer = start.timer;
        this.lastRead = now;
        return true;
      }
      if (!stale && !p.finished) return false; // the next one is being built: later
    }
    return false;
  }
}
