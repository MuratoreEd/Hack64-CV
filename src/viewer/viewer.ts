// Three.js scene wrapper: camera, WASD fly controls, lighting, helpers, and
// the live-swappable collision mesh + Mario marker.

import * as THREE from "three";
import type { Vec3 } from "../net/protocol";
import type { Surface, LevelBounds } from "../collision/surface";
import { SurfaceKind, deriveLevelBounds } from "../collision/surface";
import { SURFACE_FLAG_DYNAMIC } from "../collision/constants";
import { columnSpan } from "../collision/queries";
import { buildCollisionMesh } from "./collisionMesh";
import type { CollisionMeshView } from "./collisionMesh";
import type {
  InvisibleWallSegment,
  InvisibleWallKind,
} from "../probe/invisibleWalls";
import { ANOMALY_KIND_COLOR, ANOMALY_KINDS } from "./palette";
import type { LevelFog, LevelModel } from "../gfx/level";
import type { SkyboxImage } from "../gfx/skybox";
import type { FrameScene } from "../gfx/frame/state";
import { invertRigid } from "../gfx/frame/matrix";
import type { Ram } from "../gfx/ram";
import { GameView, LevelView } from "./gameView";
import type { Unseen } from "../gfx/frame/frame";

const EMPTY_COUNTS = (): Record<SurfaceKind, number> => ({
  [SurfaceKind.Floor]: 0,
  [SurfaceKind.Wall]: 0,
  [SurfaceKind.Ceiling]: 0,
});

/** One rendered anomaly box: a run of adjacent blocked unit columns sharing a
 * blocked interval (collision units, inclusive integer cell ranges). */
export interface AnomalyBox {
  cellX0: number;
  cellX1: number;
  cellZ0: number;
  cellZ1: number;
  yLow: number;
  yHigh: number;
}

/** Things in the level worth finding, drawn as fixed-size screen badges. */
/** "starAbsent": a star the level places on this spot that is not loaded
 * right now (another act, or already gone) — drawn as an outline.
 * "starFake": a troll star (collectibles.ts FakeStar) — grey, crossed out.
 * "box": a yellow exclamation box; "boxRed" / "boxGreen" / "boxBlue" the cap
 * boxes; "boxAbsent" one that isn't loaded (another act, or broken). */
export type MarkerKind =
  | "star"
  | "starAbsent"
  | "starFake"
  | "redCoin"
  | "secret"
  | "box"
  | "boxRed"
  | "boxGreen"
  | "boxBlue"
  | "boxAbsent";

export interface ViewerOptions {
  zFlip?: boolean;
}

export class Viewer {
  readonly scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private helpers = new THREE.Group();

  // Fly camera: WASD move, Space/C up/down, Shift fast, drag to look.
  // Orientation is yaw/pitch ("YXZ" Euler — no roll); speed scales with the
  // loaded level's size so vanilla and 4×-scale hacks both feel right.
  private keys = new Set<string>();
  private clock = new THREE.Clock();
  private flySpeed = 4000; // units/sec, overwritten by frame()
  private flySpeedScale = 1; // user multiplier from the HUD slider
  // Render-on-demand: skip the draw entirely on frames where neither the
  // camera nor the scene changed. While the camera IS moving on a high-DPI
  // screen, render at pixel ratio 1 (motion masks the softness) and restore
  // the full-resolution frame the moment it stops.
  private needsRender = true;
  private baseRatio = 1;
  private lowRes = false;
  private yaw = 0;
  private pitch = 0;
  private lastPointer: { x: number; y: number } | null = null;
  // The collision mesh in two parts: level geometry (rebuilt only when the
  // static pool changes) and object surfaces (rebuilt on every pool update —
  // the bridge re-streams whenever a platform moves, and rebuilding 12k level
  // triangles plus their wireframe 10×/s for that was pure waste).
  private staticView: CollisionMeshView | null = null;
  private staticKey: string | null = null;
  private dynamicView: CollisionMeshView | null = null;
  /** The pool's own object surfaces (a live pool has only those near Mario). */
  private poolDynamic: Surface[] = [];
  /** Every object's collision, built by main.ts; shown instead of poolDynamic
   * when set. */
  private objectSurfaces: Surface[] | null = null;
  private objectsVisible = true;
  private modelObjectsVisible = true;
  // Per-kind visibility is the viewer's state, not a mesh's: freshly built
  // meshes inherit it (they used to come back all-visible on every pool
  // refresh while the HUD checkbox still said hidden).
  private kindVisible: Record<SurfaceKind, boolean> = {
    [SurfaceKind.Floor]: true,
    [SurfaceKind.Wall]: true,
    [SurfaceKind.Ceiling]: true,
  };
  private marioMarker: THREE.Sprite | null = null;
  private landingSpot: THREE.Group | null = null;
  /** The badge's way to where the last game frame put Mario. */
  private marioGlide: { from: THREE.Vector3; to: THREE.Vector3; start: number } | null = null;
  // Star / red-coin badges: one sprite per object, one shared material per
  // kind. Unlike Mario's badge they keep a constant size ON SCREEN, so they
  // can be spotted from the far side of the level, and they still draw
  // through geometry for the same reason, but faded there (see xrayMaterial).
  private markerGroups: Record<MarkerKind, THREE.Group> = {
    star: new THREE.Group(),
    starAbsent: new THREE.Group(),
    starFake: new THREE.Group(),
    redCoin: new THREE.Group(),
    secret: new THREE.Group(),
    box: new THREE.Group(),
    boxRed: new THREE.Group(),
    boxGreen: new THREE.Group(),
    boxBlue: new THREE.Group(),
    boxAbsent: new THREE.Group(),
  };
  private markerMaterials: Partial<Record<MarkerKind, THREE.SpriteMaterial>> = {};
  // Whether a badge is behind something is read from a depth-only render of
  // the level (no badges, overlays or sky), made just before each frame. Its
  // uniforms are shared by every badge material.
  private xrayTarget = new THREE.WebGLRenderTarget(1, 1, {
    depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
  });
  private xrayUniforms: XrayUniforms = {
    uXrayDepth: { value: this.xrayTarget.depthTexture },
    uXrayBias: { value: XRAY_BIAS },
    uXrayLift: { value: XRAY_LIFT },
    uXrayNear: { value: 10 },
    uXrayDim: { value: XRAY_BEHIND_OPACITY },
  };
  private zFlip: boolean;
  // Camera framing is explicit: the last derived bounds are kept so main.ts
  // can reframe() on a real level/area change, while mid-level geometry
  // refreshes (objects spawning/despawning re-stream the pool) leave the
  // camera alone.
  private lastBounds: LevelBounds | null = null;
  private framedOnce = false;

  // Textured level model (parsed from the game's own display lists). Lives in
  // WORLD units; the scene is collision space, so the group is scaled by
  // 1/worldScale. The textured/collision toggle swaps which mesh renders —
  // the anomaly overlay stays visible in both views. Textured is the default
  // and takes over as soon as a model parses; until then applyViewMode falls
  // back to the collision mesh.
  private levelView: LevelView | null = null;
  private modelScale = 1;
  private texturedVisible = true;

  // The game's own picture, frame by frame (gameView.ts), in place of the
  // level model while the game is connected. `following`: seen through the
  // game's camera instead of the free one.
  private readonly gameView: GameView;
  private gameViewWanted = true;
  private following = false;
  /** Flying or looking around while following hands the camera back. */
  onFollowEnded: (() => void) | null = null;

  // Sky panorama parsed from the game (an inverted cylinder that follows the
  // camera, drawn first and never writing depth, so it acts as a background).
  private skyboxGroup: THREE.Group | null = null;
  private skyboxVisible = true;

  // The game's fog. Only the level and the game's picture have it: the
  // collision mesh, overlays, marker, and sky always render unfogged. Off by
  // default; the HUD toggle flips it.
  private fogInfo: LevelFog | null = null;
  private fogEnabled = false;

  // Probe anomalies: one mesh per kind (for per-kind color + toggles + a
  // single draw call regardless of box count) grouped together, plus one
  // owning-segment entry per rendered box (a segment tiles into many boxes)
  // so a raycast face maps back to its segment. A separate highlight mesh
  // marks the picked one.
  private anomalyGroup = new THREE.Group();
  private anomalyMeshes = new Map<InvisibleWallKind, THREE.Mesh>();
  private anomalySegsByKind = new Map<InvisibleWallKind, InvisibleWallSegment[]>();
  // Parallel to anomalySegsByKind: the cells + interval each box covers, so a
  // pick can report the clicked column's own numbers, not a segment's union.
  private anomalyBoxesByKind = new Map<InvisibleWallKind, (AnomalyBox | null)[]>();
  // Leaky walls drawn as the strip on the wall itself (true, the default) or
  // as the cells in front of it Mario's centre reaches (false). The last
  // anomaly set is kept so switching redraws it.
  private leakyFlat = true;
  private lastAnomalies: InvisibleWallSegment[] = [];
  private anomalyKindVisible = new Map<InvisibleWallKind, boolean>();
  // User-chosen overlay color per kind (HUD color pickers), overriding the
  // palette default; persists across anomaly rebuilds.
  private anomalyKindColor = new Map<InvisibleWallKind, number>();
  // World scale the anomalies on screen were probed at: it decides where an
  // integer column physically sits (columnSpan).
  private anomalyScale = 1;
  private anomalyHighlight: THREE.Mesh | null = null;
  private highlightedSegment: InvisibleWallSegment | null = null;
  // Per kind: the first triangle of each pick item (see setAnomalies).
  private anomalyItemStart = new Map<InvisibleWallKind, number[]>();
  private raycaster = new THREE.Raycaster();
  private pointerDown: { x: number; y: number } | null = null;
  /** Called on a click that hits (or misses) an anomaly quad. */
  onAnomalyPick:
    | ((seg: InvisibleWallSegment | null, box: AnomalyBox | null) => void)
    | null = null;

  constructor(
    private container: HTMLElement,
    opts: ViewerOptions = {},
  ) {
    this.zFlip = opts.zFlip ?? false;
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;

    this.scene.background = new THREE.Color(0x12141a);

    this.camera = new THREE.PerspectiveCamera(FREE_FOV, w / h, 10, 500000);
    this.camera.position.set(4000, 4000, 4000);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      stencil: true, // overlapping leaky strips: see stripMaterial
      powerPreference: "high-performance",
    });
    this.renderer.setSize(w, h);
    this.baseRatio = Math.min(window.devicePixelRatio, 2);
    this.renderer.setPixelRatio(this.baseRatio);
    container.appendChild(this.renderer.domElement);
    this.gameView = new GameView(this.renderer);
    this.gameView.group.visible = false;
    this.scene.add(this.gameView.group);

    this.camera.rotation.order = "YXZ";

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x40404f, 1.1));
    const dir = new THREE.DirectionalLight(0xffffff, 1.15);
    dir.position.set(1, 2, 1.5);
    this.scene.add(dir);

    this.scene.add(this.helpers);
    this.helpers.visible = false; // grid & axes off by default (HUD toggle)
    this.anomalyGroup.renderOrder = 2;
    this.scene.add(this.anomalyGroup);
    for (const g of Object.values(this.markerGroups)) this.scene.add(g);
    for (const k of ANOMALY_KINDS) {
      this.anomalyKindVisible.set(k, true);
      this.anomalyKindColor.set(k, ANOMALY_KIND_COLOR[k]);
    }

    // Mouse look + click-to-inspect: a drag rotates the view; a press that
    // moves <5px is a pick. Move/up live on window so drags survive leaving
    // the canvas.
    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", (e) => {
      this.pointerDown = { x: e.clientX, y: e.clientY };
      this.lastPointer = { x: e.clientX, y: e.clientY };
      // Keep receiving the drag (and, above all, its END) when the pointer
      // leaves the window: a button released outside it used to go unseen,
      // leaving the camera glued to the mouse until the next click.
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // pointer already gone
      }
    });
    const endDrag = (): void => {
      this.lastPointer = null;
      this.pointerDown = null;
    };
    window.addEventListener("pointercancel", endDrag);
    window.addEventListener("pointermove", (e) => {
      if (!this.lastPointer) return;
      if (e.buttons === 0) {
        endDrag(); // the release was missed: stop following the mouse
        return;
      }
      const dx = e.clientX - this.lastPointer.x;
      const dy = e.clientY - this.lastPointer.y;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      if (this.following) {
        if (dx === 0 && dy === 0) return;
        this.endFollowing();
      }
      this.yaw -= dx * 0.0035;
      this.pitch = THREE.MathUtils.clamp(
        this.pitch - dy * 0.0035,
        -Math.PI / 2 + 0.02,
        Math.PI / 2 - 0.02,
      );
      this.applyLook();
    });
    window.addEventListener("pointerup", (e) => {
      this.lastPointer = null;
      const d = this.pointerDown;
      this.pointerDown = null;
      if (!d) return;
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return; // a drag
      this.handlePick(e.clientX, e.clientY);
    });

    // Fly keys. KeyboardEvent.code keeps WASD physical on non-QWERTY layouts.
    window.addEventListener("keydown", (e) => this.onKey(e, true));
    window.addEventListener("keyup", (e) => this.onKey(e, false));
    window.addEventListener("blur", () => {
      this.keys.clear();
      endDrag();
    });

    new ResizeObserver(() => this.onResize()).observe(container);
    this.animate = this.animate.bind(this);
    requestAnimationFrame(this.animate);
  }

  /** Show a surface pool. `staticKey` (staticFingerprint of the pool) lets
   * the level-geometry mesh survive updates that only moved objects; without
   * it everything is rebuilt. */
  setSurfaces(surfaces: Surface[], staticKey?: string): void {
    const isDynamic = (s: Surface) => (s.flags & SURFACE_FLAG_DYNAMIC) !== 0;
    const staticChanged = staticKey === undefined || staticKey !== this.staticKey;
    if (staticChanged) {
      const statics = surfaces.filter((s) => !isDynamic(s));
      this.replaceView("static", buildCollisionMesh(statics, { zFlip: this.zFlip }));
      this.staticKey = staticKey ?? null;
      // Objects can sit far outside the level (parked at the origin, say), so
      // bounds come from level geometry when there is any.
      const bounds = deriveLevelBounds(statics.length > 0 ? statics : surfaces);
      this.rebuildHelpers(bounds);
      this.lastBounds = bounds;
      // Frame only the very first scene (the offline demo). After that the
      // camera is the user's; main.ts calls reframe() on a real level change.
      if (!this.framedOnce && Number.isFinite(bounds.minX)) {
        this.framedOnce = true;
        this.frame(bounds);
      }
    }
    this.poolDynamic = surfaces.filter(isDynamic);
    if (!this.objectSurfaces) this.rebuildDynamic();
    this.applyViewMode();
  }

  /** Show every object's collision (null: fall back to the pool's own object
   * surfaces). */
  setObjectSurfaces(surfaces: Surface[] | null): void {
    this.objectSurfaces = surfaces;
    this.rebuildDynamic();
    this.applyViewMode();
  }

  /** The textured level's own objects, which only a ROM's has. */
  setModelObjectsVisible(visible: boolean): void {
    this.modelObjectsVisible = visible;
    this.levelView?.setObjectsVisible(visible);
    this.applyViewMode();
  }

  /** Object collision on or off — in the textured view too, where it is the
   * only sign of the solid objects while their models aren't drawn. */
  setObjectsVisible(visible: boolean): void {
    this.objectsVisible = visible;
    this.applyViewMode();
  }

  private rebuildDynamic(): void {
    this.replaceView(
      "dynamic",
      buildCollisionMesh(this.objectSurfaces ?? this.poolDynamic, { zFlip: this.zFlip }),
    );
  }

  private replaceView(which: "static" | "dynamic", view: CollisionMeshView): void {
    const old = which === "static" ? this.staticView : this.dynamicView;
    if (old) {
      this.scene.remove(old.group);
      old.dispose();
    }
    for (const k of Object.keys(this.kindVisible) as SurfaceKind[]) {
      view.setKindVisible(k, this.kindVisible[k]);
    }
    this.scene.add(view.group);
    if (which === "static") this.staticView = view;
    else this.dynamicView = view;
    this.needsRender = true;
  }

  /** Re-frame the camera on the current level's bounds. frame() is a pure
   * function of the bounds, so repeated calls during a level transition are
   * visually idempotent. */
  reframe(): void {
    if (this.lastBounds) this.frame(this.lastBounds);
  }

  get counts(): Record<SurfaceKind, number> {
    const out = EMPTY_COUNTS();
    for (const v of [this.staticView, this.dynamicView]) {
      if (!v) continue;
      for (const k of Object.keys(out) as SurfaceKind[]) out[k] += v.counts[k];
    }
    return out;
  }

  setKindVisible(kind: SurfaceKind, visible: boolean): void {
    this.kindVisible[kind] = visible;
    this.staticView?.setKindVisible(kind, visible);
    this.applyViewMode();
  }

  // --- Textured level model ---

  get hasLevelModel(): boolean {
    return this.levelView !== null;
  }

  /** Swap in a freshly parsed level model (null to clear). */
  setLevelModel(model: LevelModel | null): void {
    if (this.levelView) {
      this.scene.remove(this.levelView.group);
      this.levelView.dispose();
      this.levelView = null;
    }
    if (this.skyboxGroup) {
      this.scene.remove(this.skyboxGroup);
      this.skyboxGroup.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          const mat = obj.material as THREE.MeshBasicMaterial;
          mat.map?.dispose();
          mat.dispose();
        }
      });
      this.skyboxGroup = null;
    }
    if (model) {
      this.levelView = new LevelView(this.renderer, model.source, this.modelObjectsVisible);
      this.scene.add(this.levelView.group);
      this.updateModelTransform();
      if (model.skybox) {
        this.skyboxGroup = this.buildSkybox(model.skybox);
        this.skyboxGroup.visible = this.skyboxVisible;
        this.scene.add(this.skyboxGroup);
      }
    }
    this.fogInfo = model?.fog ?? null;
    this.applyFog();
    this.applyViewMode();
  }

  // --- The game's own picture ---

  /** Show a game frame (null: there is none to show). `changed`: which memory
   * it brought, null for all of it. */
  setGameFrame(
    frame: FrameScene | null,
    unseen: Unseen | null,
    ram: Ram | null,
    changed: ((addr: number, len: number) => boolean) | null,
  ): void {
    const had = this.gameView.frame !== null;
    if (frame && unseen && ram) this.gameView.set(frame, unseen, ram, changed);
    else this.gameView.frame = null;
    if (had !== (this.gameView.frame !== null)) this.applyViewMode();
    if (this.following) this.followGame();
    this.needsRender = true;
  }

  /** Whether frames are wanted at all; interpreting one isn't free. */
  get wantsGameFrames(): boolean {
    return this.gameViewWanted && this.texturedVisible;
  }

  setGameViewWanted(wanted: boolean): void {
    this.gameViewWanted = wanted;
    if (!wanted) this.gameView.frame = null; // what's next starts afresh
    this.applyViewMode();
  }

  /** Look through the game's camera, or stay where it last was. */
  setFollowing(on: boolean): void {
    if (on === this.following) return;
    this.following = on;
    if (on) this.followGame();
    else {
      // Carry on from here: level, with the viewer's own lens.
      const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, "YXZ");
      this.pitch = THREE.MathUtils.clamp(e.x, -Math.PI / 2 + 0.02, Math.PI / 2 - 0.02);
      this.yaw = e.y;
      this.camera.fov = FREE_FOV;
      this.camera.updateProjectionMatrix();
      this.applyLook();
    }
    this.applyFog();
    this.applyViewMode();
  }

  private get showsGame(): boolean {
    return this.wantsGameFrames && this.gameView.frame !== null;
  }

  private followGame(): void {
    const { camera, projection } = this.gameView.frame ?? {};
    if (!camera || !projection) return;
    // Row vectors to THREE's columns: the same sixteen numbers in order.
    const pose = new THREE.Matrix4().fromArray(invertRigid(camera));
    this.camera.quaternion.setFromRotationMatrix(pose);
    this.camera.position.setFromMatrixPosition(pose).divideScalar(this.modelScale);
    const cot = Math.abs(projection[5] / projection[11]);
    // The game's picture is 4:3: a wider window shows more to the sides, a
    // narrower one more above and below.
    const narrow = Math.max(1, 4 / 3 / this.camera.aspect);
    this.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(narrow / cot));
    this.camera.updateProjectionMatrix();
    this.needsRender = true;
  }

  get hasFog(): boolean {
    return this.fogInfo !== null;
  }

  /** Toggle the game's fog (only fogged model materials participate). */
  setFogEnabled(enabled: boolean): void {
    this.fogEnabled = enabled;
    this.applyFog();
  }

  private applyFog(): void {
    // The game's camera always gets the game's fog.
    this.gameView.assets.uniforms.uFogDepth.value.w = this.fogEnabled || this.following ? 1 : 0;
    if (this.levelView) this.levelView.assets.uniforms.uFogDepth.value.w = this.fogEnabled ? 1 : 0;
    this.needsRender = true;
  }

  get hasSkybox(): boolean {
    return this.skyboxGroup !== null;
  }

  setSkyboxVisible(visible: boolean): void {
    this.skyboxVisible = visible;
    if (this.skyboxGroup) this.skyboxGroup.visible = visible;
    this.needsRender = true;
  }

  /** Show/hide the origin axes + XZ grid helpers. Survives level swaps —
   * rebuildHelpers repopulates the same group. */
  setHelpersVisible(visible: boolean): void {
    this.helpers.visible = visible;
    this.needsRender = true;
  }

  /** The game's 360° sky panorama on the inside of a cylinder (band covers
   * roughly ±45° of pitch), capped by solid disks tinted from the panorama's
   * top/bottom rows. Drawn before everything else without touching the depth
   * buffer, so level geometry always wins — a pure background. */
  private buildSkybox(sky: SkyboxImage): THREE.Group {
    const R = 5000; // arbitrary: depth is ignored, it only must sit in-frustum
    const group = new THREE.Group();

    const map = new THREE.DataTexture(
      sky.rgba,
      sky.width,
      sky.height,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    map.wrapS = THREE.RepeatWrapping; // seamless around the yaw seam
    map.wrapT = THREE.ClampToEdgeWrapping;
    map.magFilter = THREE.LinearFilter;
    map.minFilter = THREE.LinearFilter;
    map.colorSpace = THREE.SRGBColorSpace;
    map.needsUpdate = true;

    const skyMat = (opts: THREE.MeshBasicMaterialParameters): THREE.MeshBasicMaterial =>
      new THREE.MeshBasicMaterial({
        depthWrite: false,
        depthTest: false,
        fog: false, // the sky is beyond the fog by definition
        ...opts,
      });

    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(R, R, 2 * R, 48, 1, true),
      skyMat({ map, side: THREE.BackSide }),
    );
    const cap = (y: number, color: [number, number, number]): THREE.Mesh => {
      // The averages are sRGB, like the panorama they came from: say so, or
      // Color() takes them as linear and the caps come out washed-out next to
      // the band's edge rows.
      const c = new THREE.Color().setRGB(color[0], color[1], color[2], THREE.SRGBColorSpace);
      const m = new THREE.Mesh(
        new THREE.CircleGeometry(R, 48),
        skyMat({ color: c, side: THREE.DoubleSide }),
      );
      m.rotation.x = Math.PI / 2;
      m.position.y = y;
      return m;
    };
    for (const mesh of [band, cap(R, sky.topColor), cap(-R, sky.bottomColor)]) {
      mesh.renderOrder = -10;
      mesh.frustumCulled = false; // always centered on the camera anyway
      group.add(mesh);
    }
    return group;
  }

  /** World→collision scale for placing the model in collision space. */
  setModelScale(scale: number): void {
    if (scale === this.modelScale) return;
    this.modelScale = scale;
    this.xrayUniforms.uXrayBias.value = XRAY_BIAS / scale;
    this.xrayUniforms.uXrayLift.value = XRAY_LIFT / scale;
    this.updateModelTransform();
    this.applyFog(); // fog distances are world units / scale
  }

  /** true = show the textured level, false = show collision surfaces. The
   * anomaly overlay renders in both. */
  setTexturedVisible(visible: boolean): void {
    this.texturedVisible = visible;
    this.applyViewMode();
  }

  private updateModelTransform(): void {
    const s = 1 / this.modelScale;
    this.gameView.group.scale.set(s, s, this.zFlip ? -s : s);
    this.gameView.assets.uniforms.uScale.value = s;
    this.needsRender = true;
    if (!this.levelView) return;
    this.levelView.group.scale.copy(this.gameView.group.scale);
    this.levelView.assets.uniforms.uScale.value = s;
  }

  private applyViewMode(): void {
    const game = this.showsGame;
    const textured = game || (this.texturedVisible && this.levelView !== null);
    this.gameView.group.visible = game;
    if (this.levelView) this.levelView.group.visible = textured && !game;
    this.gameView.setUnseenVisible(!this.following);
    if (this.staticView) this.staticView.group.visible = !textured;
    // Their collision would cover the objects themselves.
    const models = game || (textured && this.modelObjectsVisible && this.levelView?.hasObjects === true);
    if (this.dynamicView) this.dynamicView.group.visible = this.objectsVisible && !models;
    // Which kinds to show is a choice for the collision view, and only
    // offered there: elsewhere objects are whole.
    for (const k of Object.keys(this.kindVisible) as SurfaceKind[]) {
      this.dynamicView?.setKindVisible(k, textured || this.kindVisible[k]);
    }
    this.needsRender = true;
  }

  /** Append the 36 vertices (12 triangles, 108 floats) of an axis-aligned box
   * spanning [x0,x1]×[yLow,yHigh]×[z0,z1] (z coords already flip-adjusted).
   * A degenerate vertical interval is inflated slightly to stay visible;
   * winding doesn't matter — the anomaly material is double-sided. */
  private static pushBox(
    out: number[],
    x0: number, x1: number,
    yLow: number, yHigh: number,
    z0: number, z1: number,
  ): void {
    const yB = Math.min(yLow, yHigh);
    const yT = Math.max(yHigh, yB + 2);
    const za = Math.min(z0, z1);
    const zb = Math.max(z0, z1);
    out.push(
      // -Z / +Z faces
      x0, yB, za, x1, yB, za, x1, yT, za, x0, yB, za, x1, yT, za, x0, yT, za,
      x0, yB, zb, x1, yB, zb, x1, yT, zb, x0, yB, zb, x1, yT, zb, x0, yT, zb,
      // -X / +X faces
      x0, yB, za, x0, yB, zb, x0, yT, zb, x0, yB, za, x0, yT, zb, x0, yT, za,
      x1, yB, za, x1, yB, zb, x1, yT, zb, x1, yB, za, x1, yT, zb, x1, yT, za,
      // bottom / top faces
      x0, yB, za, x1, yB, za, x1, yB, zb, x0, yB, za, x1, yB, zb, x0, yB, zb,
      x0, yT, za, x1, yT, za, x1, yT, zb, x0, yT, za, x1, yT, zb, x0, yT, zb,
    );
  }

  /** Build the boxes for one segment: every blocked unit column renders as a
   * unit-footprint box from its own yLow to yHigh — exactly the cells the
   * probe proved blocked, no flat wall stretched between them. Runs of
   * ADJACENT columns sharing an identical blocked interval are greedily fused
   * (rows along x, then equal strips along z) purely as a draw optimization:
   * the rendered union is identical to per-cell boxes. Falls back to the
   * segment's XZ bounding box for hand-built columnless segments. Returns a
   * flat position array, 108 floats per box — callers recover the box count
   * from `length / 108` to map picks back to owning segments. */
  private segmentBoxes(s: InvisibleWallSegment, boxes?: AnomalyBox[]): number[] {
    const zs = this.zFlip ? -1 : 1;
    const out: number[] = [];
    if (s.columns.length === 0) {
      Viewer.pushBox(
        out,
        Math.min(s.x0, s.x1) - 0.5, Math.max(s.x0, s.x1) + 0.5,
        s.yLow, s.yHigh,
        (Math.min(s.z0, s.z1) - 0.5) * zs, (Math.max(s.z0, s.z1) + 0.5) * zs,
      );
      boxes?.push({
        cellX0: Math.round(Math.min(s.x0, s.x1)), cellX1: Math.round(Math.max(s.x0, s.x1)),
        cellZ0: Math.round(Math.min(s.z0, s.z1)), cellZ1: Math.round(Math.max(s.z0, s.z1)),
        yLow: s.yLow, yHigh: s.yHigh,
      });
      return out;
    }
    // Row pass: bucket columns by (z, blocked interval), fuse consecutive x.
    const rows = new Map<string, number[]>();
    for (const c of s.columns) {
      const key = `${c.z}|${c.yLow}|${c.yHigh}`;
      const xs = rows.get(key);
      if (xs) xs.push(c.x);
      else rows.set(key, [c.x]);
    }
    // Strip pass: bucket x-runs by (x extent, interval), fuse consecutive z.
    const strips = new Map<string, number[]>();
    for (const [key, xs] of rows) {
      const [z, yLow, yHigh] = key.split("|");
      xs.sort((a, b) => a - b);
      let x0 = xs[0];
      let x1 = xs[0];
      const emit = () => {
        const k = `${x0}|${x1}|${yLow}|${yHigh}`;
        const zList = strips.get(k);
        if (zList) zList.push(Number(z));
        else strips.set(k, [Number(z)]);
      };
      for (let i = 1; i < xs.length; i++) {
        if (xs[i] === x1 + 1) x1 = xs[i];
        else if (xs[i] !== x1) {
          emit();
          x0 = x1 = xs[i];
        }
      }
      emit();
    }
    for (const [key, zList] of strips) {
      const [x0, x1, yLow, yHigh] = key.split("|").map(Number);
      zList.sort((a, b) => a - b);
      let z0 = zList[0];
      let z1 = zList[0];
      const emit = () => {
        // The box covers exactly the positions the engine files under these
        // columns — not the integers' surroundings (boxes used to be centred
        // on the integer, half a cell off the real column).
        const scale = this.anomalyScale;
        Viewer.pushBox(
          out,
          columnSpan(x0, scale)[0], columnSpan(x1, scale)[1],
          yLow, yHigh,
          columnSpan(z0, scale)[0] * zs, columnSpan(z1, scale)[1] * zs,
        );
        boxes?.push({ cellX0: x0, cellX1: x1, cellZ0: z0, cellZ1: z1, yLow, yHigh });
      };
      for (let i = 1; i < zList.length; i++) {
        if (zList[i] === z1 + 1) z1 = zList[i];
        else if (zList[i] !== z1) {
          emit();
          z0 = z1 = zList[i];
        }
      }
      emit();
    }
    return out;
  }

  /** The triangles one segment draws as: its boxes (12 triangles a box, one
   * AnomalyBox each), or, for a leaky wall in flat mode, its strip on the
   * wall (2 triangles a band, no boxes). `per` = triangles per pick item. */
  private segmentShape(
    s: InvisibleWallSegment,
    boxes?: (AnomalyBox | null)[],
  ): { positions: number[]; per: number } {
    if (this.leakyFlat && s.kind === "leaky-wall" && s.leakStrip && s.leakStrip.length > 0) {
      const zs = this.zFlip ? -1 : 1;
      const q = s.leakStrip;
      const positions = new Array<number>(q.length);
      for (let i = 0; i < q.length; i += 3) {
        positions[i] = q[i];
        positions[i + 1] = q[i + 1];
        positions[i + 2] = q[i + 2] * zs;
      }
      // One pick item for the whole strip: a click anywhere on it is the wall.
      boxes?.push(null);
      return { positions, per: positions.length / 9 };
    }
    return { positions: this.segmentBoxes(s, boxes as AnomalyBox[] | undefined), per: 12 };
  }

  /** Draw leaky walls as the strip on the wall (true) or as the cells in
   * front of it (false), and redraw what's on screen that way. */
  setLeakyFlat(flat: boolean): void {
    if (flat === this.leakyFlat) return;
    this.leakyFlat = flat;
    const picked = this.highlightedSegment;
    this.setAnomalies(this.lastAnomalies, this.anomalyScale);
    if (picked && this.lastAnomalies.includes(picked)) this.highlightSegment(picked);
  }

  /** Render probe anomalies as glowing unit columns — one box per blocked
   * cell (adjacent equal-height cells fused, union unchanged), colored by
   * kind. One mesh (one draw call) per kind regardless of how many boxes it
   * holds, so kinds stay independently toggleable/pickable. Pass [] to
   * clear. */
  setAnomalies(segments: InvisibleWallSegment[], worldScale = 1): void {
    this.anomalyScale = worldScale;
    this.lastAnomalies = segments;
    this.onAnomaliesChange?.();
    for (const mesh of this.anomalyMeshes.values()) {
      this.anomalyGroup.remove(mesh);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    this.anomalyMeshes.clear();
    this.anomalySegsByKind.clear();
    this.anomalyBoxesByKind.clear();
    this.anomalyItemStart.clear();
    this.highlightSegment(null);
    this.needsRender = true;
    if (segments.length === 0) return;

    const byKind = new Map<InvisibleWallKind, InvisibleWallSegment[]>();
    for (const s of segments) {
      const g = byKind.get(s.kind);
      if (g) g.push(s);
      else byKind.set(s.kind, [s]);
    }

    for (const [kind, segs] of byKind) {
      // One owning segment per pick item (a box, or a whole leaky strip),
      // and the triangle each item starts at, so a raycast face maps
      // straight back to it — a segment contributes many boxes.
      const chunks: number[][] = [];
      const strips = this.leakyFlat && kind === "leaky-wall";
      const lifts: number[] = [];
      const boxSegs: InvisibleWallSegment[] = [];
      const boxes: (AnomalyBox | null)[] = [];
      const starts: number[] = [];
      let total = 0;
      for (const s of segs) {
        const { positions: q, per } = this.segmentShape(s, boxes);
        chunks.push(q);
        for (let i = 0; i < q.length / 9 / per; i++) {
          starts.push(total / 9 + i * per);
          boxSegs.push(s);
        }
        total += q.length;
        if (strips) {
          const [x, y, z] = (s.leakStrip?.length && s.leakLift) || [0, 0, 0];
          for (let i = 0; i < q.length; i += 3) lifts.push(x, y, this.zFlip ? -z : z);
        }
      }
      const positions = new Float32Array(total);
      let p = 0;
      for (const q of chunks) for (let k = 0; k < q.length; k++) positions[p++] = q[k];
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      const mat = new THREE.MeshBasicMaterial({
        color: this.anomalyKindColor.get(kind) ?? ANOMALY_KIND_COLOR[kind],
        transparent: true,
        opacity: 0.6,
        side: THREE.DoubleSide,
        depthWrite: false,
        fog: false, // overlays must stay legible with game fog on
      });
      if (strips) {
        geo.setAttribute("lift", new THREE.BufferAttribute(new Float32Array(lifts), 3));
        stripMaterial(mat);
      }
      // A box can stand right against a surface: let it win there.
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -2;
      mat.polygonOffsetUnits = -4;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.visible = this.anomalyKindVisible.get(kind) ?? true;
      this.anomalyItemStart.set(kind, starts);
      this.anomalyMeshes.set(kind, mesh);
      this.anomalySegsByKind.set(kind, boxSegs);
      this.anomalyBoxesByKind.set(kind, boxes);
      this.anomalyGroup.add(mesh);
    }
  }

  /** The walls, or how they're shown, changed. */
  onAnomaliesChange: (() => void) | null = null;

  /** What's on screen of a kind: its colour, or null while it is hidden. */
  shownAnomalyColor(kind: InvisibleWallKind): number | null {
    if (!this.anomalyGroup.visible || this.anomalyKindVisible.get(kind) === false) return null;
    return this.anomalyKindColor.get(kind) ?? ANOMALY_KIND_COLOR[kind];
  }

  get shownAnomalies(): { segments: readonly InvisibleWallSegment[]; scale: number } {
    return { segments: this.lastAnomalies, scale: this.anomalyScale };
  }

  setAnomaliesVisible(visible: boolean): void {
    this.anomalyGroup.visible = visible;
    this.onAnomaliesChange?.();
    this.needsRender = true;
  }

  setAnomalyKindVisible(kind: InvisibleWallKind, visible: boolean): void {
    this.anomalyKindVisible.set(kind, visible);
    this.onAnomaliesChange?.();
    const mesh = this.anomalyMeshes.get(kind);
    if (mesh) mesh.visible = visible;
    this.needsRender = true;
  }

  /** Recolor a kind's overlay live (HUD color picker). Persists so the next
   * anomaly rebuild keeps the choice. */
  setAnomalyKindColor(kind: InvisibleWallKind, color: number): void {
    this.anomalyKindColor.set(kind, color);
    this.onAnomaliesChange?.();
    const mesh = this.anomalyMeshes.get(kind);
    if (mesh) (mesh.material as THREE.MeshBasicMaterial).color.setHex(color);
    this.needsRender = true;
  }

  /** Raycast a canvas-space click against the visible anomaly meshes and report
   * the hit segment (or null) to onAnomalyPick, highlighting it. */
  private handlePick(clientX: number, clientY: number): void {
    if (!this.onAnomalyPick) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    // Render-on-demand means the camera's world matrix is only as fresh as the
    // last drawn frame; a click can land before the next one.
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(ndc, this.camera);
    // Raycasting ignores visibility, so honour both toggles here: with the
    // master "Invisible walls" switch off, a click used to pick (and
    // highlight) walls that weren't on screen.
    const meshes = this.anomalyGroup.visible
      ? [...this.anomalyMeshes.values()].filter((m) => m.visible)
      : [];
    const hit = this.raycaster.intersectObjects(meshes, false)[0];
    const faceIndex = hit?.faceIndex;
    if (faceIndex == null) {
      this.highlightSegment(null);
      this.onAnomalyPick(null, null);
      return;
    }
    // anomalyItemStart holds the first triangle of each pick item (box or
    // strip) in emission order: the last one at or before the hit face.
    let kind: InvisibleWallKind | null = null;
    for (const [k, m] of this.anomalyMeshes) if (m === hit.object) kind = k;
    if (!kind) return;
    const starts = this.anomalyItemStart.get(kind) ?? [];
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= faceIndex) lo = mid;
      else hi = mid - 1;
    }
    const boxIndex = lo;
    const seg = this.anomalySegsByKind.get(kind)?.[boxIndex];
    const box = this.anomalyBoxesByKind.get(kind)?.[boxIndex];
    this.highlightSegment(seg ?? null);
    this.onAnomalyPick(seg ?? null, box ?? null);
  }

  highlightSegment(seg: InvisibleWallSegment | null): void {
    if (this.anomalyHighlight) {
      this.anomalyGroup.remove(this.anomalyHighlight);
      this.anomalyHighlight.geometry.dispose();
      (this.anomalyHighlight.material as THREE.Material).dispose();
      this.anomalyHighlight = null;
      this.needsRender = true;
    }
    this.highlightedSegment = seg;
    if (!seg) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array(this.segmentShape(seg).positions), 3),
    );
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
    });
    this.anomalyHighlight = new THREE.Mesh(geo, mat);
    this.anomalyHighlight.renderOrder = 3;
    this.anomalyGroup.add(this.anomalyHighlight);
    this.needsRender = true;
  }

  /** Put Mario's badge at `pos` (null: hide it). `glide`: he moved there over
   * the last game frame, so get there over the next one instead of jumping:
   * the game runs at 30 frames a second, the screen faster. */
  setMarioPosition(pos: { x: number; y: number; z: number } | null, glide = false): void {
    this.marioGlide = null;
    if (!pos) {
      if (this.marioMarker) {
        this.marioMarker.visible = false;
        this.needsRender = true;
      }
      return;
    }
    if (!this.marioMarker) {
      // A small camera-facing badge — white disc with a red "M" — 1/20th the
      // radius of the old sphere, so the marker pinpoints exactly where Mario
      // is and which wall he's touching instead of swallowing the area.
      // Drawn through geometry (faded there, see xrayMaterial) so he stays locatable.
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 128;
      const g = canvas.getContext("2d")!;
      g.beginPath();
      g.arc(64, 64, 62, 0, Math.PI * 2);
      g.fillStyle = "#ffffff";
      g.fill();
      g.font = "700 88px system-ui, Segoe UI, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillStyle = "#d02020";
      g.fillText("M", 64, 72);
      const map = new THREE.CanvasTexture(canvas);
      map.colorSpace = THREE.SRGBColorSpace;
      const marker = new THREE.Sprite(
        xrayMaterial(
          new THREE.SpriteMaterial({ map, depthTest: false, fog: false }),
          this.xrayUniforms,
        ),
      );
      marker.scale.set(6, 6, 1); // radius 3: the old sphere's 60 / 20
      marker.renderOrder = 4; // above the anomaly boxes and highlight
      this.marioMarker = marker;
      this.scene.add(marker);
    }
    const zs = this.zFlip ? -1 : 1;
    const to = new THREE.Vector3(pos.x, pos.y, pos.z * zs);
    const at = this.marioMarker.position;
    if (glide && this.marioMarker.visible) {
      if (at.equals(to)) return; // standing still: nothing to draw
      if (at.distanceTo(to) < GLIDE_MAX / this.modelScale) {
        this.marioGlide = { from: at.clone(), to, start: performance.now() };
        this.needsRender = true;
        return;
      }
    }
    this.marioMarker.visible = true;
    at.copy(to);
    this.needsRender = true;
  }

  /** The line of sight through a point of the window, in collision space. */
  sightAt(clientX: number, clientY: number): { origin: Vec3; dir: Vec3 } {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(
      new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
      ),
      this.camera,
    );
    const zs = this.zFlip ? -1 : 1;
    const { origin: o, direction: d } = this.raycaster.ray;
    return { origin: { x: o.x, y: o.y, z: o.z * zs }, dir: { x: d.x, y: d.y, z: d.z * zs } };
  }

  /** Whether a kind of surface can be seen: with the collision view on, the
   * hidden ones can't. */
  showsKind(kind: SurfaceKind): boolean {
    return this.staticView?.group.visible === false || this.kindVisible[kind];
  }

  /** Mark where Mario would land (collision space; null: nowhere). */
  setLandingSpot(pos: Vec3 | null, color = 0xffffff): void {
    if (!pos && !this.landingSpot?.visible) return;
    if (!this.landingSpot) {
      // A ring on the floor and a post above it, over everything: the floor
      // may be hidden behind the level's scenery.
      const material = new THREE.MeshBasicMaterial({
        transparent: true, opacity: 0.85, depthTest: false, side: THREE.DoubleSide, fog: false,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.72, 1, 40).rotateX(-Math.PI / 2), material);
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 3.2, 8).translate(0, 1.6, 0), material);
      this.landingSpot = new THREE.Group().add(ring, post);
      for (const m of [ring, post]) m.renderOrder = 5;
      this.scene.add(this.landingSpot);
    }
    const spot = this.landingSpot;
    spot.visible = pos !== null;
    if (pos) {
      spot.position.set(pos.x, pos.y, pos.z * (this.zFlip ? -1 : 1));
      // Mario's own width (50 around), but never too small to see.
      spot.scale.setScalar(Math.max(50 / this.modelScale, this.camera.position.distanceTo(spot.position) * 0.02));
      ((spot.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial).color.setHex(color);
    }
    this.needsRender = true;
  }

  /** Replace a kind's badges. Positions are collision-space, like Mario's. */
  setMarkers(kind: MarkerKind, points: { x: number; y: number; z: number }[]): void {
    const group = this.markerGroups[kind];
    group.clear(); // sprites share one geometry and the kind's material
    if (points.length > 0) {
      const material = (this.markerMaterials[kind] ??= xrayMaterial(
        markerMaterial(kind),
        this.xrayUniforms,
      ));
      const zs = this.zFlip ? -1 : 1;
      for (const p of points) {
        const sprite = new THREE.Sprite(material);
        sprite.position.set(p.x, p.y, p.z * zs);
        sprite.scale.setScalar(MARKER_SIZE[kind]);
        // Over the anomaly boxes, under Mario; a star box's star over its box.
        sprite.renderOrder = kind.startsWith("box") ? 2 : 3;
        group.add(sprite);
      }
    }
    this.needsRender = true;
  }

  setMarkersVisible(kind: MarkerKind, visible: boolean): void {
    this.markerGroups[kind].visible = visible;
    this.needsRender = true;
  }

  /** Move the camera to look at a point (collision space) from close by,
   * keeping the direction it already faces: the point lands in the middle of
   * the view, `JUMP_DISTANCE` world units ahead. */
  jumpTo(pos: { x: number; y: number; z: number }): void {
    this.endFollowing();
    const zs = this.zFlip ? -1 : 1;
    const target = new THREE.Vector3(pos.x, pos.y, pos.z * zs);
    this.camera.updateMatrixWorld();
    const forward = this.camera.getWorldDirection(new THREE.Vector3());
    this.camera.position.copy(
      target.addScaledVector(forward, -JUMP_DISTANCE / this.modelScale),
    );
    this.needsRender = true;
  }

  private rebuildHelpers(b: LevelBounds): void {
    // Dispose before dropping: once rendered, the renderer keeps a helper's GPU
    // buffers until dispose() — clearing alone leaked them on every rebuild.
    for (const child of this.helpers.children) {
      const line = child as THREE.LineSegments;
      line.geometry.dispose();
      (line.material as THREE.Material).dispose();
    }
    this.helpers.clear();
    if (!Number.isFinite(b.minX)) return;
    const zs = this.zFlip ? -1 : 1;
    const cx = (b.minX + b.maxX) / 2;
    const cz = ((b.minZ + b.maxZ) / 2) * zs;
    const size = Math.max(b.maxX - b.minX, b.maxZ - b.minZ, 1000) * 1.5;
    const grid = new THREE.GridHelper(size, 20, 0x2a2e3a, 0x20242e);
    grid.position.set(cx, b.minY, cz);
    this.helpers.add(grid);
    const axes = new THREE.AxesHelper(size * 0.15);
    axes.position.set(cx, b.minY, cz);
    this.helpers.add(axes);
    // Viewer furniture never participates in the game's fog.
    for (const h of [grid, axes]) {
      (h.material as THREE.LineBasicMaterial).fog = false;
    }
  }

  /** Eagle-eye establishing shot for a freshly loaded stage: hover over the
   * world origin (x = z = 0) above everything and look straight down, so the
   * level's layout reads at a glance and north/south stays unrotated. Height is
   * derived from the footprint and the vertical FOV so the whole stage fits. */
  private frame(b: LevelBounds): void {
    if (!Number.isFinite(b.minX)) return;
    const size = Math.max(
      b.maxX - b.minX,
      b.maxY - b.minY,
      b.maxZ - b.minZ,
      1000,
    );
    // The camera sits over the ORIGIN, so it must see out to the level's
    // furthest extent from it (a level built off-center used to be cropped),
    // within the narrower of the two FOVs (portrait windows too).
    const half = Math.max(
      Math.abs(b.minX), Math.abs(b.maxX), Math.abs(b.minZ), Math.abs(b.maxZ), 500,
    );
    const halfFovV = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const halfFovH = Math.atan(Math.tan(halfFovV) * this.camera.aspect);
    const lift = half / Math.tan(Math.min(halfFovV, halfFovH));
    this.camera.position.set(0, b.maxY + lift, 0);
    this.camera.near = Math.max(1, size / 2000);
    this.camera.far = size * 20;
    this.camera.updateProjectionMatrix();
    // Straight down, held just inside the same pitch limit mouse-look uses so
    // the first drag doesn't snap.
    this.pitch = -Math.PI / 2 + 0.02;
    this.yaw = 0;
    this.applyLook();
    // ~size/6 units per second at 1× — deliberately gentle; the HUD slider
    // multiplies up to 8× and Shift adds another ×4 when you want to travel.
    this.flySpeed = size / 6;
  }

  private onResize(): void {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.following) this.followGame();
    this.renderer.setSize(w, h);
    this.needsRender = true;
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    const code = e.code === "ShiftRight" ? "ShiftLeft" : e.code;
    if (!FLY_KEYS.has(code)) return;
    const t = e.target as HTMLElement | null;
    const typing =
      t != null &&
      (t.tagName === "TEXTAREA" ||
        t.isContentEditable ||
        (t instanceof HTMLInputElement &&
          (t.type === "text" || e.code === "Space")));
    if (!down) {
      // A release ALWAYS counts, wherever focus went in the meantime: W held
      // while clicking into the note field used to stay "down" for good, and
      // the camera flew off until the window lost focus.
      this.keys.delete(code);
      if (e.code === "Space" && !typing) e.preventDefault();
      return;
    }
    if (typing) return; // typing in a field, or Space toggling a checkbox
    // Ctrl+C / Ctrl+S / Alt+D are the browser's, not a request to fly.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    this.keys.add(code);
    if (e.code === "Space") e.preventDefault(); // don't scroll the page
  }

  /** User fly-speed multiplier (HUD slider), on top of the level-size base. */
  setFlySpeedScale(scale: number): void {
    this.flySpeedScale = scale;
  }

  /** Whether a key that actually moves the camera is down (Shift alone only
   * changes the speed, and must not hold the renderer in motion mode). */
  private flying(): boolean {
    return this.keys.size > (this.keys.has("ShiftLeft") ? 1 : 0);
  }

  private endFollowing(): void {
    if (!this.following) return;
    this.setFollowing(false);
    this.onFollowEnded?.();
  }

  private applyLook(): void {
    this.camera.rotation.set(this.pitch, this.yaw, 0);
    this.needsRender = true;
  }

  /** Per-frame fly movement: W/S along the camera's forward (full 3D), A/D
   * strafe, Space/C world up/down, Shift ×4. */
  private updateFly(): void {
    const dt = Math.min(this.clock.getDelta(), 0.1);
    if (!this.flying()) return;
    this.endFollowing();
    const speed =
      this.flySpeed *
      this.flySpeedScale *
      (this.keys.has("ShiftLeft") ? 4 : 1) *
      dt;
    const fwd = this.camera.getWorldDirection(new THREE.Vector3());
    const right = new THREE.Vector3()
      .crossVectors(fwd, this.camera.up)
      .normalize();
    const move = new THREE.Vector3();
    if (this.keys.has("KeyW")) move.add(fwd);
    if (this.keys.has("KeyS")) move.sub(fwd);
    if (this.keys.has("KeyD")) move.add(right);
    if (this.keys.has("KeyA")) move.sub(right);
    if (this.keys.has("Space")) move.y += 1;
    if (this.keys.has("KeyC")) move.y -= 1;
    if (move.lengthSq() === 0) return;
    this.camera.position.add(move.normalize().multiplyScalar(speed));
  }

  private animate(): void {
    requestAnimationFrame(this.animate);
    this.updateFly();
    // Fly keys held or a look-drag in progress → the camera moves this frame.
    const moving = this.flying() || this.lastPointer !== null;
    if (moving) {
      this.needsRender = true;
      if (!this.lowRes && this.baseRatio > 1) {
        this.lowRes = true;
        this.renderer.setPixelRatio(1);
      }
    } else if (this.lowRes) {
      this.lowRes = false;
      this.renderer.setPixelRatio(this.baseRatio);
      this.needsRender = true;
    }
    if (this.marioGlide && this.marioMarker) {
      const { from, to, start } = this.marioGlide;
      const t = Math.min(1, (performance.now() - start) / GAME_FRAME_MS);
      this.marioMarker.position.lerpVectors(from, to, t);
      if (t === 1) this.marioGlide = null;
      this.needsRender = true;
    }
    if (!this.needsRender) return;
    this.needsRender = false;
    // Keep the sky centered on the eye so it reads as infinitely far away.
    if (this.skyboxGroup) this.skyboxGroup.position.copy(this.camera.position);
    // Up close Mario is there in person; from afar he needs his badge.
    if (this.marioMarker) {
      const near = this.camera.position.distanceTo(this.marioMarker.position) * this.modelScale;
      this.marioMarker.layers.set(this.showsGame && near < BADGE_FROM ? 1 : 0);
    }
    const { clientWidth: w, clientHeight: h } = this.renderer.domElement;
    this.draw(w, h);
  }

  private draw(w: number, h: number): void {
    this.renderXrayDepth();
    this.renderer.render(this.scene, this.camera);
    if (this.following && this.showsGame) this.gameView.renderOverlay(this.renderer, w, h);
  }

  // --- Screenshots ---

  /** How much of the view a picture of this shape takes in, in CSS pixels
   * around the middle. null: through the game's camera in a narrow window,
   * where the picture shows more to the sides than the window does. */
  shotArea(aspect: number): { width: number; height: number } | null {
    const { clientWidth: w, clientHeight: h } = this.renderer.domElement;
    if (this.following && this.showsGame && w / h < aspect) return null;
    return { width: Math.min(w, h * aspect), height: Math.min(h, w / aspect) };
  }

  /** The view as it is now (its middle, see shotArea), drawn anew at this
   * many pixels. */
  capture(width: number, height: number): HTMLCanvasElement {
    const { clientWidth: w, clientHeight: h } = this.renderer.domElement;
    const { fov, aspect } = this.camera;
    const ratio = this.renderer.getPixelRatio();
    const picture = document.createElement("canvas");
    picture.width = width;
    picture.height = height;
    try {
      this.camera.aspect = width / height;
      if (this.following && this.showsGame) this.followGame();
      else if (aspect < this.camera.aspect) {
        // A narrow window: keep its width, and less above and below.
        const half = Math.tan(THREE.MathUtils.degToRad(fov / 2)) * (aspect / this.camera.aspect);
        this.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(half));
      }
      this.camera.updateProjectionMatrix();
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(width, height, false);
      this.draw(width, height);
      // Before the browser gets to clear the canvas it was drawn on.
      picture.getContext("2d")!.drawImage(this.renderer.domElement, 0, 0);
    } finally {
      this.camera.fov = fov;
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
      this.renderer.setPixelRatio(ratio);
      this.renderer.setSize(w, h);
      this.draw(w, h);
    }
    return picture;
  }

  /** Render the level's depth alone into xrayTarget, for the badges to test
   * against: what isn't level (badges, overlays, sky, grid) is hidden for the
   * pass. Skipped when no badge is on screen to use it. */
  private renderXrayDepth(): void {
    const badges: THREE.Object3D[] = Object.values(this.markerGroups);
    if (this.marioMarker) badges.push(this.marioMarker);
    if (!badges.some((b) => b.visible && (b === this.marioMarker || b.children.length > 0))) {
      return;
    }
    const hidden = [...badges, this.anomalyGroup, this.helpers];
    if (this.skyboxGroup) hidden.push(this.skyboxGroup);
    if (this.landingSpot) hidden.push(this.landingSpot);
    const was = hidden.map((o) => o.visible);
    for (const o of hidden) o.visible = false;

    // Half of CSS resolution: one sample per badge needs no more.
    const size = this.renderer.getSize(new THREE.Vector2());
    const w = Math.max(1, Math.round(size.x / 2));
    const h = Math.max(1, Math.round(size.y / 2));
    if (this.xrayTarget.width !== w || this.xrayTarget.height !== h) {
      this.xrayTarget.setSize(w, h);
    }
    this.xrayUniforms.uXrayNear.value = this.camera.near;
    this.renderer.setRenderTarget(this.xrayTarget);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(null);

    hidden.forEach((o, i) => (o.visible = was[i]));
  }
}

/** The free camera's vertical field of view. */
const FREE_FOV = 60;

/** One frame of the game (30 a second). */
const GAME_FRAME_MS = 1000 / 30;
/** With the live view on, how far off Mario gets his badge (world units). */
const BADGE_FROM = 4000;
/** Further than this in one frame (world units) is a warp, not a step. */
const GLIDE_MAX = 500;

/** How far back a jump leaves the camera, in world units (Mario is 160 tall;
 * the game's own camera sits about this far behind him). */
const JUMP_DISTANCE = 800;

/** Badge height as a fraction of the view (sizeAttenuation off: a sprite of
 * scale s spans s / (2 tan(fov/2)) of the viewport height at any distance). */
const MARKER_SIZE: Record<MarkerKind, number> = {
  star: 0.036,
  starAbsent: 0.032,
  starFake: 0.032,
  redCoin: 0.026,
  secret: 0.03,
  box: 0.028,
  boxRed: 0.028,
  boxGreen: 0.028,
  boxBlue: 0.028,
  boxAbsent: 0.026,
};

/** Fill and edge of each exclamation-box badge. */
const BOX_BADGE: Partial<Record<MarkerKind, { fill: string; edge: string; mark: string }>> = {
  box: { fill: "#f2c218", edge: "#5a3d00", mark: "#5a3d00" },
  boxRed: { fill: "#d8322a", edge: "#4a0b07", mark: "#ffffff" },
  boxGreen: { fill: "#2fa34a", edge: "#0b3a17", mark: "#ffffff" },
  boxBlue: { fill: "#2f6fe0", edge: "#0b2152", mark: "#ffffff" },
};

/** A star, a red coin or a secret, drawn on a canvas once per kind. */
function markerMaterial(kind: MarkerKind): THREE.SpriteMaterial {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const g = canvas.getContext("2d")!;
  g.lineJoin = "round";
  if (kind === "star" || kind === "starAbsent" || kind === "starFake") {
    g.beginPath();
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? 58 : 25;
      const a = (i * Math.PI) / 5 - Math.PI / 2;
      g.lineTo(64 + r * Math.cos(a), 66 + r * Math.sin(a));
    }
    g.closePath();
    if (kind === "star") {
      g.fillStyle = "#ffd21f";
      g.fill();
      g.lineWidth = 8;
      g.strokeStyle = "#5a3d00";
      g.stroke();
    } else if (kind === "starFake") {
      // A troll star: grey, crossed out in red.
      g.fillStyle = "#8a8f9c";
      g.fill();
      g.lineWidth = 8;
      g.strokeStyle = "#2a2d36";
      g.stroke();
      g.lineCap = "round";
      g.lineWidth = 12;
      g.strokeStyle = "#e5484d";
      g.beginPath();
      g.moveTo(30, 32);
      g.lineTo(98, 100);
      g.moveTo(98, 32);
      g.lineTo(30, 100);
      g.stroke();
    } else {
      // Not there now: a dark star with a pale outline, no gold.
      g.fillStyle = "rgba(20, 22, 30, 0.55)";
      g.fill();
      g.lineWidth = 9;
      g.strokeStyle = "#f3e3a1";
      g.stroke();
    }
  } else if (kind.startsWith("box")) {
    // An exclamation box: a rounded square with a "!". Not loaded: an outline.
    const absent = kind === "boxAbsent";
    const colors = BOX_BADGE[kind] ?? { fill: "rgba(20, 22, 30, 0.55)", edge: "#f3e3a1", mark: "#f3e3a1" };
    g.beginPath();
    g.roundRect(12, 12, 104, 104, 18);
    g.fillStyle = colors.fill;
    g.fill();
    g.lineWidth = absent ? 9 : 8;
    g.strokeStyle = colors.edge;
    g.stroke();
    g.font = "900 84px system-ui, Segoe UI, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = colors.mark;
    g.fillText("!", 64, 70);
  } else if (kind === "secret") {
    // Secrets are invisible in the game; a diamond with a question mark.
    g.beginPath();
    g.moveTo(64, 6);
    g.lineTo(122, 64);
    g.lineTo(64, 122);
    g.lineTo(6, 64);
    g.closePath();
    g.fillStyle = "#22c7d6";
    g.fill();
    g.lineWidth = 8;
    g.strokeStyle = "#063b42";
    g.stroke();
    g.font = "700 72px system-ui, Segoe UI, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = "#063b42";
    g.fillText("?", 64, 69);
  } else {
    g.beginPath();
    g.arc(64, 64, 52, 0, Math.PI * 2);
    g.fillStyle = "#e0241b";
    g.fill();
    g.lineWidth = 9;
    g.strokeStyle = "#5c0a06";
    g.stroke();
    g.beginPath();
    g.arc(64, 64, 30, 0, Math.PI * 2);
    g.lineWidth = 7;
    g.strokeStyle = "#ff9d8f";
    g.stroke();
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return new THREE.SpriteMaterial({
    map,
    depthTest: false,
    fog: false,
    sizeAttenuation: false,
  });
}

/** How much of a badge still shows when something is in front of it. */
const XRAY_BEHIND_OPACITY = 0.3;

/** A badge sits on its object's origin, usually right on a floor: the point
 * tested for "is something in front of it" is lifted this many world units
 * off it, and only counts as hidden when the nearest level surface on that
 * line of sight is more than XRAY_BIAS world units (plus
 * XRAY_BIAS_PER_DISTANCE of the distance, for depth-buffer precision) in
 * front of it. */
const XRAY_LIFT = 40;
const XRAY_BIAS = 60;
const XRAY_BIAS_PER_DISTANCE = 0.004;

type XrayUniforms = {
  uXrayDepth: { value: THREE.DepthTexture | null };
  uXrayBias: { value: number };
  uXrayLift: { value: number };
  uXrayNear: { value: number };
  uXrayDim: { value: number };
};

/** Fade a badge material's sprites as a whole when level geometry is in
 * front of them. Each sprite reads, in its vertex shader, the level's depth
 * (xrayTarget) at the one point it marks and compares it with that point's
 * own depth, so a sprite is either full or faded, never cut in pieces by the
 * floor it stands on. Still drawn without a depth test, as before. */
function xrayMaterial(m: THREE.SpriteMaterial, uniforms: XrayUniforms): THREE.SpriteMaterial {
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        "void main() {",
        `uniform sampler2D uXrayDepth;
uniform float uXrayBias;
uniform float uXrayLift;
uniform float uXrayNear;
uniform float uXrayDim;
varying float vXray;
void main() {`,
      )
      .replace(
        "gl_Position = projectionMatrix * mvPosition;",
        `gl_Position = projectionMatrix * mvPosition;
	// The marked point, lifted off its floor, then pulled toward the eye by
	// the bias (never past the near plane): hidden if the level is nearer.
	vec4 xrayC = viewMatrix * vec4(modelMatrix[3].xyz + vec3(0.0, uXrayLift, 0.0), 1.0);
	float xrayD = -xrayC.z;
	vXray = 1.0;
	if (xrayD > 0.0) {
		float xrayTo = max(xrayD - uXrayBias - xrayD * ${XRAY_BIAS_PER_DISTANCE.toFixed(4)},
			min(xrayD, uXrayNear * 1.01));
		vec4 xrayClip = projectionMatrix * vec4(xrayC.xyz * (xrayTo / xrayD), 1.0);
		vec3 xrayNdc = xrayClip.xyz / xrayClip.w;
		if (all(lessThan(abs(xrayNdc.xy), vec2(1.0)))) {
			float xrayScene = texture2D(uXrayDepth, xrayNdc.xy * 0.5 + 0.5).r;
			if (xrayScene < xrayNdc.z * 0.5 + 0.5) vXray = uXrayDim;
		}
	}`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", "varying float vXray;\nvoid main() {")
      .replace(
        "#include <alphatest_fragment>",
        "diffuseColor.a *= vXray;\n\t#include <alphatest_fragment>",
      );
  };
  // One program for every badge, whatever its kind.
  m.customProgramCacheKey = () => "xray-sprite";
  return m;
}

/** Paint leaky strips flush on their walls. They lie in the wall's own plane,
 * where two surfaces flicker, so each is compared with the level as if it
 * stood `lift` (an attribute: which way, how far) off the wall, while it's
 * drawn right on it. Moving it for real made it float beside the wall.
 *
 * With h the eye's distance from the wall's plane, the line of sight through
 * a point of it meets the lifted plane at (h - lift) / h of the way. A clip z
 * of a·z + b then becomes a·z + b·h / (h - lift): the same amount more all
 * over the plane, so it is exact at any angle and distance. From behind, h is
 * negative and the strip falls back behind the wall, which hides it.
 *
 * The strips of one face's triangles overlap: the stencil lets each pixel be
 * painted once, or they'd show brighter there. */
function stripMaterial(m: THREE.MeshBasicMaterial): void {
  m.stencilWrite = true;
  m.stencilRef = 1;
  m.stencilFunc = THREE.NotEqualStencilFunc;
  m.stencilZPass = THREE.ReplaceStencilOp;
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("void main() {", "attribute vec3 lift;\nvoid main() {")
      .replace(
        "#include <project_vertex>",
        `#include <project_vertex>
	vec3 liftV = (modelViewMatrix * vec4(lift, 0.0)).xyz;
	float liftBy = length(liftV);
	if (liftBy > 0.0) {
		float h = -dot(liftV / liftBy, mvPosition.xyz);
		float rest = h > 0.0 ? max(h - liftBy, 0.5 * liftBy) : h - liftBy;
		gl_Position.z += projectionMatrix[3][2] * liftBy / rest;
	}`,
      );
  };
  m.customProgramCacheKey = () => "leaky-strip";
}

const FLY_KEYS = new Set([
  "KeyW", "KeyA", "KeyS", "KeyD", "KeyC", "Space", "ShiftLeft",
]);
