import { describe, expect, it } from "vitest";
import { Ram } from "../gfx/ram";
import { decodeTexture } from "../gfx/texture";
import { encodeTexture, findCopies, TextureEdits } from "./textureEdit";

const noise = (n: number, seed: number): Uint8Array => {
  let s = seed;
  return Uint8Array.from({ length: n }, () => (s = (s * 1103515245 + 12345) & 0x7fffffff) >> 16);
};
const AT = 0x120000;
const COPY = 0x130008;

function rom(): Uint8Array {
  const r = new Uint8Array(0x140000);
  r.set(noise(2048, 7), AT);
  r.set(noise(2048, 7), COPY);
  r.set(noise(2048, 7), 0x2000); // in the code: not ours to touch
  return r;
}
/** (toEqual takes seconds over a whole ROM.) */
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const drawn = (segAddr: number, fmt = 0) => ({
  source: { segAddr, tlutSegAddr: 0, fmt, siz: 2, palette: 0 },
  texture: { width: 32, height: 32, rgba: new Uint8Array(4096) },
});

describe("encodeTexture", () => {
  it("gives back the bytes a texture was decoded from, in every format", () => {
    for (const [fmt, siz] of [[0, 2], [0, 3], [3, 2], [3, 1], [3, 0], [4, 1], [4, 0]]) {
      const bytes = noise((16 * 16 * (4 << siz)) >> 3, 3);
      if (fmt === 0 && siz === 2) for (let i = 1; i < bytes.length; i += 2) bytes[i] |= 1;
      const t = decodeTexture(new Ram(bytes), 0x80000000, fmt, siz, 16, 16, 0, 0)!;
      expect(encodeTexture(t.rgba, 16, 16, fmt, siz), `${fmt}/${siz}`).toEqual(bytes);
    }
    expect(encodeTexture(new Uint8Array(32), 8, 1, 2, 1)).toBeNull();
  });

  it("gives see-through texels their neighbours' colour", () => {
    const px = new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0]);
    expect([...encodeTexture(px, 2, 1, 0, 2)!]).toEqual([0xf8, 0x01, 0xf8, 0x00]);
  });
});

describe("TextureEdits", () => {
  it("finds copies, but not in the code or of blank textures", () => {
    expect(findCopies(rom(), [{ at: AT, size: 2048 }, { at: 0x110000, size: 2048 }])).toEqual([[COPY], []]);
  });

  it("changes the texture and nothing else, and puts it back", () => {
    for (const copies of [false, true]) {
      const r = rom();
      const e = new TextureEdits(r);
      e.replace([{ at: AT, bytes: noise(2048, 9) }], copies);
      const want = rom();
      want.set(noise(2048, 9), AT);
      if (copies) want.set(noise(2048, 9), COPY);
      expect(same(r, want)).toBe(true);
      expect([e.changed, e.unsaved, e.isChanged(AT, 2048)]).toEqual([true, true, true]);
      expect(e.countCopies([{ at: AT, size: 2048 }])).toBe(1);
      e.restore([{ at: AT, size: 2048 }]);
      expect(same(r, rom())).toBe(true);
      expect([e.changed, e.unsaved]).toEqual([false, false]);
    }
  });

  it("knows what it can't replace", () => {
    const r = rom();
    const e = new TextureEdits(r);
    const segments = new Map([[0x0e, r.subarray(0x110000)], [0x09, new Uint8Array(0x10000)], [0x07, r.subarray(0x1000)]]);
    expect(e.locate(drawn(0x0e010000), segments)).toBe(AT);
    expect(e.locate(drawn(0x09000000), segments)).toMatch(/compressed/);
    expect(e.locate(drawn(0x07000000), segments)).toMatch(/code/);
    expect(e.locate(drawn(0x0e02f900), segments)).toMatch(/level's own/);
    expect(e.locate(drawn(0x0e010000, 2), segments)).toMatch(/palette/);
  });
});
