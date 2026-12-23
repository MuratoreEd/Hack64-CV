// What a frame is made of once interpreted: one big list of triangles in the
// game's own drawing order, cut into runs that share a material. No THREE
// here; gameView.ts turns this into meshes.

/** An image as the RDP samples it. */
export interface FrameTexture {
  /** Same key, same image and sampling. */
  key: string;
  /** KSEG0 address of the texels, and the segmented one the list named. */
  addr: number;
  segAddr: number;
  fmt: number;
  siz: number;
  width: number;
  height: number;
  /** Bytes from one row to the next. */
  stride: number;
  /** CI formats: KSEG0 address of this palette's first colour (0: none). */
  tlut: number;
  wrapS: "repeat" | "mirror" | "clamp";
  wrapT: "repeat" | "mirror" | "clamp";
  linear: boolean;
}

/** Everything that decides how a triangle is shaded and blended, apart from
 * the colours each vertex carries. */
export interface FrameMaterial {
  key: string;
  /** G_SETCOMBINE's two words. */
  cc0: number;
  cc1: number;
  /** 0: one cycle, 1: two, 2: copy, 3: fill. */
  cycle: number;
  /** What to do with the alpha, worked out from the render mode. */
  blend: "opaque" | "cutout" | "blend";
  /** Discard below the blend colour's alpha (G_AC_THRESHOLD), 0 = off. */
  alphaRef: number;
  depthTest: boolean;
  depthWrite: boolean;
  decal: boolean;
  cull: "none" | "back" | "front" | "both";
  fog: boolean;
  tex0: FrameTexture | null;
  tex1: FrameTexture | null;
}

/** `world`: seen through the level's camera. The other two are flat pictures
 * in screen space (x, y, z in -1..1): what the game draws before the world
 * (the sky) and after it (HUD, dialogs, fades). */
export type FrameSpace = "world" | "backdrop" | "overlay";

export interface FrameDraw {
  material: FrameMaterial;
  space: FrameSpace;
  /** First vertex and how many (three per triangle). */
  start: number;
  count: number;
  /** The display list the game asked for (KSEG0), 0 for what it wrote into
   * the frame's own list. */
  source: number;
  /** Drawn exactly where the level is: through the camera and nothing else. */
  terrain: boolean;
  /** Part of an object, in a level no game is drawing. */
  object?: boolean;
  /** The matrix its first triangle was drawn through, model to eye. */
  modelview: Mat4;
}

/** Vertex data, one entry per triangle corner. */
export class FrameVertices {
  count = 0;
  /** Where the vertex is, in world units; for a billboard, where it hangs. */
  center = new Float32Array(3 * 4096);
  /** Added after the camera: a billboard faces whoever looks (else 0). */
  offset = new Float32Array(3 * 4096);
  /** Texture coordinates for tex0 and tex1, 1 = one image. */
  uv = new Float32Array(4 * 4096);
  shade = new Uint8Array(4 * 4096);
  prim = new Uint8Array(4 * 4096);
  env = new Uint8Array(4 * 4096);
  fogColor = new Uint8Array(4 * 4096);
  /** The RSP's fog multiplier and offset. */
  fog = new Float32Array(2 * 4096);

  /** Make room for `n` more vertices. */
  reserve(n: number): void {
    const have = this.shade.length / 4;
    if (this.count + n <= have) return;
    const size = Math.max(have * 2, this.count + n);
    const f = (a: Float32Array, k: number): Float32Array<ArrayBuffer> => {
      const b = new Float32Array(size * k);
      b.set(a);
      return b;
    };
    const u = (a: Uint8Array): Uint8Array<ArrayBuffer> => {
      const b = new Uint8Array(size * 4);
      b.set(a);
      return b;
    };
    this.center = f(this.center, 3);
    this.offset = f(this.offset, 3);
    this.uv = f(this.uv, 4);
    this.fog = f(this.fog, 2);
    this.shade = u(this.shade);
    this.prim = u(this.prim);
    this.env = u(this.env);
    this.fogColor = u(this.fogColor);
  }
}

/** Row-major 4x4 for row vectors (v * M), the game's convention. */
export type Mat4 = Float64Array;

export interface FrameScene {
  draws: FrameDraw[];
  vertices: FrameVertices;
  /** The game's camera (world to eye), when one was found. */
  camera: Mat4 | null;
  /** The projection the world was drawn with. */
  projection: Mat4 | null;
  /** Commands nothing here knows, by opcode, for diagnosis. */
  unknown: Map<number, number>;
  /** The list ran out of memory or never ended. */
  truncated: boolean;
}
