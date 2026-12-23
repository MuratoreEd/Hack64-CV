// Entry point: render a demo scene offline, and swap to live collision data
// from Project64 when the user connects to the bridge.
import { changedRomName } from "./net/romFile";
import { exeOpensRoms, openThroughExe, saveThroughExe } from "./viewer/romFile";
import { TextureEdits } from "./rom/textureEdit";
import type { TextureEditor } from "./viewer/texturePanel";
import "./style.css";
import { Viewer } from "./viewer/viewer";
import { dangerAlert, dangersNear } from "./objects/enemies";
import { createHud } from "./viewer/hud";
import { createMarioDrop } from "./viewer/marioDrop";
import { NO_FLOOR, judgeLanding, spotInSight } from "./collision/landing";
import { takeReconnect } from "./viewer/updatePanel";
import { demoScene } from "./collision/synthetic";
import { SpatialPartition } from "./collision/partition";
import {
  evaluateOracle,
  detectWorldScale,
  detectFloorSelect,
} from "./collision/oracle";
import {
  VANILLA_PROFILE,
  PATCHED_PROFILE,
  wallsForThreshold,
  type CollisionProfile,
  type FloorSelect,
  type WallModel,
} from "./collision/profile";
import { detectWallThreshold, readPoolFromRdram } from "./collision/patchDetect";
import { detectPatchSignatures } from "./collision/patchSignatures";
import { sessionProbeOptions } from "./probe/config";
import { ProbePool, defaultPoolSize } from "./probe/pool";
import {
  deriveSkyCap,
  objectGroups,
  probeReach,
  spliceRegions,
  surfacesNear,
  type InvisibleWallSegment,
  type ObjectGroup,
  type ProbeOptions,
  type ProbeRegion,
  type ProbeResult,
} from "./probe/invisibleWalls";
import {
  buildObjectSurfaces,
  computedSineTable,
  objectSurfacesKey,
  readSineTable,
  type ObjectCollisionInput,
} from "./objects/objectCollision";
import { parseSurfacePool, staticFingerprint } from "./collision/surface";
import type { Surface } from "./collision/surface";
import { buildLevelModel } from "./gfx/level";
import { interpretFrame, UnseenFinder } from "./gfx/frame/frame";
import { FrameVertices } from "./gfx/frame/state";
import type { Ram } from "./gfx/ram";
import type { RamMirror } from "./net/ramFrame";
import { LiveClient } from "./net/liveClient";
import { BRIDGE_DEFAULT_PORT } from "./net/protocol";
import type { StateMessage } from "./net/protocol";
import { SURFACE_FLAG_DYNAMIC, SURFACE_STRUCT_SIZE } from "./collision/constants";
import { wallGroups } from "./ingame/wallShapes";
import { columnSpan, worldToCollision } from "./collision/queries";
import { buildCapture, captureFilename, downloadCapture } from "./corpus/capture";
import {
  absentBoxes,
  absentStars,
  boxColor,
  boxContentsName,
  boxStarId,
  findCollectibles,
  placedBoxes,
  placedStars,
  segmentedBehavior,
  type AbsentBox,
  type AbsentStar,
  type BoxObject,
  type PlacedBox,
  type FakeStar,
  type PlacedStar,
  type StarSource,
} from "./objects/collectibles";
import { readLevelObjects } from "./objects/levelScript";
import { SolidTracker } from "./objects/solidTracker";
import { readStarNames, type StarNames } from "./objects/starNames";
import type { ObjectRecord, ObjectsMessage, Vec3 } from "./net/protocol";
import type { JumpItem, RomPanelInfo } from "./viewer/hud";
import { actsInclude } from "./objects/levelScript";
import {
  courseOfLevel,
  loadRomArea,
  openRom,
  romEntrySpawn,
  buildRomAreaModel,
  romObjectCollision,
  type RomAreaLoad,
  type RomInfo,
} from "./rom/romSession";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("#app container not found");

const viewer = new Viewer(app);
viewer.setSurfaces(demoScene());

// ROM mode (see the end of this file): a ROM file is being browsed instead of
// the running game. Declared up here: the HUD and the live client's handlers
// consult it from the start.
let romInfo: RomInfo | null = null;
/** The textures replaced in it. */
let romEdits: TextureEdits | null = null;
/** What the exe knows it by, when it was opened through the exe. */
let romFileId: number | null = null;
let romView: { level: number; area: number; act: number } | null = null;
let romLoad: RomAreaLoad | null = null;
/** The stage last browsed, to come back to from live. */
let romResume: { level: number; area: number; act: number } | null = null;
/** The ROM stage the textured model on screen was built for. */
let romModelFor = "";

// The packaged exe carries every development tool too: while the project is in
// development, the exe is how it actually gets used. That's the ground-truth
// capture panel (flag a spot as a false positive/negative, with a note) and
// the window.__ivw console hook below. A public release (`npm run
// build:release`, __DEV_TOOLS__ false) leaves both out.
const hud = createHud(app, viewer, {
  // One button: connect, or — while connected, connecting or retrying — stop.
  onConnect: () => {
    if (romView) {
      leaveRom(); // back to the game
      client.connect();
    } else if (client.active) client.disconnect();
    else client.connect();
  },
  onCaptureLabel: __DEV_TOOLS__ ? captureLabel : undefined,
  onJumpToMario: jumpToMario,
  onJump: (pos) => viewer.jumpTo(toScene(pos)),
  onLoadRom: (file) => void file.arrayBuffer().then((bytes) => loadRomFile(file.name, bytes, null)),
  onOpenRom: () => {
    if (!exeOpensRoms()) return false;
    openThroughExe().then(
      (rom) => rom && loadRomFile(rom.name, rom.bytes, rom.id),
      (err: Error) => hud.setRomError(`Couldn't open the ROM: ${err.message}`),
    );
    return true;
  },
  onBrowseRom: browseRom,
  onRomSelect: (level, area, act) => showRomStage(level, area, act),
  onObjectCollision: (on) => {
    objectCollisionOn = on;
    updateObjectGroups();
  },
  onInspectorClose: () => {
    pickedSegment = null;
    viewer.highlightSegment(null);
    hud.setInspector(null);
  },
  onWallsInGame: (on) => {
    wallsInGame = on;
    syncWallsInGame();
  },
  onMildLeaks: (on) => {
    showMildLeaks = on;
    showProbe();
  },
});
hud.setCounts(viewer.counts);

// --- Putting Mario somewhere ---------------------------------------------------
// The Mario in the corner is dragged into the level; where he'd land is worked
// out here, moving him is the bridge's job (bridge/src/teleport.ts).
const LANDING_COLOR = { safe: 0x4ade80, risky: 0xfbbf24, impossible: 0xf87171 };
let teleportId = 0;
/** The level the going-back is for. */
let dropLevel = "";
let puttingBack = false;
/** The level with every object's collision, not just that near Mario: his
 * landing may be anywhere. */
let landingLevel: { partition: SpatialPartition; objects: Surface[]; all: SpatialPartition } | null = null;

const marioDrop = createMarioDrop(app, {
  aim: (x, y) => {
    if (!partition) return null;
    const objects = objectSurfaces.length > 0 ? objectSurfaces : dynamicSurfaces();
    if (landingLevel?.partition !== partition || (objectSurfaces.length > 0 && landingLevel.objects !== objects)) {
      const { boundary, select, ceilSelect, walls } = { ...activeProfile, boundary: partition.boundary };
      const all = new SpatialPartition(objects, {
        staticsFrom: partition, boundary, select, ceilSelect, walls, edgeMargin: 1 / worldScale,
      });
      landingLevel = { partition, objects, all };
    }
    const { origin, dir } = viewer.sightAt(x, y);
    const spot = spotInSight(
      [...staticSurfaces(), ...landingLevel.objects], worldScale, origin, dir, (k) => viewer.showsKind(k),
    );
    if (!spot) return NO_FLOOR;
    const landing = judgeLanding(landingLevel.all, worldScale, spot, lastState?.slide);
    if (landing.pos && lastObjects) landing.alert = dangerAlert(dangersNear(lastObjects, landing.pos));
    return landing;
  },
  mark: (l) =>
    viewer.setLandingSpot(
      l?.pos ? toScene(l.pos) : null,
      l ? LANDING_COLOR[l.verdict === "safe" && l.alert ? "risky" : l.verdict] : undefined,
    ),
  drop: (pos) => {
    if (!lastState) return;
    puttingBack = pos === putBackTo;
    const { level, area } = lastState;
    client.send({ type: "teleport", id: ++teleportId, level, area, pos });
  },
});
/** Where "Put him back" goes. */
let putBackTo: Vec3 | null = null;

/** The Mario in the corner is there while there's a game to put him in. */
function offerMario(): void {
  const on = !romView && gameThere && partition !== null && lastState !== null;
  if (!on || dropLevel !== levelKey) {
    dropLevel = levelKey;
    putBackTo = null;
    marioDrop.reset();
  }
  marioDrop.setAvailable(on);
}

// M = jump to Mario, unless the key is going into a text field.
window.addEventListener("keydown", (e) => {
  if (e.code !== "KeyM" || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) {
    return;
  }
  jumpToMario();
});

// Clicking an anomaly box resolves it back to the responsible surfaces (only
// main.ts holds the pool + world scale) and drives the inspector panel. The
// box is the clicked cells' own data; the segment is the run they belong to.
viewer.onAnomalyPick = (seg, box) => {
  pickedSegment = seg;
  if (!seg) {
    hud.setInspector(null);
    return;
  }
  const s = probedScale;
  const blocker = seg.blockerAddr
    ? surfaceByAddr.get(seg.blockerAddr >>> 0) ?? objectByAddr.get(seg.blockerAddr >>> 0)
    : undefined;
  const source = probedSurfaces.get(seg.sourceIndex) ?? objectByIndex.get(seg.sourceIndex);
  const objectName = (x: Surface | undefined): string | null =>
    x && x.flags & SURFACE_FLAG_DYNAMIC ? objectNames.get(x.object >>> 0) ?? "an object" : null;
  hud.setInspector({
    kind: seg.kind,
    cells: box
      ? {
          // The middle of the positions these columns cover (columnSpan).
          x: ((columnSpan(box.cellX0, s)[0] + columnSpan(box.cellX1, s)[1]) / 2) * s,
          z: ((columnSpan(box.cellZ0, s)[0] + columnSpan(box.cellZ1, s)[1]) / 2) * s,
          count: (box.cellX1 - box.cellX0 + 1) * (box.cellZ1 - box.cellZ0 + 1),
          yLow: box.yLow * s,
          yHigh: box.yHigh * s,
        }
      : null,
    runLow: seg.yLow * s,
    runHigh: seg.yHigh * s,
    standY: seg.yBase * s,
    leakDepth: seg.leakDepth === undefined ? undefined : seg.leakDepth * s,
    leakShare: seg.leakShare,
    samples: seg.samples,
    blockerAddr: seg.blockerAddr,
    blockerKind: blocker?.kind ?? null,
    sourceAddr: source?.address ?? 0,
    sourceKind: source?.kind ?? null,
    blockerObject: objectName(blocker),
    sourceObject: objectName(source),
  });
};

// Rebuilt whenever a fresh surface pool arrives; used to run our collision core
// at Mario's position each frame and validate it against the game (the oracle).
let partition: SpatialPartition | null = null;
let liveSurfaces: Surface[] = [];
// Identity of the level geometry in liveSurfaces (see staticFingerprint): the
// bridge re-streams the pool whenever ANY object surface moves, and nothing
// that depends only on level geometry should redo work for that. staticKey
// adds the wall threshold the pool was parsed under (it decides the kinds).
let geometryKey = "";
let staticKey = "";
// address -> Surface for the current pool, so the oracle can look up the game's
// wall for the coplanar-sibling check even when we didn't detect it ourselves.
let surfaceByAddr = new Map<number, Surface>();

// --- World scale ---------------------------------------------------------
// World→collision scale (some hacks store collision at 1/scale of Mario's world
// coords), detected from the game's reported floor. Detection can fail for a
// while (a flat floor at y=0 fits every scale), so the value is sticky — but it
// is only VERIFIED for the level (and level geometry) it was measured on. A new
// level starts unverified: the probe waits for a measurement (up to
// SCALE_WAIT_MS) instead of silently running with the previous level's value,
// and the HUD says so when it has to fall back to it. The geometry is part of
// the key because a new level's pool can arrive BEFORE the state frame that
// names the level — the level id alone would still vouch for the old scale.
let worldScale = 1;
let levelKey = "";
let levelSince = 0;
let scaleVerifiedFor = "";
const SCALE_WAIT_MS = 4000;
// A measurement that DISAGREES with the scale in force re-probes the whole
// level, so it has to repeat before it is believed: Mario's position is sampled
// after the step that set his floor pointer, and one skewed frame must not cost
// a probe run (same reasoning as the floor-selection debounce below).
let scaleCandidate: number | null = null;
let scaleStreak = 0;
const SCALE_STREAK = 2;
const scaleKey = () => `${levelKey}|${geometryKey}`;
/** The engine's code says the scale outright, for every level: no level needs
 * a measurement then. The measurement goes on as a cross-check, and only a
 * long run of disagreement overrules the code. */
let codeScaleOverruled = false;
const CODE_SCALE_STREAK = 20;
const scaleFromCode = () => sigScale !== null && !codeScaleOverruled;
const scaleVerified = () =>
  levelKey !== "" && (scaleFromCode() || scaleVerifiedFor === scaleKey());

// --- Collision engine (profile) --------------------------------------------
// ROM-level collision patches change real behavior (see collision/profile.ts),
// so the core has to know which engine it's imitating. Each component carries
// its own evidence:
//   - code signatures (patchSignatures.ts): the patcher's own edits read back
//     out of each RDRAM snapshot — the wall routine and the wall threshold;
//   - the partition walk (patchDetect.ts): the threshold, inferred from which
//     list the game filed borderline surfaces in — the fallback when the code
//     is somewhere the signatures don't know;
//   - code signatures again (selectionRule): how find_floor_from_list and
//     find_ceil_from_list pick among overlapping surfaces;
//   - the oracle (detectFloorSelect): the floor-selection rule, observed only
//     when two containing floors disagree under Mario, so it is debounced.
// The floor rule used to have no code signature, so until the oracle saw it
// it was ASSUMED from the threshold. On hacks that take the highest floor
// without Frame's patch (Peach's Ruby) that showed invisible walls that
// weren't there, which vanished when Mario happened to stand over two floors
// and the oracle flipped the rule. The code now settles it up front; the
// observation and the guess only fill in when the code isn't recognised.
let sigWalls: WallModel | null = null;
let sigThreshold: number | null = null;
let sigSelect: FloorSelect | null = null;
let sigCeilSelect: FloorSelect | null = null;
/** The world scale and the level boundary, from the engine's code. */
let sigScale: number | null = null;
let sigBoundary: number | null = null;
let walkThreshold: number | null = null;
let observedSelect: FloorSelect | null = null;
let selectCandidate: FloorSelect | null = null;
let selectStreak = 0;
const SELECT_STREAK = 3;
let activeProfile: CollisionProfile = VANILLA_PROFILE;
// Until the first RDRAM snapshot has been examined, "vanilla" is only the
// default; the probe waits for it (bounded like the scale wait) rather than
// running once under the wrong engine and again under the right one.
let snapshotSeen = false;

interface ProfileVerdict {
  profile: CollisionProfile;
  /** Whether any evidence at all backs it (vs the vanilla default). */
  known: boolean;
  thresholdSource: "code" | "partition" | null;
  wallsSource: "code" | "threshold" | null;
  selectSource: "code" | "observed" | "threshold" | null;
}

function profileVerdict(): ProfileVerdict {
  const threshold = sigThreshold ?? walkThreshold;
  const wallThreshold = threshold ?? VANILLA_PROFILE.wallThreshold;
  const walls = sigWalls ?? wallsForThreshold(wallThreshold);
  const select =
    sigSelect ??
    observedSelect ??
    (wallThreshold === PATCHED_PROFILE.wallThreshold ? "extreme" : "first");
  const ceilSelect = sigCeilSelect ?? "first";
  return {
    profile: {
      wallThreshold,
      walls,
      select,
      ceilSelect,
      ...(sigBoundary !== null && { boundary: sigBoundary }),
    },
    known:
      threshold !== null || sigWalls !== null || sigSelect !== null || observedSelect !== null,
    thresholdSource:
      sigThreshold !== null ? "code" : walkThreshold !== null ? "partition" : null,
    wallsSource: sigWalls !== null ? "code" : threshold !== null ? "threshold" : null,
    selectSource:
      sigSelect !== null
        ? "code"
        : observedSelect !== null
          ? "observed"
          : threshold !== null
            ? "threshold"
            : null,
  };
}

/** Adopt whatever the evidence now says. A threshold change re-classifies the
 * pool (a parse-time decision), which re-fires onSurfaces and so rebuilds the
 * partition and re-probes; a select/walls-only change does that directly. */
function applyProfile(): void {
  const v = profileVerdict();
  hud.setProfile(v);
  debug.profile = v;
  const p = v.profile;
  const a = activeProfile;
  if (
    p.wallThreshold === a.wallThreshold &&
    p.walls === a.walls &&
    p.select === a.select &&
    p.ceilSelect === a.ceilSelect &&
    p.boundary === a.boundary
  ) {
    return;
  }
  activeProfile = p;
  const thresholdChanged = p.wallThreshold !== a.wallThreshold;
  const reparsed = thresholdChanged && (romView !== null || client.hasPool);
  client.setWallThreshold(p.wallThreshold);
  if (thresholdChanged && romView) adoptRomPool();
  else if (!reparsed) {
    rebuildPartition();
    runProbe();
  }
}

/** `objectsOnly`: the level's surfaces and the engine are what they were, so
 * only the object surfaces need filing again. */
function rebuildPartition(objectsOnly = false): void {
  if (liveSurfaces.length === 0) {
    // An empty pool (title screen, between levels) is not "keep the last
    // level": the oracle would go on judging Mario against geometry that is
    // no longer loaded.
    partition = null;
    debug.partition = null;
    return;
  }
  const statics = objectsOnly ? partition : null;
  partition = new SpatialPartition(statics ? dynamicSurfaces() : liveSurfaces, {
    ...(statics && { staticsFrom: statics }),
    select: activeProfile.select,
    ceilSelect: activeProfile.ceilSelect,
    walls: activeProfile.walls,
    boundary: statics?.boundary ?? activeProfile.boundary,
    edgeMargin: 1 / worldScale,
  });
  debug.partition = partition;
}

function setWorldScale(scale: number): void {
  worldScale = scale;
  scaleCandidate = null;
  scaleStreak = 0;
  rebuildPartition(); // Frame's edge margin is 1/scale
  syncObjectCollision(); // object vertices are scaled too
}

/** World units (what the game reports) → the scene's collision space. */
function toScene(p: Vec3): Vec3 {
  return { x: p.x / worldScale, y: p.y / worldScale, z: p.z / worldScale };
}

function jumpToMario(): void {
  if (romView) {
    const start = romMarioStart();
    if (start) viewer.jumpTo(toScene(start));
  } else if (lastState && client.active) viewer.jumpTo(toScene(lastState.pos));
}

// --- Stars and red coins -----------------------------------------------------
// The bridge streams the level's active objects; the ones that are stars or
// red coins get a badge in the scene and a row in the HUD (click = jump the
// camera there). Star names come from the game's own text, read out of each
// RDRAM snapshot. The object list arrives whenever ANY object moves, so the
// scene and the HUD are only touched when what they show actually changed.
let lastObjects: ObjectsMessage | null = null;
/** The live list's content as text (see FrameHandlers.onObjects). */
let objectsKey = "";
let starNames: StarNames | null = null;
let collectiblesKey = "";

// The object pool only holds the current area's objects for the current act.
// The level script places every star of the level (objects/levelScript.ts);
// the ones that are NOT loaded are listed too, dimmed, with the reason. The
// script is read from the RDRAM snapshot, and where a hack keeps the object
// list only in the ROM, from ROM ranges the bridge reads out of the emulator:
// the parse reports what it is missing, the ranges are asked for once, and
// the parse is run again as they arrive.
let scriptSnapshot: Uint8Array | null = null;
let levelPlaced: PlacedStar[] = [];
let levelBoxes: PlacedBox[] = [];
/** Which level|geometry levelPlaced was read for: a snapshot of the level
 * just left must not be held against the objects of the one just entered. */
let levelPlacedFor = "";
const romCache = new Map<string, Uint8Array | null>();
const romAsked = new Set<string>();
const romKey = (offset: number, length: number): string => `${offset}:${length}`;

function readPlacements(): void {
  if (!scriptSnapshot) return;
  const level = readLevelObjects(scriptSnapshot, (offset, length) =>
    romCache.get(romKey(offset, length)),
  );
  for (const m of level?.missing ?? []) {
    const k = romKey(m.offset, m.length);
    if (romAsked.has(k)) continue;
    romAsked.add(k);
    client.send({ type: "rom", offset: m.offset, length: m.length });
  }
  levelPlaced = level ? placedStars(level.objects) : [];
  levelBoxes = level ? placedBoxes(level.objects) : [];
  debug.levelObjects = level;
  syncCollectibles();
}

/** "act 2" / "acts 1, 3" for an act mask. */
function actsLabel(acts: number): string {
  const list = [1, 2, 3, 4, 5, 6].filter((a) => (acts & (1 << (a - 1))) !== 0);
  if (list.length === 0) return "no act";
  return (list.length === 1 ? "act " : "acts ") + list.join(", ");
}

const ABSENT_TITLE: Record<AbsentStar["reason"], string> = {
  area: "In another area of this level: not loaded, nowhere to jump to",
  act: "Only placed in other acts than the one you entered with",
  gone:
    "Placed here for this act, but no longer in the level: collected, or " +
    "already set off, since you entered",
};

const STAR_SOURCE_NOTE: Record<StarSource, string> = {
  star: "",
  box: "in ! box",
  redCoins: "red coins",
  secrets: "secrets",
  giver: "", // the giver's own name is shown instead
};
const STAR_SOURCE_TITLE: Record<StarSource, string> = {
  star: "",
  box: "Inside an exclamation box here",
  redCoins: "Appears here once every red coin is collected",
  secrets: "Appears here once every secret is found",
  giver:
    "Awarded by the object marked here. Where the star then appears is set " +
    "in the game's code and may be somewhere else.",
};
const at = (p: Vec3): string =>
  `(${p.x.toFixed(0)}, ${p.y.toFixed(0)}, ${p.z.toFixed(0)})`;

const FAKE_TITLE: Record<FakeStar, (starId: number) => string> = {
  badId: (starId) =>
    `Troll star: a real star object, but numbered ${starId + 1} — a course ` +
    `only has stars 1-7. Collecting it plays the star cutscene and saves nothing.`,
  lookalike: () =>
    "Troll star: drawn as a star, but touching it is not a star pickup.",
};

function syncCollectibles(): void {
  const found = lastObjects
    ? findCollectibles(lastObjects)
    : { course: 0, stars: [], redCoins: [], secrets: [], boxes: [] };
  const starLabel = (s: { starId: number; fake?: FakeStar }): string => {
    if (s.fake === "lookalike") return "Fake star";
    if (s.fake === "badId") return `Fake star · ID ${s.starId + 1}`;
    const name = s.starId === 6 ? "100 coins" : starNames?.actName(found.course, s.starId);
    return `Star ${s.starId + 1}` + (name ? ` · ${name}` : "");
  };
  const liveRows = found.stars.map((s) => {
    const label = starLabel(s);
    const item: JumpItem = {
      label,
      note: s.fake ? "fake" : s.giver ?? (STAR_SOURCE_NOTE[s.source] || undefined),
      // The label again: a long name is cut short in the list.
      title: [label, s.fake ? FAKE_TITLE[s.fake](s.starId) : STAR_SOURCE_TITLE[s.source], at(s.pos)]
        .filter(Boolean)
        .join("\n"),
      pos: s.pos,
      fake: !!s.fake,
    };
    return { starId: s.starId, fake: !!s.fake, item };
  });
  // Stars and boxes the level places that are not loaded right now.
  const area = romView?.area ?? lastState?.area;
  const placementsCurrent =
    !!lastObjects && area !== undefined && levelPlacedFor === `${levelKey}|${geometryKey}`;
  const absent =
    placementsCurrent && lastObjects && area !== undefined
      ? absentStars(levelPlaced, found.stars, area, lastObjects.act ?? 0)
      : [];
  const boxesAbsent =
    placementsCurrent && lastObjects && area !== undefined
      ? absentBoxes(levelBoxes, found.boxes, area, lastObjects.act ?? 0)
      : [];
  const absentRows = absent.map((s) => {
    const label = starLabel(s);
    const how = s.fake ? undefined : s.giver ?? STAR_SOURCE_NOTE[s.source];
    const where =
      s.reason === "area" ? `area ${s.area}` : s.reason === "act" ? actsLabel(s.acts) : "gone";
    const fakeTitle = s.fake && FAKE_TITLE[s.fake](s.starId);
    const item: JumpItem = {
      label,
      note: s.fake ? `fake · ${where}` : where,
      title: [label, fakeTitle, ABSENT_TITLE[s.reason], how && `From: ${how}`, at(s.pos)]
        .filter(Boolean)
        .join("\n"),
      // Another area's coordinates mean nothing in the scene on screen.
      pos: s.reason === "area" ? undefined : s.pos,
      dim: true,
      fake: !!s.fake,
    };
    return { starId: s.starId, fake: !!s.fake, item };
  });
  // One list in star order, fakes last; a loaded star before an absent one
  // of its number.
  const stars: JumpItem[] = [...liveRows, ...absentRows]
    .map((row, i) => ({ ...row, i }))
    .sort((a, b) => +a.fake - +b.fake || a.starId - b.starId || a.i - b.i)
    .map((row) => row.item);
  const redCoins: JumpItem[] = found.redCoins.map((c, i) => ({
    label: `Red coin ${i + 1}`,
    note: at(c.pos),
    pos: c.pos,
  }));
  const secrets: JumpItem[] = found.secrets.map((c, i) => ({
    label: `Secret ${i + 1}`,
    note: at(c.pos),
    pos: c.pos,
  }));
  const boxes = boxRows(found.boxes, boxesAbsent, (starId) => starLabel({ starId }));
  const key = JSON.stringify([worldScale, stars, redCoins, secrets, boxes]);
  if (key === collectiblesKey) return;
  collectiblesKey = key;
  viewer.setMarkers("star", found.stars.filter((s) => !s.fake).map((s) => toScene(s.pos)));
  viewer.setMarkers(
    "starAbsent",
    absent.filter((s) => !s.fake && s.reason !== "area").map((s) => toScene(s.pos)),
  );
  // A fake that was touched is gone for good: nothing to mark.
  viewer.setMarkers(
    "starFake",
    [...found.stars, ...absent.filter((s) => s.reason === "act")]
      .filter((s) => s.fake)
      .map((s) => toScene(s.pos)),
  );
  viewer.setMarkers("redCoin", found.redCoins.map((c) => toScene(c.pos)));
  viewer.setMarkers("secret", found.secrets.map((c) => toScene(c.pos)));
  for (const [kind, color] of [
    ["box", "yellow"],
    ["boxRed", "red"],
    ["boxGreen", "green"],
    ["boxBlue", "blue"],
  ] as const) {
    viewer.setMarkers(
      kind,
      found.boxes.filter((b) => boxColor(b.contents) === color).map((b) => toScene(b.pos)),
    );
  }
  viewer.setMarkers(
    "boxAbsent",
    boxesAbsent.filter((b) => b.reason !== "area").map((b) => toScene(b.pos)),
  );
  hud.setJumpList("star", stars);
  hud.setJumpList("redCoin", redCoins);
  hud.setJumpList("secret", secrets);
  hud.setJumpList("box", boxes);
  debug.collectibles = found;
  debug.absentStars = absent;
  debug.absentBoxes = boxesAbsent;
}

const BOX_COLOR_NAME = { red: "Red", green: "Green", blue: "Blue", yellow: "Yellow" } as const;
const CAP_SWITCH_NOTE =
  "See-through until the matching cap switch is pressed; comes back a while after it's broken";

/** The ! boxes list: loaded boxes in level order, then the ones that aren't
 * loaded (another area or act, or already broken). */
function boxRows(
  live: BoxObject[],
  absent: AbsentBox[],
  starLabel: (starId: number) => string,
): JumpItem[] {
  const describe = (b: { contents: number; alwaysSolid?: boolean; pos: Vec3 }) => {
    const starId = boxStarId(b.contents);
    const name = starId !== null ? starLabel(starId) : boxContentsName(b.contents);
    const label = name ?? `Empty (contents ${b.contents})`;
    const color = boxColor(b.contents);
    const lines = [
      label,
      `${BOX_COLOR_NAME[color]} ! box`,
      name === null &&
        `Contents id ${b.contents} isn't in the game's table, so breaking it gives nothing ` +
          `(unless this hack changed the table)`,
      color !== "yellow" && (b.alwaysSolid ? "Solid even before the cap switch is pressed" : CAP_SWITCH_NOTE),
      at(b.pos),
    ];
    return { label, lines };
  };
  const liveRows = live.map((b): JumpItem => {
    const { label, lines } = describe(b);
    return { label, note: at(b.pos), title: lines.filter(Boolean).join("\n"), pos: b.pos };
  });
  const absentRows = absent.map((b): JumpItem => {
    const { label, lines } = describe(b);
    const where =
      b.reason === "area" ? `area ${b.area}` : b.reason === "act" ? actsLabel(b.acts) : "broken";
    const why =
      b.reason === "gone"
        ? "Placed here for this act, but no longer in the level: already broken"
        : ABSENT_TITLE[b.reason];
    return {
      label,
      note: where,
      title: [...lines.slice(0, -1), why, at(b.pos)].filter(Boolean).join("\n"),
      pos: b.reason === "area" ? undefined : b.pos,
      dim: true,
    };
  });
  return [...liveRows, ...absentRows];
}

/** Nothing is being read any more: don't leave another level's stars up. */
function clearCollectibles(): void {
  lastObjects = null;
  syncCollectibles();
}

// Previous frame's Mario position, to tell whether he moved. When he didn't, the
// game leaves gMarioState->wall stale, so the wall oracle can't be checked.
let prevPos: { x: number; y: number; z: number } | null = null;
// Latest state frame, so a ground-truth capture records the level/area/position
// the user is looking at right now.
let lastState: StateMessage | null = null;

// --- Probe -------------------------------------------------------------------
// The probe depends on the level geometry, the world scale (Mario's 160-unit
// hitbox is 160/scale collision units) and the profile, and takes seconds, so
// it runs in a Web Worker whenever that key changes. A newer request makes the
// one in flight worthless, so it's cancelled outright (worker terminated) —
// previously superseded runs were computed to completion and thrown away, and
// every object loading or unloading (which changes the total surface count)
// queued another full run behind them.
let probedKey = "";
// Level geometry of the overlay on screen (or of the run in flight), so a
// level change can clear walls that belong to the old geometry at once.
let probedGeometry = "";
let probeRetry: ReturnType<typeof setTimeout> | null = null;
// What the result on screen was computed from, for the inspector.
let probedSurfaces = new Map<number, Surface>();
let probedScale = 1;
// The march is split across workers (see probe/pool.ts); a newer request
// terminates the run in flight.
const probePool = new ProbePool(
  () =>
    new Worker(new URL("./probe/worker.ts", import.meta.url), { type: "module" }),
);

function runProbe(): void {
  // No state frame yet (the bridge sends the pool first): the first one will
  // call back in, with a level to judge the scale against.
  if (levelKey === "") return;
  // New level geometry: whatever is on screen or in flight describes the old
  // level. Clear it now, even if the new probe has to wait.
  if (staticKey !== probedGeometry) {
    probePool.cancel();
    probedGeometry = staticKey;
    probedKey = "";
    staticResult = null;
    pumpObjectProbe(); // drops the old level's object results
    viewer.setAnomalies([]);
    hud.setInspector(null);
    hud.setProbe(null);
  }
  if (!partition) {
    hud.setProbeBusy(false); // nothing loaded: nothing to wait for either
    return;
  }
  // Hold off on a level whose scale isn't confirmed yet (or before the engine
  // has been identified), rather than probing under a stale assumption and
  // then probing again.
  const waited = Date.now() - levelSince;
  const waitingFor = !snapshotSeen
    ? "Identifying the collision engine…"
    : !scaleVerified()
      ? "Waiting for the world scale…"
      : null;
  if (waitingFor && waited < SCALE_WAIT_MS) {
    hud.setProbeBusy(true, waitingFor);
    if (!probeRetry) {
      probeRetry = setTimeout(() => {
        probeRetry = null;
        runProbe();
      }, SCALE_WAIT_MS - waited + 50);
    }
    return;
  }
  const p = activeProfile;
  const key =
    `${staticKey}:${partition.boundary}:${worldScale}:` +
    `${p.wallThreshold}:${p.walls}:${p.select}:${p.ceilSelect}`;
  if (key === probedKey) {
    if (!probePool.busy) hud.setProbeBusy(false);
    return;
  }
  probedKey = key;
  // The level probe looks at level geometry only (objects are probed around
  // themselves, below); don't clone the objects.
  const statics = staticSurfaces();
  const context = {
    surfaces: new Map(statics.map((s) => [s.index, s])),
    scale: worldScale,
  };
  hud.setProbeBusy(true);
  pumpObjectProbe(); // object results of the previous key are void
  probePool.run(
    statics,
    levelProbeOptions()!,
    (result) => {
      hud.setProbeBusy(false);
      probedSurfaces = context.surfaces;
      probedScale = context.scale;
      staticResult = result;
      staticResultKey = key;
      shownFrom = [];
      showProbe();
    },
    (message) => {
      // probedKey stays: the same inputs would fail the same way, so only a
      // change of geometry/scale/profile retries.
      hud.setProbeBusy(false);
      hud.setProbeError(message);
    },
  );
}

function dynamicSurfaces(): Surface[] {
  return liveSurfaces.filter((s) => (s.flags & SURFACE_FLAG_DYNAMIC) !== 0);
}

function staticSurfaces(): Surface[] {
  return liveSurfaces.filter((s) => (s.flags & SURFACE_FLAG_DYNAMIC) === 0);
}

/** How this session probes: the engine and scale in force. */
function levelProbeOptions(): ProbeOptions | null {
  if (!partition) return null;
  const p = activeProfile;
  return sessionProbeOptions({
    worldScale,
    select: p.select,
    ceilSelect: p.ceilSelect,
    walls: p.walls,
    boundary: partition.boundary,
  });
}

// --- Object collision ----------------------------------------------------------
// Solid objects (boxes, platforms, a hack's custom scenery) add surfaces to the
// pool, and those can wall Mario in where no level geometry does. Every solid
// object's collision is built the way the game builds it
// (objects/objectCollision.ts): live, from each object's own pose and matrix,
// for objects far from Mario too (the game only loads those near him); from a
// ROM, where the level places them. It is drawn in real time. Its invisible
// walls are not: they are probed only once the whole object pool holds still
// (in practice, the game paused), region by region around groups of nearby
// objects, spliced into the level result (exact: see spliceRegions). Chasing
// moving platforms live gave walls that were stale by the time they showed;
// while anything moves, the overlay shows the level's walls alone.
let objectCollisionOn = true;
let objectSurfaces: Surface[] = [];
let objectSurfacesShown = "";
let objectByAddr = new Map<number, Surface>();
let objectByIndex = new Map<number, Surface>();
/** owner → what the inspector calls it. */
let objectNames = new Map<number, string>();
interface ObjectGroupNow {
  group: ObjectGroup;
  /** Its surfaces (and so its region). */
  key: string;
}
let objectGroupsNow: ObjectGroupNow[] = [];
interface GroupResult {
  region: ProbeRegion;
  segments: InvisibleWallSegment[];
}
/** Results of the current level probe's key, by group key. */
const groupResults = new Map<string, GroupResult>();
let groupsFor = "";
/** How long the objects must hold still before their walls are probed: the
 * bridge reports them every game frame, so a dozen in a row unchanged. */
const STILL_MS = 400;
/** The object report last seen (every active object, not just the solid
 * ones), its content, and whether it has held still for STILL_MS (a ROM's
 * objects never move: always). Keyed on the whole pool, not on the solid
 * objects' surfaces: platforms that move in steps rest for longer than
 * STILL_MS while the game runs (two in TD rest ~0.5 s), and keyed on them
 * alone the walls were scanned and dropped at every rest, the note under
 * "Object collision" flickering between its three states. */
let stillFrom: ObjectsMessage | null = null;
let stillKey = "";
let objectsStill = false;
let stillTimer: ReturnType<typeof setTimeout> | null = null;
let staticResult: ProbeResult | null = null;
let staticResultKey = "";
/** What the overlay on screen was composed from. */
let shownFrom: unknown[] = [];
/** Leaky edges whose strip covers less of the face than this are mild:
 * hidden unless asked for (the HUD's "include mild ones"). */
const MILD_LEAK_SHARE = 1 / 3;
let showMildLeaks = false;
let pickedSegment: InvisibleWallSegment | null = null;
let sineCache: { from: Uint8Array; table: Float32Array } | null = null;
const objectProbePool = new ProbePool(
  () => new Worker(new URL("./probe/worker.ts", import.meta.url), { type: "module" }),
  Math.min(2, defaultPoolSize()),
);

/** The game's sine table (what it builds object matrices with), from RAM. */
function sineTable(ram: Uint8Array | null): Float32Array {
  if (ram && sineCache?.from === ram) return sineCache.table;
  const table = (ram && readSineTable(ram)) ?? computedSineTable();
  if (ram) sineCache = { from: ram, table };
  return table;
}

/** What the pool has shown about which live objects are solid. */
const solidTracker = new SolidTracker();
let solidFor = "";

const OBJECT_POOL = 0x8033d488;
const OBJECT_SIZE = 0x260;

interface SolidObjects {
  inputs: ObjectCollisionInput[];
  names: Map<number, string>;
  /** Objects whose collision data couldn't be found. */
  unreadable: number;
  ram: Uint8Array;
}

const hex = (v: number): string => (v >>> 0).toString(16).padStart(8, "0");
const where = (x: number, y: number, z: number): string =>
  `(${Math.round(x)}, ${Math.round(y)}, ${Math.round(z)})`;

/** The live game's solid objects. Their collision data is read from the
 * snapshot of this level (null until there is one). */
function liveSolidObjects(): SolidObjects | null {
  const msg = lastObjects;
  const ram = scriptSnapshot;
  if (!msg || !ram || levelKey === "" || levelPlacedFor !== `${levelKey}|${geometryKey}`) {
    return null;
  }
  // Within its collision distance the game has loaded an object's surfaces —
  // unless it isn't solid right now (behaviours that load their collision
  // only in some states; see objects/solidTracker.ts). The pool says which,
  // and what it said is remembered once Mario walks away. A pool with no
  // object surfaces at all says nothing (a bridge that leaves them out).
  const inPool = new Set<number>();
  for (const s of liveSurfaces) if (s.flags & SURFACE_FLAG_DYNAMIC) inPool.add(s.object >>> 0);
  const mario = lastState?.pos ?? null;
  if (solidFor !== levelKey) {
    solidTracker.reset();
    solidFor = levelKey;
  }
  const now = Date.now();
  const inputs: ObjectCollisionInput[] = [];
  const names = new Map<number, string>();
  let unreadable = 0;
  for (const rec of msg.objects) {
    const c = rec[9];
    if (!c) continue;
    const owner = (OBJECT_POOL + rec[0] * OBJECT_SIZE) >>> 0;
    const inRange =
      mario !== null &&
      Math.hypot(c.p[0] - mario.x, c.p[1] - mario.y, c.p[2] - mario.z) < 0.9 * c.r;
    const id = `${rec[0]}:${hex(rec[1])}:${hex(c.d)}`;
    const seen = mario && inPool.size > 0 ? inPool.has(owner) : null;
    if (!solidTracker.observe(id, inRange, seen, now)) continue;
    const at = c.d >>> 24 === 0x80 ? c.d & 0x1fffffff : -1;
    if (at < 0 || at + 4 > ram.length || ram[at] !== 0 || ram[at + 1] !== 0x40) {
      unreadable++;
      continue;
    }
    inputs.push({
      owner,
      slot: rec[0],
      bytes: ram,
      at,
      pose: { pos: c.p, angle: c.a, scale: c.s, matrix: c.m },
    });
    const bhv = segmentedBehavior(rec[1], msg.behaviorBase);
    names.set(owner, `object ${hex(bhv || rec[1])} at ${where(c.p[0], c.p[1], c.p[2])}`);
  }
  return { inputs, names, unreadable, ram };
}

/** find_floor in the area on screen, world units; null: no floor. */
function romFloor(x: number, y: number, z: number): number | null {
  const s = worldScale;
  const hit = partition?.findFloor(worldToCollision(x, s), worldToCollision(y, s), worldToCollision(z, s));
  return hit?.surface ? hit.height * s : null;
}

/** The ROM's solid objects in the area and act on screen, where the level
 * places them (dropped to the floor below when their behaviour says so). */
function romSolidObjects(): SolidObjects | null {
  const info = romInfo;
  if (!info || !romLoad || !romView) return null;
  const solid = romObjectCollision(info, romLoad, romView.act);
  const inputs: ObjectCollisionInput[] = [];
  const names = new Map<number, string>();
  solid.objects.forEach((o, i) => {
    let y = o.pos.y;
    if (o.dropToFloor && partition) {
      // DROP_TO_FLOOR: find_floor_height(x, y + 200, z); none = FLOOR_LOWER_LIMIT.
      y = romFloor(o.pos.x, o.pos.y + 200, o.pos.z) ?? -11000;
    }
    inputs.push({
      owner: o.owner,
      slot: i,
      bytes: o.bytes,
      at: o.at,
      pose: { pos: [o.pos.x, y, o.pos.z], angle: o.angle, scale: [o.scale, o.scale, o.scale] },
    });
    names.set(o.owner, `object ${hex(o.behavior)} at ${where(o.pos.x, y, o.pos.z)}`);
  });
  return { inputs, names, unreadable: solid.unreadable, ram: info.ram };
}

/** Rebuild the solid objects' surfaces, and what depends on them. */
function syncObjectCollision(): void {
  const solid = romView ? romSolidObjects() : liveSolidObjects();
  if (!solid || (!romView && solid.inputs.length === 0)) {
    // Nothing to build from (yet): the live view shows the pool's own.
    objectSurfaces = [];
    objectByAddr = new Map();
    objectByIndex = new Map();
    if (objectSurfacesShown !== "pool") {
      objectSurfacesShown = "pool";
      viewer.setObjectSurfaces(null);
    }
    hud.setObjectCollision(null);
  } else {
    const built = buildObjectSurfaces(solid.inputs, sineTable(solid.ram), {
      shift: Math.round(Math.log2(worldScale)),
      wallThreshold: activeProfile.wallThreshold,
    });
    objectSurfaces = built.surfaces;
    objectNames = solid.names;
    objectByAddr = new Map(built.surfaces.map((s) => [s.address >>> 0, s]));
    objectByIndex = new Map(built.surfaces.map((s) => [s.index, s]));
    // The threshold decides which are walls, so how they are coloured.
    const key = `${activeProfile.wallThreshold}|${objectSurfacesKey(built.surfaces)}`;
    if (key !== objectSurfacesShown) {
      objectSurfacesShown = key;
      viewer.setObjectSurfaces(built.surfaces);
    }
    const n = solid.inputs.length;
    const title = [
      `${n} solid object${n === 1 ? "" : "s"}, ${built.surfaces.length} surfaces: their ` +
        "collision is drawn live; their invisible walls are probed only while the game is paused",
      solid.unreadable
        ? `${solid.unreadable} more whose collision data couldn't be found`
        : "",
      ...[...built.errors].map(([owner, e]) => `${solid.names.get(owner) ?? hex(owner)}: ${e}`),
    ]
      .filter(Boolean)
      .join("\n");
    hud.setObjectCollision(n, title);
  }
  trackStillness(lastObjects);
  debug.objectSurfaces = objectSurfaces;
  updateObjectGroups();
}

/** Note whether any object moved; once the report has held still for
 * STILL_MS, the solid objects' walls get probed. */
function trackStillness(report: ObjectsMessage | null): void {
  if (romView) {
    stillFrom = null;
    stillKey = "";
    objectsStill = true;
    return;
  }
  // The same report again (the pool or a snapshot changed, not the objects).
  if (report === stillFrom) return;
  stillFrom = report;
  const key = report ? objectsKey : "";
  if (key === stillKey) return;
  stillKey = key;
  objectsStill = false;
  if (stillTimer) clearTimeout(stillTimer);
  stillTimer = setTimeout(() => {
    stillTimer = null;
    objectsStill = true;
    updateObjectGroups();
  }, STILL_MS);
}

/** Group the objects for probing, then probe what changed and show it. */
function updateObjectGroups(): void {
  const opts = levelProbeOptions();
  // Moving: drop any probe in flight, its answer would be for a pose gone.
  if (!objectsStill) objectProbePool.cancel();
  objectGroupsNow =
    objectsStill && objectCollisionOn && opts && objectSurfaces.length > 0
      ? objectGroups(objectSurfaces, probeReach(opts.wallRadius!)).map((group) => ({
          group,
          key: objectSurfacesKey(group.surfaces),
        }))
      : [];
  debug.objectGroups = objectGroupsNow;
  pumpObjectProbe();
  showProbe();
  showObjectWallsState();
}

/** Tell the HUD where the object walls stand. */
function showObjectWallsState(): void {
  if (!objectCollisionOn || objectSurfaces.length === 0) hud.setObjectWalls(null, !!romView);
  else if (!objectsStill) hud.setObjectWalls("moving", !!romView);
  else {
    const waiting = objectGroupsNow.some((g) => !groupResults.has(g.key));
    hud.setObjectWalls(waiting || probedKey === "" ? "scanning" : "done", !!romView);
  }
}

/** Probe the next group with no result for the current level probe, unless
 * one is in flight already (its result comes back here). */
function pumpObjectProbe(): void {
  if (groupsFor !== probedKey) {
    // Another level, engine or scale: every object result is void.
    objectProbePool.cancel();
    groupResults.clear();
    groupsFor = probedKey;
  }
  if (probedKey === "" || objectProbePool.busy) return;
  const next = objectGroupsNow.find((g) => !groupResults.has(g.key));
  const opts = levelProbeOptions();
  if (!next || !opts) return;
  const statics = staticSurfaces();
  const regions = [next.group.region];
  const forKey = probedKey;
  const done = (segments: InvisibleWallSegment[]): void => {
    if (forKey !== probedKey) return;
    const r: GroupResult = { region: next.group.region, segments };
    groupResults.set(next.key, r);
    // Keep only what the objects on screen can still use.
    const keys = new Set(objectGroupsNow.map((g) => g.key));
    for (const k of groupResults.keys()) if (!keys.has(k)) groupResults.delete(k);
    showProbe();
    showObjectWallsState();
    pumpObjectProbe();
  };
  objectProbePool.run(
    [...surfacesNear(statics, regions, probeReach(opts.wallRadius!)), ...next.group.surfaces],
    {
      ...opts,
      objects: true,
      regions,
      // What the level run caps open columns at, so the two agree.
      skyCap: deriveSkyCap(statics, opts.marioHeight),
    },
    (result) => done(result.segments),
    (message) => {
      console.warn("object probe failed:", message);
      done([]);
    },
  );
}

// --- Walls in the game --------------------------------------------------------
// With the switch on, the bridge has the game draw the walls on screen here:
// same kinds, same colours. It gets all of them, and picks the nearest itself
// when there are too many: this page may well be hidden behind the game, where
// the browser hardly lets it run.
let wallsInGame = false;
let wallsQueued = false;
/** The stage the walls on screen were found in. */
let wallsStage = { level: 0, area: 0 };
viewer.onAnomaliesChange = syncWallsInGame;

function syncWallsInGame(): void {
  if (wallsQueued) return;
  wallsQueued = true;
  queueMicrotask(() => {
    wallsQueued = false;
    if (romView || !gameThere || (!wallsInGame && !wallsSent)) return;
    wallsSent = wallsInGame;
    const { segments, scale } = viewer.shownAnomalies;
    client.send({
      type: "walls",
      on: wallsInGame,
      ...wallsStage,
      groups: wallsInGame ? wallGroups(segments, scale, (k) => viewer.shownAnomalyColor(k)) : [],
    });
  });
}
/** The bridge has been told to draw them, over this connection. */
let wallsSent = false;
/** Connected, and the bridge has Project64. */
let gameThere = false;

/** The level probe's result with the object groups' spliced in. */
function showProbe(): void {
  const base = staticResult;
  if (!base || staticResultKey !== probedKey) return;
  const used: GroupResult[] = [];
  for (const g of objectGroupsNow) {
    // A group not answered yet leaves its region to the level run.
    const r = groupResults.get(g.key);
    if (r && !used.includes(r)) used.push(r);
  }
  const from = [base, showMildLeaks, ...used];
  if (from.length === shownFrom.length && from.every((x, i) => x === shownFrom[i])) return;
  shownFrom = from;
  const segments = used.length
    ? spliceRegions(base.segments, used.map((r) => r.region), used.flatMap((r) => r.segments))
    : base.segments;
  // Mild leaky edges (the soft end of a long wall) only when asked for.
  const mild = (s: InvisibleWallSegment): boolean =>
    s.kind === "leaky-wall" && (s.leakShare ?? 1) < MILD_LEAK_SHARE;
  const mildCount = segments.filter(mild).length;
  const shown = showMildLeaks ? segments : segments.filter((s) => !mild(s));
  hud.setMildLeaks(mildCount);
  const result: ProbeResult = { ...base, segments: shown };
  if (lastState) wallsStage = { level: lastState.level, area: lastState.area };
  viewer.setAnomalies(shown, probedScale);
  // A pick that is still on screen stays picked.
  if (pickedSegment && shown.includes(pickedSegment)) viewer.highlightSegment(pickedSegment);
  else {
    pickedSegment = null;
    hud.setInspector(null);
  }
  hud.setProbe(result);
  debug.probe = { ...base, segments };
}

// --- Textured level ----------------------------------------------------------
// The textured view needs a full RDRAM snapshot (graph nodes + display lists +
// textures), and so does identifying the collision engine. One is requested
// whenever the level/area OR the level geometry changes — this hack swaps whole
// maps under one level id, and keying on the id alone left the previous map's
// model on screen under the new map's collision — and again (a few times) if
// the level's graph wasn't in RAM yet, which happens right at a transition.
// The two halves of the key arrive in separate messages moments apart, so the
// request waits for them to settle rather than firing twice.
let gfxKey = "";
let gfxTries = 0;
const GFX_MAX_TRIES = 5;
const SNAPSHOT_SETTLE_MS = 150;
let gfxTimer: ReturnType<typeof setTimeout> | null = null;
// Camera framing: reframe on a real level/area change only. The new level's
// surfaces can arrive just before OR just after the state frame that carries
// the new level id, so the change opens a short window during which incoming
// surface pools also reframe (frame() is idempotent for identical bounds).
let reframeUntil = 0;

function scheduleSnapshot(delayMs: number): void {
  if (gfxTimer) clearTimeout(gfxTimer);
  gfxTimer = setTimeout(() => {
    gfxTimer = null;
    gfxTries++;
    client.requestSnapshot();
  }, delayMs);
}

/** Ask for a snapshot if what is loaded changed since the last one. */
function syncSnapshot(): void {
  if (romView) return; // nothing to ask the game for
  if (levelKey === "" || geometryKey === "") return; // need a state AND a pool
  const want = `${levelKey}|${geometryKey}`;
  if (want === gfxKey) return;
  gfxKey = want;
  gfxTries = 0;
  scheduleSnapshot(SNAPSHOT_SETTLE_MS);
}

/** Save what the user knows about the spot Mario is standing on, together with
 * the surface pool that produced it — the R1 ground-truth corpus is built from
 * these, and R6 bug reports use the identical file format. */
async function captureLabel(
  label: "wall" | "clear",
  note: string,
): Promise<string> {
  const pool = client.rawPool;
  if (!pool || !lastState) throw new Error("connect and enter a level first");
  const bytes = new Uint8Array(pool.buffer, 0, pool.count * SURFACE_STRUCT_SIZE);
  const v = profileVerdict();
  const capture = await buildCapture(
    {
      poolBytes: bytes,
      poolCount: pool.count,
      poolBase: pool.base,
      level: lastState.level,
      area: lastState.area,
      worldScale,
      worldScaleVerified: scaleVerified(),
      profile: {
        wallThreshold: v.profile.wallThreshold,
        select: v.profile.select,
        walls: v.profile.walls,
        known: v.known,
      },
      marioWorldPos: {
        x: lastState.pos.x,
        y: lastState.pos.y,
        z: lastState.pos.z,
      },
    },
    label,
    note,
  );
  downloadCapture(capture);
  return `saved ${captureFilename(capture)}`;
}

// Inspection hook so the live partition/surfaces/state (and the viewer/hud, for
// driving the anomaly overlay by hand) can be poked at from the console (or the
// preview tools) while validating the oracle and probe — in the exe as well, so
// a report can be investigated on the build that produced it.
const debug: Record<string, unknown> = { viewer, hud, captureLabel };
if (__DEV_TOOLS__) (window as unknown as { __ivw: unknown }).__ivw = debug;

// Dev: Vite serves the page on 5173 and the bridge listens on its own port.
// Packaged exe: one server does both, so the bridge is wherever the page
// came from.
const bridgeUrl = import.meta.env.DEV
  ? `ws://localhost:${BRIDGE_DEFAULT_PORT}`
  : `ws://${location.host}`;
// Whether the socket is open / the bridge has Project64, to notice the moment
// either comes (back) up.
let wasConnected = false;
let wasAttached = true;
/** What is on the other end may have changed (a different bridge, a restarted
 * emulator, another ROM): have the next frames fetch a new snapshot — engine
 * identity + level model — instead of trusting what was learned before. */
function distrustSession(): void {
  gfxKey = "";
  codeScaleOverruled = false;
  solidTracker.reset();
  // Another ROM may be loaded now: what was read from the old one is void.
  romCache.clear();
  romAsked.clear();
  scriptSnapshot = null;
  levelPlaced = [];
  levelBoxes = [];
  levelPlacedFor = "";
  snapshotSeen = false;
  levelSince = Date.now();
}
/** Only the object surfaces changed (every frame, wherever something solid
 * moves): redo what depends on them and nothing else. */
function adoptObjectSurfaces(surfaces: Surface[]): void {
  for (const s of dynamicSurfaces()) surfaceByAddr.delete(s.address >>> 0);
  liveSurfaces = surfaces;
  for (const s of dynamicSurfaces()) surfaceByAddr.set(s.address >>> 0, s);
  viewer.setSurfaces(surfaces, staticKey);
  hud.setCounts(viewer.counts);
  rebuildPartition(true);
  debug.surfaces = surfaces;
  objectsMoved();
}

/** The solid objects need rebuilding: once per frame, however many of the
 * things they depend on the frame brought. */
let objectsDirty = false;
function objectsMoved(): void {
  objectsDirty = true;
}

/** A new surface pool, from the game or from a ROM: show it, rebuild the
 * partition, and probe it if the level geometry changed. */
function adoptSurfaces(surfaces: Surface[]): void {
  liveSurfaces = surfaces;
  const geometry = staticFingerprint(surfaces);
  const geometryChanged = geometry !== geometryKey;
  if (geometryChanged) {
    geometryKey = geometry;
    levelSince = Date.now(); // the scale wait restarts with new geometry
  }
  // A ROM's scale is read from its code, not measured: it holds for whatever
  // it loads.
  if (romView) scaleVerifiedFor = scaleKey();
  staticKey = `${geometryKey}@${activeProfile.wallThreshold}`;
  surfaceByAddr = new Map(surfaces.map((s) => [s.address >>> 0, s]));
  viewer.setSurfaces(surfaces, staticKey);
  // New level geometry is a new place: frame it. (Object surfaces are not
  // part of the fingerprint, so a platform moving never does this.)
  if (geometryChanged || Date.now() < reframeUntil) viewer.reframe();
  hud.setCounts(viewer.counts);
  rebuildPartition();
  debug.surfaces = surfaces;
  syncSnapshot();
  runProbe(); // no-op unless the level geometry (or scale/profile) changed
  syncObjectCollision(); // object surfaces moved, or what they stand on changed
}

// --- Live game view ----------------------------------------------------------

/** Reused from frame to frame: a frame is a few MB of vertices. */
const frameVertices = new FrameVertices();
const unseen = new UnseenFinder();
/** What images were decoded from is out of date: take all of them again. */
let frameImagesStale = true;
/** Frames in a row that gave no picture. */
let framesMissed = 0;
const FRAMES_MISSED_MAX = 15;
/** Has this connection ever given one? Then a gap is a level loading. */
let framesEverShown = false;
const FRAMES_NONE_AT_ALL = 150;

/** Interpret the frame the memory holds and put it on screen. */
function showGameFrame(mirror: RamMirror, ram: Ram): void {
  if (!viewer.wantsGameFrames) {
    frameImagesStale = true;
    return;
  }
  let frame: ReturnType<typeof interpretFrame> = null;
  // Only a finished list can be followed; the picture waits for the next.
  if (mirror.coherent) {
    try {
      frameVertices.count = 0;
      frame = interpretFrame(ram, frameVertices);
      // Menus have frames too, but no level in them.
      if (frame) framesEverShown = true;
      if (!frame?.camera) frame = null;
    } catch (err) {
      console.warn("frame not drawn:", err);
    }
  }
  if (!frame) {
    frameImagesStale = true;
    if (++framesMissed === FRAMES_MISSED_MAX) dropGameFrame();
    if (framesMissed === FRAMES_NONE_AT_ALL && !framesEverShown) {
      hud.setGameViewAvailable(
        false,
        "No live game view: this hack doesn't keep its frames where SM64 does. Showing the still level.",
      );
    }
    return;
  }
  framesMissed = 0;
  viewer.setGameFrame(frame, unseen.find(ram, frame), ram, frameImagesStale ? null : (a, n) => mirror.changed(a, n));
  frameImagesStale = false;
  hud.setGameViewAvailable(true);
  debug.frame = frame;
}

/** No game to show: back to the still level. */
function dropGameFrame(): void {
  viewer.setGameFrame(null, null, null, null);
  unseen.reset();
  hud.setGameViewAvailable(false);
  frameImagesStale = true;
}

const client = new LiveClient(bridgeUrl, {
  onStatus: (text, connected, active) => {
    if (romView) return; // browsing a ROM: the socket is closed and stays so
    hud.setStatus(text, connected, active);
    if (connected && !wasConnected) distrustSession();
    wasConnected = connected;
    if (!connected) {
      gameThere = false;
      wallsSent = false;
      hud.setWallsInGame(null);
      offerMario();
    }
    if (!connected) {
      // Nothing is being measured any more: don't leave a verdict on screen
      // that looks live.
      hud.setOracle(null);
      hud.setCaptureReady(false);
      hud.setMarioAvailable(false);
      clearCollectibles();
      dropGameFrame();
      framesEverShown = false;
      framesMissed = 0;
    }
  },
  onBridge: (attached, detail) => {
    if (romView) return;
    // The exe serves the page before (and after) Project64 exists; without
    // this the HUD said "connected" over a scene that never arrived.
    if (attached) {
      hud.setStatus("connected", true, true);
      if (!wasAttached) distrustSession();
    } else {
      hud.setStatus(`connected — waiting for Project64 (${detail})`, false, true);
      hud.setOracle(null);
      hud.setMarioAvailable(false);
      clearCollectibles();
      dropGameFrame();
      framesEverShown = false;
      framesMissed = 0;
    }
    wasAttached = gameThere = attached;
    if (!attached) wallsSent = false;
    if (!attached) offerMario();
    hud.setWallsInGame(attached ? { type: "walls", state: "waiting", detail: "", shown: 0, total: 0 } : null);
    if (attached) syncWallsInGame();
  },
  onWalls: (status) => {
    if (romView || !gameThere) return;
    if (status.state === "off") wallsInGame = wallsSent = false; // another window has them now
    hud.setWallsInGame(status);
  },
  onTeleport: (r) => {
    if (r.id !== teleportId) return; // overtaken
    if (!r.ok) return marioDrop.failed(r.detail);
    putBackTo = puttingBack ? null : r.from;
    marioDrop.done(putBackTo);
  },
  onSurfaces: (surfaces, staticsSame) => {
    if (romView) return;
    if (staticsSame && partition) adoptObjectSurfaces(surfaces);
    else adoptSurfaces(surfaces);
  },
  onRdram: (bytes) => {
    if (romView) return;
    // For __ivw: lets DL-level issues be probed in-page (one 8 MB snapshot,
    // replaced by the next).
    debug.rdram = bytes;

    // Identify the collision engine from THIS snapshot — its code, and the
    // pool it contains (never the last streamed pool, which may still be the
    // previous level's).
    const sig = detectPatchSignatures(bytes);
    if (
      (sigWalls !== null && sig.walls !== null && sig.walls !== sigWalls) ||
      (sigThreshold !== null && sig.wallThreshold !== null &&
        sig.wallThreshold !== sigThreshold) ||
      (sigSelect !== null && sig.floorSelect !== null && sig.floorSelect !== sigSelect) ||
      (sigCeilSelect !== null && sig.ceilSelect !== null && sig.ceilSelect !== sigCeilSelect) ||
      (sigScale !== null && sig.scale !== null && sig.scale !== sigScale)
    ) {
      // Different code than before: a different ROM. What the oracle observed
      // about the old one no longer applies.
      observedSelect = null;
      selectStreak = 0;
      codeScaleOverruled = false;
    }
    sigWalls = sig.walls;
    sigThreshold = sig.wallThreshold;
    sigSelect = sig.floorSelect;
    sigCeilSelect = sig.ceilSelect;
    sigScale = sig.scale;
    sigBoundary = sig.boundary;
    if (sigScale !== null && !codeScaleOverruled && sigScale !== worldScale) setWorldScale(sigScale);
    const snap = readPoolFromRdram(bytes);
    if (snap) {
      const surfaces = parseSurfacePool(
        snap.bytes.slice().buffer as ArrayBuffer,
        snap.count,
        { baseAddress: snap.base },
      );
      const walk = detectWallThreshold(bytes, surfaces);
      debug.patchDetection = walk;
      // A level with no borderline surfaces says nothing: keep the belief.
      if (walk.wallThreshold !== null) walkThreshold = walk.wallThreshold;
    }
    debug.patchSignatures = sig;
    // The hack's star names (static text, but a different ROM may be loaded).
    // A snapshot taken before the text segment is in place keeps the old ones.
    const names = readStarNames(bytes);
    if (names) starNames = names;
    debug.starNames = names;
    // Everything the level places, for the stars that aren't loaded.
    scriptSnapshot = bytes;
    levelPlacedFor = gfxKey;
    readPlacements(); // ends in syncCollectibles()
    snapshotSeen = true;
    applyProfile();
    runProbe(); // a probe held for the engine verdict can go now
    syncObjectCollision(); // the objects' collision data is in this snapshot

    // The display lists are whatever the hack put in RAM; a parse that trips
    // over garbage must not take the rest of this handler (or the socket's
    // message loop) with it.
    let model: ReturnType<typeof buildLevelModel> = null;
    try {
      model = buildLevelModel(bytes);
    } catch (err) {
      console.warn("level model parse failed:", err);
    }
    if (!model && gfxTries < GFX_MAX_TRIES && !gfxTimer) scheduleSnapshot(1000);
    viewer.setLevelModel(model);
    hud.setTexturedAvailable(model !== null);
    hud.setLevelTextures(model);
    hud.setSkyboxAvailable(model?.skybox != null);
    hud.setFogAvailable(model?.fog != null);
    hud.setModelObjects(model?.source.objects?.count ?? 0);
    debug.levelModel = model;
  },
  onRom: (offset, length, bytes) => {
    if (romView) return;
    romCache.set(romKey(offset, length), bytes);
    readPlacements();
  },
  onObjects: (objects, key) => {
    if (romView) return;
    lastObjects = objects;
    objectsKey = key;
    debug.objects = objects;
    syncCollectibles();
    objectsMoved();
  },
  onFrame: (mirror, ram) => {
    if (romView) return;
    if (objectsDirty) {
      objectsDirty = false;
      syncObjectCollision();
    }
    showGameFrame(mirror, ram);
  },
  onState: (state, coherent) => {
    if (romView) return;
    lastState = state;
    hud.setCaptureReady(client.hasPool);
    hud.setMarioAvailable(true);
    offerMario();

    const nextLevel = `${state.level}:${state.area}`;
    const levelChanged = nextLevel !== levelKey;
    if (levelChanged) {
      levelKey = nextLevel;
      levelSince = Date.now();
    }

    // What the game says about Mario is only held against his position when
    // both are known to be of the same moment.
    const detected = coherent ? detectWorldScale(liveSurfaces, state, surfaceByAddr) : null;
    if (detected === worldScale) {
      scaleVerifiedFor = scaleKey();
      scaleCandidate = null;
    } else if (detected !== null) {
      if (detected === scaleCandidate) scaleStreak++;
      else {
        scaleCandidate = detected;
        scaleStreak = 1;
      }
      if (scaleStreak >= (scaleFromCode() ? CODE_SCALE_STREAK : SCALE_STREAK)) {
        if (scaleFromCode()) {
          console.warn(`world scale: the code says ${sigScale}, the game measures ${detected}`);
          codeScaleOverruled = true;
        }
        scaleVerifiedFor = scaleKey();
        setWorldScale(detected);
      }
    }
    viewer.setModelScale(worldScale);
    syncCollectibles(); // badges sit in collision space: follow the scale

    // Direct observation of the selection rule, when the geometry under Mario
    // happens to expose it. Debounced: one frame's pos/pointer skew must not
    // flip the engine and re-probe the level.
    if (partition && coherent) {
      const verdict = detectFloorSelect(partition, state, worldScale);
      if (verdict !== null) {
        if (verdict === selectCandidate) selectStreak++;
        else {
          selectCandidate = verdict;
          selectStreak = 1;
        }
        if (selectStreak >= SELECT_STREAK && observedSelect !== verdict) {
          observedSelect = verdict;
          applyProfile();
        }
      }
    }

    if (levelChanged) {
      // A real level/area change: snap the camera to the new level (and let
      // the surface pools arriving over the next moments do the same, in
      // case they land after this state frame).
      viewer.reframe();
      reframeUntil = Date.now() + 2000;
    }
    syncSnapshot();
    runProbe(); // no-op unless the geometry, scale or profile changed

    const moved =
      prevPos === null ||
      prevPos.x !== state.pos.x ||
      prevPos.y !== state.pos.y ||
      prevPos.z !== state.pos.z;
    prevPos = { x: state.pos.x, y: state.pos.y, z: state.pos.z };
    // Place the marker in collision space so it aligns with the collision mesh.
    viewer.setMarioPosition(toScene(state.pos), true);
    hud.setContext(state.level, state.area, state.pos, worldScale, scaleVerified());
    // Between frames there is nothing to judge: keep the last verdict up.
    const oracle =
      partition && coherent
        ? evaluateOracle(partition, state, worldScale, { moved, surfaceByAddr })
        : null;
    if (oracle || !partition) hud.setOracle(oracle);
    debug.state = state;
    debug.worldScale = worldScale;
    debug.oracle = oracle;
    debug.moved = moved;
  },
});

// --- ROM mode ------------------------------------------------------------------
// "Load ROM…" opens a ROM file (src/rom/) and shows any level, area and act of
// it, loaded the way the game would load it, through the same pool parse,
// partition, probe and star / ! box lists as the live game. The engine (Frame's
// patch) and the world scale are read from the ROM's code, the star names from
// its text. The connection to the game is closed while browsing; Connect goes
// back to it, and "Browse this ROM" returns to the ROM at the game's stage.

/** Stand-in RDRAM address of the first surface: the inspector's addresses
 * stay unique, and don't pass for the game's. */
const ROM_POOL_BASE = 0x80400000;

function loadRomFile(fileName: string, bytes: ArrayBuffer, id: number | null): void {
  if (romEdits?.unsaved && !confirm("The textures you replaced haven't been saved. Open another ROM without them?")) return;
  let info: RomInfo;
  try {
    info = openRom(new Uint8Array(bytes), fileName);
  } catch (err) {
    hud.setRomError(`Couldn't open ${fileName}: ${(err as Error).message}`);
    return;
  }
  romInfo = info;
  romEdits = new TextureEdits(info.rom);
  romFileId = id;
  debug.rom = info;
  browseRom();
}

/** Switch to the open ROM: at the stage the game is on when it's connected
 * (and the ROM has that level), else where the last browse was, else the
 * first course. */
function browseRom(): void {
  const info = romInfo;
  if (!info || info.levels.length === 0) return;
  const has = (level: number): boolean => info.levels.some((l) => l.level === level);
  const live =
    client.active && lastState && has(lastState.level)
      ? { level: lastState.level, area: lastState.area as number | null, act: lastObjects?.act ?? 1 }
      : null;
  const last = romView ?? romResume;
  const kept = last && has(last.level) ? last : null;
  const pick = live ?? kept ?? { level: info.levels[0].level, area: null, act: 1 };
  // Closing reports synchronously, while romView is still unset: the live
  // collectibles and verdicts are cleared on the way out.
  if (client.active) client.disconnect();
  hud.setOracle(null);
  hud.setCaptureReady(false);
  // The engine and the scale, as the ROM's code has them.
  sigWalls = info.signatures.walls;
  sigThreshold = info.signatures.wallThreshold;
  sigSelect = info.signatures.floorSelect;
  sigCeilSelect = info.signatures.ceilSelect;
  sigScale = info.signatures.scale;
  sigBoundary = info.signatures.boundary;
  codeScaleOverruled = false;
  walkThreshold = null;
  observedSelect = null;
  selectCandidate = null;
  selectStreak = 0;
  worldScale = info.scale.scale;
  starNames = info.starNames;
  snapshotSeen = true;
  romLoad = null; // possibly a different ROM: load the stage afresh
  showRomStage(pick.level, pick.area, pick.act);
}

/** Show one level / area / act of the open ROM. */
function showRomStage(level: number, area: number | null, act: number): void {
  const info = romInfo;
  if (!info) return;
  const same =
    romLoad !== null && romView !== null && romLoad.level === level && romView.area === area;
  const load = same && romLoad ? romLoad : loadRomArea(info, level, area);
  if (!load) {
    hud.setRomError(`Level ${level} couldn't be loaded from this ROM`);
    return;
  }
  // The act the game would be in: 1-6 on the main courses, 1 on the others
  // (Bowser stages, cap levels, slide), 0 outside courses.
  const course = courseOfLevel(level);
  const actNow = course >= 1 && course <= 15 ? Math.min(Math.max(act || 1, 1), 6) : course ? 1 : 0;
  romView = { level, area: load.area, act: actNow };
  romLoad = load;
  levelKey = `rom:${level}:${load.area}`;
  if (!same) levelSince = Date.now();
  applyProfile(); // re-parses the pool itself when the wall threshold changed
  if (!same) adoptRomPool();
  viewer.setModelScale(worldScale);
  // The textured view: the area's geo layout and its static scenery, which
  // can differ by act.
  const modelFor = `${info.fileName}:${levelKey}:${actNow}`;
  if (!same || romModelFor !== modelFor) {
    romModelFor = modelFor;
    let model: ReturnType<typeof buildRomAreaModel> = null;
    try {
      model = buildRomAreaModel(info, load, actNow, romFloor);
    } catch (err) {
      console.warn("ROM level model failed:", err);
      load.warnings.push(`textured view: ${(err as Error).message}`);
    }
    viewer.setLevelModel(model);
    hud.setTexturedAvailable(model !== null);
    hud.setLevelTextures(model, textureEditor(load));
    hud.setSkyboxAvailable(model?.skybox != null);
    hud.setFogAvailable(model?.fog != null);
    hud.setModelObjects(model?.source.objects?.count ?? 0);
    debug.levelModel = model;
  }

  lastObjects = romObjects(load, romView);
  levelPlaced = placedStars(load.objects);
  levelBoxes = placedBoxes(load.objects);
  levelPlacedFor = `${levelKey}|${geometryKey}`;

  const start = romMarioStart();
  viewer.setMarioPosition(start ? toScene(start) : null);
  hud.setMarioAvailable(start !== null);
  hud.setMarioLabel("Go to start");
  hud.setStatus(`Browsing ${info.fileName}`, false, false);
  hud.setContext(level, load.area, start, worldScale, true, "mario starts at");
  syncCollectibles();
  syncObjectCollision(); // the act decides which objects are there
  syncRomPanel();
  debug.romLoad = load;
}

/** Replacing textures in the open ROM, from the level on screen. */
function textureEditor(load: RomAreaLoad): TextureEditor | null {
  const info = romInfo;
  const edits = romEdits;
  const id = romFileId;
  if (!info || !edits || !load.source) return null;
  return {
    edits,
    segments: load.source.segments,
    refresh: () => {
      if (!romView) return;
      romModelFor = "";
      showRomStage(romView.level, romView.area, romView.act);
    },
    save: async () => {
      const rom = new Blob([info.rom as Uint8Array<ArrayBuffer>]);
      if (id !== null) {
        // Before it is written: a change made meanwhile isn't in it.
        edits.unsaved = false;
        try {
          return `Saved as ${await saveThroughExe(id, rom)}, next to the original`;
        } catch (err) {
          edits.unsaved = true;
          throw err;
        }
      }
      // In a browser, where the ROM's folder isn't known.
      const name = changedRomName(info.fileName);
      const url = URL.createObjectURL(rom);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      edits.unsaved = false;
      return `Downloaded as ${name}`;
    },
  };
}

window.addEventListener("beforeunload", (e) => {
  if (romEdits?.unsaved) e.preventDefault();
});

/** The ROM's collision for the stage on screen, parsed under the engine in
 * force (the wall threshold decides which surfaces are walls). */
function adoptRomPool(): void {
  const t = romLoad?.terrain;
  adoptSurfaces(
    t && t.count > 0
      ? parseSurfacePool(t.pool, t.count, {
          wallThreshold: activeProfile.wallThreshold,
          baseAddress: ROM_POOL_BASE,
        })
      : [],
  );
}

/** What the game would load for this area and act, as the bridge would
 * report it: behaviours given as pointers into a segment at 0, so the
 * collectibles code reads them back as the 0x13 addresses the script uses. */
function romObjects(
  load: RomAreaLoad,
  view: { level: number; area: number; act: number },
): ObjectsMessage {
  const objects = load.objects
    .filter((o) => o.area === view.area && actsInclude(o.acts, view.act))
    .map((o, slot): ObjectRecord => [
      slot,
      o.behavior >>> 24 === 0x13 ? (0x80000000 | (o.behavior & 0xffffff)) >>> 0 : 0,
      o.pos.x,
      o.pos.y,
      o.pos.z,
      o.behParams,
      o.model,
      0,
      0,
    ]);
  return {
    type: "objects",
    course: courseOfLevel(view.level),
    act: view.act,
    behaviorBase: 0,
    starModel: 0,
    objects,
  };
}

/** Where Mario lands entering the course into the area and act on screen:
 * on the floor under the entry warp's object (hack tools put it 1000 units
 * up and let him drop in). Without one, the script's MARIO_POS when it's in
 * this area — only a fallback: tools leave it at (0, 0, 0) or at Bob-omb
 * Battlefield's start in levels they never synced it for. */
function romMarioStart(): Vec3 | null {
  if (!romLoad || !romView) return null;
  const spawn = romEntrySpawn(romLoad, romView.act);
  if (spawn) {
    const p = spawn.pos;
    if (!partition) return p;
    const s = worldScale;
    const hit = partition.findFloor(
      worldToCollision(p.x, s),
      worldToCollision(p.y, s),
      worldToCollision(p.z, s),
    );
    return hit.surface ? { x: p.x, y: hit.height * s, z: p.z } : p;
  }
  const m = romLoad.marioStart;
  return m && m.area === romView.area ? m.pos : null;
}

function syncRomPanel(): void {
  const info = romInfo;
  if (!info) {
    hud.setRom(null);
    return;
  }
  const sig = info.signatures;
  const engine =
    sig.wallThreshold === 0.05 || sig.walls === "frame"
      ? "Frame's collision patch"
      : sig.wallThreshold !== null || sig.walls !== null
        ? "vanilla collision"
        : "collision engine not recognised (assumed vanilla)";
  const title = [
    info.fileName,
    `collision scale ${info.scale.scale}×` +
      (info.scale.scale === 1 ? "" : " (extended boundaries)"),
    engine,
    sig.floorSelect === "extreme"
      ? "floors: the highest one wins (rewritten find_floor)"
      : sig.floorSelect === null
        ? "floor rule: not recognised in the code"
        : "",
    info.starNames ? "" : "star names: not found in this ROM",
  ]
    .filter(Boolean)
    .join("\n");
  const name = info.headerName.trim() || info.fileName;
  if (!romView || !romLoad) {
    hud.setRom({ name, title, view: null });
    return;
  }
  const view = romView;
  const course = courseOfLevel(view.level);
  const acts =
    course >= 1 && course <= 15
      ? [1, 2, 3, 4, 5, 6].map((n) => {
          const star = starNames?.actName(course, n - 1);
          return `Act ${n}` + (star ? ` · ${star}` : "");
        })
      : null;
  const levels = info.levels.map((l) => ({
    level: l.level,
    label: (l.course >= 1 && l.course <= 15 ? `${l.course}. ` : "") + l.label,
  }));
  const t = romLoad.terrain;
  // Old ROM Manager levels hold a fixed 155 slots per area, the unused ones
  // with no acts (never loaded): count what's really there.
  const here = romLoad.objects.filter((o) => o.area === view.area && o.acts !== 0).length;
  const note = [
    `${t?.count ?? 0} surfaces · ${here} objects placed` +
      (worldScale === 1 ? "" : ` · scale ${worldScale}×`),
    ...romLoad.warnings,
  ].join("\n");
  const panel: RomPanelInfo = {
    name,
    title,
    view: {
      levels,
      level: view.level,
      areas: romLoad.areas.length ? romLoad.areas : [view.area],
      area: view.area,
      acts,
      act: view.act,
      note,
    },
  };
  hud.setRom(panel);
}

/** Back to the game: drop everything the ROM put on screen. The ROM stays
 * open, for "Browse this ROM". */
function leaveRom(): void {
  romResume = romView;
  romView = null;
  romLoad = null;
  romModelFor = "";
  viewer.setLevelModel(null);
  hud.setTexturedAvailable(false);
  hud.setLevelTextures(null);
  hud.setSkyboxAvailable(false);
  hud.setFogAvailable(false);
  hud.setModelObjects(0);
  levelKey = "";
  lastObjects = null;
  lastState = null;
  levelPlaced = [];
  levelBoxes = [];
  levelPlacedFor = "";
  sigWalls = null;
  sigThreshold = null;
  sigSelect = null;
  sigCeilSelect = null;
  sigScale = null;
  sigBoundary = null;
  codeScaleOverruled = false;
  walkThreshold = null;
  observedSelect = null;
  snapshotSeen = false;
  starNames = null;
  probePool.cancel();
  probedKey = "";
  probedGeometry = "";
  viewer.setAnomalies([]);
  hud.setInspector(null);
  hud.setProbe(null);
  hud.setProbeBusy(false);
  adoptSurfaces([]);
  applyProfile();
  viewer.setMarioPosition(null);
  hud.setMarioAvailable(false);
  hud.setMarioLabel("Go to Mario");
  syncCollectibles();
  syncRomPanel();
}

// The exe updated itself under a page that was connected: carry on.
if (!__DEV_TOOLS__ && takeReconnect()) client.connect();
