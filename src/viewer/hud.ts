// The sidebar: where the level comes from on top, then a tab for the level
// (its invisible walls, how it is shown, its stars and boxes) and one for the
// settings, with the tools at the foot. What a clicked wall is about has a
// card of its own (inspector.ts).

import type { WallsStatus } from "../net/protocol";
import type { Viewer, MarkerKind } from "./viewer";
import { SurfaceKind } from "../collision/surface";
import { KIND_COLOR, ANOMALY_KIND_COLOR, ANOMALY_KIND_LABEL, ANOMALY_KINDS } from "./palette";
import type { OracleResult } from "../collision/oracle";
import type { CollisionProfile } from "../collision/profile";
import type { ProbeResult, InvisibleWallKind } from "../probe/invisibleWalls";
import { APP_VERSION } from "../version";
import { createInfoPanel } from "./infoPanel";
import { createInspector, hex, type InspectorInfo } from "./inspector";
import { createScreenshots } from "./screenshots";
import { createTexturePanel, type TextureEditor } from "./texturePanel";
import { createUpdatePanel } from "./updatePanel";
import type { LevelModel } from "../gfx/level";
import { checkRow, el, isTyping, prefs, section, segmented, show } from "./ui";

const swatchHex = (c: number): string => "#" + c.toString(16).padStart(6, "0");

/** Which collision engine the ROM was identified as, and on what evidence. */
export interface ProfileInfo {
  profile: CollisionProfile;
  known: boolean;
  thresholdSource: "code" | "partition" | null;
  wallsSource: "code" | "threshold" | null;
  selectSource: "code" | "observed" | "threshold" | null;
}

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
/** How the level is shown. */
type Look = "game" | "textured" | "collision";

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
  /** "Open ROM…" was clicked. True: it is being seen to, don't ask for a
   * file here. */
  onOpenRom?(): boolean;
  /** Browse the open ROM again (from live), at the stage the game is on. */
  onBrowseRom?(): void;
  /** A stage was picked in the ROM panel. `area` null = the level's default. */
  onRomSelect?(level: number, area: number | null, act: number): void;
  /** Object collision switched on or off (shown, and probed). */
  onObjectCollision?(on: boolean): void;
  /** Show the mild leaky edges too (see setMildLeaks). */
  onMildLeaks?(on: boolean): void;
  /** The card about the clicked wall was closed. */
  onInspectorClose?(): void;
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
  setLevelTextures(model: LevelModel | null, editor?: TextureEditor | null): void;
  /** Show/hide the textured-view toggle (once a level model is parsed). */
  setTexturedAvailable(available: boolean): void;
  /** Show/hide the live game view's toggles (while its frames arrive), or
   * say why it can't be had. */
  setGameViewAvailable(available: boolean, why?: string): void;
  /** Show/hide the skybox toggle (once a sky panorama is parsed). */
  setSkyboxAvailable(available: boolean): void;
  /** Show/hide the fog toggle (once the level's fog is parsed). */
  setFogAvailable(available: boolean): void;
  /** How many objects the textured level has to show (a ROM's; else 0). */
  setModelObjects(count: number): void;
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
  const hud = el("div", "hud");
  // Space flies up: a button that keeps the focus after a click would be
  // pressed again by it. (Pressed from the keyboard, it keeps it.)
  hud.addEventListener("click", (e) => {
    if (e.detail > 0) (e.target as HTMLElement).closest("button")?.blur();
  });
  const hint = (cls = ""): HTMLDivElement => {
    const e = el("div", `hint ${cls}`.trim());
    show(e, false);
    return e;
  };

  // --- Title and tabs ---------------------------------------------------------

  const top = el("div", "hud-top");
  const title = el("h1", "", "Scry");
  const guide = createInfoPanel(container);
  const guideBtn = el("button", "guide-btn", "?");
  guideBtn.title = "Collision guide: what each kind of bad collision is and how to fix it";
  guideBtn.setAttribute("aria-label", "Collision guide");
  guideBtn.addEventListener("click", () => {
    textures.close(); // the two share the right side
    guide.toggle();
  });
  const titleRow = el("div", "title-row");
  titleRow.append(title, guideBtn);
  const levelPane = el("div", "pane");
  const settingsPane = el("div", "pane");
  const tabs = segmented<"level" | "settings">(
    "Sidebar",
    [
      { value: "level", text: "Level" },
      { value: "settings", text: "Settings" },
    ],
    (tab) => openTab(tab),
  );
  tabs.root.classList.add("tabs");
  const openTab = (tab: "level" | "settings"): void => {
    tabs.set(tab);
    show(levelPane, tab === "level");
    show(settingsPane, tab === "settings");
  };
  openTab("level");
  top.append(titleRow, tabs.root);
  hud.append(top, levelPane, settingsPane);

  // Only a public release updates itself (see bridge/src/standalone.ts).
  let live = false;
  const updates = __DEV_TOOLS__ ? null : createUpdatePanel(() => live);
  if (updates) levelPane.append(updates.notice);

  // --- Where the level comes from: the running game, or a ROM file -------------

  const source = el("div", "source");
  const status = el("div", "status", "Not connected. This is a demo scene.");
  status.setAttribute("role", "status");
  const connectBtn = el("button", "", "Connect to Project64");
  connectBtn.addEventListener("click", () => callbacks.onConnect());

  // Any level, area and act, straight from the cartridge image (src/rom/).
  const romInput = el("input");
  romInput.type = "file";
  romInput.accept = ".z64,.n64,.v64,.bin";
  romInput.style.display = "none";
  romInput.addEventListener("change", () => {
    const file = romInput.files?.[0];
    romInput.value = ""; // the same file again must still fire "change"
    if (file) callbacks.onLoadRom?.(file);
  });
  const romBtn = el("button", "quiet", "Open ROM…");
  romBtn.title = "Open a .z64/.n64/.v64 file and browse its levels without the emulator";
  romBtn.addEventListener("click", () => {
    if (!callbacks.onOpenRom?.()) romInput.click();
  });
  const sourceBtns = el("div", "btn-row");
  sourceBtns.append(connectBtn, romBtn);

  const romPanel = el("div", "rom-panel");
  show(romPanel, false);
  const romName = el("div", "rom-name");
  const romBrowse = el("button", "quiet", "Browse this ROM");
  romBrowse.title = "Leave the live view and show this stage from the ROM file";
  romBrowse.addEventListener("click", () => callbacks.onBrowseRom?.());
  const romSelect = (label: string, onPick: () => void): HTMLSelectElement => {
    const sel = el("select");
    sel.title = label;
    sel.setAttribute("aria-label", label);
    // Letters pick options here; they must not fly the camera too.
    sel.addEventListener("keydown", (e) => e.stopPropagation());
    sel.addEventListener("change", () => {
      onPick();
      sel.blur();
    });
    return sel;
  };
  const pick = (area: number | null): void => {
    callbacks.onRomSelect?.(Number(levelSel.value), area, Number(actSel.value) || 0);
  };
  const levelSel = romSelect("Level", () => pick(null));
  const areaSel = romSelect("Area", () => pick(Number(areaSel.value)));
  const actSel = romSelect("Act", () => pick(Number(areaSel.value)));
  const romPickers = el("div");
  const romRow = el("div", "rom-row");
  romRow.append(areaSel, actSel);
  const romNote = hint();
  romPickers.append(levelSel, romRow, romNote);
  const romError = hint("error");
  romPanel.append(romName, romBrowse, romPickers, romError);
  const options = (sel: HTMLSelectElement, items: [number, string][], value: number): void => {
    sel.replaceChildren(
      ...items.map(([v, text]) => {
        const o = el("option", "", text);
        o.value = String(v);
        return o;
      }),
    );
    sel.value = String(value);
  };

  // Where we are, and where Mario is. The level can be enormous and his badge
  // is small: "Go to" is the quick way back to him. (Also the M key.)
  const place = el("div", "place");
  const mario = el("div", "place-row");
  const marioPos = el("span", "pos");
  const marioBtn = el("button", "quiet small", "Go to Mario");
  marioBtn.title = "Move the camera to Mario (M)";
  marioBtn.addEventListener("click", () => callbacks.onJumpToMario?.());
  show(marioBtn, false);
  mario.append(marioPos, marioBtn);
  // Whether our collision core agrees with the running game, in short; the
  // details are under Settings.
  const verdict = el("button", "verdict");
  show(verdict, false);
  verdict.title = "Compares the floor, ceiling and wall this tool finds at Mario with the game's own. Click for details.";
  verdict.addEventListener("click", () => {
    openTab("settings");
    diagnostics.scrollIntoView({ block: "start" });
  });
  source.append(status, sourceBtns, romInput, romPanel, place, mario, verdict);
  levelPane.append(source);

  // --- Invisible walls ----------------------------------------------------------

  const walls = section("walls", "Invisible walls");
  const allWalls = el("input");
  allWalls.type = "checkbox";
  allWalls.checked = true;
  allWalls.title = "Show the invisible walls";
  allWalls.setAttribute("aria-label", "Show the invisible walls");
  allWalls.addEventListener("change", () => {
    viewer.setAnomaliesVisible(allWalls.checked);
    walls.body.classList.toggle("off", !allWalls.checked);
  });
  walls.head.prepend(allWalls);
  // Until the last queued probe lands the walls may still change: say so,
  // also while the section is folded.
  const probing = el("div", "probing");
  probing.setAttribute("role", "status");
  show(probing, false);
  walls.head.after(probing);
  const wallsEmpty = el("div", "hint", "Connect to the game or open a ROM to find a level's invisible walls.");
  walls.body.append(wallsEmpty);

  const colors = { ...ANOMALY_KIND_COLOR };
  const kindRows = {} as Record<InvisibleWallKind, ReturnType<typeof checkRow>>;
  const kindSwatch = {} as Record<InvisibleWallKind, HTMLElement>;
  for (const kind of ANOMALY_KINDS) {
    const r = checkRow(ANOMALY_KIND_LABEL[kind], true, (on) => viewer.setAnomalyKindVisible(kind, on), "");
    kindRows[kind] = r;
    kindSwatch[kind] = r.row.querySelector<HTMLElement>(".swatch")!;
    show(r.row, false);
    walls.body.append(r.row);
  }

  // Leaky edges come in two strengths: the strip over most of a narrow post
  // (the kind that wrecks a wall kick) and the soft end of a long wall
  // (every rotated block has those). Only the first by default.
  const mild = checkRow("Include mild ones", false, (on) => callbacks.onMildLeaks?.(on));
  mild.row.classList.add("sub");
  mild.row.title =
    "Mild: the leaky strip covers less than a third of the face, like the soft end " +
    "of a long diagonal wall. Hidden by default; the bad ones are narrow faces " +
    "(posts, thin walls) where most of the face leaks.";
  show(mild.row, false);
  let mildTotal = 0;

  // The walls drawn by the game itself. The only switch here that changes the
  // game, so it always starts off.
  const inGame = checkRow("Show walls in game", false, (on) => {
    callbacks.onWallsInGame?.(on);
    showInGameLine({ type: "walls", state: "searching", detail: "", shown: 0, total: 0 });
  });
  inGame.row.classList.add("apart");
  inGame.row.title =
    "Project64 itself draws these walls, in the colors picked in the settings. This writes to the " +
    "game's memory; switching it off, or closing this page, " +
    "takes them out again. The ROM and your save file aren't touched.";
  show(inGame.row, false);
  const inGameLine = hint("under");
  let inGameStatus: WallsStatus | null = null;
  /** The level's walls are still being worked out: a large one takes a while,
   * and "no walls here" would be wrong. */
  let probeBusy = false;
  const showInGameLine = (s: WallsStatus): void => {
    inGameStatus = s;
    const on = inGame.box.checked;
    show(inGameLine, on);
    if (!on) return;
    const { state, shown, total, detail } = s;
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
  // What the overlay holds of the objects' walls: they are probed only while
  // the game is paused, never in real time, and this says so.
  const objectWalls = hint();
  const probeError = hint("error");
  walls.body.append(mild.row, objectWalls, probeError, inGame.row, inGameLine);
  levelPane.append(walls.root);

  // --- Stars, coins, secrets, boxes ----------------------------------------------
  // A toggle for the badges in the scene and, under it, a list of them: click
  // one and the camera goes there. Each list folds away behind the caret at
  // the end of its row (remembered); turning the badges off folds it too.

  const items = section("items", "Stars and items");
  show(items.root, false);
  const jumpRows = {} as Record<
    JumpListKind,
    ReturnType<typeof checkRow> & { list: HTMLDivElement; caret: HTMLButtonElement }
  >;
  const openKey = (kind: JumpListKind): string => `ivw.jumpList.${kind}.open`;
  const syncJumpList = (kind: JumpListKind): void => {
    const { list, box, caret } = jumpRows[kind];
    const open = prefs.get(openKey(kind)) === "1";
    caret.title = open ? "Hide the list" : "Show the list";
    caret.setAttribute("aria-label", caret.title);
    caret.setAttribute("aria-expanded", String(open));
    caret.disabled = !box.checked;
    show(list, box.checked && open && list.childElementCount > 0);
  };
  for (const kind of MARKER_KINDS) {
    const r = checkRow(
      MARKER_LABEL[kind],
      true,
      (on) => {
        for (const badge of MARKER_BADGES[kind]) viewer.setMarkersVisible(badge, on);
        syncJumpList(kind);
      },
      "",
    );
    const swatch = r.row.querySelector<HTMLElement>(".swatch")!;
    swatch.removeAttribute("style");
    swatch.classList.add(`marker-${kind}`);
    const caret = el("button", "caret");
    caret.type = "button";
    caret.addEventListener("click", (e) => {
      e.preventDefault(); // it sits in the row's <label>: don't flip the checkbox
      prefs.set(openKey(kind), prefs.get(openKey(kind)) === "1" ? "0" : "1");
      syncJumpList(kind);
    });
    r.row.append(caret);
    show(r.row, false);
    const list = el("div", "jump-list");
    items.body.append(r.row, list);
    jumpRows[kind] = { ...r, list, caret };
    syncJumpList(kind);
  }

  // --- How the level is shown -------------------------------------------------------

  const display = section("display", "Display");
  // The best picture there is, by default: the game's own while it runs, else
  // the textured level, else the collision.
  let wanted: Look = "game";
  let gameAvailable = false;
  let texturedAvailable = false;
  /** Why there is no live view although the game is there. */
  let gameWhy = "";
  let attached = false;
  const looks = segmented<Look>(
    "Show the level as",
    [
      { value: "game", text: "Live game" },
      { value: "textured", text: "Textured", title: "The level's own geometry and textures, standing still" },
      { value: "collision", text: "Collision", title: "The surfaces Mario touches: floors, walls and ceilings" },
    ],
    (look) => {
      // Without a game "Textured" is the best there is, not a wish to do
      // without the live view once it's there.
      wanted = look === "textured" && !attached ? "game" : look;
      if (wanted !== "game") follow(false);
      viewer.setGameViewWanted(wanted === "game");
      viewer.setTexturedVisible(wanted !== "collision");
      syncLook();
    },
  );
  const gameNote = hint();
  const follower = checkRow("Follow the game's camera (G)", false, (on) => follow(on));
  follower.row.title = "Look through the game's own camera. Flying or dragging takes the camera back.";
  const follow = (on: boolean): void => {
    follower.box.checked = on;
    viewer.setFollowing(on);
  };
  viewer.onFollowEnded = () => (follower.box.checked = false);
  window.addEventListener("keydown", (e) => {
    if (e.code !== "KeyG" || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTyping(e)) return;
    if (gameAvailable && wanted === "game") follow(!follower.box.checked);
  });
  const kindCounts = {} as Record<SurfaceKind, HTMLSpanElement>;
  const surfaceRows = el("div");
  for (const kind of ORDER) {
    const r = checkRow(KIND_LABEL[kind], true, (on) => viewer.setKindVisible(kind, on), swatchHex(KIND_COLOR[kind]));
    kindCounts[kind] = r.count;
    surfaceRows.append(r.row);
  }
  // Every solid object's collision, drawn (in the textured view too, but not
  // over the live game view's own models) and included in the probe.
  const objects = checkRow("Object collision", true, (on) => {
    viewer.setObjectsVisible(on);
    callbacks.onObjectCollision?.(on);
  });
  show(objects.row, false);
  // A ROM's objects, drawn in the textured view; off for the bare level.
  let modelObjectCount = 0;
  const modelObjects = checkRow("Objects", true, (on) => viewer.setModelObjectsVisible(on));
  modelObjects.row.title = "Coins, enemies, trees and the rest, as the level places them. Their collision shows while this is off.";
  const skybox = checkRow("Skybox", true, (on) => viewer.setSkyboxVisible(on));
  show(skybox.row, false);
  // The game's own fog; off until asked for, as it hides the level.
  const fog = checkRow("Fog", false, (on) => viewer.setFogEnabled(on));
  show(fog.row, false);
  display.body.append(
    looks.root, gameNote, follower.row, surfaceRows, modelObjects.row, objects.row, skybox.row, fog.row,
  );
  // Above the lists: those can be long.
  levelPane.append(display.root, items.root);
  const syncLook = (): void => {
    const now: Look =
      wanted === "game" && gameAvailable ? "game" : wanted !== "collision" && texturedAvailable ? "textured" : "collision";
    looks.set(now);
    looks.buttons.game.disabled = !gameAvailable && !(attached && !gameWhy);
    looks.buttons.game.title = looks.buttons.game.disabled
      ? gameWhy || "Connect to the game to see it live"
      : "Mario, objects, water and everything else exactly as the game draws them, every frame";
    looks.buttons.textured.disabled = !texturedAvailable;
    show(follower.row, now === "game");
    show(surfaceRows, now === "collision");
    show(modelObjects.row, now === "textured" && modelObjectCount > 0);
    gameNote.textContent = gameWhy;
    show(gameNote, gameWhy !== "");
  };
  syncLook();

  // --- Ground truth (corpus labelling) -------------------------------------------------
  // Only built when a capture handler is supplied (main.ts supplies one in
  // every build but the public release). Saves what the user knows about the
  // spot Mario is standing on, with the surface pool that produced it, so the
  // claim can be replayed offline forever.

  const truth = section("truth", "Ground truth", false);
  show(truth.root, false);
  let captureReady = false;
  if (callbacks.onCaptureLabel) {
    const note = el("input", "capture-note");
    note.type = "text";
    note.placeholder = "What happens here (required)";
    const said = el("div", "hint");
    const save = (label: "wall" | "clear"): void => {
      const text = note.value.trim();
      if (!text) {
        said.textContent = "Add a note first: it's the evidence.";
        note.focus();
        return;
      }
      said.textContent = "Saving…";
      callbacks
        .onCaptureLabel?.(label, text)
        .then((msg) => {
          said.textContent = msg;
          note.value = "";
        })
        .catch((err: unknown) => {
          said.textContent = `Failed: ${(err as Error).message}`;
        });
    };
    const wall = el("button", "quiet", "Wall here");
    const clear = el("button", "quiet", "Clear here");
    wall.addEventListener("click", () => save("wall"));
    clear.addEventListener("click", () => save("clear"));
    const row = el("div", "btn-row");
    row.append(wall, clear);
    truth.body.append(note, row, said);
    levelPane.append(truth.root);
    // Typing a note must not fly the camera through the level. Only the
    // PRESS is kept from the viewer: it has to see every release, or a key
    // held while clicking into this field stays down forever.
    note.addEventListener("keydown", (e) => e.stopPropagation());
  }

  // --- Settings -------------------------------------------------------------------------

  const group = (name: string, ...content: HTMLElement[]): HTMLElement => {
    const g = el("section", "group");
    g.append(el("h2", "", name), ...content);
    settingsPane.append(g);
    return g;
  };

  let stage = { level: 0, area: 0 };
  /** The level's name, when it is picked from a ROM. */
  let romStage = "";
  const shots = createScreenshots(
    container,
    viewer,
    () => romStage || (stage.level ? `Level ${stage.level} Area ${stage.area}` : "Screenshot"),
  );
  group("Screenshots", shots.settings);

  // Leaky edges drawn as the strip on the wall to stay off (2D, default) or
  // as the exact cells in front of it Mario's centre reaches (3D).
  const LEAKY_VIEW_KEY = "ivw.leaky.view";
  const setLeakyView = (mode: "2d" | "3d"): void => {
    leakyView.set(mode);
    prefs.set(LEAKY_VIEW_KEY, mode);
    viewer.setLeakyFlat(mode === "2d");
  };
  const leakyView = segmented<"2d" | "3d">(
    "Show leaky wall edges in",
    [
      {
        value: "2d",
        text: "2D",
        title: "The strip of the wall itself to stay off: where holding into it lets Mario clip in.",
      },
      {
        value: "3d",
        text: "3D",
        title: "The exact cells in front of the wall where Mario's centre gets in unpushed.",
      },
    ],
    setLeakyView,
  );
  setLeakyView(prefs.get(LEAKY_VIEW_KEY) === "3d" ? "3d" : "2d");
  const leakyRow = el("div", "row");
  leakyRow.append(el("span", "name", "Show leaky edges in"), leakyView.root);

  const colorKey = (kind: InvisibleWallKind): string => `ivw.color.${kind}`;
  const pickers = {} as Record<InvisibleWallKind, HTMLInputElement>;
  const setColor = (kind: InvisibleWallKind, color: number): void => {
    colors[kind] = color;
    pickers[kind].value = swatchHex(color);
    kindSwatch[kind].style.background = swatchHex(color);
    viewer.setAnomalyKindColor(kind, color);
    prefs.set(colorKey(kind), color === ANOMALY_KIND_COLOR[kind] ? null : swatchHex(color));
    show(resetColors, ANOMALY_KINDS.some((k) => colors[k] !== ANOMALY_KIND_COLOR[k]));
  };
  const resetColors = el("button", "link", "Reset the colors");
  resetColors.addEventListener("click", () => {
    for (const kind of ANOMALY_KINDS) setColor(kind, ANOMALY_KIND_COLOR[kind]);
  });
  const colorRows = ANOMALY_KINDS.map((kind) => {
    const row = el("label", "row");
    const picker = el("input", "color");
    picker.type = "color";
    picker.addEventListener("input", () => setColor(kind, parseInt(picker.value.slice(1), 16)));
    pickers[kind] = picker;
    row.append(el("span", "name", `Color of ${ANOMALY_KIND_LABEL[kind].toLowerCase()}`), picker);
    return row;
  });
  for (const kind of ANOMALY_KINDS) {
    const kept = prefs.get(colorKey(kind));
    setColor(kind, kept && /^#[0-9a-f]{6}$/i.test(kept) ? parseInt(kept.slice(1), 16) : ANOMALY_KIND_COLOR[kind]);
  }
  group("Invisible walls", ...colorRows, resetColors, leakyRow);

  const HELPERS_KEY = "ivw.helpers";
  const helpers = checkRow("Grid and axes", prefs.get(HELPERS_KEY) === "1", (on) => {
    viewer.setHelpersVisible(on);
    prefs.set(HELPERS_KEY, on ? "1" : null);
  });
  viewer.setHelpersVisible(helpers.box.checked);
  group("Scene", helpers.row);

  const keys = el("dl", "keys");
  for (const [key, what] of [
    ["W A S D", "Fly"],
    ["Space / C", "Up / down"],
    ["Shift", "Fly faster"],
    ["Drag", "Look around"],
    ["Click", "Inspect an invisible wall"],
    ["M", "Go to Mario"],
    ["G", "Follow the game's camera"],
    ["U", "Screenshot mode: hide the panels"],
    ["P", "Save a screenshot"],
  ]) {
    keys.append(el("dt", "", key), el("dd", "", what));
  }
  group("Controls", keys);

  // Which collision engine the ROM runs (a ROM-level collision patch changes
  // real query behavior, so this drives the whole core), whether our core
  // agrees with the game at Mario, and how the probe did.
  const profileLine = el("div", "hint", "Nothing loaded yet.");
  const oracle = el("div", "oracle");
  show(oracle, false);
  const oracleHead = el("div", "oracle-head");
  const floorLine = el("div", "oracle-line");
  const ceilLine = el("div", "oracle-line");
  const wallLine = el("div", "oracle-line");
  oracle.append(oracleHead, floorLine, ceilLine, wallLine);
  const probeLine = hint();
  const diagnostics = group("Collision engine", profileLine, oracle, probeLine);

  // The version only moves at a release while the exe is rebuilt far more
  // often, so the commit it was built from goes next to it (vite.config.ts):
  // a bug report then says which build it came from.
  const version = el("div", "hint", `Version ${APP_VERSION}, build ${__BUILD_ID__}`);
  version.title =
    __BUILD_ID__ === "dev"
      ? "Running from source (start.cmd): always the current code"
      : `Built ${new Date(__BUILD_TIME__).toLocaleString()} from commit ` +
        `${__BUILD_ID__.replace(/\+$/, " plus uncommitted changes")}`;
  if (updates) updates.setting.className = "row";
  group("About", version, ...(updates ? [updates.setting] : []));

  // --- The foot: always in reach -----------------------------------------------------------

  const foot = el("div", "hud-foot");
  // log₂ scale so slow (⅛×) and fast (8×) get equal travel.
  const SPEED_KEY = "ivw.flySpeed";
  const speedRow = el("label", "row speed");
  const speed = el("input");
  speed.type = "range";
  speed.min = "-3";
  speed.max = "3";
  speed.step = "0.05";
  speed.value = prefs.get(SPEED_KEY) ?? "0";
  const speedValue = el("span", "count");
  const applySpeed = (): void => {
    const mult = Math.pow(2, Number(speed.value));
    viewer.setFlySpeedScale(mult);
    speedValue.textContent = (mult >= 1 ? mult.toFixed(1) : mult.toFixed(2)) + "×";
  };
  speed.addEventListener("input", () => {
    applySpeed();
    prefs.set(SPEED_KEY, speed.value);
  });
  // Drop focus after a drag so Space flies up instead of poking the slider.
  speed.addEventListener("pointerup", () => speed.blur());
  applySpeed();
  speedRow.append(el("span", "", "Fly speed"), speed, speedValue);

  const shotBtn = el("button", "quiet", "Screenshot mode (U)");
  shotBtn.title = "Hide every panel for a clean view. U or Esc brings them back. P saves a 16:9 picture at any time, without the panels.";
  shotBtn.addEventListener("click", () => shots.enter());
  const textures = createTexturePanel(container, () => `level${stage.level}-area${stage.area}`);
  const texturesBtn = el("button", "quiet", "Textures");
  texturesBtn.addEventListener("click", () => {
    guide.close();
    textures.toggle();
  });
  const setTextureCount = (n: number): void => {
    texturesBtn.disabled = n === 0;
    texturesBtn.title =
      n === 0 ? "No textured level is loaded" : `Browse the level's ${n} textures and download them as PNG`;
  };
  setTextureCount(0);
  const tools = el("div", "btn-row");
  tools.append(shotBtn, texturesBtn);
  foot.append(speedRow, tools);
  hud.append(foot);

  container.append(hud);
  const inspector = createInspector(
    container,
    (kind) => {
      textures.close();
      guide.open(kind);
    },
    () => callbacks.onInspectorClose?.(),
  );

  let hasResult = false;
  let placeText = "";
  let engine = "";
  const showPlace = (): void => {
    place.textContent = [placeText, engine].filter(Boolean).join("\n");
  };

  return {
    setStatus(text, connected, active = connected) {
      live = active;
      status.textContent = text.charAt(0).toUpperCase() + text.slice(1);
      status.classList.toggle("connected", connected);
      status.classList.toggle("trying", active && !connected);
      connectBtn.textContent = active ? "Disconnect" : "Connect to Project64";
      connectBtn.classList.toggle("quiet", active);
    },
    setCounts(counts) {
      for (const kind of ORDER) kindCounts[kind].textContent = String(counts[kind]);
    },
    setObjectCollision(count, title = "") {
      show(objects.row, count !== null && count > 0);
      objects.count.textContent = count === null ? "" : String(count);
      objects.row.title = title;
    },
    setMildLeaks(count) {
      mildTotal = count;
      show(mild.row, count > 0);
      mild.count.textContent = mild.box.checked ? `${count}` : `${count} hidden`;
    },
    setWallsInGame(s) {
      attached = s !== null;
      syncLook();
      show(inGame.row, attached);
      if (s?.state === "off") inGame.box.checked = false;
      if (s) showInGameLine(s);
      else {
        inGameStatus = null;
        show(inGameLine, false);
      }
    },
    setObjectWalls(state, rom) {
      let text = "";
      if (rom) {
        if (state === "scanning") text = "Scanning the objects' invisible walls…";
      } else if (state === "moving") {
        text = "Pause the game to scan the objects' invisible walls too.";
      } else if (state === "scanning") {
        text = "Game paused: scanning the objects' invisible walls…";
      } else if (state === "done") {
        text = "With the objects' invisible walls, until the game goes on.";
      }
      objectWalls.textContent = text;
      objectWalls.title = rom
        ? ""
        : "Objects' invisible walls aren't computed in real time. They are scanned once things hold " +
          "still, and go away when things move again.";
      objectWalls.classList.toggle("active", state === "scanning");
      show(objectWalls, text !== "");
    },
    setContext(level, area, pos, scale, scaleVerified, posLabel = "mario") {
      stage = { level, area };
      // An unmeasured scale is shown even at 1×: a scale carried over from
      // another level is exactly the silent 4× error this line exists to expose.
      const sc =
        scale === undefined
          ? ""
          : scaleVerified === false
            ? `, scale ${scale}× (not yet measured here)`
            : scale === 1
              ? ""
              : `, scale ${scale}×`;
      placeText = `Level ${level}, area ${area}${sc}`;
      showPlace();
      marioPos.textContent = pos
        ? `${posLabel[0].toUpperCase()}${posLabel.slice(1)} ${pos.x.toFixed(0)}, ${pos.y.toFixed(0)}, ${pos.z.toFixed(0)}`
        : "";
    },
    setOracle(result) {
      show(oracle, result !== null);
      show(verdict, result !== null);
      if (!result) return;
      oracle.className = "oracle " + (result.ok ? "ok" : "bad");
      verdict.className = "verdict " + (result.ok ? "ok" : "bad");
      verdict.textContent = result.ok ? "✓ Collision matches the game" : "✗ Collision differs from the game";
      oracleHead.textContent = `At Mario, this tool and the game ${result.ok ? "agree" : "differ"}`;

      const f = result.floor;
      floorLine.textContent =
        `floor ${mark(f.ok)}  ${hex(f.ourAddr)} ↔ ${hex(f.gameAddr)}` +
        (f.coplanar ? "  coplanar" : "");
      floorLine.title = `our height ${f.ourHeight.toFixed(1)}, game ${f.gameHeight.toFixed(1)}`;

      const c = result.ceil;
      ceilLine.textContent =
        `ceil  ${mark(c.ok)}  ${hex(c.ourAddr)} ↔ ${hex(c.gameAddr)}` +
        (c.coplanar ? "  coplanar" : "");
      ceilLine.title = `our height ${c.ourHeight.toFixed(1)}, game ${c.gameHeight.toFixed(1)}`;

      const w = result.wall;
      wallLine.textContent = `wall  ${mark(w.ok)}  game ${hex(w.gameAddr)}${wallNote(w)}`;
      wallLine.title = `we detected ${w.ourAddrs.length} wall(s) at Mario's position`;
    },
    setProbe(result) {
      const counts = { "exposed-ceiling": 0, "out-of-bounds": 0, "leaky-wall": 0 } as Record<InvisibleWallKind, number>;
      for (const s of result?.segments ?? []) counts[s.kind]++;
      walls.count.textContent = result ? String(result.segments.length) : "";
      // Only surface a kind's toggle when it actually found something, so the
      // legend stays tight. (Every leak hidden as mild: keep the row above
      // its option.)
      for (const k of ANOMALY_KINDS) {
        kindRows[k].count.textContent = String(counts[k]);
        show(kindRows[k].row, counts[k] > 0 || (result !== null && k === "leaky-wall" && mildTotal > 0));
      }
      show(mild.row, result !== null && mildTotal > 0);
      show(probeError, false);
      show(probeLine, result !== null);
      if (!result) inspector.set(null);
      wallsEmpty.textContent = result
        ? "None found in this area."
        : "Connect to the game or open a ROM to find a level's invisible walls.";
      hasResult = result !== null;
      show(wallsEmpty, !probeBusy && !(result && result.segments.length + mildTotal > 0));
      if (!result) return;
      const ms = result.elapsedMs;
      probeLine.textContent =
        `Walls found in ${ms >= 10000 ? (ms / 1000).toFixed(1) + " s" : ms.toFixed(0) + " ms"}: ` +
        `${result.ceilingsProbed} ceilings and ${result.floorsProbed} floors marched, ` +
        `${result.samplesProbed} samples` +
        (result.workers ? `, on ${result.workers} worker${result.workers === 1 ? "" : "s"}` : "") +
        ".";
    },
    setProbeError(message) {
      show(wallsEmpty, false);
      show(probeError, true);
      probeError.textContent = `The search for invisible walls failed: ${message}`;
    },
    setInspector(info) {
      inspector.set(info, info ? swatchHex(colors[info.kind]) : "");
    },
    setLevelTextures(model, editor) {
      textures.setModel(model, editor);
      const n = (model?.textures.length ?? 0) + (model?.skybox ? 1 : 0);
      setTextureCount(n);
      if (n === 0) textures.close();
    },
    setTexturedAvailable(available) {
      texturedAvailable = available;
      syncLook();
    },
    setGameViewAvailable(available, why = "") {
      if (available === gameAvailable && why === gameWhy) return;
      gameAvailable = available;
      gameWhy = why;
      if (!available) follow(false);
      syncLook();
    },
    setSkyboxAvailable(available) {
      show(skybox.row, available);
    },
    setModelObjects(count) {
      modelObjectCount = count;
      modelObjects.count.textContent = String(count);
      syncLook();
    },
    setFogAvailable(available) {
      show(fog.row, available);
    },
    setProbeBusy(busy, text) {
      show(probing, busy);
      probing.textContent = text ?? "Looking for invisible walls…";
      if (busy !== probeBusy) {
        probeBusy = busy;
        if (busy) show(wallsEmpty, false);
        else if (!hasResult) show(wallsEmpty, true);
        if (inGameStatus) showInGameLine(inGameStatus);
      }
    },
    setProfile(info) {
      engine = "";
      if (!info.known) {
        profileLine.textContent = "Nothing loaded yet.";
        profileLine.title = "";
        showPlace();
        return;
      }
      const p = info.profile;
      const patched = p.wallThreshold === 0.05 || p.walls === "frame";
      const via = (s: string | null): string =>
        s === "code" ? "read from the ROM's code"
          : s === "partition" ? "inferred from the level's partition"
            : s === "observed" ? "observed under Mario"
              // Inferred from the wall threshold — which, on an unpatched
              // ROM, is not "the patch" (the line used to say so regardless).
              : s === "threshold"
                ? patched ? "assumed from the patch" : "assumed: unpatched ROM"
                : "default";
      engine = patched ? "Frame's collision patch" : "Vanilla collision";
      showPlace();
      profileLine.textContent = [
        patched ? "Frame's patch detected" : "Vanilla collision (unpatched)",
        `Floor pick: ${p.select === "extreme" ? "highest" : "first in list"} (${via(info.selectSource)})`,
        `Ceiling pick: ${p.ceilSelect === "extreme" ? "lowest" : "first in list"}`,
        `Wall threshold: ±${p.wallThreshold} (${via(info.thresholdSource)})`,
        `Wall routine: ${p.walls === "frame" ? "one-sided (Frame)" : "vanilla"} (${via(info.wallsSource)})`,
      ].join("\n");
    },
    setMarioAvailable(available) {
      show(marioBtn, available);
      if (!available) marioPos.textContent = "";
    },
    setJumpList(kind, list) {
      const r = jumpRows[kind];
      show(r.row, list.length > 0);
      const fakes = list.filter((i) => i.fake).length;
      r.count.textContent = String(list.length - fakes) + (fakes ? ` + ${fakes} fake` : "");
      r.list.replaceChildren(
        ...list.map((item) => {
          const b = el("button");
          b.append(el("span", "", item.label));
          if (item.note) b.append(el("span", "note", item.note));
          if (item.title) b.title = item.title;
          if (item.dim) b.classList.add("dim");
          if (item.fake) b.classList.add("fake");
          const pos = item.pos;
          if (!pos) b.disabled = true;
          else b.addEventListener("click", () => callbacks.onJump?.(pos));
          return b;
        }),
      );
      syncJumpList(kind);
      show(items.root, MARKER_KINDS.some((k) => jumpRows[k].list.childElementCount > 0));
    },
    setRom(info) {
      show(romError, false);
      romStage = "";
      show(romPanel, info !== null);
      if (!info) return;
      romName.textContent = info.name;
      romName.title = info.title;
      const v = info.view;
      show(romBrowse, !v);
      show(romPickers, v !== null);
      if (!v) return;
      const label = v.levels.find((l) => l.level === v.level)?.label ?? `Level ${v.level}`;
      romStage = label.replace(/^\d+\. /, "") + (v.areas.length > 1 ? ` Area ${v.area}` : "");
      options(levelSel, v.levels.map((l) => [l.level, l.label]), v.level);
      options(areaSel, v.areas.map((a) => [a, `Area ${a}`]), v.area);
      areaSel.disabled = v.areas.length < 2;
      options(actSel, (v.acts ?? []).map((text, i) => [i + 1, text]), v.act);
      show(actSel, v.acts !== null);
      romNote.textContent = v.note;
      show(romNote, v.note !== "");
    },
    setRomError(message) {
      show(romPanel, true);
      show(romError, true);
      romError.textContent = message;
    },
    setMarioLabel(text) {
      marioBtn.textContent = text;
    },
    setCaptureReady(ready) {
      if (!callbacks.onCaptureLabel || ready === captureReady) return;
      captureReady = ready;
      show(truth.root, ready);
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
