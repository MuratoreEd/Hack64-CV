// Replacing textures in an open ROM. Works on the ROM's copy in memory: the
// level is drawn from those bytes, so a change shows at once, and the changed
// ROM is saved as a new file. The file it came from is never written.
//
// Only textures stored as they are can be replaced. A compressed one (all of
// the original game's) would have to be packed again with everything around
// it, and may no longer fit.

import type { TextureSource } from "../gfx/f3d";
import type { DecodedTexture } from "../gfx/texture";
import type { SplitPicture } from "../gfx/pictures";

/** A texture as the level draws it. */
export interface Drawn {
  source: TextureSource;
  texture: DecodedTexture;
}

/** The first MB after the header: the game's code, under the checksum the
 * console tests at power-on. Nothing in it is taken for a texture. */
const CODE_END = 0x101000;

const byteSize = (d: Drawn): number => (d.texture.width * d.texture.height * (4 << d.source.siz)) >> 3;

/** RGBA8 pixels as an N64 texture; null for a format that isn't covered (the
 * ones with a palette, which other textures may share). */
export function encodeTexture(rgba: Uint8Array, w: number, h: number, fmt: number, siz: number): Uint8Array | null {
  const n = w * h;
  const out = new Uint8Array((n * (4 << siz)) >> 3);
  const to = (v: number, max: number): number => Math.round((v * max) / 255);
  /** Store texel i, `bits` wide. */
  const put = (i: number, v: number): void => {
    if (siz === 0) out[i >> 1] |= i & 1 ? v : v << 4;
    else if (siz === 1) out[i] = v;
    else {
      out[i * 2] = v >> 8;
      out[i * 2 + 1] = v & 0xff;
    }
  };
  const grey = (o: number): number => rgba[o] * 0.299 + rgba[o + 1] * 0.587 + rgba[o + 2] * 0.114;
  if (fmt === 0 && siz === 3) {
    out.set(rgba.subarray(0, n * 4));
    return out;
  }
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const a = rgba[o + 3];
    if (fmt === 0 && siz === 2) {
      let c = [rgba[o], rgba[o + 1], rgba[o + 2]];
      if (a < 128) c = edgeColour(rgba, w, h, i);
      put(i, (to(c[0], 31) << 11) | (to(c[1], 31) << 6) | (to(c[2], 31) << 1) | (a < 128 ? 0 : 1));
    } else if (fmt === 3 && siz === 2) put(i, (Math.round(grey(o)) << 8) | a);
    else if (fmt === 3 && siz === 1) put(i, (to(grey(o), 15) << 4) | to(a, 15));
    else if (fmt === 3 && siz === 0) put(i, (to(grey(o), 7) << 1) | (a < 128 ? 0 : 1));
    else if (fmt === 4 && siz === 1) put(i, Math.round(grey(o)));
    else if (fmt === 4 && siz === 0) put(i, to(grey(o), 15));
    else return null;
  }
  return out;
}

/** What colour to give a see-through texel: its neighbours', which filtering
 * mixes it with. Black would show as a dark rim. */
function edgeColour(rgba: Uint8Array, w: number, h: number, i: number): number[] {
  const sum = [0, 0, 0];
  let n = 0;
  const [x, y] = [i % w, Math.floor(i / w)];
  for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++) {
    for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
      const o = (v * w + u) * 4;
      if (rgba[o + 3] < 128) continue;
      for (let k = 0; k < 3; k++) sum[k] += rgba[o + k];
      n++;
    }
  }
  return n ? sum.map((s) => s / n) : sum;
}

/** Every other place in `rom` that holds the same bytes as one of `ranges`,
 * by range. Textures of a single colour are left alone: any blank stretch
 * would match. */
export function findCopies(rom: Uint8Array, ranges: readonly { at: number; size: number }[]): number[][] {
  const out = ranges.map((): number[] => []);
  const words = new Uint32Array(rom.buffer, rom.byteOffset, rom.length >> 2);
  // One word of each to look for: the one that is rarest in it.
  const anchors = new Map<number, { range: number; word: number }[]>();
  const hint = new Uint8Array(0x10000);
  ranges.forEach(({ at, size }, range) => {
    const count = new Map<number, number>();
    const own = words.subarray(at >> 2, (at + size) >> 2);
    for (const w of own) count.set(w, (count.get(w) ?? 0) + 1);
    if (at % 4 || count.size < 2) return;
    let word = 0;
    own.forEach((w, i) => {
      if (count.get(w)! < count.get(own[word])!) word = i;
    });
    const list = anchors.get(own[word]);
    if (list) list.push({ range, word });
    else anchors.set(own[word], [{ range, word }]);
    hint[own[word] >>> 16] = 1;
  });
  if (anchors.size === 0) return out;
  for (let i = CODE_END >> 2; i < words.length; i++) {
    if (!hint[words[i] >>> 16]) continue;
    for (const { range, word } of anchors.get(words[i]) ?? []) {
      const { at, size } = ranges[range];
      const start = i - word;
      const n = size >> 2;
      if (start * 4 === at || start * 4 < CODE_END || start % 2 || start + n > words.length) continue;
      let k = 0;
      while (k < n && words[start + k] === words[(at >> 2) + k]) k++;
      if (k === n) out[range].push(start * 4);
    }
  }
  return out;
}

export class TextureEdits {
  /** The ROM as it was opened, from the first change on. */
  private original: Uint8Array | null = null;
  /** Where something was written: position and size. */
  private readonly touched = new Map<number, number>();
  private readonly copies = new Map<number, number[]>();
  /** The textures whose copies were changed along with them. */
  private readonly along = new Set<number>();
  /** Changes that no saved file has. */
  unsaved = false;
  /** Split pictures by the textures of their level, as first found: a new
   * picture needn't join up as well as the old one did. */
  readonly pictures = new Map<string, SplitPicture[]>();

  constructor(private readonly rom: Uint8Array) {}

  /** Where in the ROM a texture is, or why it can't be replaced. */
  locate(d: Drawn, segments: ReadonlyMap<number, Uint8Array>): number | string {
    if (!encodeTexture(new Uint8Array(4 * 8), 8, 1, d.source.fmt, d.source.siz)) {
      return "Its format uses a color palette, which can't be replaced yet.";
    }
    const bytes = segments.get(d.source.segAddr >>> 24);
    const off = d.source.segAddr & 0xffffff;
    if (!bytes || off + byteSize(d) > bytes.length) return "It isn't part of the level's own data.";
    if (bytes.buffer !== this.rom.buffer) {
      return "It is stored compressed in this ROM, which can't be replaced yet.";
    }
    const at = bytes.byteOffset - this.rom.byteOffset + off;
    return at < CODE_END ? "It is stored among the game's code." : at;
  }

  /** How many other places in the ROM hold the same image as these. */
  countCopies(places: readonly { at: number; size: number }[]): number {
    this.lookUp(places);
    return places.reduce((n, p) => n + this.copies.get(p.at)!.length, 0);
  }

  private lookUp(places: readonly { at: number; size: number }[]): void {
    const fresh = places.filter((p) => !this.copies.has(p.at));
    if (fresh.length === 0) return;
    // As the ROM was: a texture changed on its own still has its copies.
    findCopies(this.original ?? this.rom, fresh).forEach((c, i) => this.copies.set(fresh[i].at, c));
  }

  replace(parts: readonly { at: number; bytes: Uint8Array }[], withCopies: boolean): void {
    const places = parts.map((p) => ({ at: p.at, size: p.bytes.length }));
    this.lookUp(places);
    this.original ??= this.rom.slice();
    for (const { at, bytes } of parts) {
      if (withCopies) this.along.add(at);
      for (const to of withCopies ? [at, ...this.copies.get(at)!] : [at]) {
        this.rom.set(bytes, to);
        this.touched.set(to, Math.max(bytes.length, this.touched.get(to) ?? 0));
      }
    }
    this.unsaved = true;
  }

  /** Put the original back, in the copies too if they were changed along. */
  restore(places: readonly { at: number; size: number }[]): void {
    if (!this.original) return;
    for (const { at, size } of places) {
      for (const to of this.along.delete(at) ? [at, ...this.copies.get(at)!] : [at]) {
        this.rom.set(this.original.subarray(to, to + size), to);
      }
    }
    this.unsaved = this.changed;
  }

  isChanged(at: number, size: number): boolean {
    const was = this.original;
    if (!was) return false;
    for (let i = at; i < at + size; i++) if (this.rom[i] !== was[i]) return true;
    return false;
  }

  /** Whether the ROM differs from the file it was opened from. */
  get changed(): boolean {
    return [...this.touched].some(([at, size]) => this.isChanged(at, size));
  }
}

export { byteSize as textureBytes };
