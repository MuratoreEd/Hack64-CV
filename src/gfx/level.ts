// Orchestrates the textured-level build: RDRAM snapshot bytes → segment table
// → area graph walk → F3D interpretation → material batches ready for THREE.

import { Ram, readSegmentTable } from "./ram";
import {
  collectAreaDisplayLists,
  findBackgroundNode,
  findPerspectiveNode,
  type AreaDisplayList,
  type BackgroundNode,
  type PerspectiveNode,
} from "./graph";
import {
  interpretDisplayList,
  type FogState,
  type GfxBatch,
  type TextureSource,
} from "./f3d";
import type { DecodedTexture } from "./texture";
import type { StillPiece } from "./frame/frame";
import { parseSkybox, type SkyboxImage } from "./skybox";

export interface LevelFog {
  /** Fog blend color, sRGB 0..1. */
  color: [number, number, number];
  /** Eye distance (world units) where fog starts. */
  near: number;
  /** Eye distance where fog fully saturates. */
  far: number;
}

/** One distinct image the level draws with (the texture viewer's list). */
export interface LevelTexture {
  texture: DecodedTexture;
  source: TextureSource;
  /** Triangles drawn with it, over every material that uses it. */
  triangles: number;
}

export interface LevelModel {
  batches: GfxBatch[];
  /** Every texture the terrain uses, most-used first. */
  textures: LevelTexture[];
  displayLists: number;
  triangles: number;
  /** The area's sky panorama, when it has a textured skybox. */
  skybox: SkyboxImage | null;
  /** The area's fog, when any material draws with G_FOG. */
  fog: LevelFog | null;
  /** The same level for the live view's renderer: the memory its lists are
   * in, where each goes, and the lens the game sees them through. */
  source: LevelSource;
}

export interface LevelSource {
  ram: Ram;
  segs: readonly number[];
  pieces: readonly AreaDisplayList[];
  perspective: PerspectiveNode | null;
  /** The objects in it, when no game is there to draw them: their parts,
   * placed for STILL_CAMERA, and how many there are. */
  objects?: { pieces: readonly StillPiece[]; count: number };
}

/** Parse the visual level geometry out of an RDRAM snapshot. Returns null when
 * no loaded area is found (e.g. title screen). */
export function buildLevelModel(rdram: Uint8Array): LevelModel | null {
  const ram = new Ram(rdram);
  const dls = collectAreaDisplayLists(ram);
  if (!dls) return null;
  return buildModelFrom(ram, readSegmentTable(ram), {
    displayLists: dls,
    background: findBackgroundNode(ram),
    perspective: findPerspectiveNode(ram),
  });
}

/** What a level model is drawn from: the area's terrain display lists and
 * the two graph nodes that shape the scene around them. */
export interface AreaGraph {
  displayLists: AreaDisplayList[];
  background: BackgroundNode | null;
  perspective: PerspectiveNode | null;
}

/** Build the model from an area's display lists, read through `ram` and the
 * segment table `segs` (the live game's, or a ROM's stand-in). */
export function buildModelFrom(ram: Ram, segs: number[], graph: AreaGraph): LevelModel | null {
  const dls = graph.displayLists;
  if (dls.length === 0) return null;

  const batches = new Map<string, GfxBatch>();
  const textureCache = new Map<string, DecodedTexture | null>();
  const fogState: FogState = { color: null, fm: 0, fo: 0, used: false };
  for (const dl of dls) {
    if (!dl.place) {
      interpretDisplayList(ram, segs, dl.addr, dl.layer, batches, textureCache, fogState);
      continue;
    }
    // A placed model: drawn on its own, moved into place, then merged.
    const own = new Map<string, GfxBatch>();
    interpretDisplayList(ram, segs, dl.addr, dl.layer, own, textureCache, fogState);
    const m = dl.place;
    for (const [key, b] of own) {
      const p = b.positions;
      for (let i = 0; i < p.length; i += 3) {
        const x = p[i];
        const y = p[i + 1];
        const z = p[i + 2];
        for (let k = 0; k < 3; k++) p[i + k] = x * m[k] + y * m[4 + k] + z * m[8 + k] + m[12 + k];
      }
      const into = batches.get(key);
      if (!into) batches.set(key, b);
      else {
        for (const v of b.positions) into.positions.push(v);
        for (const v of b.uvs) into.uvs.push(v);
        for (const v of b.colors) into.colors.push(v);
      }
    }
  }

  const out = [...batches.values()].filter((b) => b.positions.length > 0);
  let triangles = 0;
  for (const b of out) triangles += b.positions.length / 9;
  if (triangles === 0) return null;
  return {
    batches: out,
    textures: collectTextures(out),
    displayLists: dls.length,
    triangles,
    skybox: parseSkybox(ram, segs, graph.background),
    fog: buildFog(fogState, graph.perspective),
    source: { ram, segs, pieces: dls, perspective: graph.perspective },
  };
}

/** The distinct images among the batches. One image can back several
 * materials (other wrap modes, layers or fog), so they are merged on what
 * decides the pixels: address, format, size and palette. */
function collectTextures(batches: GfxBatch[]): LevelTexture[] {
  const byImage = new Map<string, LevelTexture>();
  for (const b of batches) {
    const { texture, source } = b;
    if (!texture || !source) continue;
    const id = [
      source.segAddr,
      source.fmt,
      source.siz,
      texture.width,
      texture.height,
      source.tlutSegAddr,
      source.palette,
    ].join(":");
    const tris = b.positions.length / 9;
    const seen = byImage.get(id);
    if (seen) seen.triangles += tris;
    else byImage.set(id, { texture, source, triangles: tris });
  }
  return [...byImage.values()].sort(
    (a, b) => b.triangles - a.triangles || a.source.segAddr - b.source.segAddr,
  );
}

/** Convert the captured N64 fog factor into eye-space distances.
 *
 * gSPFogPosition(min, max) encodes fm = 128000/(max-min) and
 * fo = (500-min)*256/(max-min); the RSP's per-vertex fog ramps linearly in
 * NDC z from z0 = -fo/fm to z1 = (256-fo)/fm, where NDC z ∈ [-1, 1] spans
 * near→far plane. Inverting the projection gives eye distances, which is
 * what THREE.Fog wants. (THREE interpolates linearly in eye distance rather
 * than NDC z, so the ramp's shape differs slightly mid-range — endpoints
 * are exact.) */
function buildFog(f: FogState, persp: PerspectiveNode | null): LevelFog | null {
  if (!f.used || !f.color || f.fm <= 0) return null;
  const n = persp?.near ?? 100; // vanilla defaults when the frustum node
  const far = persp?.far ?? 12800; // isn't found or reads garbage
  const zToEye = (z: number): number => {
    const zc = Math.min(1, Math.max(-1, z));
    return (2 * far * n) / (far + n - zc * (far - n));
  };
  return {
    color: [f.color[0] / 255, f.color[1] / 255, f.color[2] / 255],
    near: zToEye(-f.fo / f.fm),
    far: zToEye((256 - f.fo) / f.fm),
  };
}
