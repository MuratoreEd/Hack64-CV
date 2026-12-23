// Pictures split over several textures. An N64 texture holds 64×32 texels at
// most (in 16 bits), so a hack shows a sharper picture as a grid of them, one
// per face. This finds those grids again, from the level's own triangles:
// where two faces meet and one texture ends exactly where the next begins,
// the two are neighbours in a picture. The mesh may bend and stretch; only
// its edges count.
//
// Terrain does the same by accident (grass that stops at a path), so the
// pixels have to carry on over the seam as well.

import type { GfxBatch } from "./f3d";
import type { DecodedTexture } from "./texture";

export interface PictureTile {
  /** Which texture: textureId of its batch. */
  id: string;
  texture: DecodedTexture;
  col: number;
  row: number;
}

export interface SplitPicture {
  cols: number;
  rows: number;
  /** One texture per cell at most; a picture can have holes. */
  tiles: PictureTile[];
  /** The part the level shows, in pixels of pictureGrid. The textures at the
   * right and bottom are often padded to a size the N64 can take, and the
   * faces stop short of the padding. */
  shown: { x0: number; y0: number; x1: number; y1: number };
}

/** One image, whatever material draws it: what decides its pixels. */
export function textureId(b: Pick<GfxBatch, "source" | "texture">): string {
  const s = b.source!;
  const t = b.texture!;
  return [s.segAddr, s.fmt, s.siz, t.width, t.height, s.tlutSegAddr, s.palette].join(":");
}

/** How far, in textures, a face's corners may be off its texture's border:
 * exporters pull them in by up to a texel. */
const SLACK = 0.07;
/** How much rougher a seam may be than the pictures on its sides: a single
 * one, and a picture's on average. In WIRES Cauldron 2 real pictures average
 * under 1, and separate pictures hung side by side mostly 1.5 to 10. */
const MAX_SEAM = 2.2;
const MAX_MEAN_SEAM = 1;
/** Where a line right across counts as the border between two pictures: this
 * rough, and this many times as rough as the whole. (SezNative Reminiscence:
 * 2.5 to 3 times between its posters, up to 2.2 within one.) */
const BORDER_SEAM = 1.2;
const BORDER_RATIO = 2.35;

interface Side {
  tex: number;
  /** uv at the edge's two ends, within the face's one copy of the texture. */
  uv: [number, number, number, number];
}

interface Link {
  a: number;
  b: number;
  /** Where b is, seen from a: one step right or one step down. */
  dx: number;
  dy: number;
  length: number;
  seam: number;
}

/** Colour difference between neighbouring lines of texels: across the seam
 * from a to b, as a multiple of what is normal inside them. */
function seamOf(a: DecodedTexture, b: DecodedTexture, down: boolean): number {
  const across = (t: DecodedTexture): number => (down ? t.width : t.height);
  const depth = (t: DecodedTexture): number => (down ? t.height : t.width);
  const n = Math.max(across(a), across(b));
  /** Difference between line i of s and line j of t. */
  const diff = (s: DecodedTexture, i: number, t: DecodedTexture, j: number): number => {
    let sum = 0;
    for (let k = 0; k < n; k++) {
      const p = Math.floor((k * across(s)) / n);
      const q = Math.floor((k * across(t)) / n);
      const o = 4 * (down ? i * s.width + p : p * s.width + i);
      const r = 4 * (down ? j * t.width + q : q * t.width + j);
      const [sa, ta] = [s.rgba[o + 3] / 255, t.rgba[r + 3] / 255];
      for (let c = 0; c < 3; c++) sum += Math.abs(s.rgba[o + c] * sa - t.rgba[r + c] * ta);
      sum += Math.abs(sa - ta) * 255;
    }
    return sum / n;
  };
  let inside = 0;
  let lines = 0;
  for (const t of [a, b]) {
    for (let i = 0; i + 1 < depth(t); i++, lines++) inside += diff(t, i, t, i + 1);
  }
  // A seam a texel wide may have been left out or doubled: some give.
  return diff(a, depth(a) - 1, b, 0) / (inside / Math.max(1, lines) + 12);
}

const mean = (seams: readonly Link[]): number => seams.reduce((sum, l) => sum + l.seam, 0) / seams.length;

/** Two pictures hung edge to edge can match in a place or two and end up as
 * one: cut along the straight line where the pixels fit worst, if they don't
 * fit there. Null when it is one picture. */
function cutApart(
  members: readonly number[],
  seams: readonly Link[],
  at: readonly { x: number; y: number }[],
): [number[], number[]] | null {
  const lines = new Map<string, Link[]>();
  for (const l of seams) {
    const key = l.dx ? `x${at[l.a].x}` : `y${at[l.a].y}`;
    const line = lines.get(key);
    if (line) line.push(l);
    else lines.set(key, [l]);
  }
  const limit = Math.max(BORDER_SEAM, BORDER_RATIO * mean(seams));
  let worst: Link[] | null = null;
  for (const line of lines.values()) {
    if (line.length >= 3 && mean(line) > (worst ? mean(worst) : limit)) worst = line;
  }
  if (!worst) return null;
  const { a, dx } = worst[0];
  const before = (i: number): boolean => (dx ? at[i].x <= at[a].x : at[i].y <= at[a].y);
  return [members.filter(before), members.filter((i) => !before(i))];
}

export function findPictures(batches: readonly GfxBatch[]): SplitPicture[] {
  const ids: string[] = [];
  const textures: DecodedTexture[] = [];
  const indexOf = new Map<string, number>();
  /** How much of each texture its faces show: left, top, right, bottom. */
  const used: [number, number, number, number][] = [];
  const edges = new Map<string, { sides: Side[]; length: number }>();

  for (const b of batches) {
    if (!b.texture || !b.source) continue;
    const id = textureId(b);
    let tex = indexOf.get(id);
    if (tex === undefined) {
      tex = ids.length;
      indexOf.set(id, tex);
      ids.push(id);
      textures.push(b.texture);
      used.push([1, 1, 0, 0]);
    }
    for (let v = 0; v * 3 < b.positions.length; v += 3) {
      const u = [0, 1, 2].map((i) => b.uvs[(v + i) * 2]);
      const t = [0, 1, 2].map((i) => b.uvs[(v + i) * 2 + 1]);
      // Which copy of the texture the face shows. One that shows several
      // repeats it: a pattern, not a piece of a picture.
      const cu = Math.floor((u[0] + u[1] + u[2]) / 3);
      const ct = Math.floor((t[0] + t[1] + t[2]) / 3);
      const off = (x: number): boolean => x < -SLACK || x > 1 + SLACK;
      if (u.some((x) => off(x - cu)) || t.some((x) => off(x - ct))) continue;
      const m = used[tex];
      used[tex] = [
        Math.min(m[0], ...u.map((x) => x - cu)), Math.min(m[1], ...t.map((x) => x - ct)),
        Math.max(m[2], ...u.map((x) => x - cu)), Math.max(m[3], ...t.map((x) => x - ct)),
      ];
      const p = [0, 1, 2].map((i) => b.positions.slice((v + i) * 3, (v + i) * 3 + 3).map(Math.round));
      for (let i = 0; i < 3; i++) {
        const j = (i + 1) % 3;
        const [ki, kj] = [p[i].join(), p[j].join()];
        if (ki === kj) continue;
        const [x, y] = ki < kj ? [i, j] : [j, i];
        const key = ki < kj ? `${ki}|${kj}` : `${kj}|${ki}`;
        let e = edges.get(key);
        if (!e) edges.set(key, (e = { sides: [], length: Math.hypot(...p[i].map((q, k) => q - p[j][k])) }));
        e.sides.push({ tex, uv: [u[x] - cu, t[x] - ct, u[y] - cu, t[y] - ct] });
      }
    }
  }

  const links = new Map<string, Link>();
  for (const { sides, length } of edges.values()) {
    for (let i = 0; i < sides.length; i++) {
      for (let j = i + 1; j < sides.length; j++) {
        let [a, b] = [sides[i], sides[j]];
        if (a.tex === b.tex) continue;
        const d = a.uv.map((x, k) => x - b.uv[k]);
        let dx = Math.round((d[0] + d[2]) / 2);
        let dy = Math.round((d[1] + d[3]) / 2);
        if (Math.abs(dx) + Math.abs(dy) !== 1) continue;
        if (d.some((x, k) => Math.abs(x - (k % 2 ? dy : dx)) > SLACK * 2)) continue;
        if (dx + dy < 0) [a, b, dx, dy] = [b, a, -dx, -dy];
        const key = `${a.tex}:${b.tex}:${dx}`;
        const link = links.get(key);
        if (link) link.length += length;
        else {
          links.set(key, {
            a: a.tex, b: b.tex, dx, dy, length,
            seam: seamOf(textures[a.tex], textures[b.tex], dy === 1),
          });
        }
      }
    }
  }

  // Put together the surest pairs first; a pair that would put two textures
  // in one cell, or one in two, isn't one.
  const at = ids.map((_, i) => ({ group: i, x: 0, y: 0 }));
  const groups = new Map<number, number[]>(ids.map((_, i) => [i, [i]]));
  const sorted = [...links.values()].filter((l) => l.seam <= MAX_SEAM).sort((p, q) => p.seam - q.seam);
  for (const l of sorted) {
    const [a, b] = [at[l.a], at[l.b]];
    if (a.group === b.group) continue;
    const mx = a.x + l.dx - b.x;
    const my = a.y + l.dy - b.y;
    const into = groups.get(a.group)!;
    const from = groups.get(b.group)!;
    const taken = new Set(into.map((i) => `${at[i].x},${at[i].y}`));
    if (from.some((i) => taken.has(`${at[i].x + mx},${at[i].y + my}`))) continue;
    groups.delete(b.group);
    for (const i of from) {
      at[i] = { group: a.group, x: at[i].x + mx, y: at[i].y + my };
      into.push(i);
    }
  }

  const out: SplitPicture[] = [];
  const pending = [...groups.values()];
  for (let members = pending.pop(); members; members = pending.pop()) {
    if (members.length < 2) continue;
    const own = new Set(members);
    const seams = [...links.values()].filter((l) =>
      own.has(l.a) && own.has(l.b) && at[l.b].x - at[l.a].x === l.dx && at[l.b].y - at[l.a].y === l.dy);
    if (seams.length === 0 || mean(seams) > MAX_MEAN_SEAM) continue;
    const parts = cutApart(members, seams, at);
    if (parts) {
      pending.push(...parts);
      continue;
    }
    const x0 = Math.min(...members.map((i) => at[i].x));
    const y0 = Math.min(...members.map((i) => at[i].y));
    const tiles = members
      .map((i) => ({ id: ids[i], texture: textures[i], col: at[i].x - x0, row: at[i].y - y0 }))
      .sort((p, q) => p.row - q.row || p.col - q.col);
    const p: SplitPicture = {
      cols: Math.max(...tiles.map((t) => t.col)) + 1,
      rows: Math.max(...tiles.map((t) => t.row)) + 1,
      tiles,
      shown: { x0: 0, y0: 0, x1: 0, y1: 0 },
    };
    const { xs, ys } = pictureGrid(p);
    /** The pixel at `u` of the cell from a to b; its end when a texel off. */
    const pixel = (a: number, b: number, u: number): number => {
      const x = Math.round(a + u * (b - a));
      return x - a <= 1 ? a : b - x <= 1 ? b : x;
    };
    const { shown } = p;
    [shown.x0, shown.y0] = [xs[p.cols], ys[p.rows]];
    for (const t of tiles) {
      const [u0, v0, u1, v1] = used[indexOf.get(t.id)!];
      shown.x0 = Math.min(shown.x0, pixel(xs[t.col], xs[t.col + 1], u0));
      shown.y0 = Math.min(shown.y0, pixel(ys[t.row], ys[t.row + 1], v0));
      shown.x1 = Math.max(shown.x1, pixel(xs[t.col], xs[t.col + 1], u1));
      shown.y1 = Math.max(shown.y1, pixel(ys[t.row], ys[t.row + 1], v1));
    }
    out.push(p);
  }
  return out.sort((p, q) => q.tiles.length - p.tiles.length);
}

/** Where a picture's columns and rows start, in pixels: each as big as its
 * biggest texture, with the total at the end. */
export function pictureGrid(p: SplitPicture): { xs: number[]; ys: number[] } {
  const lines = (n: number, size: (t: PictureTile) => number, line: (t: PictureTile) => number): number[] => {
    const all = Math.max(...p.tiles.map(size));
    const starts = [0];
    for (let i = 0; i < n; i++) {
      starts.push(starts[i] + (Math.max(0, ...p.tiles.filter((t) => line(t) === i).map(size)) || all));
    }
    return starts;
  };
  return {
    xs: lines(p.cols, (t) => t.texture.width, (t) => t.col),
    ys: lines(p.rows, (t) => t.texture.height, (t) => t.row),
  };
}

/** The picture in one piece, as much of it as the level shows. */
export function joinPicture(p: SplitPicture): DecodedTexture {
  const { xs, ys } = pictureGrid(p);
  const { x0, y0, x1, y1 } = p.shown;
  const width = x1 - x0;
  const height = y1 - y0;
  const rgba = new Uint8Array(width * height * 4);
  for (const { texture: t, col, row } of p.tiles) {
    const [w, h] = [xs[col + 1] - xs[col], ys[row + 1] - ys[row]];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const from = 4 * (Math.floor((y * t.height) / h) * t.width + Math.floor((x * t.width) / w));
        const [px, py] = [xs[col] + x - x0, ys[row] + y - y0];
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        rgba.set(t.rgba.subarray(from, from + 4), 4 * (py * width + px));
      }
    }
  }
  return { width, height, rgba };
}
