// Walk an area's geo layout script — the commands the game turns into the
// graph-node tree that gfx/graph.ts walks in RDRAM — and keep the same three
// things: the terrain display lists with their drawing layers, the background
// (skybox or fill color) and the camera frustum.
//
// Command sizes from decomp include/geo_commands.h / src/engine/geo_layout.c.
// As in the live walk, node transforms are ignored (level terrain sits at the
// origin) and every switch case is kept. Object nodes don't occur in an
// area's own layout: objects bring their models when they spawn.

import { Ram, resolveAddr } from "../gfx/ram";
import type { AreaGraph } from "../gfx/level";
import type { AreaDisplayList } from "../gfx/graph";

const MAX_COMMANDS = 20000;
const MAX_DEPTH = 32;

export interface GeoWalk extends AreaGraph {
  /** Why the walk stopped early, if it did. */
  error: string | null;
}

/** Walk the geo layout at segmented address `geo`. */
export function walkGeoLayout(ram: Ram, segs: number[], geo: number): GeoWalk {
  const displayLists: AreaDisplayList[] = [];
  const out: GeoWalk = { displayLists, background: null, perspective: null, error: null };
  const stack: number[] = [];
  let pc = resolveAddr(geo, segs);
  const fail = (why: string): GeoWalk => {
    out.error = `${why} at ${pc.toString(16)}`;
    return out;
  };

  for (let steps = 0; steps < MAX_COMMANDS; steps++) {
    if (!ram.ok(pc, 4)) return fail("geo layout outside loaded memory");
    const cmd = ram.u8(pc);
    const p1 = ram.u8(pc + 1);
    const dl = (at: number, layer: number): void => {
      if (!ram.ok(pc + at, 4)) return;
      const addr = ram.u32(pc + at);
      if (addr !== 0) displayLists.push({ addr, layer });
    };
    let size: number;
    switch (cmd) {
      case 0x00: // branch and link
        if (stack.length >= MAX_DEPTH) return fail("geo layout nests too deep");
        stack.push(pc + 8);
        pc = resolveAddr(ram.u32(pc + 4), segs);
        continue;
      case 0x01: // end
      case 0x03: { // return
        const back = stack.pop();
        if (back === undefined) return out;
        pc = back;
        continue;
      }
      case 0x02: // branch (p1 = 1: and come back)
        if (p1 === 1) {
          if (stack.length >= MAX_DEPTH) return fail("geo layout nests too deep");
          stack.push(pc + 8);
        }
        pc = resolveAddr(ram.u32(pc + 4), segs);
        continue;
      case 0x04: case 0x05: case 0x06: case 0x07: case 0x09: case 0x0b: case 0x0c:
      case 0x17: case 0x20:
        size = 4;
        break;
      case 0x08:
        size = 12;
        break;
      case 0x0a: { // camera frustum: fov, near, far (+ a function)
        const fov = ram.s16(pc + 2);
        const near = ram.s16(pc + 4);
        const far = ram.s16(pc + 6);
        if (fov > 1 && fov < 179 && near > 0 && far > near) out.perspective ??= { fov, near, far };
        size = p1 !== 0 ? 12 : 8;
        break;
      }
      case 0x0d: case 0x0e: case 0x16: case 0x18: case 0x1a: case 0x1e:
        size = 8;
        break;
      case 0x0f:
        size = 20;
        break;
      case 0x10: { // translate + rotate, shape set by p1 bits 4-6
        size = [16, 8, 8, 4][(p1 >> 4) & 3] ?? 4;
        if ((p1 >> 4) & 4) return fail("unknown translate/rotate layout");
        if (p1 & 0x80) {
          dl(size, p1 & 0x0f);
          size += 4;
        }
        break;
      }
      case 0x11: case 0x12: case 0x14: case 0x1d: // translate / rotate / billboard / scale
        size = 8;
        if (p1 & 0x80) {
          dl(8, p1 & 0x0f);
          size = 12;
        }
        break;
      case 0x13: // animated part: layer, translation, display list
        dl(8, p1);
        size = 12;
        break;
      case 0x15: // display list
        dl(4, p1);
        size = 8;
        break;
      case 0x19: // background: skybox id or fill color, and a function
        out.background ??= { background: ram.u16(pc + 2), func: ram.u32(pc + 4) };
        size = 8;
        break;
      case 0x1c:
        size = 12;
        break;
      case 0x1f:
        size = 16;
        break;
      default:
        return fail(`unknown geo command ${cmd.toString(16)}`);
    }
    pc += size;
  }
  return fail("geo layout didn't end");
}
