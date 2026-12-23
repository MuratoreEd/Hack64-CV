// DOM overlay: connect button, connection status, live level/area/Mario info,
// the "core vs game" oracle panel, and per-kind visibility toggles with counts.

import type { WallsStatus } from "../net/protocol";
import type { Viewer, MarkerKind } from "./viewer";
import { SurfaceKind } from "../collision/surface";
import {
  KIND_COLOR,
  ANOMALY_COLOR,
  ANOMALY_KIND_COLOR,
  ANOMALY_KIND_LABEL,
  ANOMALY_KINDS,
} from "./palette";
import type { OracleResult } from "../collision/oracle";
import type { CollisionProfile } from "../collision/profile";
import type { ProbeResult, InvisibleWallKind } from "../probe/invisibleWalls";
import { APP_VERSION } from "../version";
import { createInfoPanel, type InfoTopic } from "./infoPanel";
import { createTexturePanel } from "./texturePanel";
import { createUpdatePanel } from "./updatePanel";
import type { LevelModel } from "../gfx/level";

const swatchHex = (c: number): string => "#" + c.toString(16).padStart(6, "0");

/** A picked anomaly, resolved to the surfaces behind it (built in main.ts,
 * which alone knows the surface pool and world scale). World units. */
export interface InspectorInfo {
  kind: InvisibleWallKind;
  /** The clicked box itself: adjacent blocked cells sharing one interval. */
  cells: { x: number; z: number; count: number; yLow: number; yHigh: number } | null;
  /** The whole run (segment) the box belongs to: its union interval and the
   * floor height Mario stood on when a step into it was blocked. */
  runLow: number;
  runHigh: number;
  standY: number;
  samples: number;
  blockerAddr: number;
  blockerKind: string | null;
  sourceAddr: number;
  sourceKind: string | null;
  /** When the blocking / marched surface is an object's: which object. */
  blockerObject?: string | null;
  sourceObject?: string | null;
  /** leaky-wall: how far past the push radius Mario's centre gets (world). */
  leakDepth?: number;
  /** leaky-wall: how much of the face the strip covers, 0..1. */
  leakShare?: number;
}

/** Which collision engine the ROM was identified as, and on what evidence. */
export interface ProfileInfo {
  profile: CollisionProfile;
  known: boolean;
  thresholdSource: "code" | "partition" | null;
  wallsSource: "code" | "threshold" | null;
  selectSource: "code" | "observed" | "threshold" | null;
}

const hex = (a: number): string => (a ? "0x" + (a >>> 0).toString(16) : "none");
const mark = (ok: boolean): string => (ok ? "✓" : "✗");

const KIND_LABEL: Record<SurfaceKind, string> = {
  [SurfaceKind.Floor]: "Floors",
  [SurfaceKind.Wall]: "Walls",
  [SurfaceKind.Ceiling]: "Ceilings",
};

const ORDER: SurfaceKind[] = [
  SurfaceKind.Floor,
  SurfaceKind.Wall,
  SurfaceKind.Ceiling,
];

/** One row of a star / red-coin list: click it and the camera goes there. */
export interface JumpItem {
  label: string;
  /** Dimmer text after the label (how the star is obtained, a position). */
  note?: string;
  /** Hover text. */
  title?: string;
  /** World units, as the game reports positions. Absent when there is nowhere
   * in the scene to go: the row is then information only. */
  pos?: { x: number; y: number; z: number };
  /** Draw the row dimmed: it is about something that is not there now. */
  dim?: boolean;
  /** A troll star: marked as such, and left out of the count. */
  fake?: boolean;
}

/** The kinds that get a HUD row (absent and fake stars are rows of the Stars
 * list; cap boxes and boxes not loaded are rows of the ! boxes list). */
export type JumpListKind = "star" | "redCoin" | "secret" | "box";

const MARKER_LABEL: Record<JumpListKind, string> = {
  star: "Stars",
  redCoin: "Red coins",
  secret: "Secrets",
  box: "! boxes",
};
const MARKER_KINDS: JumpListKind[] = ["star", "redCoin", "secret", "box"];
/** The badges each row's checkbox shows and hides. */
const MARKER_BADGES: Record<JumpListKind, MarkerKind[]> = {
  star: ["star", "starAbsent", "starFake"],
  redCoin: ["redCoin"],
  secret: ["secret"],
  box: ["box", "boxRed", "boxGreen", "boxBlue", "boxAbsent"],
};

export interface HudCallbacks {
  onConnect(): void;
  /** Put the camera on Mario. */
  onJumpToMario?(): void;
  /** Put the camera on a list entry (world-unit position). */
  onJump?(pos: { x: number; y: number; z: number }): void;
  /** Save a ground-truth label at Mario's current position (corpus capture).
   * Returns what to show the user; throws are reported in the same line. */
  onCaptureLabel?(label: "wall" | "clear", note: string): Promise<string>;
  /** A ROM file was picked to browse. */
  onLoadRom?(file: File): void;
  /** Browse the open ROM again (from live), at the stage the game is on. */
  onBrowseRom?(): void;
  /** A stage was picked in the ROM panel. `area` null = the level's default. */
  onRomSelect?(level: number, area: number | null, act: number): void;
  /** Object collision switched on or off (shown, and probed). */
  onObjectCollision?(on: boolean): void;
  /** Show the mild leaky edges too (see setMildLeaks). */
  onMildLeaks?(on: boolean): void;
  /** Draw the walls inside the game, or stop. */
  onWallsInGame?(on: boolean): void;
}

/** The ROM panel: which ROM is open and, while browsing it, the pickers. */
export interface RomPanelInfo {
  name: string;
  /** Hover text for the name (file, scale, engine). */
  title: string;
  /** null while the viewer is live: the panel then offers to browse again. */
  view: {
    levels: { level: number; label: string }[];
    level: number;
    areas: number[];
    area: number;
    /** Labels for acts 1..n, or null when the level has no act to pick. */
    acts: string[] | null;
    act: number;
    /** What was loaded, and anything that went wrong. */
    note: string;
  } | null;
}

export interface Hud {
  /** `active`: connected, connecting or retrying — the button then offers to
   * stop instead of to connect. */
  setStatus(text: string, connected: boolean, active?: boolean): void;
  setCounts(counts: Record<SurfaceKind, number>): void;
  /** How many solid objects the object-collision toggle covers, and what to
   * say about them on hover; null hides the toggle. */
  setObjectCollision(count: number | null, title?: string): void;
  /** Where the objects' invisible walls stand (null: no objects, or their
   * collision is off). `rom`: a ROM's objects, which never move. */
  setObjectWalls(state: "moving" | "scanning" | "done" | null, rom: boolean): void;
  /** How many leaky edges are mild (their strip covers under a third of the
   * face); 0 hides the option. */
  setMildLeaks(count: number): void;
  /** How drawing the walls inside the game is going; null hides the switch
   * (no game to draw them in). */
  setWallsInGame(status: WallsStatus | null): void;
  /** `pos` null: no Mario line. `posLabel` names what `pos` is ("mario"). */
  setContext(
    level: number,
    area: number,
    pos: { x: number; y: number; z: number } | null,
    scale?: number,
    scaleVerified?: boolean,
    posLabel?: string,
  ): void;
  /** Update the "core vs game" panel, or pass null to hide it. */
  setOracle(result: OracleResult | null): void;
  /** Update the probe line (invisible-wall count + timing), or null to hide. */
  setProbe(result: ProbeResult | null): void;
  /** Report a probe run that failed. */
  setProbeError(message: string): void;
  /** Show the inspector for a picked anomaly, or null to clear it. */
  setInspector(info: InspectorInfo | null): void;
  /** Hand the texture viewer the level's textures (null: none). */
  setLevelTextures(model: LevelModel | null): void;
  /** Show/hide the textured-view toggle (once a level model is parsed). */
  setTexturedAvailable(available: boolean): void;
  /** Show/hide the live game view's toggles (while its frames arrive), or
   * say why it can't be had. */
  setGameViewAvailable(available: boolean, why?: string): void;
  /** Show/hide the skybox toggle (once a sky panorama is parsed). */
  setSkyboxAvailable(available: boolean): void;
  /** Show/hide the fog toggle (once the level's fog is parsed). */
  setFogAvailable(available: boolean): void;
  /** Show/hide the "probing…" banner while probe runs are in flight (or the
   * probe is waiting on something — pass the reason as `text`). */
  setProbeBusy(busy: boolean, text?: string): void;
  /** Which collision engine the ROM was identified as, and on what evidence. */
  setProfile(info: ProfileInfo): void;
  /** Enable the ground-truth capture panel (needs a live pool + position). */
  setCaptureReady(ready: boolean): void;
  /** Show/hide the "Jump to Mario" button (needs a live position). */
  setMarioAvailable(available: boolean): void;
  /** Replace a kind's jump list. An empty list hides its row altogether. */
  setJumpList(kind: JumpListKind, items: JumpItem[]): void;
  /** Show the ROM panel, or null to hide it. */
  setRom(info: RomPanelInfo | null): void;
  /** Report a ROM that couldn't be opened or loaded. */
  setRomError(message: string): void;
  /** Name the Mario button ("Jump to Mario", "Jump to Mario's start"). */
  setMarioLabel(text: string): void;
}

export function createHud(
  container: HTMLElement,
  viewer: Viewer,
  callbacks: HudCallbacks,
): Hud {
  const hud = document.createElement("div");
  hud.className = "hud";

  const title = document.createElement("h1");
  title.textContent = "Invisible Wall Viewer";
  // Version in the UI so a bug report says which build it came from. The
  // version only moves at a release while the exe is rebuilt far more often,
  // so the commit it was built from goes next to it (see vite.config.ts).
  const version = document.createElement("span");
  version.className = "version";
  version.textContent = `v${APP_VERSION} · ${__BUILD_ID__}`;
  version.title =
    __BUILD_ID__ === "dev"
      ? "Running from source (start.cmd): always the current code"
      : `Built ${new Date(__BUILD_TIME__).toLocaleString()} from commit ` +
        `${__BUILD_ID__.replace(/\+$/, " plus uncommitted changes")}`;
  title.appendChild(version);
  // The collision guide (viewer/infoPanel.ts).
  const guide = createInfoPanel(container);
  const guideBtn = document.createElement("button");
  guideBtn.className = "guide-btn";
  guideBtn.textContent = "?";
  guideBtn.title = "Collision guide: what each kind of bad collision is and how to fix it";
  guideBtn.addEventListener("click", () => {
    textures.close(); // the two share the right side
    guide.toggle();
    guideBtn.blur();
  });
  title.appendChild(guideBtn);
  hud.appendChild(title);

  // Only a public release updates itself (see bridge/src/standalone.ts).
  let live = false;
  const updates = __DEV_TOOLS__ ? null : createUpdatePanel(() => live);
  if (updates) hud.appendChild(updates.notice);

  const connectBtn = document.createElement("button");
  connectBtn.textContent = "Connect to Project64";
  connectBtn.addEventListener("click", () => callbacks.onConnect());
  hud.appendChild(connectBtn);

  // Browse a ROM file instead of the running game: any level, area and act,
  // straight from the cartridge image (src/rom/).
  const romInput = document.createElement("input");
  romInput.type = "file";
  romInput.accept = ".z64,.n64,.v64,.bin";
  romInput.style.display = "none";
  romInput.addEventListener("change", () => {
    const file = romInput.files?.[0];
    romInput.value = ""; // the same file again must still fire "change"
    if (file) callbacks.onLoadRom?.(file);
  });
  const romBtn = document.createElement("button");
  romBtn.className = "secondary";
  romBtn.textContent = "Load ROM…";
  romBtn.title = "Open a .z64/.n64/.v64 file and browse its levels without the emulator";
  romBtn.addEventListener("click", () => {
    romInput.click();
    romBtn.blur();
  });
  hud.append(romInput, romBtn);

  const romPanel = document.createElement("div");
  romPanel.className = "rom-panel";
  romPanel.style.display = "none";
  const romName = document.createElement("div");
  romName.className = "rom-name";
  const romBrowse = document.createElement("button");
  romBrowse.textContent = "Browse this ROM";
  romBrowse.title = "Leave the live view and show this stage from the ROM file";
  romBrowse.addEventListener("click", () => {
    callbacks.onBrowseRom?.();
    romBrowse.blur();
  });
  const romSelect = (label: string): HTMLSelectElement => {
    const sel = document.createElement("select");
    sel.title = label;
    sel.setAttribute("aria-label", label);
    // Letters pick options here; they must not fly the camera too.
    sel.addEventListener("keydown", (e) => e.stopPropagation());
    return sel;
  };
  const levelSel = romSelect("Level");
  const areaSel = romSelect("Area");
  const actSel = romSelect("Act");
  const romPickers = document.createElement("div");
  romPickers.className = "rom-pickers";
  const romRow = document.createElement("div");
  romRow.className = "rom-row";
  romRow.append(areaSel, actSel);
  const romNote = document.createElement("div");
  romNote.className = "hint";
  romPickers.append(levelSel, romRow, romNote);
  romPickers.style.display = "none";
  romBrowse.style.display = "none";
  const romError = document.createElement("div");
  romError.className = "hint error";
  romError.style.display = "none";
  romPanel.append(romName, romBrowse, romPickers, romError);
  hud.appendChild(romPanel);
  const pick = (area: number | null) => {
    callbacks.onRomSelect?.(Number(levelSel.value), area, Number(actSel.value) || 0);
  };
  levelSel.addEventListener("change", () => {
    pick(null);
    levelSel.blur();
  });
  areaSel.addEventListener("change", () => {
    pick(Number(areaSel.value));
    areaSel.blur();
  });
  actSel.addEventListener("change", () => {
    pick(Number(areaSel.value));
    actSel.blur();
  });
  const options = (sel: HTMLSelectElement, items: [number, string][], value: number) => {
    sel.replaceChildren(
      ...items.map(([v, text]) => {
        const o = document.createElement("option");
        o.value = String(v);
        o.textContent = text;
        return o;
      }),
    );
    sel.value = String(value);
  };

  const status = document.createElement("div");
  status.className = "status";
  status.textContent = "Offline — showing demo scene";
  hud.appendChild(status);

  // Probe-in-flight banner: the wall overlay may redraw (or shift, when the
  // world scale is detected mid-run) until the last queued probe lands — this
  // tells the user not to trust half-baked walls yet.
  const probing = document.createElement("div");
  probing.className = "probing";
  probing.textContent = "Probing invisible walls…";
  probing.style.display = "none";
  hud.appendChild(probing);

  const context = document.createElement("div");
  context.className = "context";
  hud.appendChild(context);

  // Camera → Mario. The level can be enormous and the badge is small; this is
  // the quick way back to where the player actually is. (Also the M key.)
  const marioBtn = document.createElement("button");
  marioBtn.className = "jump-mario";
  marioBtn.textContent = "Jump to Mario";
  marioBtn.title = "Move the camera to Mario (M)";
  marioBtn.style.display = "none";
  marioBtn.addEventListener("click", () => {
    callbacks.onJumpToMario?.();
    marioBtn.blur(); // or Space (fly up) would press it again
  });
  hud.appendChild(marioBtn);

  // Which collision engine the ROM runs — a ROM-level collision patch changes
  // real query behavior, so this drives the whole core and is worth surfacing.
  const profileLine = document.createElement("div");
  profileLine.className = "context";
  profileLine.style.display = "none";
  hud.appendChild(profileLine);

  // "core vs game" oracle panel: headline verdict + one line per query.
  const oracle = document.createElement("div");
  oracle.className = "oracle";
  const oracleHead = document.createElement("div");
  oracleHead.className = "oracle-head";
  const floorLine = document.createElement("div");
  const ceilLine = document.createElement("div");
  const wallLine = document.createElement("div");
  floorLine.className = ceilLine.className = wallLine.className = "oracle-line";
  oracle.append(oracleHead, floorLine, ceilLine, wallLine);
  oracle.style.display = "none";
  hud.appendChild(oracle);

  const countEls: Record<SurfaceKind, HTMLSpanElement> = {} as Record<
    SurfaceKind,
    HTMLSpanElement
  >;
  for (const kind of ORDER) {
    const label = document.createElement("label");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.addEventListener("change", () =>
      viewer.setKindVisible(kind, checkbox.checked),
    );

    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background =
      "#" + KIND_COLOR[kind].toString(16).padStart(6, "0");

    const name = document.createElement("span");
    name.textContent = KIND_LABEL[kind];

    const count = document.createElement("span");
    count.className = "count";
    count.textContent = "0";
    countEls[kind] = count;

    label.append(checkbox, swatch, name, count);
    hud.appendChild(label);
  }

  // Object collision: every solid object's collision, drawn (in the textured
  // view too, but not over the live game view's own models) and included in the probe. Hidden until
  // a stage has solid objects.
  const objectsLabel = document.createElement("label");
  const objectsCheckbox = document.createElement("input");
  objectsCheckbox.type = "checkbox";
  objectsCheckbox.checked = true;
  objectsCheckbox.addEventListener("change", () => {
    viewer.setObjectsVisible(objectsCheckbox.checked);
    callbacks.onObjectCollision?.(objectsCheckbox.checked);
  });
  const objectsName = document.createElement("span");
  objectsName.textContent = "Object collision";
  const objectsCount = document.createElement("span");
  objectsCount.className = "count";
  objectsLabel.append(objectsCheckbox, objectsName, objectsCount);
  objectsLabel.style.display = "none";
  hud.appendChild(objectsLabel);
  // What the overlay holds of the objects' walls: they are probed only while
  // the game is paused, never in real time, and this says so.
  const objectWalls = document.createElement("div");
  objectWalls.className = "hint object-walls";
  objectWalls.style.display = "none";
  hud.appendChild(objectWalls);

  // Textured-view toggle: swaps the collision mesh for the level's real
  // (textured) geometry. Hidden until a model has been parsed from RDRAM.
  // On by default — the viewer switches over as soon as a model parses.
  const texturedLabel = document.createElement("label");
  const texturedCheckbox = document.createElement("input");
  texturedCheckbox.type = "checkbox";
  texturedCheckbox.checked = true;
  texturedCheckbox.addEventListener("change", () =>
    viewer.setTexturedVisible(texturedCheckbox.checked),
  );
  const texturedName = document.createElement("span");
  texturedName.textContent = "Textured level";
  texturedLabel.append(texturedCheckbox, texturedName);
  texturedLabel.style.display = "none";
  hud.appendChild(texturedLabel);

  // Live game view: the game's own picture, every frame, in place of the
  // still level. Hidden while there is no game to show.
  const gameLabel = document.createElement("label");
  const gameCheckbox = document.createElement("input");
  gameCheckbox.type = "checkbox";
  gameCheckbox.checked = true;
  const gameName = document.createElement("span");
  gameName.textContent = "Live game view";
  gameLabel.title = "Mario, objects, water and everything else exactly as the game draws them, every frame";
  gameLabel.append(gameCheckbox, gameName);
  gameLabel.style.display = "none";
  hud.appendChild(gameLabel);
  const followLabel = document.createElement("label");
  followLabel.className = "sub";
  const followCheckbox = document.createElement("input");
  followCheckbox.type = "checkbox";
  const followName = document.createElement("span");
  followName.textContent = "follow the game's camera (G)";
  followLabel.title = "Look through the game's own camera. Flying or dragging takes the camera back.";
  followLabel.append(followCheckbox, followName);
  followLabel.style.display = "none";
  hud.appendChild(followLabel);
  const gameNote = document.createElement("div");
  gameNote.className = "hint";
  gameNote.style.display = "none";
  hud.appendChild(gameNote);
  let gameAvailable = false;
  const syncGame = (): void => {
    gameLabel.style.display = gameAvailable ? "" : "none";
    followLabel.style.display = gameAvailable && gameCheckbox.checked ? "" : "none";
  };
  const follow = (on: boolean): void => {
    followCheckbox.checked = on;
    viewer.setFollowing(on);
  };
  gameCheckbox.addEventListener("change", () => {
    if (!gameCheckbox.checked) follow(false);
    viewer.setGameViewWanted(gameCheckbox.checked);
    syncGame();
  });
  followCheckbox.addEventListener("change", () => follow(followCheckbox.checked));
  viewer.onFollowEnded = () => (followCheckbox.checked = false);
  window.addEventListener("keydown", (e) => {
    if (e.code !== "KeyG" || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "TEXTAREA" || (t instanceof HTMLInputElement && t.type === "text"))) return;
    if (gameAvailable && gameCheckbox.checked) follow(!followCheckbox.checked);
  });

  // Skybox toggle: the game's sky panorama as the scene background. Hidden
  // until one is parsed from RDRAM.
  const skyboxLabel = document.createElement("label");
  const skyboxCheckbox = document.createElement("input");
  skyboxCheckbox.type = "checkbox";
  skyboxCheckbox.checked = true;
  skyboxCheckbox.addEventListener("change", () =>
    viewer.setSkyboxVisible(skyboxCheckbox.checked),
  );
  const skyboxName = document.createElement("span");
  skyboxName.textContent = "Skybox";
  skyboxLabel.append(skyboxCheckbox, skyboxName);
  skyboxLabel.style.display = "none";
  hud.appendChild(skyboxLabel);

  // Fog toggle: the game's own fog (color + range parsed from the display
  // lists). Off by default; hidden until the level actually uses fog.
  const fogLabel = document.createElement("label");
  const fogCheckbox = document.createElement("input");
  fogCheckbox.type = "checkbox";
  fogCheckbox.checked = false;
  fogCheckbox.addEventListener("change", () =>
    viewer.setFogEnabled(fogCheckbox.checked),
  );
  const fogName = document.createElement("span");
  fogName.textContent = "Fog";
  fogLabel.append(fogCheckbox, fogName);
  fogLabel.style.display = "none";
  hud.appendChild(fogLabel);

  // Texture viewer (viewer/texturePanel.ts): browse and download the level's
  // textures. Hidden until a textured level is parsed.
  let stage = { level: 0, area: 0 };
  const textures = createTexturePanel(container, () => `level${stage.level}-area${stage.area}`);
  const texturesBtn = document.createElement("button");
  texturesBtn.className = "jump-mario";
  texturesBtn.title = "Browse the level's textures and download them as PNG";
  texturesBtn.style.display = "none";
  texturesBtn.addEventListener("click", () => {
    texturesBtn.blur();
    guide.close();
    textures.toggle();
  });
  hud.appendChild(texturesBtn);

  // Grid/axes helper toggle (always available — pure viewer furniture).
  // Off by default to keep the scene clean.
  const helpersLabel = document.createElement("label");
  const helpersCheckbox = document.createElement("input");
  helpersCheckbox.type = "checkbox";
  helpersCheckbox.checked = false;
  helpersCheckbox.addEventListener("change", () =>
    viewer.setHelpersVisible(helpersCheckbox.checked),
  );
  const helpersName = document.createElement("span");
  helpersName.textContent = "Grid & axes";
  helpersLabel.append(helpersCheckbox, helpersName);
  hud.appendChild(helpersLabel);

  // Probe results: a master "Invisible walls" toggle, a per-kind toggle+count
  // beneath it, the probe timing line, and a click-to-inspect panel.
  const probeLabel = document.createElement("label");
  const probeCheckbox = document.createElement("input");
  probeCheckbox.type = "checkbox";
  probeCheckbox.checked = true;
  probeCheckbox.addEventListener("change", () =>
    viewer.setAnomaliesVisible(probeCheckbox.checked),
  );
  const probeSwatch = document.createElement("span");
  probeSwatch.className = "swatch";
  probeSwatch.style.background = swatchHex(ANOMALY_COLOR);
  const probeName = document.createElement("span");
  probeName.textContent = "Invisible walls";
  const probeCount = document.createElement("span");
  probeCount.className = "count";
  probeCount.textContent = "–";
  probeLabel.append(probeCheckbox, probeSwatch, probeName, probeCount);
  probeLabel.style.display = "none";
  hud.appendChild(probeLabel);

  // Per-kind sub-toggles with live counts.
  const kindCountEls = {} as Record<InvisibleWallKind, HTMLSpanElement>;
  const kindLabels = {} as Record<InvisibleWallKind, HTMLLabelElement>;
  for (const kind of ANOMALY_KINDS) {
    const label = document.createElement("label");
    label.className = "sub";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.addEventListener("change", () =>
      viewer.setAnomalyKindVisible(kind, checkbox.checked),
    );
    // Color picker doubling as the legend swatch: recolors this kind's overlay
    // live. It's interactive content inside the <label>, so clicking it drives
    // the picker only and never toggles the visibility checkbox.
    const swatch = document.createElement("input");
    swatch.type = "color";
    swatch.className = "swatch";
    swatch.value = swatchHex(ANOMALY_KIND_COLOR[kind]);
    swatch.title = "Overlay color";
    swatch.addEventListener("input", () =>
      viewer.setAnomalyKindColor(kind, parseInt(swatch.value.slice(1), 16)),
    );
    const name = document.createElement("span");
    name.textContent = ANOMALY_KIND_LABEL[kind];
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = "0";
    kindCountEls[kind] = count;
    label.append(checkbox, swatch, name, count);
    label.style.display = "none";
    kindLabels[kind] = label;
    hud.appendChild(label);
  }

  // Leaky edges drawn as the strip on the wall to stay off (2D, default) or
  // as the exact cells in front of it Mario's centre reaches (3D).
  const LEAKY_VIEW_KEY = "ivw.leaky.view";
  const leakyViewLabel = document.createElement("div");
  leakyViewLabel.className = "sub sub2 view-switch";
  const leakyViewName = document.createElement("span");
  leakyViewName.textContent = "show as";
  const leakyViewBtns = (["2d", "3d"] as const).map((mode) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = mode === "2d" ? "2D" : "3D";
    b.title =
      mode === "2d"
        ? "The strip of the wall itself to stay off: where holding into it lets Mario clip in."
        : "The exact cells in front of the wall where Mario's centre gets in unpushed.";
    b.addEventListener("click", () => setLeakyView(mode));
    return b;
  });
  const setLeakyView = (mode: "2d" | "3d"): void => {
    leakyViewBtns[0].classList.toggle("on", mode === "2d");
    leakyViewBtns[1].classList.toggle("on", mode === "3d");
    try {
      localStorage.setItem(LEAKY_VIEW_KEY, mode);
    } catch {
      /* private mode: the choice just isn't remembered */
    }
    viewer.setLeakyFlat(mode === "2d");
  };
  leakyViewLabel.append(leakyViewName, ...leakyViewBtns);
  leakyViewLabel.style.display = "none";
  hud.appendChild(leakyViewLabel);
  let storedLeakyView: string | null = null;
  try {
    storedLeakyView = localStorage.getItem(LEAKY_VIEW_KEY);
  } catch {
    /* ignore */
  }
  setLeakyView(storedLeakyView === "3d" ? "3d" : "2d");

  // Leaky edges come in two strengths: the strip over most of a narrow post
  // (the kind that wrecks a wall kick) and the soft end of a long wall
  // (every rotated block has those). Only the first by default.
  const mildLabel = document.createElement("label");
  mildLabel.className = "sub sub2";
  const mildCheckbox = document.createElement("input");
  mildCheckbox.type = "checkbox";
  mildCheckbox.checked = false;
  mildCheckbox.addEventListener("change", () => callbacks.onMildLeaks?.(mildCheckbox.checked));
  const mildName = document.createElement("span");
  mildName.textContent = "include mild ones";
  const mildCount = document.createElement("span");
  mildCount.className = "count";
  mildLabel.title =
    "Mild: the leaky strip covers less than a third of the face, like the soft end " +
    "of a long diagonal wall. Hidden by default; the bad ones are narrow faces " +
    "(posts, thin walls) where most of the face leaks.";
  mildLabel.append(mildCheckbox, mildName, mildCount);
  mildLabel.style.display = "none";
  hud.appendChild(mildLabel);
  let mildTotal = 0;

  // The walls drawn by the game itself. The only switch here that changes the
  // game, so it always starts off.
  const inGameLabel = document.createElement("label");
  inGameLabel.className = "sub";
  const inGameCheckbox = document.createElement("input");
  inGameCheckbox.type = "checkbox";
  inGameCheckbox.checked = false;
  const inGameName = document.createElement("span");
  inGameName.textContent = "Show walls in game";
  inGameLabel.title =
    "Project64 itself draws these walls, in the colors picked here. This is the only thing " +
    "in this tool that writes to the game's memory; switching it off, or closing this page, " +
    "takes them out again. The ROM and your save file aren't touched.";
  inGameLabel.append(inGameCheckbox, inGameName);
  inGameLabel.style.display = "none";
  hud.appendChild(inGameLabel);
  const inGameLine = document.createElement("div");
  inGameLine.className = "hint object-walls";
  inGameLine.style.display = "none";
  hud.appendChild(inGameLine);
  let inGameStatus: WallsStatus | null = null;
  /** The level's walls are still being worked out: a large one takes a while,
   * and "no walls here" would be wrong. */
  let probeBusy = false;
  const showInGameLine = (status: WallsStatus): void => {
    inGameStatus = status;
    const on = inGameCheckbox.checked;
    inGameLine.style.display = on ? "" : "none";
    if (!on) return;
    const { state, shown, total, detail } = status;
    const failed = state === "failed";
    inGameLine.classList.toggle("error", failed);
    const now = failed
      ? `Can't draw them: ${detail}.`
      : state === "on"
        ? shown < total
          ? `Drawing the ${shown} pieces nearest to Mario, of ${total}.`
          : `Drawing all ${total} pieces.`
        : state === "searching"
          ? "Looking for memory the game doesn't use…"
          : probeBusy
            ? "On. Still working out this level's walls; they show up once that's done."
            : "On. No walls to draw here right now.";
    inGameLine.textContent = `${now} A savestate made while this is on keeps the walls in it.`;
  };
  inGameCheckbox.addEventListener("change", () => {
    callbacks.onWallsInGame?.(inGameCheckbox.checked);
    showInGameLine({ type: "walls", state: "searching", detail: "", shown: 0, total: 0 });
  });

  const probeLine = document.createElement("div");
  probeLine.className = "hint";
  probeLine.style.display = "none";
  hud.appendChild(probeLine);

  // Inspector: populated when the user clicks an anomaly quad.
  const inspector = document.createElement("div");
  inspector.className = "inspector";
  inspector.style.display = "none";
  const inspTitle = document.createElement("div");
  inspTitle.className = "insp-title";
  const inspBody = document.createElement("div");
  inspBody.className = "insp-body";
  // Plain-language note under the numbers (wraps at the panel's width).
  const inspNote = document.createElement("div");
  inspNote.className = "insp-note";
  const inspMore = document.createElement("button");
  inspMore.className = "insp-more";
  inspMore.textContent = "What is this?";
  inspMore.addEventListener("click", () => {
    guide.open((inspMore.dataset.topic as InfoTopic | undefined) ?? "overview");
    inspMore.blur();
  });
  inspector.append(inspTitle, inspBody, inspNote, inspMore);
  hud.appendChild(inspector);

  // Stars and red coins: a toggle for the badges in the scene and, under it,
  // a list of them — click one and the camera goes there. Hidden until the
  // level has any. Each list folds away behind a caret at the end of its row
  // (collapsed until opened, remembered across launches); turning the badges
  // off folds it too.
  const jumpRows = {} as Record<
    JumpListKind,
    {
      row: HTMLLabelElement;
      count: HTMLSpanElement;
      list: HTMLDivElement;
      box: HTMLInputElement;
      caret: HTMLButtonElement;
    }
  >;
  const openKey = (kind: JumpListKind) => `ivw.jumpList.${kind}.open`;
  const isOpen = (kind: JumpListKind): boolean => {
    try {
      return localStorage.getItem(openKey(kind)) === "1";
    } catch {
      return false;
    }
  };
  const saveOpen = (kind: JumpListKind, open: boolean): void => {
    try {
      localStorage.setItem(openKey(kind), open ? "1" : "0");
    } catch {
      // storage unavailable: the choice just doesn't outlive the page
    }
  };
  const syncJumpList = (kind: JumpListKind): void => {
    const { list, box, caret } = jumpRows[kind];
    const open = isOpen(kind);
    const has = list.childElementCount > 0;
    caret.textContent = open ? "▾" : "▸";
    caret.title = open ? "Hide the list" : "Show the list";
    caret.setAttribute("aria-expanded", String(open));
    caret.disabled = !box.checked;
    list.style.display = box.checked && open && has ? "" : "none";
  };
  for (const kind of MARKER_KINDS) {
    const row = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    const swatch = document.createElement("span");
    swatch.className = `swatch marker-${kind}`;
    const name = document.createElement("span");
    name.textContent = MARKER_LABEL[kind];
    const count = document.createElement("span");
    count.className = "count";
    const caret = document.createElement("button");
    caret.type = "button";
    caret.className = "caret";
    row.append(box, swatch, name, count, caret);
    row.style.display = "none";
    const list = document.createElement("div");
    list.className = "jump-list";
    list.style.display = "none";
    box.addEventListener("change", () => {
      for (const badge of MARKER_BADGES[kind]) viewer.setMarkersVisible(badge, box.checked);
      syncJumpList(kind);
    });
    caret.addEventListener("click", (e) => {
      e.preventDefault(); // it sits in the row's <label>: don't flip the checkbox
      saveOpen(kind, !isOpen(kind));
      syncJumpList(kind);
      caret.blur(); // or Space (fly up) would press it again
    });
    hud.append(row, list);
    jumpRows[kind] = { row, count, list, box, caret };
    syncJumpList(kind);
  }

  // Ground-truth capture (corpus labelling). Only built when a capture handler
  // is supplied (main.ts always supplies one, in the exe too). Saves what the
  // user knows about the spot Mario is standing on, with the surface pool that
  // produced it, so the claim can be replayed offline forever.
  const capture = document.createElement("div");
  capture.className = "capture";
  capture.style.display = "none";
  let captureReady = false;
  const captureNote = document.createElement("input");
  const captureWall = document.createElement("button");
  const captureClear = document.createElement("button");
  const captureStatus = document.createElement("div");
  if (callbacks.onCaptureLabel) {
    const capTitle = document.createElement("div");
    capTitle.className = "insp-title";
    capTitle.textContent = "Ground truth";
    captureNote.type = "text";
    captureNote.placeholder = "what happens here (required)";
    captureNote.className = "capture-note";
    captureWall.textContent = "Wall here";
    captureClear.textContent = "Clear here";
    captureStatus.className = "hint";
    const row = document.createElement("div");
    row.className = "capture-row";
    row.append(captureWall, captureClear);
    capture.append(capTitle, captureNote, row, captureStatus);
    hud.appendChild(capture);

    const save = (label: "wall" | "clear") => {
      const note = captureNote.value.trim();
      if (!note) {
        captureStatus.textContent = "add a note first — it's the evidence";
        captureNote.focus();
        return;
      }
      captureStatus.textContent = "saving…";
      callbacks
        .onCaptureLabel?.(label, note)
        .then((msg) => {
          captureStatus.textContent = msg;
          captureNote.value = "";
        })
        .catch((err: unknown) => {
          captureStatus.textContent = `failed: ${(err as Error).message}`;
        });
    };
    captureWall.addEventListener("click", () => save("wall"));
    captureClear.addEventListener("click", () => save("clear"));
    // Typing a note must not fly the camera through the level. Only the
    // PRESS is kept from the viewer: it has to see every release, or a key
    // held while clicking into this field stays down forever.
    captureNote.addEventListener("keydown", (e) => e.stopPropagation());
  }

  // Fly-speed slider: log₂ scale so slow (⅛×) and fast (8×) get equal travel.
  const speedLabel = document.createElement("label");
  speedLabel.className = "speed";
  const speedName = document.createElement("span");
  speedName.textContent = "Fly speed";
  const speedSlider = document.createElement("input");
  speedSlider.type = "range";
  speedSlider.min = "-3";
  speedSlider.max = "3";
  speedSlider.step = "0.05";
  speedSlider.value = "0";
  const speedValue = document.createElement("span");
  speedValue.className = "count";
  const applySpeed = () => {
    const mult = Math.pow(2, Number(speedSlider.value));
    viewer.setFlySpeedScale(mult);
    speedValue.textContent =
      (mult >= 1 ? mult.toFixed(1) : mult.toFixed(2)) + "×";
  };
  speedSlider.addEventListener("input", applySpeed);
  // Drop focus after a drag so Space flies up instead of poking the slider.
  speedSlider.addEventListener("pointerup", () => speedSlider.blur());
  applySpeed();
  speedLabel.append(speedName, speedSlider, speedValue);
  hud.appendChild(speedLabel);

  // Screenshot mode: everything but the 3D view hidden (the HUD, the guide),
  // for clean stage thumbnails. H toggles it; Esc leaves it. The camera keeps
  // flying meanwhile. A note says how to get the UI back, then fades out
  // before anyone takes the shot.
  const shotBtn = document.createElement("button");
  shotBtn.className = "jump-mario";
  shotBtn.textContent = "Screenshot mode (H)";
  shotBtn.title = "Hide every panel for an unobstructed view. H or Esc brings them back.";
  const shotNote = document.createElement("div");
  shotNote.className = "shot-note";
  shotNote.textContent = "Screenshot mode · H or Esc to show the UI";
  let shotNoteTimer: ReturnType<typeof setTimeout> | null = null;
  const setScreenshotMode = (on: boolean): void => {
    container.classList.toggle("screenshot-mode", on);
    if (shotNoteTimer) clearTimeout(shotNoteTimer);
    shotNote.classList.toggle("shown", on);
    if (on) shotNoteTimer = setTimeout(() => shotNote.classList.remove("shown"), 1500);
  };
  shotBtn.addEventListener("click", () => {
    shotBtn.blur();
    setScreenshotMode(true);
  });
  window.addEventListener("keydown", (e) => {
    const on = container.classList.contains("screenshot-mode");
    const toggle = e.code === "KeyH" && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (e.repeat || !(toggle || (on && e.code === "Escape"))) return;
    // Not while typing (the capture note); a focused checkbox or slider is fine.
    const t = e.target as HTMLElement | null;
    const typing =
      t != null &&
      (t.tagName === "TEXTAREA" ||
        t.isContentEditable ||
        (t instanceof HTMLInputElement && t.type === "text"));
    if (typing) return;
    setScreenshotMode(!on);
  });
  hud.appendChild(shotBtn);

  const hint = document.createElement("div");
  hint.className = "hint";
  hint.textContent =
    "WASD fly · Space/C up/down · Shift fast · drag to look\n" +
    "M jump to Mario · H hide the UI for screenshots";
  hint.style.whiteSpace = "pre-line";
  hud.appendChild(hint);
  if (updates) hud.appendChild(updates.setting);

  container.appendChild(hud);
  container.appendChild(shotNote);

  return {
    setStatus(text, connected, active = connected) {
      live = active;
      status.textContent = text;
      status.className = "status" + (connected ? " connected" : "");
      connectBtn.textContent = active ? "Disconnect" : "Connect to Project64";
      connectBtn.classList.toggle("secondary", active);
    },
    setCounts(counts) {
      for (const kind of ORDER) countEls[kind].textContent = String(counts[kind]);
    },
    setObjectCollision(count, title = "") {
      objectsLabel.style.display = count === null || count === 0 ? "none" : "";
      objectsCount.textContent = count === null ? "" : String(count);
      objectsLabel.title = title;
    },
    setMildLeaks(count) {
      mildTotal = count;
      mildLabel.style.display = count > 0 ? "" : "none";
      mildCount.textContent = mildCheckbox.checked ? `${count}` : `${count} hidden`;
    },
    setWallsInGame(status) {
      inGameLabel.style.display = status ? "" : "none";
      if (status?.state === "off") inGameCheckbox.checked = false;
      if (status) showInGameLine(status);
      else {
        inGameStatus = null;
        inGameLine.style.display = "none";
      }
    },
    setObjectWalls(state, rom) {
      let text = "";
      if (rom) {
        if (state === "scanning") text = "Scanning the objects' invisible walls…";
      } else if (state === "moving") {
        text =
          "Objects' invisible walls aren't computed in real time. Pause the game " +
          "and they're scanned once things hold still, so the probe has time to do it properly.";
      } else if (state === "scanning") {
        text = "Game paused: scanning the objects' invisible walls…";
      } else if (state === "done") {
        text =
          "Objects' invisible walls shown for this paused moment. They go away " +
          "when things move again, and are scanned again at the next pause.";
      }
      objectWalls.textContent = text;
      objectWalls.classList.toggle("active", state === "scanning");
      objectWalls.style.display = text ? "" : "none";
    },
    setContext(level, area, pos, scale, scaleVerified, posLabel = "mario") {
      stage = { level, area };
      // An unmeasured scale is shown even at 1×: a scale carried over from
      // another level is exactly the silent 4× error this line exists to expose.
      const sc =
        scale === undefined
          ? ""
          : scaleVerified === false
            ? ` · scale ${scale}× (not yet measured here)`
            : scale === 1
              ? ""
              : ` · scale ${scale}×`;
      context.textContent =
        `level ${level} · area ${area}${sc}` +
        (pos
          ? `\n${posLabel} (${pos.x.toFixed(0)}, ${pos.y.toFixed(0)}, ${pos.z.toFixed(0)})`
          : "");
    },
    setOracle(result) {
      if (!result) {
        oracle.style.display = "none";
        return;
      }
      oracle.style.display = "block";
      oracle.className = "oracle " + (result.ok ? "ok" : "bad");
      oracleHead.textContent = `core vs game  ${mark(result.ok)}`;

      const f = result.floor;
      floorLine.textContent =
        `floor ${mark(f.ok)}  ${hex(f.ourAddr)} ↔ ${hex(f.gameAddr)}` +
        (f.coplanar ? "  coplanar" : "");
      floorLine.title = `our height ${f.ourHeight.toFixed(1)} · game ${f.gameHeight.toFixed(1)}`;

      const c = result.ceil;
      ceilLine.textContent =
        `ceil  ${mark(c.ok)}  ${hex(c.ourAddr)} ↔ ${hex(c.gameAddr)}` +
        (c.coplanar ? "  coplanar" : "");
      ceilLine.title = `our height ${c.ourHeight.toFixed(1)} · game ${c.gameHeight.toFixed(1)}`;

      const w = result.wall;
      wallLine.textContent = `wall  ${mark(w.ok)}  game ${hex(w.gameAddr)}${wallNote(w)}`;
      wallLine.title = `we detected ${w.ourAddrs.length} wall(s) at Mario's position`;
    },
    setProbe(result) {
      if (!result) {
        probeLabel.style.display = "none";
        probeLine.style.display = "none";
        for (const k of ANOMALY_KINDS) kindLabels[k].style.display = "none";
        mildLabel.style.display = "none";
        leakyViewLabel.style.display = "none";
        inspector.style.display = "none";
        return;
      }
      probeLabel.style.display = "";
      probeLine.style.display = "";
      probeCount.textContent = String(result.segments.length);
      const counts = {
        "exposed-ceiling": 0,
        "out-of-bounds": 0,
        "leaky-wall": 0,
      } as Record<InvisibleWallKind, number>;
      for (const s of result.segments) counts[s.kind]++;
      // Only surface a kind's toggle when it actually found something, so the
      // legend stays tight.
      for (const k of ANOMALY_KINDS) {
        kindCountEls[k].textContent = String(counts[k]);
        kindLabels[k].style.display = counts[k] > 0 ? "" : "none";
      }
      // Every leak hidden as mild: keep the row, so its option stays in reach.
      if (mildTotal > 0) kindLabels["leaky-wall"].style.display = "";
      mildLabel.style.display = mildTotal > 0 ? "" : "none";
      leakyViewLabel.style.display = kindLabels["leaky-wall"].style.display;
      const ms = result.elapsedMs;
      probeLine.textContent =
        `probe: ${ms >= 10000 ? (ms / 1000).toFixed(1) + "s" : ms.toFixed(0) + "ms"}`;
      probeLine.classList.remove("error");
      probeLine.title =
        `${result.ceilingsProbed} ceilings + ${result.floorsProbed} floors marched, ` +
        `${result.samplesProbed} samples` +
        (result.workers ? `, across ${result.workers} worker${result.workers === 1 ? "" : "s"}` : "");
    },
    setProbeError(message) {
      probeLine.style.display = "";
      probeLine.classList.add("error");
      probeLine.textContent = `probe failed: ${message}`;
      probeLine.title = "";
    },
    setInspector(info) {
      if (!info) {
        inspector.style.display = "none";
        return;
      }
      inspector.style.display = "block";
      inspector.style.borderLeftColor = swatchHex(ANOMALY_KIND_COLOR[info.kind]);
      inspTitle.textContent = ANOMALY_KIND_LABEL[info.kind];
      const lines: string[] = [];
      const c = info.cells;
      if (info.kind === "leaky-wall") {
        if (c) {
          lines.push(
            c.count === 1
              ? `column at (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`
              : `${c.count} columns around (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`,
          );
        }
        const closest = Math.max(0, 50 - (info.leakDepth ?? 0));
        lines.push(
          info.blockerObject
            ? `wall of ${info.blockerObject}`
            : `wall ${hex(info.blockerAddr)}`,
        );
        lines.push(`wall height ${info.runLow.toFixed(0)} → ${info.runHigh.toFixed(0)}`);
        const share = info.leakShare;
        if (share !== undefined) {
          lines.push(
            share >= 0.995
              ? "leaks across the whole face"
              : `leaks over ${Math.round(share * 100)}% of the face${share < 1 / 3 ? " (mild)" : ""}`,
          );
        }
        inspNote.textContent =
          `Mario's centre gets as close as ${closest.toFixed(0)} units to this wall before ` +
          "anything pushes him (a wall should hold him at 50). Holding into it here, he " +
          "clips in and gets pushed back out, over and over." +
          (share !== undefined && share < 1 / 3
            ? " Mild: only the end of a wider face does this, so most of it holds."
            : "");
        inspNote.style.display = "";
        inspBody.textContent = lines.join("\n");
        inspMore.dataset.topic = info.kind;
        return;
      }
      inspMore.dataset.topic = info.kind;
      inspNote.style.display = "none";
      if (c) {
        // The clicked box's own numbers: every cell in it has this interval.
        lines.push(
          c.count === 1
            ? `column at (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`
            : `${c.count} columns around (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`,
        );
        lines.push(`blocked y ${c.yLow.toFixed(0)} → ${c.yHigh.toFixed(0)}`);
      }
      if (info.blockerAddr) {
        lines.push(
          info.blockerObject
            ? `blocked by ${info.blockerKind ?? "surface"} of ${info.blockerObject}`
            : `blocked by ${info.blockerKind ?? "surface"} ${hex(info.blockerAddr)}`,
        );
      } else {
        lines.push("no blocking surface (missing floor)");
      }
      lines.push(`stepping from floor y ${info.standY.toFixed(0)}`);
      lines.push(
        info.sourceObject
          ? `edge ${info.sourceKind ?? "surface"} of ${info.sourceObject}`
          : `edge ${info.sourceKind ?? "surface"} ${hex(info.sourceAddr)}`,
      );
      lines.push(
        `run: ${info.samples} sample${info.samples === 1 ? "" : "s"}, ` +
          `y ${info.runLow.toFixed(0)} → ${info.runHigh.toFixed(0)} overall`,
      );
      inspBody.textContent = lines.join("\n");
    },
    setLevelTextures(model) {
      textures.setModel(model);
      const n = (model?.textures.length ?? 0) + (model?.skybox ? 1 : 0);
      texturesBtn.textContent = `Browse textures (${n})`;
      texturesBtn.style.display = n > 0 ? "" : "none";
      if (n === 0) textures.close();
    },
    setTexturedAvailable(available) {
      texturedLabel.style.display = available ? "" : "none";
    },
    setGameViewAvailable(available, why = "") {
      gameNote.textContent = why;
      gameNote.style.display = why ? "" : "none";
      if (available === gameAvailable) return;
      gameAvailable = available;
      if (!available) follow(false);
      syncGame();
    },
    setSkyboxAvailable(available) {
      skyboxLabel.style.display = available ? "" : "none";
    },
    setFogAvailable(available) {
      fogLabel.style.display = available ? "" : "none";
    },
    setProbeBusy(busy, text) {
      probing.style.display = busy ? "" : "none";
      probing.textContent = text ?? "Probing invisible walls…";
      if (busy !== probeBusy) {
        probeBusy = busy;
        if (inGameStatus) showInGameLine(inGameStatus);
      }
    },
    setProfile(info) {
      if (!info.known) {
        profileLine.style.display = "none";
        return;
      }
      const p = info.profile;
      const patched = p.wallThreshold === 0.05 || p.walls === "frame";
      const via = (s: string | null) =>
        s === "code" ? "read from the ROM's code"
          : s === "partition" ? "inferred from the level's partition"
            : s === "observed" ? "observed under Mario"
              // Inferred from the wall threshold — which, on an unpatched
              // ROM, is not "the patch" (the line used to say so regardless).
              : s === "threshold"
                ? patched ? "assumed from the patch" : "assumed: unpatched ROM"
                : "default";
      profileLine.style.display = "";
      profileLine.textContent =
        (patched ? "Frame's patch detected" : "collision: vanilla (unpatched)") +
        `\nfloor pick: ${p.select === "extreme" ? "highest" : "first in list"}` +
        ` (${via(info.selectSource)})`;
      profileLine.title =
        `wall threshold ±${p.wallThreshold} (${via(info.thresholdSource)})\n` +
        `wall routine: ${p.walls === "frame" ? "one-sided (Frame)" : "vanilla"}` +
        ` (${via(info.wallsSource)})
` +
        `ceiling pick: ${p.ceilSelect === "extreme" ? "lowest" : "first in list"}`;
    },
    setMarioAvailable(available) {
      marioBtn.style.display = available ? "" : "none";
    },
    setJumpList(kind, items) {
      const { row, count, list } = jumpRows[kind];
      row.style.display = items.length > 0 ? "" : "none";
      const fakes = items.filter((i) => i.fake).length;
      count.textContent = String(items.length - fakes) + (fakes ? ` + ${fakes} fake` : "");
      list.replaceChildren(
        ...items.map((item) => {
          const b = document.createElement("button");
          const label = document.createElement("span");
          label.textContent = item.label;
          b.appendChild(label);
          if (item.note) {
            const note = document.createElement("span");
            note.className = "note";
            note.textContent = item.note;
            b.appendChild(note);
          }
          if (item.title) b.title = item.title;
          if (item.dim) b.classList.add("dim");
          if (item.fake) b.classList.add("fake");
          const pos = item.pos;
          if (!pos) b.disabled = true;
          else {
            b.addEventListener("click", () => {
              callbacks.onJump?.(pos);
              b.blur(); // or Space (fly up) would press it again
            });
          }
          return b;
        }),
      );
      syncJumpList(kind);
    },
    setRom(info) {
      romError.style.display = "none";
      if (!info) {
        romPanel.style.display = "none";
        return;
      }
      romPanel.style.display = "";
      romName.textContent = info.name;
      romName.title = info.title;
      const v = info.view;
      romBrowse.style.display = v ? "none" : "";
      romPickers.style.display = v ? "" : "none";
      if (!v) return;
      options(levelSel, v.levels.map((l) => [l.level, l.label]), v.level);
      options(areaSel, v.areas.map((a) => [a, `Area ${a}`]), v.area);
      areaSel.disabled = v.areas.length < 2;
      options(actSel, (v.acts ?? []).map((label, i) => [i + 1, label]), v.act);
      actSel.style.display = v.acts ? "" : "none";
      romNote.textContent = v.note;
      romNote.style.display = v.note ? "" : "none";
    },
    setRomError(message) {
      romPanel.style.display = "";
      romError.style.display = "";
      romError.textContent = message;
    },
    setMarioLabel(text) {
      marioBtn.textContent = text;
    },
    setCaptureReady(ready) {
      if (!callbacks.onCaptureLabel || ready === captureReady) return;
      captureReady = ready;
      capture.style.display = ready ? "" : "none";
      captureWall.disabled = !ready;
      captureClear.disabled = !ready;
    },
  };
}

/** Suffix explaining the wall verdict: none / exact match / coplanar sibling /
 * stale (Mario standing still, so the game's pointer is left over) / not found. */
function wallNote(w: {
  gameAddr: number;
  ourAddrs: number[];
  stale: boolean;
  coplanar: boolean;
}): string {
  if (w.gameAddr === 0) return ""; // hex() already prints "none"
  if (w.ourAddrs.includes(w.gameAddr)) return `  ∈ ${w.ourAddrs.length} ours`;
  if (w.coplanar) return "  coplanar ∈ ours";
  if (w.stale) return "  stale (standing)";
  return `  ∉ ${w.ourAddrs.length} ours`;
}
