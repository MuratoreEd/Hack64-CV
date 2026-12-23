// Put Mario somewhere else in the level he is in. Writes to the emulator's
// memory, once per request (a few times at most), and only when asked to.
//
// The game never stops for this: if it is in the middle of moving Mario, it
// writes its own idea of his position over ours. So a couple of frames later
// he is looked for, and moved again if it didn't take.
//
// He is put down standing still and as if he had just started to fall (from
// where he is: no fall damage). He lands on the next frame, and everything
// else (floor, water, sliding, dying) is the game's to work out.

import type { TeleportMessage, TeleportResult, Vec3 } from "../../src/net/protocol.js";
import type { GameMemory, GameWriter } from "./gameWalls.js";

const TIMER = 0x8032d5d4;
const LEVEL = 0x8032ddf8;
const AREA = 0x8033baca;
const PLAY_MODE = 0x8033b238;
const PLAY_NORMAL = 0;
const PLAY_PAUSED = 2;

const MARIO = 0x8033b170;
const ACTION = MARIO + 0x0c; // then prevAction
const ACTION_STATE = MARIO + 0x18; // and actionTimer; then actionArg
const POS = MARIO + 0x3c; // then vel, forwardVel, slideVelX, slideVelZ
const HELD = MARIO + 0x7c;
const RIDDEN = MARIO + 0x84;
const MARIO_OBJ = MARIO + 0x88;
const PEAK_HEIGHT = MARIO + 0xbc;
/** gLakituState: curFocus, curPos, goalFocus, goalPos. */
const CAMERA = 0x8033c698;

const ACT_FREEFALL = 0x0100088c;
const ACT_FLYING = 0x10880899;
const ACT_SHOT_FROM_CANNON = 0x00880898;
const ACT_IN_CANNON = 0x00001371;
const ACT_FIRST_PERSON = 0x0c000227;
const GROUP = 0x1c0;
const SUBMERGED = 0x0c0;
const CUTSCENE = 0x100;

/** Frames after a write before looking whether it took. */
const SETTLE = 2;
/** The clock standing still this long: the emulator is paused, and what was
 * written stays. */
const STOPPED_MS = 400;
const MAX_TRIES = 6;
/** Mario may have started walking or sliding by the time he's looked for. */
const NEAR = 400;
/** The camera's farthest believable distance from him. */
const CAMERA_NEAR = 20000;

const isVec = (p: unknown): p is Vec3 =>
  !!p && typeof p === "object" && (["x", "y", "z"] as const).every((k) => {
    const v = (p as Vec3)[k];
    return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 32767;
  });

/** A viewer's message, if it is one that makes sense. */
export function checkTeleportMessage(m: TeleportMessage): TeleportMessage | null {
  const ok = [m.id, m.level, m.area].every(Number.isInteger) && isVec(m.pos);
  return ok ? m : null;
}

const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

interface Job {
  m: TeleportMessage;
  reply: (r: TeleportResult) => void;
  from: Vec3;
  tries: number;
  timer: number;
  at: number;
}

export class Teleporter {
  private job: Job | null = null;
  private out: GameWriter | null = null;

  constructor(
    private readonly mem: GameMemory,
    private readonly open: () => GameWriter,
  ) {}

  get busy(): boolean {
    return this.job !== null;
  }

  /** Throws when the emulator is gone, as tick does. */
  start(m: TeleportMessage, reply: (r: TeleportResult) => void, now: number): void {
    if (this.job) this.finish(false, "Mario was moved somewhere else before he got there.");
    this.job = { m, reply, from: this.vec(POS), tries: 0, timer: 0, at: now };
    const why = this.refusal(m);
    if (why) return this.finish(false, why);
    try {
      this.out = this.open();
    } catch (err) {
      return this.finish(false, `Can't write to the game: ${(err as Error).message}.`);
    }
    this.moveCamera(this.job.from, m.pos);
    this.write(now);
  }

  tick(now: number): void {
    const job = this.job;
    if (!job) return;
    const timer = this.u32(TIMER);
    const stopped = timer === job.timer && now - job.at >= STOPPED_MS;
    if (!stopped && Math.abs(timer - job.timer) < SETTLE) return;
    if (!this.inLevel(job.m)) return this.finish(false, "The game went to another level.");
    const pos = this.vec(POS);
    const off = distance(pos, job.m.pos);
    if (off <= NEAR && off <= distance(pos, job.from)) return this.finish(true);
    if (job.tries >= MAX_TRIES) return this.finish(false, "The game kept putting Mario back.");
    const why = this.refusal(job.m);
    if (why) return this.finish(false, why);
    this.write(now);
  }

  close(): void {
    if (this.job) this.finish(false, "Project64 was closed.");
  }

  private finish(ok: boolean, detail = ""): void {
    const job = this.job!;
    this.job = null;
    this.out?.close();
    this.out = null;
    job.reply({ type: "teleport", id: job.m.id, ok, detail, from: ok ? job.from : null });
  }

  private inLevel(m: TeleportMessage): boolean {
    return this.s16(LEVEL) === m.level && this.s16(AREA) === m.area;
  }

  /** Why he can't be moved right now, if he can't. */
  private refusal(m: TeleportMessage): string | null {
    if (!this.inLevel(m)) return "The game is in another level now.";
    const mode = this.s16(PLAY_MODE);
    if (mode !== PLAY_NORMAL && mode !== PLAY_PAUSED) return "The game is changing levels. Try again in a moment.";
    const action = this.u32(ACTION);
    if (action === 0 || this.u32(MARIO_OBJ) >>> 24 !== 0x80) return "Mario isn't in the level yet.";
    if ((action & GROUP) === CUTSCENE) return "Mario is busy (a cutscene, a door, a dialog or a warp). Try again once he can move.";
    if (action === ACT_IN_CANNON) return "Mario is in a cannon. Get him out first.";
    if (action === ACT_FIRST_PERSON) return "The game is in first-person view. Leave it first.";
    if (this.u32(HELD)) return "Mario is holding something. Put it down first.";
    if (this.u32(RIDDEN)) return "Mario is riding something. Get off first.";
    return null;
  }

  private write(now: number): void {
    const job = this.job!;
    const { x, y, z } = job.m.pos;
    const action = this.u32(ACTION);
    // Swimming and flying have a camera of their own, which the game puts back
    // when it ends them itself: it does, as soon as he is out of the water or
    // touches the ground.
    const own = (action & GROUP) === SUBMERGED || action === ACT_FLYING || action === ACT_SHOT_FROM_CANNON;
    this.floats(PEAK_HEIGHT, [y]);
    this.floats(POS, [x, y, z, 0, 0, 0, 0, 0, 0]);
    if (!own && action !== ACT_FREEFALL) {
      this.out!.words(ACTION_STATE, Uint32Array.of(0, 0));
      this.out!.words(ACTION, Uint32Array.of(ACT_FREEFALL, action));
    }
    job.tries++;
    job.timer = this.u32(TIMER);
    job.at = now;
  }

  /** Take the camera along (warp_camera), or it flies there through the
   * level. Not retried: at worst it does that. */
  private moveCamera(from: Vec3, to: Vec3): void {
    const at = [0, 1, 2, 3].map((i) => this.vec(CAMERA + i * 12));
    if (!at.every((p) => distance(p, from) < CAMERA_NEAR)) return; // NaN too
    this.floats(CAMERA, at.flatMap((p) => [p.x + to.x - from.x, p.y + to.y - from.y, p.z + to.z - from.z]));
  }

  private floats(addr: number, values: number[]): void {
    this.out!.words(addr, new Uint32Array(Float32Array.from(values).buffer));
  }
  private vec(addr: number): Vec3 {
    const b = this.mem.readBytes(addr, 12);
    return { x: b.readFloatBE(0), y: b.readFloatBE(4), z: b.readFloatBE(8) };
  }
  private u32(addr: number): number {
    return this.mem.readBytes(addr, 4).readUInt32BE(0);
  }
  private s16(addr: number): number {
    return this.mem.readBytes(addr, 2).readInt16BE(0);
  }
}
