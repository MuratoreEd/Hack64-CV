// What an object's behaviour script says about its collision, read straight
// from the ROM's behaviour segment (0x13).
//
// A solid object's script names its collision model with LOAD_COLLISION_DATA
// (0x2A, segmented pointer → o->collisionData), and may resize it with SCALE
// (0x32, percent → header.gfx.scale, which the collision transform applies)
// or set it down on the ground first with DROP_TO_FLOOR (0x1E). These run in
// the script's opening commands, before its main loop; the loop is where
// load_object_collision_model is called every frame.
//
// Not seen from here: anything the behaviour's C code does (CALL_NATIVE). A
// few objects pick their collision model or size in code — the live view
// reads o->collisionData and the transform from the game itself and has no
// such gap.

/** Command sizes in bytes, by command id (behavior_script.c's table). */
const CMD_SIZE = [
  4, 4, 8, 4, 8, 4, 4, 4, 4, 4, 4, 4, 8, 4, 4, 4, // 00-0F
  4, 4, 4, 8, 8, 8, 8, 8, 4, 4, 4, 4, 12, 4, 4, 4, // 10-1F
  4, 4, 4, 8, 4, 4, 4, 8, 4, 12, 8, 12, 12, 4, 8, 8, // 20-2F
  20, 8, 4, 8, 4, 4, 8, 8, // 30-37
];

const CALL = 0x02;
const RETURN = 0x03;
const GOTO = 0x04;
const BEGIN_LOOP = 0x08;
const END_LOOP = 0x09;
const BREAK = 0x0a;
const DEACTIVATE = 0x1d;
const DROP_TO_FLOOR = 0x1e;
const LOAD_COLLISION_DATA = 0x2a;
const SCALE = 0x32;

const MAX_COMMANDS = 512;
const MAX_DEPTH = 8;

export interface BehaviorCollision {
  /** Segmented address of the collision model, null when the script loads
   * none. */
  collision: number | null;
  /** header.gfx.scale after the script's SCALE commands (1 = none). */
  scale: number;
  /** Whether the script drops the object to the floor before its loop. */
  dropToFloor: boolean;
}

/** Bytes of a segment, by segment number. */
export type SegmentLookup = (seg: number) => Uint8Array | undefined;

/**
 * Read a behaviour script up to its main loop's end, following CALL and
 * GOTO. `behavior` is the segmented address (0x13xxxxxx) a placement names.
 * Null when the script can't be followed (unknown command, off its segment):
 * the caller then can't tell whether the object is solid.
 */
export function readBehaviorCollision(
  behavior: number,
  segment: SegmentLookup,
): BehaviorCollision | null {
  const out: BehaviorCollision = { collision: null, scale: 1, dropToFloor: false };
  const stack: number[] = [];
  let pc = behavior >>> 0;
  let inLoop = false;
  for (let steps = 0; steps < MAX_COMMANDS; steps++) {
    const bytes = segment(pc >>> 24);
    const pos = pc & 0xffffff;
    if (!bytes || pos + 4 > bytes.length) return null;
    const cmd = bytes[pos];
    const size = CMD_SIZE[cmd];
    if (size === undefined || pos + size > bytes.length) return null;
    const arg = (o: number): number =>
      ((bytes[pos + o] << 24) | (bytes[pos + o + 1] << 16) | (bytes[pos + o + 2] << 8) | bytes[pos + o + 3]) >>> 0;
    switch (cmd) {
      case LOAD_COLLISION_DATA:
        out.collision = arg(4);
        break;
      case SCALE:
        // cur_obj_scale((f32) percent / 100.0f)
        out.scale = Math.fround(Math.fround(((bytes[pos + 2] << 24) >> 16) | bytes[pos + 3]) / 100);
        break;
      case DROP_TO_FLOOR:
        if (!inLoop) out.dropToFloor = true;
        break;
      case CALL:
        if (stack.length >= MAX_DEPTH) return null;
        stack.push(pc + size);
        pc = arg(4);
        continue;
      case GOTO:
        pc = arg(4);
        continue;
      case RETURN: {
        const back = stack.pop();
        if (back === undefined) return out;
        pc = back;
        continue;
      }
      case BEGIN_LOOP:
        inLoop = true;
        break;
      case END_LOOP:
      case BREAK:
      case DEACTIVATE:
        return out;
      default:
        break;
    }
    pc += size;
  }
  return out;
}
