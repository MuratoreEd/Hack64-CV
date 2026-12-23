import { describe, expect, it } from "vitest";
import type { GfxBatch } from "./f3d";
import { findPictures, joinPicture } from "./pictures";
import type { DecodedTexture } from "./texture";

const N = 16;

/** A smooth picture, or (by seed) noise. */
function image(w: number, h: number, colour: (x: number, y: number) => number[]): DecodedTexture {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set([...colour(x, y), 255], (y * w + x) * 4);
  return { width: w, height: h, rgba };
}
const smooth = (x: number, y: number): number[] => [x * 4, y * 5, 128 + 40 * Math.sin((x + y) / 9)];

/** Two triangles showing all of a texture on the square at (col, row), y up. */
function face(texture: DecodedTexture, segAddr: number, col: number, row: number, inset = 0, repeat = 1): GfxBatch {
  const corners = [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]];
  return {
    key: String(segAddr), texture,
    source: { segAddr, tlutSegAddr: 0, fmt: 0, siz: 2, palette: 0 },
    wrapS: "repeat", wrapT: "repeat", layer: 1, fogged: false,
    // A bent wall: the picture needn't be flat.
    positions: corners.flatMap(([x, y]) => [(col + x) * 100, -(row + y) * 100, (col + x) ** 2 * 10]),
    uvs: corners.flatMap(([x, y]) => [x, y].map((v) => (v ? repeat - inset : inset))),
    colors: corners.flatMap(() => [1, 1, 1, 1]),
  };
}

const cut = (cols: number, rows: number, inset = 0): GfxBatch[] => {
  const out: GfxBatch[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const t = image(N, N, (x, y) => smooth(c * N + x, r * N + y));
      out.push(face(t, 0x0e000000 + (r * 8 + c) * 0x200, c, r, inset));
    }
  }
  return out;
};

describe("findPictures", () => {
  it("puts a picture cut into 3×2 back together", () => {
    for (const inset of [0, 0.5 / N]) {
      const [p, ...more] = findPictures(cut(3, 2, inset).reverse());
      expect(more).toEqual([]);
      expect([p.cols, p.rows, p.tiles.length]).toEqual([3, 2, 6]);
      expect(joinPicture(p)).toEqual(image(3 * N, 2 * N, smooth));
    }
  });

  it("leaves out padding the level doesn't show", () => {
    const tiles = cut(2, 2);
    // The right-hand faces stop at texel 12 of 16, position and all.
    for (const b of [tiles[1], tiles[3]]) b.uvs = b.uvs.map((v, i) => (i % 2 === 0 && v === 1 ? 12 / N : v));
    const [p] = findPictures(tiles);
    expect(p.shown).toEqual({ x0: 0, y0: 0, x1: N + 12, y1: 2 * N });
    expect(joinPicture(p)).toEqual(image(N + 12, 2 * N, smooth));
  });

  it("leaves neighbours alone whose pixels don't carry on", () => {
    const a = face(image(N, N, (x) => [x * 4, 0, 0]), 0x0e000000, 0, 0);
    const b = face(image(N, N, (x) => [0, 255, 255 - x]), 0x0e000200, 1, 0);
    expect(findPictures([a, b])).toEqual([]);
  });

  it("leaves repeating textures alone", () => {
    const [a, b] = cut(2, 1);
    expect(findPictures([a, face(b.texture!, 0x0e000200, 1, 0, 0, 3)])).toEqual([]);
  });

  it("keeps two pictures hung edge to edge apart, though they match in one place", () => {
    const left = cut(4, 4);
    const right: GfxBatch[] = [];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const colour = (x: number, y: number): number[] =>
          r === 0 ? smooth((4 + c) * N + x, y) : [255 - x - c * N, 255 - (r * N + y) * 3, 0];
        right.push(face(image(N, N, colour), 0x0e010000 + (r * 8 + c) * 0x200, 4 + c, r));
      }
    }
    const found = findPictures([...left, ...right]);
    expect(found.every((p) => new Set(p.tiles.map((t) => parseInt(t.id) >= 0x0e010000)).size === 1)).toBe(true);
    expect(found[0].tiles.length).toBe(16);
  });

  it("copes with a missing piece", () => {
    const [p] = findPictures(cut(2, 2).slice(0, 3));
    expect(p.tiles.length).toBe(3);
    expect(joinPicture(p).rgba[(2 * N * 2 * N - 1) * 4 + 3]).toBe(0);
  });
});
