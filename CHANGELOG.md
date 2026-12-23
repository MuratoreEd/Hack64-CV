# Changelog

Versions follow [semver](https://semver.org/). The version lives in
`src/version.ts`; `src/version.test.ts` fails if this file, `package.json` or
`bridge/package.json` disagree with it.

## 1.11.0 — 2026-12-23

### Added

- **Replace textures in a ROM.** Open a ROM, pick a texture under **Textures**,
  click **Replace…** and choose any picture. It shows in the level at once.
  **Save changed ROM** saves a new file next to the one you opened, which stays
  as it is. Saving again updates the new file.
  - **Crop** or **Stretch** a picture that has another shape; switch between them
    to compare.
  - Copies of the texture elsewhere in the ROM can change along with it.
  - Not yet for textures stored compressed (all of the original game's), ones
    with a color palette, or those of objects and the sky.
- **Pictures split over several textures are put back together.** Hacks do this
  for a sharper picture. The Textures panel shows them in one piece, to
  download or replace: a new picture is cut up the way the old one was.

### Fixed

- A level that a hack put in the place of the ending is listed under its own name
  instead of "Ending".

## 1.10.0 — 2026-12-23

### Added

- **Objects in the textured view of a ROM**: coins, enemies, trees, boxes,
  doors and the rest, where the level places them, at their size and in the
  first frame of their animation. No emulator needed, so any level can be
  pictured as it looks on arrival. The **Objects** switch under *Display*
  takes them out again for the bare level.
  - Some of what an object looks like is set by the game's code. That is built
    in for the original game's objects; one a hack brings of its own shows as
    its script describes it, which can be the wrong size or pose.
  - Shadows and water are still only in the live game view.

### Changed

- **P saves a screenshot at any time**, not only in screenshot mode. The panels
  are never in the picture.
- **Screenshot mode is now on U**, not H, which was too easy to hit by mistake
  next to G (follow the game's camera).

## 1.9.0 — 2026-12-23

### Changed

- **Hack64 CV is now called Scry**, after the word for seeing what is hidden,
  and has a new icon. The download is `Scry64.exe`.
  - If you have 1.5.0 or newer, **Update** works as always. Your exe keeps its
    file name, so pins and shortcuts go on working, and your settings stay.

## 1.8.0 — 2026-12-23

### Added

- **Enemies nearby are pointed out** when you drag Mario into the level: a
  small warning, like "Snufit and Kuromame nearby", while you hold him and once
  more when he's there. It goes by where they are at that moment and how far
  each can reach, not by walls in between. Enemies a hack made itself count if
  the game treats touching them as harmful, but aren't named.
- **Screenshots at a key press.** In screenshot mode (**H**), **P** saves a 16:9
  picture of the view, named after the level and the time. A frame shows for a
  moment what it takes in. Under **Settings** you choose the folder (your
  Pictures at first) and the size: 1080p, 1440p or 4K, whatever the size of the
  window. Opened from source instead of the exe, it downloads the picture.

### Changed

- **A tidier sidebar.** The **Level** tab has where the level comes from, its
  invisible walls, how it is shown, and its stars and items, in sections that
  fold away. The **Settings** tab has everything you set once: screenshots, wall
  colors, 2D or 3D leaky edges, the grid, the update check, and also the list
  of controls and the details of the collision engine.
  - **Live game**, **Textured** and **Collision** are one switch now. Floors,
    walls and ceilings can be hidden in the collision view, where they show.
  - Clicking an invisible wall opens a card beside the sidebar.
  - The fly speed, wall colors and grid are remembered.

## 1.7.1 — 2026-12-22

### Fixed

- **! boxes had the wrong colour** in the live game view while they were off
  the game's screen or too far from Mario: all of them looked like wing cap
  boxes, or like whichever box the game drew last. Each now has its own colour,
  and other objects that change their look the same way are right too.

## 1.7.0 — 2026-12-22

### Added

- **Put Mario anywhere.** Drag the little Mario in the corner into the level
  and let go, and he's there in the running game. While he's held, a marker
  shows where he'd land and whether that's safe. Lava, quicksand, death planes,
  warps, wind, slopes he'd slide off and places he doesn't fit ask first; where
  there is no floor he can't be put down. **Put him back** returns him.
  - The spot is judged with the game's own collision checks, objects included.
    Enemies, things that move and hazards a hack adds by itself aren't seen.
  - Not while the game is in a cutscene, a dialog, a door, a warp or a cannon,
    or while Mario holds or rides something.
  - It writes Mario's position, speed, action and the camera's place to the
    game's memory, only when he's put down. The ROM isn't touched; a star
    collected afterwards is saved by the game as always.

### Changed

- **Leaky wall edges** lie flat on their wall instead of floating in front of
  it, and are one even colour where they overlap.

### Fixed

- Two kinds of invisible wall were missing:
  - **Cracks behind a fence or a low wall**, like the ones along the moat in
    Castle Grounds. On the ground the fence pushes Mario across the crack, but
    jumping over it he hits a wall up to the sky. Cracks up to 16 units wide
    count now, instead of 6.
  - **Floors hidden by a lower one.** Where the game finds the lower of two
    overlapping floors first, Mario standing on the higher one is stopped at
    the lower one's edge if there's a ceiling between them.

## 1.6.0 — 2026-12-22

### Added

- **An app of its own.** The viewer opens in its own window, with its own icon,
  instead of a command prompt and a browser tab, so it can be pinned to the
  taskbar. Closing the window ends it; starting it again brings the window back
  up. It remembers its size and place.
  - The window is drawn by the WebView2 that is part of Windows, so the
    download is as big as before. Without WebView2, or with `--browser`, the
    viewer opens in the browser as it used to.
  - Settings made in the browser (which lists are open, the update check) start
    over in the window.
  - What the command prompt used to say is in `%LOCALAPPDATA%\Hack64CV\log.txt`.

### Fixed

- **Show walls in game** drew nothing in very large levels, and said there were
  no walls: a list of more than 60,000 pieces was dropped without a word. The
  limit is now a million, and going over it is reported. While a level's walls
  are still being worked out, the panel says that instead of "No walls".

## 1.5.0 — 2026-12-22

### Added

- **Show walls in game.** A switch under "Invisible walls" that has Project64
  itself draw them, see-through and with the right depth, in the colors and
  kinds picked in the viewer. It follows level changes and savestates by
  itself. Up to 1024 pieces are drawn, the ones nearest to Mario; most levels
  have fewer in all. A wall is drawn as flat sheets within 4 units of the
  exact cells the viewer shows, and a leaky wall as its strip.
  - Off by default, and the only thing in this tool that writes to the game's
    memory: a block of expansion memory the game leaves empty, and one link to
    it. Switching it off, closing the page or closing the tool takes them out
    again. The ROM and the save file aren't touched.
  - A savestate made while it is on keeps the walls in it. To get them out,
    load it and switch this on and off again.
  - Needs Memory Size set to 8 MB in Project64.
- **Updates itself.** `Hack64CV.exe` asks GitHub for the newest release when
  the viewer opens and, if there is one, offers it at the top of the panel with
  its release notes. "Update" downloads it, checks it against GitHub's
  checksum, tries it out, puts it in place and restarts; the page reloads and
  reconnects by itself. Nothing is installed without that click.
  - The version you had stays next to it as `Hack64CV-previous.exe`.
  - "Check for updates" at the bottom of the panel turns it off; the tool then
    never contacts the internet.
  - Versions before 1.5.0 can't do this: download this one by hand.

## 1.4.0 — 2026-12-22

### Added

- **Live game view.** Connected to the game, the level view is now the game's
  own picture, every frame: Mario, objects, water, shadows and particles, read
  from the display list the game has just finished and put back into the
  world, so you can fly around in it next to the invisible walls. Turn it off
  with "Live game view" to get the still level.
- **Follow the game's camera** (G): look through the game's own camera, with
  its HUD and dialogs on top and the invisible walls drawn in. Flying or
  dragging takes the camera back.
- What the game leaves out is drawn too when flying: the rooms Mario isn't in,
  and, faded, the objects that are off its screen or too far from him, in the
  pose they are in now.

### Changed

- The still level (live or from a ROM) uses the same renderer: the game's own
  colour, transparency, culling and fog settings instead of an approximation.
  Walls are see-through from behind where the game draws only one side.

- **Live mode follows the game frame by frame**: 30 updates a second instead
  of 10. The bridge waits for the game to finish a frame, reads the whole
  memory once while it idles, and sends only the 4 KB pages that changed, so
  Mario, the objects and the collision always belong to the same moment.
- Mario's badge glides between game frames instead of stepping.
- When only object surfaces move, only those are filed and drawn again.

### Fixed

- ROM view: in 4x hacks, static scenery was drawn at a quarter of its size and
  distance from the middle of the level.
- Level pieces the game moves, turns, scales or switches off by a node of
  their own are drawn that way, and a room listed twice is drawn once.
- Moving objects made the graphics driver recompile three shaders on every
  redraw, around 30 ms each time and much worse spikes.
- In the game's menus the last level's surface memory holds other data; it was
  parsed and shown as collision. The last real level now stays up.

## 1.3.2 — 2026-12-22

### Fixed

- **The edge of the level is where the game puts it.** The level boundary was
  guessed from the geometry, which came out twice too large in any normal-size
  level with geometry past 8192 (5 areas of the original game, 12 in Extreme
  Edition, 11 in Twisted Adventures). That moved every collision cell border
  and probed space Mario can't enter: Extreme Edition's Bowser in the Dark
  World showed 1280 columns of leaky wall past the edge. It is now read from
  `find_floor`'s own bounds check, live and from a ROM; the guess remains only
  for engines whose code isn't recognised. Extended-boundary (4x) hacks were
  right before and are unchanged. (Where a floor visibly carries on past the
  edge, the game still stops Mario there; that wall is not reported yet.)
- Live: the world scale is read from the game's code, so a new level is
  probed without waiting for Mario to stand somewhere that gives it away.
  The measurement carries on as a cross-check.
- ROM view: static scenery is placed by the same transform as its collision
  (quarter turns exact, pitch and roll included).
- Object collision is recoloured when the engine's wall threshold changes,
  and a change of ceiling rule or scale counts as a different ROM.

## 1.3.1 — 2026-12-11

### Changed

- Star, red coin, secret and ! box badges (and Mario's) fade when level
  geometry is in front of them, instead of drawing through walls at full
  strength. Each badge is tested at the point it marks, lifted off its
  floor, against a depth-only render of the level, so it fades as a whole
  and the floor it stands on never cuts it in half.

### Fixed

- ROM view: **Jump to Mario's start** goes where Mario actually lands
  entering the course. It used the level script's `MARIO_POS`, which hack
  tools leave stale ((0, 0, 0), or Bob-omb Battlefield's start in every
  level) and the game never uses there; the start is now the floor under
  the object the game links to the course's entry warp node (0x0A), with
  `MARIO_POS` only as a fallback.

## 1.3.0 — 2026-12-09

### Added

- **Browse a ROM file** without the emulator: **Load ROM…** opens a
  `.z64`/`.n64`/`.v64` and shows any level, area and act of it through the
  same pool parse, partition, probe and lists as the live game (`src/rom/`).
  Level scripts are run the way the game runs them, collision is loaded by a
  port of `load_area_terrain` down to its arithmetic, and the engine, world
  scale and star names are read from the ROM's own code. Older SM64 ROM
  Manager levels (per-area banks, text moved to 0x800000, the fixed DMA
  block) are handled. Connect goes back to the game; "Browse this ROM"
  returns to the stage you left.
- ROM mode has the **textured view** too (geo layouts walked, static scenery
  objects placed) and reads **macro objects**, so those levels list all
  their coins and ! boxes.
- **Object collision**: solid objects (boxes, platforms, Thwomps, a hack's
  custom scenery) are drawn and their invisible walls probed, built the way
  `load_object_collision_model` builds them, for every solid object rather
  than only those near Mario. An "Object collision" toggle sits in the HUD
  and the inspector names the object behind a block. Their walls are probed
  only while the game is paused (ROM objects, which never move, at once); a
  note under the toggle says which state it's in.
- **Leaky wall edges**: where a diagonal wall's push carries Mario out of
  its range near a free end, so he clips in and out, the strip is flagged
  and painted on the wall itself (a 2D/3D switch draws the cells in front of
  it instead). Each is rated by how much of the face leaks; mild ones (under
  a third) are hidden behind "include mild ones".
- **Collision guide**: a **?** in the title opens short articles on each
  kind of bad collision the probe flags, why it happens and how to fix it.
  The inspector links to the kind you clicked.
- **! boxes**: every exclamation box gets a badge in its colour and a row in
  a new list naming its contents; boxes the level places but the game hasn't
  loaded are listed dimmed.
- **Screenshot mode**: **H** (or the button) hides every panel, leaving
  only the 3D view for clean stage thumbnails. H or Esc brings them back.
- **Texture viewer**: **Browse textures** lists every texture the level's
  terrain uses, plus the sky panorama, with a large preview, the address it
  was loaded from, its format and size, and how many triangles use it.
  Download one as PNG, or all of them as a ZIP.

### Changed

- The star, red coin and secret lists fold away behind a caret; they start
  collapsed and remember their state.

### Fixed

- The floor rule (first-in-list or highest) is read from the ROM's code.
  Ten local hacks rewrite `find_floor_from_list`, and assuming vanilla until
  Mario stood over two overlapping floors made walls appear and then vanish
  when you went to check them. Ceilings get their own rule.
- A defeated object that keeps its collision pointer (the Whomp King) no
  longer comes back as solid once Mario walks away from it.
- Object walls no longer flicker while the game runs: platforms that move in
  steps rested long enough to be scanned, then dropped again.
- Leaky-edge strips no longer z-fight with the wall they're painted on.

## 1.2.0 — 2026-11-22

### Security

- The bridge now binds **loopback only** (`127.0.0.1`). Both the dev bridge
  (`bridge/src/index.ts`) and the packaged exe (`bridge/src/standalone.ts`)
  previously listened on every interface, so anyone on the same network could
  connect and pull the emulator's full 8 MB RAM snapshot.
- WebSocket handshakes are now checked against an **origin allowlist**
  (`src/net/origin.ts`). WebSockets are exempt from the same-origin policy, so
  any web page open in the user's browser could previously connect to
  `ws://localhost:8081` and request `{type:"rdram"}`. Handshakes are accepted
  with no `Origin` header (non-browser tooling) or a loopback origin on any
  port, and rejected with 403 otherwise.
- Both properties are re-checkable against a running bridge with
  `npx tsx bridge/scripts/checkBridgeSecurity.ts`.

  Behaviour change: viewing the tool from a *different* machine on your
  network no longer works. That was never a supported setup — it was the bug.

### Added

- **Ground-truth corpus** (`corpus/`): a HUD action saves what the user knows
  about the spot Mario is standing on together with the exact surface pool that
  produced it, and `npm run corpus` replays every label through the real
  detector. Each pool also gets a baseline listing every blocked cell, so a
  detector change shows up as added and removed cells instead of a segment
  count nobody can check. Same file format as the planned bug-report export.
- Collision profiles (`src/collision/profile.ts`): the ROM's collision
  behaviour is modelled explicitly as `{ wallThreshold, select }`, with
  vanilla (0.01 / first-hit floor) and Frame's-patch (0.05 / highest floor)
  profiles threaded through the queries, partition, oracle and probe.
- Position-independent patch detection (`src/collision/patchDetect.ts`): reads
  the game's own partition lists out of RDRAM, so a patched ROM is recognised
  on any level instead of only where the two floor-selection rules happen to
  disagree under Mario.
- Version shown in the HUD and in both bridge banners.
- `run-exe.cmd`, and a desktop shortcut to it (`npm run shortcut`): one click
  rebuilds the exe if its code changed, makes room on the port (an older copy,
  or the dev bridge), and starts it.
- The HUD shows which commit a build came from next to the version
  (`v1.2.0 · abc1234`; `+` = built with uncommitted changes, `dev` = running
  from source), so an out-of-date exe can be recognised.
- **Jump to Mario**: a HUD button (and the `M` key) that moves the camera to
  Mario, keeping the direction it faces.
- **Stars and red coins**: the bridge streams the level's active objects
  (`ObjectsMessage`), and the ones that are stars or red coins
  (`src/objects/collectibles.ts`, recognised by behaviour script) get a badge
  in the scene, a toggle each, and a list in the HUD — click an entry to jump
  the camera there. Stars are listed with their number, how they are obtained
  (placed, in an exclamation box, red coins, secrets) and the hack's own star
  name, read from the game's text segment (`src/objects/starNames.ts`). Only
  A star handed out by a boss, a race or a task (King Bob-omb, Big Mr. I,
  Koopa the Quick, the treasure chests…) is listed at the object that awards
  it, numbered from that object's parameters. Only what the game has loaded
  can be listed: the current area's objects for the current act. Collected
  red coins drop off the list. **Secrets** (the invisible triggers a secrets
  star counts) get the same treatment as red coins: a badge, a toggle, a list.
- **Stars that aren't loaded**: the level script's object placements are read
  too (`src/objects/levelScript.ts`) — every area, every act — so the Stars
  list also shows, dimmed, the stars in the level's other areas, the ones
  that only exist in other acts, and the ones that were here and are gone
  (collected, or already set off). The ones in the area on screen get an
  outline badge and can be jumped to. Where a hack keeps a level's object
  list only in the ROM, the bridge reads that range from the ROM image in
  Project64's memory (`bridge/src/rom.ts`, `{type:"rom"}`), so no ROM file is
  asked for. Macro objects and compressed segments are not read.
- **Troll stars** are listed last, struck through, with a grey crossed-out
  badge: a real star object whose number is past the seven a course saves
  (collecting it plays the cutscene and counts for nothing), and an object the
  game *draws* as a star that isn't a star pickup. The bridge now sends each
  object's model, render flags and interaction type for the second check; a
  hack's own star behaviour that *is* a star pickup is listed as a real star.
  Only drawn objects count: hacks give invisible objects (fire bars,
  spawners) the star model as a placeholder, and those are not flagged — so
  lookalikes are judged live only, never from the level script. Star numbers
  are read the way the game saves them (`(behParams >> 24) & 0x1F`).

### Fixed

- World-scale detection works on sloped ground; it previously required a flat
  floor and silently left the scale at 1 on a 4x level, making every derived
  number wrong by 4x.
- Blocked columns sealed inside solid geometry are no longer reported as
  invisible walls (`entersSolid`).
- **Frame's collision patch is modelled from its actual source.** Its wall
  routine is one-sided, pushes off wall faces *and* edges, and accumulates
  pushes (no over-push); the probe, oracle and partition now run it when the
  patch is present (`CollisionProfile.walls`). Read from the patcher's own
  sources and checked against the machine code it injects.
- The probe's walking step was missing the game's first wall push
  (`(30, 24)`, before `(60, 50)`), so it flagged leaks behind short walls
  (curbs, low ledge faces) that Mario is actually held away from.
- The partition's fine grid could miss a wall at a diagonal: an axis-projected
  wall test reaches up to √2 × the push radius past the wall, not 1×. Results
  could differ from the plain partition near bin borders; now provably
  identical (new wall-heavy fuzz tests — the old fuzz had 4 walls in 400).
- `SURFACE_INTANGIBLE` floors are fallen through, as in `find_floor`, and no
  longer end a blocked region.
- A probe run now splits wherever the blocking ceiling changes, so every column
  is attributed to (and inspected as) the ceiling that actually blocks it.
- Patch detection judged a new RDRAM snapshot against the *previous* level's
  pool at a level change, which reliably read "vanilla"; it now reads the pool
  from the snapshot itself. It also never recognised a vanilla ROM (its
  surface nodes sit below the pool, and a filter assumed above), and counted
  a node at the end of its list as evidence.
- The oracle's air-step wall query was `(60, 150)` instead of `(150, 50)`, and
  none of its wall queries were scaled on 4x hacks.
- Hiding a surface kind in the HUD no longer undoes itself when the pool
  re-streams; the grid helper no longer leaks GPU buffers.
- A display-list triangle referencing an unloaded vertex no longer corrupts
  every later triangle of its material.
- Sky cap colours and vertex shading are treated as sRGB (shadows rendered
  noticeably too bright; caps looked washed out).
- The dev bridge no longer crashes on a malformed client message; garbage
  pool anchors mid level-load no longer make the exe drop and rescan
  Project64; the exe's static server rejects sibling-directory paths.

- **The world scale could never be measured on flat ground at y = 0** — the
  plane's height is 0 at every scale, so a fresh session on a level whose
  ground is a y = 0 plane probed at 1x on a 4x hack (seen live on level 24).
  The floor's footprint now breaks the tie: only the true scale puts Mario's
  column inside the floor the game reports. Near-ties in height no longer pick
  a scale by a hair's lead either, and a measurement that *disagrees* with the
  scale in force has to repeat before it re-probes the level.
- On a scaled hack, a step target that a wall push moved was filed in the wrong
  column at negative coordinates: the engine truncates the *world* position and
  then floor-divides (`collisionColumn`), the probe truncated the collision
  value. One column off, on exactly the one-column cracks the probe looks for.
- A derived level boundary of 0x8000 wrapped every non-negative coordinate into
  cell 0 (the game's s16 cell-index sum, reproduced where it cannot apply), so
  nothing east or south of the origin was ever found. The boundary is also
  derived from level geometry only — an object carried past a power of two used
  to flip it, moving every cell border and re-running the probe.
- Blocked columns were drawn centred on their integer, half a cell off: column
  5 is `[5, 6)`, column -5 is `(-6, -5]`, column 0 is `(-1, 1)` (`columnSpan`,
  scale-aware). The inspector's coordinates agree with the boxes now.
- The textured level, skybox and engine identification were refreshed on a
  level/area *id* change only. This hack swaps whole maps under one id, which
  left the previous map's model under the new map's collision; they now follow
  the level geometry too, and so does the camera's establishing shot.
- An empty surface pool (title screen, between levels) left the previous
  level's partition and wall overlay in place, with the oracle judging Mario
  against geometry that was no longer loaded.
- Camera: a fly key held while clicking into the note field stayed "down"
  forever (the release went to the field); a mouse button released outside the
  window left the view glued to the pointer; Ctrl+C / Ctrl+S flew the camera;
  holding Shift alone kept the renderer in low-resolution motion mode.
- Clicking with "Invisible walls" switched off still picked (and highlighted)
  the hidden walls.
- Merging probe segments was cubic in the size of a group, and every
  out-of-bounds segment shares one group: 3000 raw segments took 14.6 s to
  merge. Same fixpoint, now milliseconds.
- The HUD said "connected" over an empty scene whenever the exe had no
  Project64 to read (not started yet, or no level entered). The bridge now
  reports whether it is attached, and why not.
- Bridge robustness: a viewer socket error (tab killed mid-send) was an
  unhandled `error` event that killed the whole bridge; the exe's "port is
  taken" message never appeared because the same error was re-thrown first;
  `--port=abc` silently listened on a random port; an unexpected crash closed
  the console window before it could be read.
- A level model parse that hit garbage (a stale graph pointer past the end of
  a 4 MB snapshot) threw out of the message handler instead of reading "no
  model"; a tile rectangle with a fractional size produced a non-integer
  texture.

### Changed

- **The probe runs on several workers at once** (`src/probe/pool.ts`): each
  marches every N-th surface against the same partition and one merges the
  slices, giving exactly the single-worker result (asserted segment-for-segment
  in the tests) in a fraction of the time. Uses every core but one, at most 8.
- The connect button becomes **Disconnect** while a connection is up, and a
  connection that drops (the exe being rebuilt or restarted) is retried
  automatically — relaunching the exe brings the viewer back without a click.
- The dev bridge (`npm start` in `bridge/`) and the exe share one serving loop
  (`bridge/src/session.ts`): the dev bridge now also waits for Project64 and
  re-attaches after it is closed, instead of exiting / logging errors forever.
  A viewer that falls far behind is skipped rather than queued behind without
  bound.
- `npm run typecheck` (and `build:exe`) now type-checks `bridge/` and
  `scripts/` as well; previously nothing did.
- The everyday exe (`npm run build:exe`) now carries the development tools:
  the **Ground truth** panel (flag a false positive or negative, with a note),
  which used to exist only when running from source, and the `window.__ivw`
  console hook. The public release (`npm run build:release`) leaves them out.
- The released exe is now called **`Hack64CV.exe`** (was
  `InvisibleWallViewer.exe`).
- The world scale is tracked per level: a new level waits (up to 4 s) for a
  measurement before probing, and the HUD says "not yet measured here" when it
  has to fall back to the previous level's value.
- The collision engine is identified per component, with provenance in the
  HUD: the patcher's code edits (wall routine, threshold) are read straight
  from RAM (`patchSignatures.ts`), the partition walk is the fallback, and the
  floor-selection rule is marked "observed" or "assumed" — Frame's patcher
  does not change it, so a patched threshold only *suggests* it.
- The inspector reports the clicked cells' own blocked interval.
- Captures record whether the world scale had been measured on the level.

### Performance

- `PartitionOptions.wallReach`: wall bins were inflated by a 200-unit reach
  while the probe only ever queries at ~12.5, so every wall lookup scanned
  ~100 unreachable walls. Level 15 probe 47.3s → 35.3s, identical output.
- The probe re-ran whenever the TOTAL surface count changed, i.e. every time
  an object with collision loaded or unloaded, and superseded runs were
  computed to completion. It now keys on the level geometry alone, runs once
  per connect, and cancels a superseded run.
- Moving platforms no longer rebuild the whole level's collision mesh 10×/s,
  and the partition is built with one sort per cell instead of the game's
  O(n²) insertion (identical order).
- The exe no longer spawns PowerShell every 2 s while waiting for Project64,
  and serialises each message once rather than once per viewer.

## 1.1.0 — 2026-07-19

- Standalone Windows executable: one process serving the built viewer over
  HTTP and running the bridge on the same port, waiting for Project64 and
  re-attaching by itself.
- Game fog, probe-in-flight banner, Mario marker, camera-framing fixes.

Released as a commit titled `v1.1.0` (eb44992); no git tag was created.

## 1.0.0 — 2026-07-18

First public release: live collision mesh from Project64 RAM, textured level
view, skybox, invisible-wall probe with per-kind overlays and inspector.
