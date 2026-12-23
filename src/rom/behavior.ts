// What an object's behaviour script says about its collision and its looks,
// read straight from the ROM's behaviour segment (0x13).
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

/** One command, as walkBehavior hands it over. */
interface Command {
  id: number;
  /** Byte 1, and the low half of the first word, signed. */
  b1: number;
  s16: number;
  /** The word `at` bytes into the command. */
  word(at: number): number;
}

/**
 * Follow a behaviour script up to its main loop's end, through CALL and GOTO.
 * `behavior` is the segmented address (0x13xxxxxx) a placement names. False
 * when it can't be followed (unknown command, off its segment).
 */
function walkBehavior(
  behavior: number,
  segment: SegmentLookup,
  visit: (c: Command, inLoop: boolean) => void,
): boolean {
  const stack: number[] = [];
  let pc = behavior >>> 0;
  let inLoop = false;
  for (let steps = 0; steps < MAX_COMMANDS; steps++) {
    const bytes = segment(pc >>> 24);
    const pos = pc & 0xffffff;
    if (!bytes || pos + 4 > bytes.length) return false;
    const id = bytes[pos];
    const size = CMD_SIZE[id];
    if (size === undefined || pos + size > bytes.length) return false;
    const word = (o: number): number =>
      ((bytes[pos + o] << 24) | (bytes[pos + o + 1] << 16) | (bytes[pos + o + 2] << 8) | bytes[pos + o + 3]) >>> 0;
    switch (id) {
      case CALL:
        if (stack.length >= MAX_DEPTH) return false;
        stack.push(pc + size);
        pc = word(4);
        continue;
      case GOTO:
        pc = word(4);
        continue;
      case RETURN: {
        const back = stack.pop();
        if (back === undefined) return true;
        pc = back;
        continue;
      }
      case BEGIN_LOOP:
        inLoop = true;
        break;
      case END_LOOP:
      case BREAK:
      case DEACTIVATE:
        return true;
      default:
        visit({ id, b1: bytes[pos + 1], s16: (word(0) << 16) >> 16, word }, inLoop);
    }
    pc += size;
  }
  return true;
}

/** cur_obj_scale((f32) percent / 100.0f) */
const percent = (n: number): number => Math.fround(Math.fround(n) / 100);

/** What a script says about its object's collision. Null when it can't be
 * followed: the caller then can't tell whether the object is solid. */
export function readBehaviorCollision(
  behavior: number,
  segment: SegmentLookup,
): BehaviorCollision | null {
  const out: BehaviorCollision = { collision: null, scale: 1, dropToFloor: false };
  const whole = walkBehavior(behavior, segment, (c, inLoop) => {
    if (c.id === LOAD_COLLISION_DATA) out.collision = c.word(4);
    else if (c.id === SCALE) out.scale = percent(c.s16);
    else if (c.id === DROP_TO_FLOOR && !inLoop) out.dropToFloor = true;
  });
  return whole ? out : null;
}

export interface BehaviorLook {
  scale: number;
  dropToFloor: boolean;
  /** Always faces the camera. */
  billboard: boolean;
  /** Starts out unseen. */
  hidden: boolean;
  /** SET_MODEL's, when the script picks its own. */
  model: number | null;
  /** Its table of animations (segmented, 0: none) and the one it starts. */
  animations: number;
  animation: number;
  animState: number;
  /** Added to its position; and drawn this much higher still. */
  move: [number, number, number];
  graphYOffset: number;
  /** Objects it puts where it stands. */
  children: { model: number; behavior: number }[];
}

// Object fields by index (offset 0x88 + 4 * index).
const FIELD_POS = 0x06;
const FIELD_GRAPH_Y_OFFSET = 0x15;
const FIELD_ANIM_STATE = 0x1a;

/** What a script says about how its object looks when its loop starts. Null
 * when it can't be followed. */
export function readBehaviorLook(behavior: number, segment: SegmentLookup): BehaviorLook | null {
  const out: BehaviorLook = {
    scale: 1, dropToFloor: false, billboard: false, hidden: false, model: null,
    animations: 0, animation: 0, animState: 0, move: [0, 0, 0], graphYOffset: 0, children: [],
  };
  const whole = walkBehavior(behavior, segment, (c, inLoop) => {
    if (inLoop) return;
    switch (c.id) {
      case 0x0d: // ADD_FLOAT
        if (c.b1 >= FIELD_POS && c.b1 < FIELD_POS + 3) out.move[c.b1 - FIELD_POS] += c.s16;
        break;
      case 0x0e: // SET_FLOAT
        if (c.b1 === FIELD_GRAPH_Y_OFFSET) out.graphYOffset = c.s16;
        break;
      case 0x10: // SET_INT
        if (c.b1 === FIELD_ANIM_STATE) out.animState = c.s16;
        break;
      case 0x1b:
        out.model = c.s16;
        break;
      case 0x1c: // SPAWN_CHILD
      case 0x29: // SPAWN_CHILD_WITH_PARAM
      case 0x2c: // SPAWN_OBJ
        out.children.push({ model: c.word(4), behavior: c.word(8) });
        break;
      case DROP_TO_FLOOR:
        out.dropToFloor = true;
        break;
      case 0x21:
        out.billboard = true;
        break;
      case 0x22: // HIDE
      case 0x35: // DISABLE_RENDERING
        out.hidden = true;
        break;
      case 0x27:
        out.animations = c.word(4);
        break;
      case 0x28:
        out.animation = c.b1;
        break;
      case SCALE:
        out.scale = percent(c.s16);
        break;
    }
  });
  return whole ? out : null;
}
