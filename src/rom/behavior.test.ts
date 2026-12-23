import { describe, expect, it } from "vitest";
import { readBehaviorCollision } from "./behavior";
import { convertRotation } from "./macro";
import { findFixedDmaLoads } from "./romSession";

/** A segment 0x13 holding the given 32-bit words from offset 0. */
function segment(words: number[]): Uint8Array {
  const b = new Uint8Array(words.length * 4);
  const v = new DataView(b.buffer);
  words.forEach((w, i) => v.setUint32(i * 4, w >>> 0));
  return b;
}

describe("behaviour scripts", () => {
  it("finds the collision model, scale and drop-to-floor before the loop", () => {
    const seg13 = segment([
      0x00090000, // BEGIN(OBJ_LIST_SURFACE)
      0x11010001, // OR_INT
      0x2a000000, 0x08012d70, // LOAD_COLLISION_DATA
      0x32000096, // SCALE(150%)
      0x1e000000, // DROP_TO_FLOOR
      0x30000000, 0, 0, 0, 0, // SET_OBJ_PHYSICS (20 bytes)
      0x08000000, // BEGIN_LOOP
      0x0c000000, 0x80383cb4, // CALL_NATIVE(load_object_collision_model)
      0x09000000, // END_LOOP
    ]);
    const r = readBehaviorCollision(0x13000000, (s) => (s === 0x13 ? seg13 : undefined));
    expect(r).toEqual({ collision: 0x08012d70, scale: Math.fround(1.5), dropToFloor: true });
  });

  it("follows GOTO and CALL/RETURN", () => {
    const seg13 = segment([
      0x02000000, 0x13000010, // CALL +0x10
      0x04000000, 0x13000018, // GOTO +0x18
      0x2a000000, 0x07001000, // +0x10: LOAD_COLLISION_DATA (called)
      0x03000000, // +0x18: RETURN
      0x09000000,
    ]);
    // The CALL lands on +0x10 (LOAD_COLLISION_DATA), runs into RETURN at +0x18,
    // comes back to the GOTO, which jumps to +0x18 again: RETURN with an
    // empty stack ends the script.
    const r = readBehaviorCollision(0x13000000, (s) => (s === 0x13 ? seg13 : undefined));
    expect(r?.collision).toBe(0x07001000);
  });

  it("reports a script it can't follow", () => {
    const seg13 = segment([0x00090000, 0xff000000]);
    expect(readBehaviorCollision(0x13000000, () => seg13)).toBeNull();
    expect(readBehaviorCollision(0x13000100, () => seg13)).toBeNull();
  });

  it("is not solid without LOAD_COLLISION_DATA", () => {
    const seg13 = segment([0x00040000, 0x08000000, 0x09000000]);
    expect(readBehaviorCollision(0x13000000, () => seg13)?.collision).toBeNull();
  });
});

describe("convert_rotation", () => {
  it("turns a byte angle into engine units, quarter turns exact", () => {
    expect(convertRotation(0)).toBe(0);
    expect(convertRotation(0x20)).toBe(0x2000);
    expect(convertRotation(0x3f)).toBe(0x4000);
    expect(convertRotation(0x7f)).toBe(-0x8000);
    expect(convertRotation(0xbf)).toBe(-0x4000);
    expect(convertRotation(0xff)).toBe(0);
  });
});

describe("fixed DMA loads", () => {
  it("finds dma_read(dest, start, end) with constant arguments", () => {
    const rom = new Uint8Array(0x800000); // the copy must lie inside the ROM
    const v = new DataView(rom.buffer);
    const at = 0x80000; // inside the main code segment
    [
      0x3c04805f, // lui a0, 0x805F
      0x3c05007d, // lui a1, 0x007D
      0x0c09e141, // jal dma_read (0x80278504)
      0x3c060080, // lui a2, 0x0080 (delay slot)
    ].forEach((w, i) => v.setUint32(at + i * 4, w));
    expect(findFixedDmaLoads(rom)).toEqual([{ rom: 0x7d0000, ram: 0x5f0000, size: 0x30000 }]);
  });
});
