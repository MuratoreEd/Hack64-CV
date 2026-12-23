// Draws interpreted frames (gfx/frame): the game's own picture, but placed in
// the world so it can be looked at from anywhere, next to the collision.
//
// A frame is one vertex buffer and a list of runs in the game's drawing
// order. That order is what makes N64 transparency come out right, so every
// run goes through THREE's transparent queue, which keeps it.

import * as THREE from "three";
import type { Ram } from "../gfx/ram";
import { interpretLevel, type Unseen } from "../gfx/frame/frame";
import type { LevelSource } from "../gfx/level";
import { decodeFrameTexture, textureChanged } from "../gfx/frame/texture";
import type {
  FrameDraw,
  FrameMaterial,
  FrameScene,
  FrameTexture,
  FrameVertices,
} from "../gfx/frame/state";
import { fragmentShader, programKey, vertexShader } from "./combinerShader";

interface CachedTexture {
  desc: FrameTexture;
  map: THREE.DataTexture;
  used: number;
}

interface CachedMaterial {
  mat: THREE.ShaderMaterial;
  used: number;
}

/** Frames a texture or material may go unused before it is dropped. */
const KEEP = 900;

/** Textures and materials, shared by everything drawn from one memory. */
export class FrameAssets {
  private textures = new Map<string, CachedTexture>();
  private materials = new Map<string, CachedMaterial>();
  private readonly blank = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  private clock = 0;
  readonly uniforms = {
    /** World to scene units. */
    uScale: { value: 1 },
    /** The game's depth: z row's two numbers, w's, and whether to fog. */
    uFogDepth: { value: new THREE.Vector4(-1, 0, -1, 0) },
    /** Where the N64's screen is on the canvas (device pixels): its left, its
     * top, and how wide and high one of its pixels is. */
    uFlat: { value: new THREE.Vector4(0, 0, 1, 1) },
  };

  constructor(private readonly anisotropy: number) {
    this.blank.needsUpdate = true;
  }

  /** Note what the last game frame wrote; false forgets every image. */
  refresh(ram: Ram, changed: ((addr: number, len: number) => boolean) | null): void {
    this.clock++;
    for (const [key, t] of this.textures) {
      if (this.clock - t.used > KEEP) {
        t.map.dispose();
        this.textures.delete(key);
      } else if (!changed || textureChanged(t.desc, changed)) {
        const image = decodeFrameTexture(ram, t.desc);
        if (!image) continue;
        (t.map.image as { data: Uint8Array }).data = image.rgba;
        t.map.needsUpdate = true;
      }
    }
    for (const [key, m] of this.materials) {
      if (this.clock - m.used > KEEP) {
        m.mat.dispose();
        this.materials.delete(key);
      }
    }
  }

  private texture(ram: Ram, desc: FrameTexture): THREE.Texture {
    let t = this.textures.get(desc.key);
    if (!t) {
      const image = decodeFrameTexture(ram, desc);
      if (!image) return this.blank;
      const map = new THREE.DataTexture(image.rgba, image.width, image.height);
      map.wrapS = WRAPPING[desc.wrapS];
      map.wrapT = WRAPPING[desc.wrapT];
      map.magFilter = desc.linear ? THREE.LinearFilter : THREE.NearestFilter;
      map.minFilter = THREE.LinearMipmapLinearFilter;
      map.generateMipmaps = true;
      map.anisotropy = this.anisotropy;
      map.needsUpdate = true;
      this.textures.set(desc.key, (t = { desc, map, used: 0 }));
    }
    t.used = this.clock;
    return t.map;
  }

  material(ram: Ram, m: FrameMaterial, flat: boolean, ghost: boolean): THREE.ShaderMaterial {
    const key = `${m.key}${flat ? "#flat" : ""}${ghost ? "#ghost" : ""}`;
    let c = this.materials.get(key);
    if (!c) {
      const mat = new THREE.ShaderMaterial({
        vertexShader: vertexShader(flat),
        fragmentShader: fragmentShader(m, flat),
        uniforms: {
          ...this.uniforms,
          uTex0: { value: this.blank },
          uTex1: { value: this.blank },
          uAlphaRef: { value: m.alphaRef / 255 },
          uGhost: { value: ghost ? GHOST : 1 },
        },
        transparent: true, // keeps the game's order (see the top)
        side: m.cull === "none" ? THREE.DoubleSide : m.cull === "front" ? THREE.BackSide : THREE.FrontSide,
        blending: m.blend === "blend" || ghost ? THREE.NormalBlending : THREE.NoBlending,
        // GL only writes depth while testing it.
        depthTest: m.depthTest || m.depthWrite,
        depthFunc: m.depthTest ? THREE.LessEqualDepth : THREE.AlwaysDepth,
        depthWrite: m.depthWrite,
        polygonOffset: m.decal,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      mat.name = programKey(m, flat);
      this.materials.set(key, (c = { mat, used: 0 }));
    }
    c.used = this.clock;
    c.mat.uniforms.uTex0.value = m.tex0 ? this.texture(ram, m.tex0) : this.blank;
    c.mat.uniforms.uTex1.value = m.tex1 ? this.texture(ram, m.tex1) : this.blank;
    return c.mat;
  }

  dispose(): void {
    for (const t of this.textures.values()) t.map.dispose();
    for (const m of this.materials.values()) m.mat.dispose();
    this.textures.clear();
    this.materials.clear();
  }
}

/** How solid something is that the game isn't drawing any more. */
const GHOST = 0.7;

const WRAPPING = {
  repeat: THREE.RepeatWrapping,
  mirror: THREE.MirroredRepeatWrapping,
  clamp: THREE.ClampToEdgeWrapping,
} as const;

const ATTRIBUTES = [
  ["position", "center", 3, false],
  ["aOffset", "offset", 3, false],
  ["aUv", "uv", 4, false],
  ["aFog", "fog", 2, false],
  ["aShade", "shade", 4, true],
  ["aPrim", "prim", 4, true],
  ["aEnv", "env", 4, true],
  ["aFogColor", "fogColor", 4, true],
] as const;

type Attributes = Map<string, THREE.BufferAttribute>;

/** A frame's vertices on the GPU. Several meshes can draw from one. */
export class FrameBuffers {
  private attributes: Attributes = new Map();

  /** Upload `v`. True when these are new buffers, not the old ones refilled. */
  update(v: FrameVertices): boolean {
    if (this.attributes.get("position")?.array !== v.center) {
      this.attributes = new Map();
      for (const [name, field, size, bytes] of ATTRIBUTES) {
        const a = new THREE.BufferAttribute(v[field], size, bytes);
        a.setUsage(THREE.DynamicDrawUsage);
        this.attributes.set(name, a);
      }
      return true;
    }
    for (const a of this.attributes.values()) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, v.count * a.itemSize);
      a.needsUpdate = true;
    }
    return false;
  }

  geometry(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    for (const [name, a] of this.attributes) geo.setAttribute(name, a);
    return geo;
  }
}

/** Runs of a FrameBuffers, each with its material. */
export class FrameMesh {
  readonly mesh = new THREE.Mesh(new THREE.BufferGeometry(), [] as THREE.Material[]);

  constructor(order: number) {
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = order;
  }

  /** `fresh`: what FrameBuffers.update said. */
  set(
    buffers: FrameBuffers,
    fresh: boolean,
    draws: readonly FrameDraw[],
    materialOf: (d: FrameDraw) => THREE.Material,
  ): void {
    if (fresh) {
      this.mesh.geometry.dispose();
      this.mesh.geometry = buffers.geometry();
    }
    const geo = this.mesh.geometry;
    geo.clearGroups();
    const materials: THREE.Material[] = [];
    for (const d of draws) {
      if (d.count === 0) continue;
      const mat = materialOf(d);
      const last = geo.groups[geo.groups.length - 1];
      if (last && materials[materials.length - 1] === mat && last.start + last.count === d.start) {
        last.count += d.count;
        continue;
      }
      geo.addGroup(d.start, d.count, materials.length);
      materials.push(mat);
    }
    this.mesh.material = materials;
    this.mesh.visible = materials.length > 0;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
  }
}

/** The live picture: the world as the game drew it this frame, and what it
 * drew flat on top. */
export class GameView {
  /** In world units; the viewer scales it. */
  readonly group = new THREE.Group();
  private readonly overlayScene = new THREE.Scene();
  private readonly flatCamera = new THREE.Camera();
  private readonly world = new FrameMesh(-1);
  private readonly flat = new FrameMesh(0);
  private readonly buffers = new FrameBuffers();
  /** What the game left out: other rooms, and objects, faded. */
  private readonly unseen = new THREE.Group();
  private readonly rooms = new FrameMesh(-2);
  private readonly roomBuffers = new FrameBuffers();
  private roomsShown: FrameScene | null = null;
  private readonly ghosts = new FrameMesh(-0.5);
  private readonly ghostBuffers = new FrameBuffers();
  readonly assets: FrameAssets;
  /** The camera and projection of the frame on show. */
  frame: FrameScene | null = null;

  constructor(renderer: THREE.WebGLRenderer) {
    this.assets = new FrameAssets(Math.min(8, renderer.capabilities.getMaxAnisotropy()));
    this.unseen.add(this.rooms.mesh, this.ghosts.mesh);
    this.group.add(this.world.mesh, this.unseen);
    this.overlayScene.add(this.flat.mesh);
  }

  /** Show what the game leaves out, or only what it draws. */
  setUnseenVisible(visible: boolean): void {
    this.unseen.visible = visible;
  }

  /** Show a frame. `changed`: which memory it brought (null: all of it). */
  set(
    scene: FrameScene,
    unseen: Unseen,
    ram: Ram,
    changed: ((addr: number, len: number) => boolean) | null,
  ): void {
    this.frame = scene;
    this.assets.refresh(ram, changed);
    const p = scene.projection;
    if (p) {
      const u = this.assets.uniforms.uFogDepth.value;
      u.set(p[10], p[14], p[11], u.w);
    }
    const fresh = this.buffers.update(scene.vertices);
    this.world.set(this.buffers, fresh, scene.draws.filter((d) => d.space === "world"), (d) =>
      this.assets.material(ram, d.material, false, false));
    this.flat.set(this.buffers, fresh, scene.draws.filter((d) => d.space === "overlay"), (d) =>
      this.assets.material(ram, d.material, true, false));

    const { rooms, objects } = unseen;
    // Rooms stay put: uploaded once, but their images still count as used.
    const upload = rooms !== null && rooms !== this.roomsShown && this.roomBuffers.update(rooms.vertices);
    this.roomsShown = rooms;
    this.rooms.set(this.roomBuffers, upload, rooms?.draws ?? [], (d) =>
      this.assets.material(ram, d.material, false, false));
    const freshGhosts = objects !== null && this.ghostBuffers.update(objects.vertices);
    this.ghosts.set(this.ghostBuffers, freshGhosts, objects?.draws ?? [], (d) =>
      this.assets.material(ram, d.material, false, true));
  }

  /** The flat layer (HUD, dialogs), over what is on the canvas already, in
   * the middle 4:3 of a `w` x `h` view. */
  renderOverlay(renderer: THREE.WebGLRenderer, w: number, h: number): void {
    if (!this.flat.mesh.visible) return;
    const vw = Math.min(w, (h * 4) / 3);
    const vh = (vw * 3) / 4;
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    const r = renderer.getPixelRatio();
    // Rounded as the renderer rounds its viewport: a fraction off picks the
    // neighbouring texel.
    const [x, y, pw, ph] = [(w - vw) / 2, (h - vh) / 2, vw, vh].map((n) => Math.round(n * r));
    this.assets.uniforms.uFlat.value.set(x, y + ph, pw / 320, ph / 240);
    renderer.setViewport((w - vw) / 2, (h - vh) / 2, vw, vh);
    renderer.render(this.overlayScene, this.flatCamera);
    renderer.setViewport(0, 0, w, h);
    renderer.autoClear = auto;
  }

  dispose(): void {
    for (const m of [this.world, this.flat, this.rooms, this.ghosts]) m.dispose();
    this.assets.dispose();
  }
}

/** The level on its own, for when no game is drawing it. */
export class LevelView {
  readonly group = new THREE.Group();
  readonly assets: FrameAssets;
  private readonly mesh = new FrameMesh(-1);
  private readonly buffers = new FrameBuffers();
  private readonly draws: readonly FrameDraw[];
  /** Whether it brought objects of its own. */
  readonly hasObjects: boolean;

  constructor(renderer: THREE.WebGLRenderer, private readonly source: LevelSource, objects: boolean) {
    this.assets = new FrameAssets(Math.min(8, renderer.capabilities.getMaxAnisotropy()));
    const scene = interpretLevel(source);
    const p = scene.projection!;
    this.assets.uniforms.uFogDepth.value.set(p[10], p[14], p[11], 0);
    this.draws = scene.draws;
    this.hasObjects = scene.draws.some((d) => d.object);
    this.buffers.update(scene.vertices);
    this.show(true, objects);
    this.group.add(this.mesh.mesh);
  }

  /** The level with its objects, or bare. One mesh either way: water has to
   * be drawn after what is under it. */
  setObjectsVisible(visible: boolean): void {
    this.show(false, visible);
  }

  private show(fresh: boolean, objects: boolean): void {
    const draws = objects ? this.draws : this.draws.filter((d) => !d.object);
    this.mesh.set(this.buffers, fresh, draws, (d) =>
      this.assets.material(this.source.ram, d.material, false, false));
  }

  dispose(): void {
    this.mesh.dispose();
    this.assets.dispose();
  }
}
