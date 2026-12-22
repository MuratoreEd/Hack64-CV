// Walk an area's geo layout script — the commands the game turns into the
// graph-node tree that gfx/graph.ts walks in RDRAM — and keep the same three
// things: the terrain display lists with their drawing layers, the background
// (skybox or fill color) and the camera frustum.
//
// Command sizes from decomp include/geo_commands.h / src/engine/geo_layout.c.
// As in the live walk, every switch case is kept (a level's own switches pick
// the room Mario is in). Object nodes don't occur in an
// area's own layout: objects bring their models when they spawn.

import { Ram, resolveAddr } from "../gfx/ram";
import type { AreaGraph } from "../gfx/level";
import { scaledBy, showsUpClose, under, withoutRepeats, type AreaDisplayList } from "../gfx/graph";
import { rotateXyz } from "../gfx/frame/matrix";
import type { Mat4 } from "../gfx/frame/state";

const MAX_COMMANDS = 20000;
const MAX_DEPTH = 32;

/** Geo layouts give angles in degrees. */
const fromDegrees = (d: number): number => Math.trunc((d << 15) / 180);

export interface GeoWalk extends AreaGraph {
  /** Why the walk stopped early, if it did. */
  error: string | null;
}

/** Walk the geo layout at segmented address `geo`. */
export function walkGeoLayout(ram: Ram, segs: number[], geo: number): GeoWalk {
  const displayLists: AreaDisplayList[] = [];
  const out: GeoWalk = { displayLists, background: null, perspective: null, error: null };
  const stack: { pc: number; depth: number }[] = [];
  // The node made last, and the ones open around it: what they do to a list.
  interface Node { place: Mat4 | undefined; hidden: boolean }
  const top: Node = { place: undefined, hidden: false };
  let open: Node[] = [];
  let last = top;
  let pc = resolveAddr(geo, segs);
  const done = (): GeoWalk => {
    out.displayLists = withoutRepeats(displayLists);
    return out;
  };
  const fail = (why: string): GeoWalk => {
    out.error = `${why} at ${pc.toString(16)}`;
    return done();
  };

  for (let steps = 0; steps < MAX_COMMANDS; steps++) {
    if (!ram.ok(pc, 4)) return fail("geo layout outside loaded memory");
    const cmd = ram.u8(pc);
    const p1 = ram.u8(pc + 1);
    const dl = (at: number, layer: number): void => {
      if (!ram.ok(pc + at, 4)) return;
      const addr = ram.u32(pc + at);
      if (addr !== 0 && !last.hidden) {
        displayLists.push({ addr, layer, ...(last.place && { place: last.place }) });
      }
    };
    const parent = open[open.length - 1] ?? top;
    const node = (place = parent.place, hidden = parent.hidden): void => {
      last = { place, hidden };
    };
    const vec = (at: number): number[] =>
      ram.ok(pc + at, 6) ? [ram.s16(pc + at), ram.s16(pc + at + 2), ram.s16(pc + at + 4)] : [0, 0, 0];
    const angles = (at: number): number[] => vec(at).map(fromDegrees);
    let size: number;
    switch (cmd) {
      case 0x00: // branch and link
        if (stack.length >= MAX_DEPTH) return fail("geo layout nests too deep");
        stack.push({ pc: pc + 8, depth: open.length });
        pc = resolveAddr(ram.u32(pc + 4), segs);
        continue;
      case 0x01: // end
      case 0x03: { // return
        const back = stack.pop();
        if (back === undefined) return done();
        pc = back.pc;
        open = open.slice(0, back.depth);
        continue;
      }
      case 0x02: // branch (p1 = 1: and come back)
        if (p1 === 1) {
          if (stack.length >= MAX_DEPTH) return fail("geo layout nests too deep");
          stack.push({ pc: pc + 8, depth: open.length });
        }
        pc = resolveAddr(ram.u32(pc + 4), segs);
        continue;
      case 0x04: // open node: what follows hangs under the last one
        open.push(last);
        size = 4;
        break;
      case 0x05: // close node
        last = open.pop() ?? top;
        size = 4;
        break;
      case 0x06: case 0x07:
        size = 4;
        break;
      case 0x09: case 0x0b: case 0x0c: case 0x17: case 0x20:
        node();
        size = 4;
        break;
      case 0x08:
        node();
        size = 12;
        break;
      case 0x0a: { // camera frustum: fov, near, far (+ a function)
        const fov = ram.s16(pc + 2);
        const near = ram.s16(pc + 4);
        const far = ram.s16(pc + 6);
        if (fov > 1 && fov < 179 && near > 0 && far > near) out.perspective ??= { fov, near, far };
        node();
        size = p1 !== 0 ? 12 : 8;
        break;
      }
      case 0x0d: // level of detail: from, to
        node(parent.place, parent.hidden || !showsUpClose(ram.s16(pc + 4), ram.s16(pc + 6)));
        size = 8;
        break;
      case 0x0e: case 0x16: case 0x18: case 0x1a: case 0x1e:
        node();
        size = 8;
        break;
      case 0x0f:
        node();
        size = 20;
        break;
      case 0x10: { // translate + rotate, shape set by p1 bits 4-6
        size = [16, 8, 8, 4][(p1 >> 4) & 3] ?? 4;
        if ((p1 >> 4) & 4) return fail("unknown translate/rotate layout");
        const own = [
          (): Mat4 => rotateXyz(vec(4), angles(10)),
          (): Mat4 => rotateXyz(vec(2), [0, 0, 0]),
          (): Mat4 => rotateXyz([0, 0, 0], angles(2)),
          (): Mat4 => rotateXyz([0, 0, 0], [0, fromDegrees(ram.s16(pc + 2)), 0]),
        ][(p1 >> 4) & 3];
        node(under(own(), parent.place));
        if (p1 & 0x80) {
          dl(size, p1 & 0x0f);
          size += 4;
        }
        break;
      }
      case 0x11: case 0x12: case 0x14: case 0x1d: // translate / rotate / billboard / scale
        if (cmd === 0x1d) node(ram.ok(pc + 4, 4) ? scaledBy(ram.u32(pc + 4) / 65536, parent.place) : parent.place);
        else if (cmd === 0x12) node(under(rotateXyz([0, 0, 0], angles(2)), parent.place));
        else node(under(rotateXyz(vec(2), [0, 0, 0]), parent.place));
        size = 8;
        if (p1 & 0x80) {
          dl(8, p1 & 0x0f);
          size = 12;
        }
        break;
      case 0x13: // animated part: layer, translation, display list
        node(under(rotateXyz(vec(2), [0, 0, 0]), parent.place));
        dl(8, p1);
        size = 12;
        break;
      case 0x15: // display list
        node();
        dl(4, p1);
        size = 8;
        break;
      case 0x19: // background: skybox id or fill color, and a function
        out.background ??= { background: ram.u16(pc + 2), func: ram.u32(pc + 4) };
        node();
        size = 8;
        break;
      case 0x1c:
        node();
        size = 12;
        break;
      case 0x1f:
        node();
        size = 16;
        break;
      default:
        return fail(`unknown geo command ${cmd.toString(16)}`);
    }
    pc += size;
  }
  return fail("geo layout didn't end");
}
