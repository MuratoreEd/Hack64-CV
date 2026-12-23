// The RSP and RDP, as far as SM64 needs them: run a frame's display list
// (Fast3D) and write down every triangle, where it ends up in the world and
// how it is shaded. The game has already done the animating, the culling and
// the sorting; this only follows orders.
//
// Commands are documented where they are handled. Encodings from the
// decomp's include/PR/gbi.h (F3D variant).

import { WALLS_TAG } from "../../ingame/tag";
import { Ram } from "../ram";
import { GEO, renderMode } from "./material";
import { identity, invertRigid, multiply, readFixedMatrix, sameMatrix } from "./matrix";
import {
  FrameVertices,
  type FrameDraw,
  type FrameMaterial,
  type FrameScene,
  type FrameSpace,
  type FrameTexture,
  type Mat4,
} from "./state";

export interface InterpretOptions {
  /** World to eye. Everything drawn through it is put back into the world. */
  camera: Mat4 | null;
  /** The frame's own buffer: lists in it are the game's, written this frame. */
  pool?: { base: number; end: number };
  vertices?: FrameVertices;
}

const MAX_COMMANDS = 400000;
const VTX_SLOTS = 32;
const s8 = (v: number): number => (v << 24) >> 24;
const WRAP = ["repeat", "mirror", "clamp", "clamp"] as const;

interface Tile {
  fmt: number;
  siz: number;
  line: number;
  tmem: number;
  palette: number;
  cms: number;
  cmt: number;
  maskS: number;
  maskT: number;
  shiftS: number;
  shiftT: number;
  uls: number;
  ult: number;
  lrs: number;
  lrt: number;
}

interface Light {
  r: number;
  g: number;
  b: number;
  x: number;
  y: number;
  z: number;
}

export class FrameInterpreter {
  readonly scene: FrameScene;
  private readonly v: FrameVertices;
  private readonly segs: number[];
  private readonly cameraInverse: Mat4 | null;

  // --- RSP ---
  private modelview: Mat4 = identity();
  private stack: Mat4[] = [];
  private projection: Mat4 = identity();
  /** What the matrices mean for a vertex; worked out when one is next used. */
  private placed = false;
  private toWorld: Mat4 = identity();
  private billboard = false;
  private terrain = false;
  private space: FrameSpace = "backdrop";
  private worldSeen = false;

  private geo: number = GEO.lighting | GEO.shade | GEO.zbuffer | GEO.cullBack;
  private lights: Light[] = [];
  private lightCount = 1;
  private texOn = false;
  private texTile = 0;
  private scaleS = 0xffff;
  private scaleT = 0xffff;
  private fogMul = 0;
  private fogOff = 0;

  // The vertex buffer: positions already where they belong.
  private readonly vc = new Float64Array(VTX_SLOTS * 3);
  private readonly vo = new Float64Array(VTX_SLOTS * 3);
  private readonly vst = new Float64Array(VTX_SLOTS * 2);
  private readonly vrgba = new Uint8Array(VTX_SLOTS * 4);
  private readonly vset = new Uint8Array(VTX_SLOTS);

  // --- RDP ---
  private modeH = 0;
  private modeL = 0x00552078;
  private cc0 = 0;
  private cc1 = 0;
  private readonly prim = [255, 255, 255, 255];
  private readonly env = [255, 255, 255, 255];
  private readonly fogColor = [0, 0, 0, 255];
  private blendAlpha = 0;
  private fillColor = 0;
  private colorImage = 0;
  private depthImage = 1;
  private timg = { addr: 0, seg: 0, siz: 0, width: 0 };
  private tiles: Tile[] = Array.from({ length: 8 }, () => ({
    fmt: 0, siz: 2, line: 0, tmem: 0, palette: 0, cms: 0, cmt: 0, maskS: 0, maskT: 0,
    shiftS: 0, shiftT: 0, uls: 0, ult: 0, lrs: 124, lrt: 124,
  }));
  /** What was loaded where in texture memory. */
  private tmem = new Map<number, { addr: number; seg: number }>();
  /** Per 16-colour palette: where its colours came from. */
  private palettes = new Array<number>(16).fill(0);

  private material: FrameMaterial | null = null;
  private materials = new Map<string, FrameMaterial>();
  private draw: FrameDraw | null = null;
  /** Top-level list being run (see FrameDraw.source). */
  private source = 0;

  constructor(
    private readonly ram: Ram,
    segs: readonly number[],
    private readonly opts: InterpretOptions,
  ) {
    this.segs = [...segs];
    this.v = opts.vertices ?? new FrameVertices();
    this.cameraInverse = opts.camera ? invertRigid(opts.camera) : null;
    this.scene = {
      draws: [],
      vertices: this.v,
      camera: opts.camera,
      projection: null,
      unknown: new Map(),
      truncated: false,
    };
  }

  /** Start in the middle: as if the camera and a projection were loaded and
   * the game had set up `layer`'s render mode. For lists it isn't drawing. */
  assumeWorld(othermodeL: number, modelview: Mat4): void {
    this.projection = identity();
    this.projection[11] = -1;
    this.projection[15] = 0;
    this.modelview = modelview;
    this.placed = false;
    this.modeL = othermodeL;
    // init_rdp / init_rsp: one cycle, filtered, lit, culled, depth on.
    this.modeH = 0x2000;
    this.geo = GEO.lighting | GEO.shade | GEO.zbuffer | GEO.cullBack;
    // A see-through model's opacity is set by code, in a list that isn't
    // there: solid, not whatever the last list left behind.
    this.env.fill(255);
    this.dirty();
  }

  private inPool(addr: number): boolean {
    const p = this.opts.pool;
    return p !== undefined && addr >= p.base && addr < p.end;
  }

  addressOf(addr: number): number {
    return this.resolve(addr);
  }

  private resolve(addr: number): number {
    if (addr >>> 24 >= 0x80) return addr >>> 0;
    return (0x80000000 + ((this.segs[(addr >>> 24) & 0xf] & 0x1fffffff) + (addr & 0xffffff))) >>> 0;
  }

  /** Run the list at `start` until it ends. */
  run(start: number, source = 0): void {
    const { ram } = this;
    let pc = this.resolve(start);
    const back: number[] = [];
    this.source = source;
    let depthOfSource = source ? -1 : 0;
    for (let steps = 0; ; steps++) {
      if (steps > MAX_COMMANDS || !ram.ok(pc, 8)) {
        this.scene.truncated = true;
        return;
      }
      const w0 = ram.u32(pc);
      const w1 = ram.u32(pc + 4);
      pc += 8;
      const op = w0 >>> 24;
      if (op === 0x06) {
        // G_DL: call (0) or jump (1)
        const to = this.resolve(w1);
        // Our own walls, drawn in the game: the viewer has them already.
        if (ram.ok(to, 8) && ram.u32(to + 4) === WALLS_TAG && ram.u32(to) === 0xe7000000) continue;
        if (((w0 >>> 16) & 0xff) === 0) {
          if (back.length >= 64) {
            this.scene.truncated = true;
            return;
          }
          back.push(pc);
        }
        if (this.source === 0 && !this.inPool(to)) {
          this.source = to;
          depthOfSource = back.length;
          this.draw = null;
        }
        pc = to;
        continue;
      }
      if (op === 0xb8) {
        // G_ENDDL
        if (depthOfSource > 0 && back.length === depthOfSource) {
          this.source = 0;
          this.draw = null;
        }
        const to = back.pop();
        if (to === undefined) return;
        pc = to;
        continue;
      }
      this.command(op, w0, w1);
    }
  }

  private dirty(): void {
    this.material = null;
    this.draw = null;
  }

  private command(op: number, w0: number, w1: number): void {
    const { ram } = this;
    switch (op) {
      // ----------------------------------------------------------- RSP
      case 0x00: // G_SPNOOP
        return;
      case 0x01: { // G_MTX: bit 0 projection, 1 load (else multiply), 2 push
        const how = (w0 >>> 16) & 0xff;
        const at = this.resolve(w1);
        if (!ram.ok(at, 64)) return;
        const m = readFixedMatrix(ram, at);
        if (how & 1) this.projection = how & 2 ? m : multiply(m, this.projection);
        else {
          if (how & 4) this.stack.push(this.modelview);
          if (this.stack.length > 32) this.stack.shift();
          this.modelview = how & 2 ? m : multiply(m, this.modelview);
        }
        this.placed = false;
        return;
      }
      case 0xbd: // G_POPMTX
        this.modelview = this.stack.pop() ?? this.modelview;
        this.placed = false;
        return;
      case 0x03: { // G_MOVEMEM: lights (0x86...), the rest is viewports
        const index = (w0 >>> 16) & 0xff;
        const at = this.resolve(w1);
        if (index < 0x86 || index > 0x94 || !ram.ok(at, 12)) return;
        this.lights[(index - 0x86) >> 1] = {
          r: ram.u8(at), g: ram.u8(at + 1), b: ram.u8(at + 2),
          x: ram.s8(at + 8), y: ram.s8(at + 9), z: ram.s8(at + 10),
        };
        return;
      }
      case 0x04: // G_VTX
        this.loadVertices(this.resolve(w1), ((w0 >>> 20) & 0xf) + 1, (w0 >>> 16) & 0xf);
        return;
      case 0xbf: // G_TRI1, indices times ten
        this.triangle(((w1 >>> 16) & 0xff) / 10, ((w1 >>> 8) & 0xff) / 10, (w1 & 0xff) / 10);
        return;
      case 0xbb: // G_TEXTURE
        this.texOn = (w0 & 0xff) !== 0;
        this.texTile = (w0 >>> 8) & 7;
        this.scaleS = (w1 >>> 16) & 0xffff;
        this.scaleT = w1 & 0xffff;
        this.dirty();
        return;
      case 0xb7: // G_SETGEOMETRYMODE
        if ((this.geo | w1) >>> 0 !== this.geo) this.dirty();
        this.geo = (this.geo | w1) >>> 0;
        return;
      case 0xb6: // G_CLEARGEOMETRYMODE
        if ((this.geo & ~w1) >>> 0 !== this.geo) this.dirty();
        this.geo = (this.geo & ~w1) >>> 0;
        return;
      case 0xbc: { // G_MOVEWORD
        const index = w0 & 0xff;
        const offset = (w0 >>> 8) & 0xffff;
        if (index === 0x06) this.segs[(offset >> 2) & 0xf] = w1 & 0x1fffffff;
        else if (index === 0x02) this.lightCount = Math.max(0, Math.min(7, ((w1 & 0xffff) >> 5) - 1));
        else if (index === 0x08) {
          this.fogMul = w1 >> 16;
          this.fogOff = (w1 << 16) >> 16;
        }
        return;
      }
      case 0xb9: // G_SETOTHERMODE_L / _H: shift, length
      case 0xba: {
        const shift = (w0 >>> 8) & 0xff;
        const mask = (((w0 & 0xff) >= 32 ? 0xffffffff : (1 << (w0 & 0xff)) - 1) << shift) >>> 0;
        if (op === 0xb9) this.modeL = ((this.modeL & ~mask) | (w1 & mask)) >>> 0;
        else this.modeH = ((this.modeH & ~mask) | (w1 & mask)) >>> 0;
        this.dirty();
        return;
      }
      case 0xb4: // G_RDPHALF_1, _2, _CONT: a texture rectangle's other two
      case 0xb3: // words, by whichever pair of names the macro uses
      case 0xb2:
        if (!this.rect) return;
        this.rect.push(w1);
        if (this.rect.length === 4) {
          this.textureRect(this.rect[0], this.rect[1], this.rect[2], this.rect[3]);
          this.rect = null;
        }
        return;
      case 0xbe: // G_CULLDL: the game culls whole objects itself
      case 0xb5: // G_LINE3D
        return;
      // ----------------------------------------------------------- RDP
      case 0xe4: // G_TEXRECT, followed by two RDPHALFs
        this.rect = [w0, w1];
        return;
      case 0xf6: // G_FILLRECT
        this.fillRect(w0, w1);
        return;
      case 0xef: // G_RDPSETOTHERMODE
        this.modeH = w0 & 0xffffff;
        this.modeL = w1;
        this.dirty();
        return;
      case 0xfc: // G_SETCOMBINE
        if (this.cc0 !== (w0 & 0xffffff) || this.cc1 !== w1) this.dirty();
        this.cc0 = w0 & 0xffffff;
        this.cc1 = w1;
        return;
      case 0xfa: // G_SETPRIMCOLOR
        setRgba(this.prim, w1);
        return;
      case 0xfb: // G_SETENVCOLOR
        setRgba(this.env, w1);
        return;
      case 0xf8: // G_SETFOGCOLOR
        setRgba(this.fogColor, w1);
        return;
      case 0xf9: // G_SETBLENDCOLOR
        this.blendAlpha = w1 & 0xff;
        this.dirty();
        return;
      case 0xf7: // G_SETFILLCOLOR
        this.fillColor = w1;
        return;
      case 0xfd: // G_SETTIMG
        this.timg = {
          addr: this.resolve(w1), seg: w1, siz: (w0 >>> 19) & 3, width: (w0 & 0xfff) + 1,
        };
        return;
      case 0xf3: // G_LOADBLOCK
        this.tmem.set(this.tiles[(w1 >>> 24) & 7].tmem, { addr: this.timg.addr, seg: this.timg.seg });
        this.dirty();
        return;
      case 0xf4: { // G_LOADTILE: a rectangle of a bigger image
        const s = (w0 >>> 12) & 0xfff;
        const t = w0 & 0xfff;
        const skip = ((((t >> 2) * this.timg.width + (s >> 2)) * (4 << this.timg.siz)) / 8) | 0;
        this.tmem.set(this.tiles[(w1 >>> 24) & 7].tmem, {
          addr: this.timg.addr + skip, seg: this.timg.seg + skip,
        });
        this.dirty();
        return;
      }
      case 0xf0: { // G_LOADTLUT: colours for one or more palettes
        const first = (this.tiles[(w1 >>> 24) & 7].tmem - 256) >> 4;
        const colours = (((w1 >>> 12) & 0xfff) >> 2) + 1;
        for (let i = 0; i * 16 < colours; i++) {
          if (first + i >= 0 && first + i < 16) this.palettes[first + i] = this.timg.addr + i * 32;
        }
        this.dirty();
        return;
      }
      case 0xf5: { // G_SETTILE
        const t = this.tiles[(w1 >>> 24) & 7];
        t.fmt = (w0 >>> 21) & 7;
        t.siz = (w0 >>> 19) & 3;
        t.line = (w0 >>> 9) & 0x1ff;
        t.tmem = w0 & 0x1ff;
        t.palette = (w1 >>> 20) & 0xf;
        t.cmt = (w1 >>> 18) & 3;
        t.maskT = (w1 >>> 14) & 0xf;
        t.shiftT = (w1 >>> 10) & 0xf;
        t.cms = (w1 >>> 8) & 3;
        t.maskS = (w1 >>> 4) & 0xf;
        t.shiftS = w1 & 0xf;
        this.dirty();
        return;
      }
      case 0xf2: { // G_SETTILESIZE
        const t = this.tiles[(w1 >>> 24) & 7];
        t.uls = (w0 >>> 12) & 0xfff;
        t.ult = w0 & 0xfff;
        t.lrs = (w1 >>> 12) & 0xfff;
        t.lrt = w1 & 0xfff;
        this.dirty();
        return;
      }
      case 0xff: // G_SETCIMG
        this.colorImage = this.resolve(w1);
        return;
      case 0xfe: // G_SETZIMG
        this.depthImage = this.resolve(w1);
        return;
      case 0xed: // G_SETSCISSOR
      case 0xee: // G_SETPRIMDEPTH
      case 0xc0: // G_NOOP
      case 0xe6: case 0xe7: case 0xe8: case 0xe9: // syncs
        return;
      default:
        this.scene.unknown.set(op, (this.scene.unknown.get(op) ?? 0) + 1);
    }
  }

  /** A G_TEXRECT still waiting for its texture coordinates. */
  private rect: number[] | null = null;

  // ----------------------------------------------------------------- vertices

  /** What the current matrices do to a vertex. */
  private place(): void {
    this.placed = true;
    const p = this.projection;
    const mv = this.modelview;
    this.billboard = false;
    this.terrain = false;
    let space: FrameSpace;
    if (Math.abs(p[11]) > 1e-6) {
      space = "world";
      this.worldSeen = true;
      this.scene.projection ??= p;
      const cam = this.opts.camera;
      if (!cam || !this.cameraInverse) this.toWorld = mv;
      else if (sameMatrix(mv, cam)) {
        this.toWorld = IDENTITY;
        this.terrain = true;
      } else {
        this.toWorld = multiply(mv, this.cameraInverse);
        // No rotation left once the camera is applied: it turns with it.
        this.billboard =
          mv[1] === 0 && mv[2] === 0 && mv[4] === 0 && mv[6] === 0 && mv[8] === 0 && mv[9] === 0;
      }
    } else {
      space = this.worldSeen ? "overlay" : "backdrop";
      this.toWorld = multiply(mv, p);
    }
    if (space !== this.space) this.draw = null;
    this.space = space;
    if (this.draw && this.draw.terrain !== this.terrain) this.draw = null;
  }

  private loadVertices(at: number, n: number, first: number): void {
    const { ram, vc, vo, vst, vrgba } = this;
    if (!ram.ok(at, n * 16)) return;
    if (!this.placed) this.place();
    const m = this.toWorld;
    const mv = this.modelview;
    const lit = (this.geo & GEO.lighting) !== 0;
    const gen = lit && (this.geo & GEO.textureGen) !== 0;
    const { lightCount } = this;
    // Lights are given in eye space; bring them to the model instead of every
    // normal to the eye, as the RSP does.
    const dirs: number[] = [];
    const ambient = this.lights[lightCount];
    if (lit) {
      for (let i = 0; i < lightCount; i++) {
        const l = this.lights[i];
        if (l) pushModelDirection(dirs, mv, l.x, l.y, l.z);
        else dirs.push(0, 0, 0);
      }
    }
    const look: number[] = [];
    if (gen) {
      pushModelDirection(look, mv, 1, 0, 0);
      pushModelDirection(look, mv, 0, 1, 0);
    }
    for (let i = 0; i < n && first + i < VTX_SLOTS; i++, at += 16) {
      const k = first + i;
      const x = ram.s16(at);
      const y = ram.s16(at + 2);
      const z = ram.s16(at + 4);
      const k3 = k * 3;
      if (this.space !== "world") {
        const w = x * m[3] + y * m[7] + z * m[11] + m[15] || 1;
        vc[k3] = (x * m[0] + y * m[4] + z * m[8] + m[12]) / w;
        vc[k3 + 1] = (x * m[1] + y * m[5] + z * m[9] + m[13]) / w;
        vc[k3 + 2] = (x * m[2] + y * m[6] + z * m[10] + m[14]) / w;
        vo[k3] = vo[k3 + 1] = vo[k3 + 2] = 0;
      } else if (this.billboard) {
        vc[k3] = m[12];
        vc[k3 + 1] = m[13];
        vc[k3 + 2] = m[14];
        vo[k3] = x * mv[0];
        vo[k3 + 1] = y * mv[5];
        vo[k3 + 2] = z * mv[10];
      } else {
        vc[k3] = x * m[0] + y * m[4] + z * m[8] + m[12];
        vc[k3 + 1] = x * m[1] + y * m[5] + z * m[9] + m[13];
        vc[k3 + 2] = x * m[2] + y * m[6] + z * m[10] + m[14];
        vo[k3] = vo[k3 + 1] = vo[k3 + 2] = 0;
      }
      let s = (ram.s16(at + 8) * this.scaleS) / 65536;
      let t = (ram.s16(at + 10) * this.scaleT) / 65536;
      let r = ram.u8(at + 12);
      let g = ram.u8(at + 13);
      let b = ram.u8(at + 14);
      if (lit) {
        const nx = s8(r);
        const ny = s8(g);
        const nz = s8(b);
        r = ambient?.r ?? 255;
        g = ambient?.g ?? 255;
        b = ambient?.b ?? 255;
        for (let j = 0; j < lightCount; j++) {
          const f = (nx * dirs[j * 3] + ny * dirs[j * 3 + 1] + nz * dirs[j * 3 + 2]) / 127;
          const l = this.lights[j];
          if (f <= 0 || !l) continue;
          r += l.r * f;
          g += l.g * f;
          b += l.b * f;
        }
        if (gen) {
          const dx = (nx * look[0] + ny * look[1] + nz * look[2]) / 127;
          const dy = (nx * look[3] + ny * look[4] + nz * look[5]) / 127;
          s = ((dx + 1) / 4) * this.scaleS;
          t = ((dy + 1) / 4) * this.scaleT;
        }
      }
      vst[k * 2] = s;
      vst[k * 2 + 1] = t;
      vrgba[k * 4] = r > 255 ? 255 : r;
      vrgba[k * 4 + 1] = g > 255 ? 255 : g;
      vrgba[k * 4 + 2] = b > 255 ? 255 : b;
      vrgba[k * 4 + 3] = ram.u8(at + 15);
      this.vset[k] = 1;
    }
  }

  private triangle(a: number, b: number, c: number): void {
    const { vset } = this;
    if (!vset[a] || !vset[b] || !vset[c]) return;
    if (!this.placed) this.place();
    const mat = this.useMaterial();
    if (mat.cull === "both") return;
    const draw = this.useDraw(mat);
    this.v.reserve(3);
    this.corner(a, mat);
    this.corner(b, mat);
    this.corner(c, mat);
    if (this.space !== "world" && mat.tex0 && !mat.tex0.linear) this.toPixels(this.v.count - 3);
    draw.count += 3;
  }

  /** Text and icons are laid out one texel to a pixel, but the screen matrix
   * is only good to a third of one: put the corners of triangle `n` back on
   * the pixels they mean, or a letter loses a column. */
  private toPixels(n: number): void {
    const { center: c } = this.v;
    for (let i = n * 3; i < (n + 3) * 3; i += 3) {
      c[i] = Math.round((c[i] + 1) * 160) / 160 - 1;
      c[i + 1] = 1 - Math.round((1 - c[i + 1]) * 120) / 120;
    }
  }

  private corner(k: number, mat: FrameMaterial): void {
    const { v, vc, vo, vst, vrgba } = this;
    const n = v.count++;
    for (let i = 0; i < 3; i++) {
      v.center[n * 3 + i] = vc[k * 3 + i];
      v.offset[n * 3 + i] = vo[k * 3 + i];
    }
    this.texel(n * 4, mat.tex0, this.texTile, vst[k * 2] / 32, vst[k * 2 + 1] / 32);
    this.texel(n * 4 + 2, mat.tex1, (this.texTile + 1) & 7, vst[k * 2] / 32, vst[k * 2 + 1] / 32);
    for (let i = 0; i < 4; i++) v.shade[n * 4 + i] = vrgba[k * 4 + i];
    this.constants(n);
  }

  private constants(n: number): void {
    const { v } = this;
    for (let i = 0; i < 4; i++) {
      v.prim[n * 4 + i] = this.prim[i];
      v.env[n * 4 + i] = this.env[i];
      v.fogColor[n * 4 + i] = this.fogColor[i];
    }
    v.fog[n * 2] = this.fogMul;
    v.fog[n * 2 + 1] = this.fogOff;
  }

  /** Texture coordinate (texels) to image fractions, at uv[at]. */
  private texel(at: number, tex: FrameTexture | null, tile: number, s: number, t: number): void {
    const { uv } = this.v;
    if (!tex) {
      uv[at] = uv[at + 1] = 0;
      return;
    }
    const d = this.tiles[tile];
    // The RDP's filter sits on texel corners, a GPU's on their centres.
    const half = tex.linear ? 0.5 : 0;
    uv[at] = (shifted(s, d.shiftS) - d.uls / 4 + half) / tex.width;
    uv[at + 1] = (shifted(t, d.shiftT) - d.ult / 4 + half) / tex.height;
  }

  // ---------------------------------------------------------------- materials

  private useDraw(material: FrameMaterial): FrameDraw {
    const d = this.draw;
    if (d && d.material === material) return d;
    this.draw = {
      material,
      space: this.space,
      start: this.v.count,
      count: 0,
      source: this.source,
      terrain: this.terrain,
      modelview: this.modelview,
    };
    this.scene.draws.push(this.draw);
    return this.draw;
  }

  private useMaterial(): FrameMaterial {
    if (this.material) return this.material;
    const cycle = (this.modeH >>> 20) & 3;
    const mode = renderMode(this.modeL, cycle);
    const zbuffer = (this.geo & GEO.zbuffer) !== 0;
    const front = (this.geo & GEO.cullFront) !== 0;
    const back = (this.geo & GEO.cullBack) !== 0;
    const uses = usesTexels(this.cc0, this.cc1, cycle);
    const tex0 = this.texOn && uses.t0 ? this.texture(this.texTile) : null;
    const tex1 = this.texOn && uses.t1 ? this.texture((this.texTile + 1) & 7) : null;
    const m: Omit<FrameMaterial, "key"> = {
      cc0: this.cc0,
      cc1: this.cc1,
      cycle,
      blend: mode.blend,
      alphaRef: mode.alphaTest ? this.blendAlpha : 0,
      depthTest: mode.depthTest && zbuffer,
      depthWrite: mode.depthWrite && zbuffer,
      decal: mode.decal,
      cull: front && back ? "both" : front ? "front" : back ? "back" : "none",
      fog: mode.fog && (this.geo & GEO.fog) !== 0,
      tex0,
      tex1,
    };
    return (this.material = this.intern(m));
  }

  /** The one object for this material, so that equal means identical. */
  private intern(m: Omit<FrameMaterial, "key">): FrameMaterial {
    const key =
      `${m.cc0.toString(36)}.${m.cc1.toString(36)}.${m.cycle}${m.blend[0]}${m.alphaRef}` +
      `.${+m.depthTest}${+m.depthWrite}${+m.decal}${+m.fog}${m.cull}` +
      `|${m.tex0?.key ?? ""}|${m.tex1?.key ?? ""}`;
    let mat = this.materials.get(key);
    if (!mat) this.materials.set(key, (mat = { key, ...m }));
    return mat;
  }

  private texture(index: number): FrameTexture | null {
    const t = this.tiles[index];
    const from = this.tmem.get(t.tmem);
    if (!from) return null;
    const tileW = ((t.lrs - t.uls) >> 2) + 1;
    const tileH = ((t.lrt - t.ult) >> 2) + 1;
    const [width, wrapS] = extent(tileW, t.maskS, t.cms);
    const [height, wrapT] = extent(tileH, t.maskT, t.cmt);
    if (width <= 0 || height <= 0) return null;
    const natural = (width * (4 << t.siz)) / 8;
    // 32-bit texels are split over the two halves of texture memory.
    const row = t.line * (t.siz === 3 ? 16 : 8);
    const stride = row >= natural ? row : natural;
    // Copy mode (the HUD) moves texels as they are, whatever the filter says.
    const linear = ((this.modeH >>> 12) & 3) !== 0 && ((this.modeH >>> 20) & 3) < 2;
    const tlut =
      t.fmt !== 2 ? 0 : t.siz === 0 ? this.palettes[t.palette] : this.palettes[0];
    const key =
      `${from.addr.toString(36)}.${t.fmt}${t.siz}.${width}x${height}.${stride}.${tlut.toString(36)}` +
      `.${wrapS[0]}${wrapT[0]}${+linear}`;
    return {
      key, addr: from.addr, segAddr: from.seg, fmt: t.fmt, siz: t.siz, width, height, stride,
      tlut, wrapS, wrapT, linear,
    };
  }

  // --------------------------------------------------------------- rectangles

  private quad(
    material: FrameMaterial,
    x0: number, y0: number, x1: number, y1: number,
    st: [number, number, number, number],
    color: readonly number[],
  ): void {
    // A rectangle ignores the matrices: screen pixels, 320 x 240.
    const space: FrameSpace = this.worldSeen ? "overlay" : "backdrop";
    if (space !== this.space) this.draw = null;
    const [was, wasTerrain] = [this.space, this.terrain];
    this.space = space;
    this.terrain = false;
    this.draw = null;
    const draw = this.useDraw(material);
    const { v } = this;
    v.reserve(6);
    for (const [cx, cy] of [[0, 0], [0, 1], [1, 1], [0, 0], [1, 1], [1, 0]]) {
      const n = v.count++;
      v.center[n * 3] = (cx ? x1 : x0) / 160 - 1;
      v.center[n * 3 + 1] = 1 - (cy ? y1 : y0) / 120;
      v.center[n * 3 + 2] = 0;
      v.offset[n * 3] = v.offset[n * 3 + 1] = v.offset[n * 3 + 2] = 0;
      this.texel(n * 4, material.tex0, this.rectTile, cx ? st[2] : st[0], cy ? st[3] : st[1]);
      this.texel(n * 4 + 2, material.tex1, (this.rectTile + 1) & 7, cx ? st[2] : st[0], cy ? st[3] : st[1]);
      for (let i = 0; i < 4; i++) v.shade[n * 4 + i] = color[i];
      this.constants(n);
    }
    draw.count += 6;
    this.draw = null;
    this.space = was;
    this.terrain = wasTerrain;
  }

  private rectTile = 0;

  private textureRect(w0: number, w1: number, st: number, d: number): void {
    const cycle = (this.modeH >>> 20) & 3;
    const copy = cycle === 2;
    this.rectTile = (w1 >>> 24) & 7;
    const x0 = ((w1 >>> 12) & 0xfff) / 4;
    const y0 = (w1 & 0xfff) / 4;
    // Copy and fill modes include the last pixel.
    const x1 = ((w0 >>> 12) & 0xfff) / 4 + (copy ? 1 : 0);
    const y1 = (w0 & 0xfff) / 4 + (copy ? 1 : 0);
    const s = (st >> 16) / 32;
    const t = ((st << 16) >> 16) / 32;
    const ds = (d >> 16) / 1024 / (copy ? 4 : 1);
    const dt = ((d << 16) >> 16) / 1024;
    const uses = copy ? { t0: true, t1: false } : usesTexels(this.cc0, this.cc1, cycle);
    const mode = renderMode(this.modeL, cycle);
    const mat = this.intern({
      cc0: this.cc0,
      cc1: this.cc1,
      cycle,
      blend: mode.blend,
      alphaRef: 0,
      depthTest: false,
      depthWrite: false,
      decal: false,
      cull: "none",
      fog: false,
      tex0: uses.t0 ? this.texture(this.rectTile) : null,
      tex1: uses.t1 ? this.texture((this.rectTile + 1) & 7) : null,
    });
    this.quad(mat, x0, y0, x1, y1, [s, t, s + ds * (x1 - x0), t + dt * (y1 - y0)], WHITE);
  }

  private fillRect(w0: number, w1: number): void {
    if (this.colorImage === this.depthImage) return; // clearing the z-buffer
    const cycle = (this.modeH >>> 20) & 3;
    const fill = cycle >= 2;
    const c = this.fillColor & 0xffff;
    // The bars that hide a TV's overscan: nothing here has any.
    if (fill && this.worldSeen && (w0 & 0xfff) - (w1 & 0xfff) < 40 && ((w0 >>> 12) & 0xfff) - ((w1 >>> 12) & 0xfff) >= 1272) {
      return;
    }
    const five = (v: number): number => ((v & 31) * 255) / 31;
    const color = fill ? [five(c >> 11), five(c >> 6), five(c >> 1), 255] : WHITE;
    const more = fill ? 1 : 0;
    const mat = this.intern({
      cc0: this.cc0, cc1: this.cc1, cycle: fill ? 3 : cycle,
      blend: fill ? "opaque" : renderMode(this.modeL, cycle).blend,
      alphaRef: 0, depthTest: false, depthWrite: false, decal: false, cull: "none", fog: false,
      tex0: null, tex1: null,
    });
    this.quad(
      mat,
      ((w1 >>> 12) & 0xfff) / 4, (w1 & 0xfff) / 4,
      ((w0 >>> 12) & 0xfff) / 4 + more, (w0 & 0xfff) / 4 + more,
      [0, 0, 0, 0], color,
    );
  }
}

const IDENTITY = identity();
const WHITE = [255, 255, 255, 255];

function setRgba(into: number[], w: number): void {
  into[0] = w >>> 24;
  into[1] = (w >>> 16) & 0xff;
  into[2] = (w >>> 8) & 0xff;
  into[3] = w & 0xff;
}

/** An eye-space direction as the model sees it, made unit length. */
function pushModelDirection(out: number[], mv: Mat4, x: number, y: number, z: number): void {
  const a = mv[0] * x + mv[1] * y + mv[2] * z;
  const b = mv[4] * x + mv[5] * y + mv[6] * z;
  const c = mv[8] * x + mv[9] * y + mv[10] * z;
  const len = Math.hypot(a, b, c) || 1;
  out.push(a / len, b / len, c / len);
}

/** A tile's shift field: 1-10 shrink the coordinate, 11-15 grow it. */
function shifted(v: number, shift: number): number {
  return shift === 0 ? v : shift <= 10 ? v / (1 << shift) : v * (1 << (16 - shift));
}

/** How many texels of the image matter along one axis, and what lies past
 * them. The mask says where the image repeats, the tile where it is clamped. */
function extent(tile: number, mask: number, cm: number): [number, (typeof WRAP)[number]] {
  const clamp = (cm & 2) !== 0;
  if (mask === 0) return [tile, "clamp"];
  const period = 1 << mask;
  if (clamp && tile <= period) return [tile, "clamp"];
  return [period, WRAP[cm & 1]];
}

/** Which of the two texels a combine setting reads. */
export function usesTexels(cc0: number, cc1: number, cycle: number): { t0: boolean; t1: boolean } {
  if (cycle === 2) return { t0: true, t1: false };
  if (cycle === 3) return { t0: false, t1: false };
  let t0 = false;
  let t1 = false;
  // In the second cycle the two names trade places.
  const color = (v: number, second: boolean): void => {
    if (v === 1) second ? (t1 = true) : (t0 = true);
    else if (v === 2) second ? (t0 = true) : (t1 = true);
  };
  const c = combineFields(cc0, cc1);
  for (const [i, f] of (cycle === 1 ? c : [c[0]]).entries()) {
    const second = i === 1;
    for (const v of [f.a, f.b, f.c, f.d]) color(v, second);
    if (f.c === 8) color(1, second); // texel alpha as a colour factor
    if (f.c === 9) color(2, second);
    for (const v of [f.aa, f.ab, f.ac, f.ad]) color(v, second);
  }
  return { t0, t1 };
}

export interface CombineCycle {
  /** Colour: (a - b) * c + d. */
  a: number;
  b: number;
  c: number;
  d: number;
  /** Alpha: the same. */
  aa: number;
  ab: number;
  ac: number;
  ad: number;
}

/** G_SETCOMBINE taken apart: two cycles of (a - b) * c + d. */
export function combineFields(cc0: number, cc1: number): [CombineCycle, CombineCycle] {
  return [
    {
      a: (cc0 >>> 20) & 0xf, c: (cc0 >>> 15) & 0x1f, aa: (cc0 >>> 12) & 7, ac: (cc0 >>> 9) & 7,
      b: (cc1 >>> 28) & 0xf, d: (cc1 >>> 15) & 7, ab: (cc1 >>> 12) & 7, ad: (cc1 >>> 9) & 7,
    },
    {
      a: (cc0 >>> 5) & 0xf, c: cc0 & 0x1f, b: (cc1 >>> 24) & 0xf, aa: (cc1 >>> 21) & 7,
      ac: (cc1 >>> 18) & 7, d: (cc1 >>> 6) & 7, ab: (cc1 >>> 3) & 7, ad: cc1 & 7,
    },
  ];
}

