// Entry point: render a demo scene offline, and swap to live collision data
// from Project64 when the user connects to the bridge.
import "./style.css";
import { Viewer } from "./viewer/viewer";
import { createHud } from "./viewer/hud";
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
  probeReach,
  surfacesNear,
  type InvisibleWallSegment,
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
import { LiveClient } from "./net/liveClient";
import { BRIDGE_DEFAULT_PORT } from "./net/protocol";
import type { StateMessage } from "./net/protocol";
import { SURFACE_FLAG_DYNAMIC, SURFACE_STRUCT_SIZE } from "./collision/constants";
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
import { arrangeObjects, cutSegments, runColumns, type CutMemo, type ObjectArrangement, type ObjectRun } from "./probe/objectRuns";
import { ObjectReach } from "./objects/objectReach";
import { readStarNames, type StarNames } from "./objects/starNames";
import type { ObjectRecord, ObjectsMessage, Vec3 } from "./net/protocol";
import type { JumpItem, RomPanelInfo } from "./viewer/hud";
import { actsInclude } from "./objects/levelScript";
import {
  courseOfLevel,
  loadRomArea,
  openRom,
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
  onLoadRom: (file) => void loadRomFile(file),
  onBrowseRom: browseRom,
  onRomSelect: (level, area, act) => showRomStage(level, area, act),
  onObjectCollision: (on) => {
    objectCollisionOn = on;
    updateObjectGroups();
  },
});
hud.setCounts(viewer.counts);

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
    samples: seg.samples,
    blockerAddr: seg.blockerAddr,
    blockerKind: blocker?.kind ?? null,
    sourceAddr: source?.address ?? 0,
    sourceKind: source?.kind ?? null,
    blockerObject: objectName(blocker),
    sourceObject: objectName(source),
    reach: reachSegments.has(seg),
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
const scaleVerified = () => levelKey !== "" && scaleVerifiedFor === scaleKey();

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
    profile: { wallThreshold, walls, select, ceilSelect },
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
    p.ceilSelect === a.ceilSelect
  ) {
    return;
  }
  activeProfile = p;
  const thresholdChanged = p.wallThreshold !== a.wallThreshold;
  const reparsed = thresholdChanged && (romView !== null || client.rawPool !== null);
  client.setWallThreshold(p.wallThreshold);
  if (thresholdChanged && romView) adoptRomPool();
  else if (!reparsed) {
    rebuildPartition();
    runProbe();
  }
}

function rebuildPartition(): void {
  if (liveSurfaces.length === 0) {
    // An empty pool (title screen, between levels) is not "keep the last
    // level": the oracle would go on judging Mario against geometry that is
    // no longer loaded.
    partition = null;
    debug.partition = null;
    return;
  }
  partition = new SpatialPartition(liveSurfaces, {
    select: activeProfile.select,
    ceilSelect: activeProfile.ceilSelect,
    walls: activeProfile.walls,
    edgeMargin: 1 / worldScale,
  });
  debug.partition = partition;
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
// ROM, where the level places them. It is drawn, and probed — not inside the
// level probe, which every moving platform would restart, but region by
// region around groups of nearby objects, spliced into the level result
// (exact: see spliceRegions). A group is re-probed only when its own surfaces
// change, so a moving platform re-probes the ground around itself and nothing
// else, on a pool of its own that never holds up the level probe.
let objectCollisionOn = true;
let objectSurfaces: Surface[] = [];
let objectSurfacesShown = "";
let objectByAddr = new Map<number, Surface>();
let objectByIndex = new Map<number, Surface>();
/** owner → what the inspector calls it. */
let objectNames = new Map<number, string>();
/** One run of the object probe (probe/objectRuns.ts): a set of objects and
 * the patch of level only they reach. */
interface ObjectGroupNow {
  run: ObjectRun;
  /** Its surfaces (and so its region): what its result is cached under. */
  key: string;
  /** Which objects it is, whatever their pose. */
  owners: string;
}
let objectGroupsNow: ObjectGroupNow[] = [];
/** Which objects reach which columns, as the objects stand now. */
let objectArrangement: ObjectArrangement | null = null;
let objectArrangementKey = "";
/** Run results cut to their patch, last time and this time (stable picks). */
let cutMemo: CutMemo = new Map();
interface GroupResult {
  region: ProbeRegion;
  segments: InvisibleWallSegment[];
}
/** Results of the current level probe's key, by group key (the group's exact
 * surfaces). Kept after a group moves on, not just while it's there: most
 * moving objects come back to the same poses (an angle advancing by a
 * constant step, a timer-driven swing), and a pose seen before is shown at
 * once instead of re-probed. Least recently used goes first once the cached
 * results hold GROUP_CACHE_COLUMNS cells… */
const groupResults = new Map<string, GroupResult>();
let groupCacheColumns = 0;
const GROUP_CACHE_COLUMNS = 2_000_000;
const resultColumns = (r: GroupResult): number =>
  1 + r.segments.reduce((n, s) => n + s.columns.length, 0);
/** How the cache does, per set of objects: moves seen, how many of them were
 * to a pose already probed, and probes run. On the debug hook. */
const groupCacheStats = new Map<string, { moves: number; hits: number; probes: number }>();
const groupPrevKey = new Map<string, string>();
/** When each set of objects was last sent to the probe (fair turns). */
const groupProbedAt = new Map<string, number>();
/** Every cell moving objects have blocked, by group (objects/objectReach.ts). */
const objectReach = new ObjectReach();
let reachVersion = 0;
/** …and the latest for each set of objects, which stands in while a group
 * that moved is re-probed. */
const groupLatest = new Map<string, GroupResult>();
let groupsFor = "";
let staticResult: ProbeResult | null = null;
let staticResultKey = "";
/** What the overlay on screen was composed from. */
let shownFrom: unknown[] = [];
let pickedSegment: InvisibleWallSegment | null = null;
/** The reach layer's segments on screen, to tell a pick of one apart. */
let reachSegments = new Set<InvisibleWallSegment>();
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
      const s = worldScale;
      const hit = partition.findFloor(
        worldToCollision(o.pos.x, s),
        worldToCollision(o.pos.y + 200, s),
        worldToCollision(o.pos.z, s),
      );
      y = hit.surface ? hit.height * s : -11000;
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
    const key = objectSurfacesKey(built.surfaces);
    if (key !== objectSurfacesShown) {
      objectSurfacesShown = key;
      viewer.setObjectSurfaces(built.surfaces);
    }
    const n = solid.inputs.length;
    const title = [
      `${n} solid object${n === 1 ? "" : "s"}, ${built.surfaces.length} surfaces: their ` +
        "collision is drawn and included in the probe",
      solid.unreadable
        ? `${solid.unreadable} more whose collision data couldn't be found`
        : "",
      ...[...built.errors].map(([owner, e]) => `${solid.names.get(owner) ?? hex(owner)}: ${e}`),
    ]
      .filter(Boolean)
      .join("\n");
    hud.setObjectCollision(n, title);
  }
  debug.objectSurfaces = objectSurfaces;
  updateObjectGroups();
}

/** Group the objects for probing, then probe what changed and show it. */
function updateObjectGroups(): void {
  const opts = levelProbeOptions();
  if (objectCollisionOn && opts && objectSurfaces.length > 0) {
    const arrangement = arrangeObjects(objectSurfaces, probeReach(opts.wallRadius!));
    // The same boxes as before: keep the old arrangement, so what's on screen
    // isn't recomposed for nothing.
    const key = JSON.stringify(arrangement.boxes);
    if (key !== objectArrangementKey || !objectArrangement) {
      objectArrangement = arrangement;
      objectArrangementKey = key;
    }
    objectGroupsNow = objectArrangement.runs.map((run) => ({
      run,
      key: objectSurfacesKey(run.surfaces),
      owners: run.owners,
    }));
  } else {
    objectArrangement = null;
    objectArrangementKey = "";
    objectGroupsNow = [];
  }
  for (const g of objectGroupsNow) {
    const prev = groupPrevKey.get(g.owners);
    if (prev !== undefined && prev !== g.key) {
      let s = groupCacheStats.get(g.owners);
      if (!s) groupCacheStats.set(g.owners, (s = { moves: 0, hits: 0, probes: 0 }));
      s.moves++;
      if (groupResults.has(g.key)) s.hits++;
    }
    groupPrevKey.set(g.owners, g.key);
  }
  debug.objectGroups = objectGroupsNow;
  pumpObjectProbe();
  showProbe();
}

/** Probe the next group with no result for the current level probe, unless
 * one is in flight already (its result comes back here). */
function pumpObjectProbe(): void {
  if (groupsFor !== probedKey) {
    // Another level, engine or scale: every object result is void.
    objectProbePool.cancel();
    groupResults.clear();
    groupCacheColumns = 0;
    groupLatest.clear();
    groupCacheStats.clear();
    groupPrevKey.clear();
    groupProbedAt.clear();
    objectReach.clear();
    reachVersion++;
    groupsFor = probedKey;
  }
  if (probedKey === "" || objectProbePool.busy) return;
  // Of the groups with no result for where they are now, the one that has
  // waited longest: a group that never stops moving would otherwise keep
  // the pool to itself and leave every other group stale.
  let next: ObjectGroupNow | undefined;
  for (const g of objectGroupsNow) {
    if (groupResults.has(g.key)) continue;
    if (!next || (groupProbedAt.get(g.owners) ?? 0) < (groupProbedAt.get(next.owners) ?? 0)) next = g;
  }
  const opts = levelProbeOptions();
  if (!next || !opts) return;
  const statics = staticSurfaces();
  const regions = [next.run.region];
  const forKey = probedKey;
  // The arrangement this run was asked under, to tell which of its columns
  // it is right about when it answers.
  const arrangement = objectArrangement!;
  groupProbedAt.set(next.owners, performance.now());
  const done = (segments: InvisibleWallSegment[]): void => {
    if (forKey !== probedKey) return;
    const r: GroupResult = { region: next.run.region, segments };
    groupResults.set(next.key, r);
    groupCacheColumns += resultColumns(r);
    groupLatest.set(next.owners, r);
    const s = groupCacheStats.get(next.owners) ?? { moves: 0, hits: 0, probes: 0 };
    s.probes++;
    groupCacheStats.set(next.owners, s);
    objectReach.add(next.owners, runColumns(arrangement, next.owners, segments));
    reachVersion++;
    // Over budget: the least recently used results go, never one in use.
    const inUse = new Set(objectGroupsNow.map((g) => g.key));
    for (const [k, old] of groupResults) {
      if (groupCacheColumns <= GROUP_CACHE_COLUMNS) break;
      if (inUse.has(k)) continue;
      groupResults.delete(k);
      groupCacheColumns -= resultColumns(old);
    }
    const owners = new Set(objectGroupsNow.map((g) => g.owners));
    for (const k of groupLatest.keys()) if (!owners.has(k)) groupLatest.delete(k);
    debug.objectCache = {
      entries: groupResults.size,
      columns: groupCacheColumns,
      groups: Object.fromEntries(groupCacheStats),
    };
    showProbe();
    pumpObjectProbe();
  };
  objectProbePool.run(
    [...surfacesNear(statics, regions, probeReach(opts.wallRadius!)), ...next.run.surfaces],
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

/** The level probe's result with the object groups' spliced in. */
function showProbe(): void {
  const base = staticResult;
  if (!base || staticResultKey !== probedKey) return;
  const used: { owners: string; r: GroupResult }[] = [];
  for (const g of objectGroupsNow) {
    let r = groupResults.get(g.key);
    if (r) {
      // Recently used: to the back of the eviction queue.
      groupResults.delete(g.key);
      groupResults.set(g.key, r);
    } else r = groupLatest.get(g.owners);
    if (r) used.push({ owners: g.owners, r });
  }
  const arrangement = objectArrangement;
  const from = [base, reachVersion, objectCollisionOn, arrangement, ...used.map((u) => u.r)];
  if (from.length === shownFrom.length && from.every((x, i) => x === shownFrom[i])) return;
  shownFrom = from;
  // Every column any object reaches comes from the run of exactly the
  // objects that reach it; a set still waiting for its first result leaves
  // its patch to the level run until then.
  let segments = base.segments;
  if (arrangement && used.length) {
    const next: CutMemo = new Map();
    const patch = used.flatMap((u) => runColumns(arrangement, u.owners, u.r.segments, cutMemo, next));
    const answered = new Set(used.map((u) => u.owners));
    // spliceRegions, by signature: the level run keeps the columns no object
    // reaches and the patches nobody has answered for yet.
    const level = cutSegments(
      base.segments,
      (x, z) => {
        const s = arrangement.signatureAt(x, z);
        return s === "" || !answered.has(s);
      },
      cutMemo,
      next,
    );
    cutMemo = next;
    segments = [...level, ...patch];
  }
  const result: ProbeResult = { ...base, segments };
  viewer.setAnomalies(segments, probedScale);
  // Where moving objects block at other points of their motion: the groups
  // whose objects are all still here and solid.
  const solidOwners = new Set(objectSurfaces.map((s) => String(s.object >>> 0)));
  const reach = objectCollisionOn
    ? objectReach.view((owners) => owners.split(",").every((o) => solidOwners.has(o)), segments)
    : [];
  reachSegments = new Set(reach);
  viewer.setObjectReach(reach);
  hud.setObjectReach(reach.length || null);
  debug.objectReach = reach;
  // A pick that is still on screen stays picked (objects re-probe often).
  if (pickedSegment && (segments.includes(pickedSegment) || reachSegments.has(pickedSegment))) {
    viewer.highlightSegment(pickedSegment);
  } else {
    pickedSegment = null;
    hud.setInspector(null);
  }
  hud.setProbe(result);
  debug.probe = result;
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
    client.send({ type: "rdram" });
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

const client = new LiveClient(bridgeUrl, {
  onStatus: (text, connected, active) => {
    if (romView) return; // browsing a ROM: the socket is closed and stays so
    hud.setStatus(text, connected, active);
    if (connected && !wasConnected) distrustSession();
    wasConnected = connected;
    if (!connected) {
      // Nothing is being measured any more: don't leave a verdict on screen
      // that looks live.
      hud.setOracle(null);
      hud.setCaptureReady(false);
      hud.setMarioAvailable(false);
      clearCollectibles();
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
    }
    wasAttached = attached;
  },
  onSurfaces: (surfaces) => {
    if (!romView) adoptSurfaces(surfaces);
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
      (sigSelect !== null && sig.floorSelect !== null && sig.floorSelect !== sigSelect)
    ) {
      // Different code than before: a different ROM. What the oracle observed
      // about the old one no longer applies.
      observedSelect = null;
      selectStreak = 0;
    }
    sigWalls = sig.walls;
    sigThreshold = sig.wallThreshold;
    sigSelect = sig.floorSelect;
    sigCeilSelect = sig.ceilSelect;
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
    hud.setSkyboxAvailable(model?.skybox != null);
    hud.setFogAvailable(model?.fog != null);
    debug.levelModel = model;
  },
  onRom: (offset, length, bytes) => {
    if (romView) return;
    romCache.set(romKey(offset, length), bytes);
    readPlacements();
  },
  onObjects: (objects) => {
    if (romView) return;
    lastObjects = objects;
    debug.objects = objects;
    syncCollectibles();
    syncObjectCollision();
  },
  onState: (state) => {
    if (romView) return;
    lastState = state;
    hud.setCaptureReady(client.rawPool !== null);
    hud.setMarioAvailable(true);

    const nextLevel = `${state.level}:${state.area}`;
    const levelChanged = nextLevel !== levelKey;
    if (levelChanged) {
      levelKey = nextLevel;
      levelSince = Date.now();
    }

    const detected = detectWorldScale(liveSurfaces, state, surfaceByAddr);
    if (detected === worldScale) {
      scaleVerifiedFor = scaleKey();
      scaleCandidate = null;
    } else if (detected !== null) {
      if (detected === scaleCandidate) scaleStreak++;
      else {
        scaleCandidate = detected;
        scaleStreak = 1;
      }
      if (scaleStreak >= SCALE_STREAK) {
        worldScale = detected;
        scaleVerifiedFor = scaleKey();
        scaleCandidate = null;
        rebuildPartition(); // Frame's edge margin is 1/scale
        syncObjectCollision(); // object vertices are scaled too
      }
    }
    viewer.setModelScale(worldScale);
    syncCollectibles(); // badges sit in collision space: follow the scale

    // Direct observation of the selection rule, when the geometry under Mario
    // happens to expose it. Debounced: one frame's pos/pointer skew must not
    // flip the engine and re-probe the level.
    if (partition) {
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
    viewer.setMarioPosition({
      x: state.pos.x / worldScale,
      y: state.pos.y / worldScale,
      z: state.pos.z / worldScale,
    });
    hud.setContext(state.level, state.area, state.pos, worldScale, scaleVerified());
    const oracle = partition
      ? evaluateOracle(partition, state, worldScale, { moved, surfaceByAddr })
      : null;
    hud.setOracle(oracle);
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

async function loadRomFile(file: File): Promise<void> {
  let info: RomInfo;
  try {
    info = openRom(new Uint8Array(await file.arrayBuffer()), file.name);
  } catch (err) {
    hud.setRomError(`Couldn't open ${file.name}: ${(err as Error).message}`);
    return;
  }
  romInfo = info;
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
      model = buildRomAreaModel(info, load, actNow);
    } catch (err) {
      console.warn("ROM level model failed:", err);
      load.warnings.push(`textured view: ${(err as Error).message}`);
    }
    viewer.setLevelModel(model);
    hud.setTexturedAvailable(model !== null);
    hud.setSkyboxAvailable(model?.skybox != null);
    hud.setFogAvailable(model?.fog != null);
    debug.levelModel = model;
  }

  lastObjects = romObjects(load, romView);
  levelPlaced = placedStars(load.objects);
  levelBoxes = placedBoxes(load.objects);
  levelPlacedFor = `${levelKey}|${geometryKey}`;

  const start = romMarioStart();
  viewer.setMarioPosition(start ? toScene(start) : null);
  hud.setMarioAvailable(start !== null);
  hud.setMarioLabel("Jump to Mario's start");
  hud.setStatus(`Browsing ${info.fileName} — Connect goes back to the game`, false, false);
  hud.setContext(level, load.area, start, worldScale, true, "mario starts at");
  syncCollectibles();
  syncObjectCollision(); // the act decides which objects are there
  syncRomPanel();
  debug.romLoad = load;
}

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

/** Where Mario starts, when it's in the area on screen. */
function romMarioStart(): Vec3 | null {
  const m = romLoad?.marioStart;
  return m && romView && m.area === romView.area ? m.pos : null;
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
  hud.setSkyboxAvailable(false);
  hud.setFogAvailable(false);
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
  hud.setMarioLabel("Jump to Mario");
  syncCollectibles();
  syncRomPanel();
}
