# Scry

*To scry: to see what is hidden.* Until 1.8.0 this was called Hack64 CV.

An interactive 3D viewer for Super Mario 64 ROM hacks. It finds the **invisible walls** by faithfully reimplementing the game's collision engine and probing the
level live from emulator RAM.

Most SM64 "invisible walls" aren't placed on purpose — they're an emergent artifact
of the collision engine. The most common cause is a **leaked ceiling hitbox**: a
ceiling occupies the whole column beneath its footprint, a near-vertical wall fails
to cap it, and s16 vertex truncation misaligns their shared edge — so Mario slams
into nothing. Rather than guess at each case, this tool reimplements the game's
surface load + query routines bit-for-bit and **probes** the level with them, so
every wall reproduces on its own and gets drawn exactly where the game would stop you.

> **Platform:** Windows only. The bridge reads Project64's memory through the Win32
> API, and Project64 is Windows-only.

## Features

- **Live collision view** — color-coded floors / walls / ceilings streamed from the
  running game, updating as you move.
- **Invisible-wall probe** — every blocked unit-column is rendered as a glowing box
  right where the game's collision would stop you, split by cause (exposed ceiling vs.
  out-of-bounds crack). Click any wall to inspect the exact surfaces responsible.
- **Live game view** — while connected, the game's own picture every frame (Mario, objects,
  water, everything), placed in the world so you can fly around in it beside the invisible
  walls, or look through the game's camera (G).
- **Show walls in game** — Project64 itself draws the invisible walls while you play, in the
  colors picked in the viewer. Off by default, as it writes to the game's memory (never the
  ROM or your save file).
- **Put Mario anywhere** — drag the little Mario in the corner into the level and he's there
  in the running game. Where he'd land is checked as you drag: lava, quicksand, death planes,
  slopes and spots he doesn't fit ask first, and enemies nearby are pointed out. **Put him
  back** undoes it.
- **Textured level view** — the game's real geometry, parsed straight from its display
  lists and textures in RAM, with faithful vertex lighting. For a ROM opened without the
  emulator it includes the objects, as the level places them (**Objects** takes them out).
- **Replace textures** — in a ROM opened from a file, swap a level's textures for your own
  pictures and save the result as a new ROM. Pictures a hack split over several textures are
  found and handled as one. (Not yet for compressed textures, such as the original game's.)
- **Skybox** — the loaded sky panorama, reconstructed from RAM.
- **Fog** — the level's own fog color and range, parsed from its display lists
  (toggleable, off by default).
- **Screenshots** — **P** saves a clean 16:9 picture (1080p to 4K), without the panels, to a
  folder of your choice. **U** hides the panels to line one up.
- **Free-fly camera** with an adjustable speed, per-cause color pickers, and toggles
  for every layer.

## Quick start (no install)

1. Download **`Scry64.exe`** from the
   [latest release](../../releases/latest).
2. Double-click it. The viewer opens in a window of its own; right-click its
   taskbar button to pin it.
3. Start **[Project64](https://www.pj64-emu.com/)** (Luna's PJ64 v3.x is the
   tested build) with a **US** SM64 ROM, enter a level, and click
   **"Connect to Project64"** in the viewer.

That's it — no Node, no terminal. The exe waits for Project64 if it isn't up
yet, and re-attaches by itself if you close and reopen the emulator. Launching
the exe twice just brings its window back up, and closing the window ends it.

The window uses the WebView2 that comes with Windows. On a PC without it, or if
you start the exe with `--browser`, the viewer opens in your browser instead.
Either way it can also be opened in a browser at <http://localhost:8081> while the
tool is running. Its settings and the log of the last run (`log.txt`) are kept in
`%LOCALAPPDATA%\Scry` (`Hack64CV` if you had it under its old name).

**Updates:** from 1.5.0 on, the viewer tells you when there is a newer release,
and its **Update** button installs it and restarts the tool. The version you had
is kept next to it with `-previous` in its name; delete it whenever you like, or
run it to go back. Untick **Check for updates** under **Settings** to
turn this off.

> **Windows SmartScreen:** the exe is unsigned, so the first launch may show
> "Windows protected your PC". Click **More info → Run anyway**. If the default
> port is taken, run it from a terminal with `--port=8082`.

### Network access

The viewer reads the emulator's memory, so the bridge is deliberately confined
to your own machine:

- it listens on **loopback only** (`127.0.0.1`) — nothing on your network can
  reach it, including from another PC in the same house;
- WebSocket connections are accepted only from **loopback origins** (the
  viewer's own page, or the Vite dev server), because WebSockets are exempt
  from the browser's same-origin policy and any site you happen to have open
  could otherwise ask the bridge for a RAM dump.

The bridge writes to the game's memory only while "Show walls in game" is on, and when you
put Mario somewhere. A page can ask for shapes and colors, or for a place in the level for
Mario, not for an address or raw bytes: the bridge decides where they go. The walls are
taken out again when the page closes.

There is no telemetry, and nothing about you, your game or your ROMs is ever sent
anywhere. The only outbound connection is the public exe's update check: when the
viewer opens it asks GitHub for this project's newest release (GitHub sees your IP
address and the name "Scry", as with any download), and it downloads one only
when you click **Update**. With **Check for updates** off, it makes no outbound
connection at all; running from source, or from `build:exe`, never makes one. Only the viewer's
own page can start an update, not another site open in your browser.

You can re-check the first two properties on a running bridge with
`npx tsx bridge/scripts/checkBridgeSecurity.ts`.

## Running from source

Requirements: **[Node.js](https://nodejs.org/)** 20+ and Project64 as above.

```bash
# 1. Install dependencies (once)
npm install
cd bridge && npm install && cd ..
```

Then, with Project64 running and a level loaded, just double-click **`start.cmd`**.
It launches the RAM bridge and the viewer, and opens the viewer in your browser.
Click **"Connect to Project64"** in the viewer and the level appears.

The bridge waits for Project64 and re-attaches by itself when the emulator is
closed and reopened, and the viewer reconnects by itself when the bridge
restarts. Running `start.cmd` again relaunches everything from scratch.

### Testing the packaged exe

Double-click **`run-exe.cmd`** — or the desktop shortcut that `npm run shortcut`
creates. It rebuilds `dist-exe\InvisibleWallViewer.exe` first if any of the code
it's built from changed since the last build, stops an older copy that's still
running (and the dev bridge, which needs the same port), then starts the exe.
Options, from a terminal:
`.\run-exe.ps1 -Rebuild` forces a rebuild, `-NoOpen` shows no window,
`-Port 8082` serves somewhere else.

### Running it manually

`start.cmd` is just a convenience wrapper. You can run the two pieces yourself:

```bash
# Terminal 1 — the RAM bridge (WebSocket server on :8081)
cd bridge && npm start

# Terminal 2 — the viewer (Vite dev server)
npm run dev
```

Open the URL Vite prints (default <http://localhost:5173>) and click "Connect".

## How it works

```
Project64 (RDRAM) --ReadProcessMemory--> Node bridge (koffi) --WebSocket--> Web app
                                          address discovery + byteswap       collision core + probe + Three.js
```

- **`src/collision/`** — a pure-TypeScript reimplementation of the SM64 collision
  engine: surface parsing, classification, the spatial partition, and
  `findFloor` / `findCeil` / `findWallCollisions`. No DOM or Three.js dependencies;
  unit-tested against the decompilation's behavior with Vitest.
- **`src/probe/`** — marches every static floor and ceiling edge and simulates
  `perform_ground_quarter_step` to classify where invisible walls occur. Runs in
  Web Workers, the level split between them.
- **`src/gfx/`** — parses the game's Fast3D display lists, textures, and skybox out of
  an RAM snapshot for the textured view.
- **`src/viewer/`** — the Three.js renderer and UI.
- **`src/ingame/`** — turns the invisible walls into a few flat pieces for the game to draw.
- **`bridge/`** — the local Node server that reads Project64's RAM and streams
  surfaces + game state to the web app; `gameWalls.ts` draws walls inside the game.

The level boundary and partition geometry are **derived per level** from the loaded
geometry rather than hardcoded, so boundary-extended hacks work correctly.

**Collision patches.** Some hacks change the collision engine itself. The viewer
recognises FramePerfection's *SM64CollisionPatcher* ("Frame's patch") by reading
the patcher's own code edits back out of RAM, and then runs the patched wall
routine (one-sided walls, rounded wall ends, no double pushes) and wall
threshold instead of vanilla's. The sidebar says what it detected, and under
**Settings** how sure it is — e.g. "read from the ROM's code" versus "assumed from the patch".

## Development

```bash
npm test          # collision-core + probe unit tests
npm run corpus    # replay the ground-truth corpus (see corpus/README.md)
npm run dev       # Vite dev server (viewer)
npm run typecheck # type-check the viewer, the bridge and the scripts
npm run build     # type-check + production build
npm run build:exe # package the standalone exe (dist-exe/InvisibleWallViewer.exe)
npm run build:release # package the public release (dist-exe/Scry64.exe)
```

`build:exe` is the everyday build and keeps the development tools (the
**Ground truth** capture panel and the `window.__ivw` console hook);
`build:release` leaves them out, and is the only one that updates itself.

**Publishing a release.** Installed copies update from the newest GitHub release
that isn't a draft or a prerelease, so it has to look like this or they will
ignore or refuse it:

- the tag is `v` plus the version in `src/version.ts` (`v1.6.0`): the exe is asked
  for its version before it is installed, and it must be the same;
- it has both `Scry64.exe` and `Hack64CV.exe` from `npm run build:release`. They are
  the same file; copies up to 1.8.0 only know the second name;
- the repository is still called `Hack64-CV`. Copies up to 1.8.0 refuse downloads from
  any other name, so renaming it cuts them off unless a new repository with the old name
  holds a release (1.9.0 or later) for them. Later copies follow a rename to `Scry64`;
- the release text is shown in the viewer as it is written, under "What's new".

`npm test` is the fast suite. **`npm run corpus` is the gate for any change to
the probe or the collision core**: it replays hand-labelled positions from real
levels through the detector and diffs every blocked cell against a committed
baseline. See [`corpus/README.md`](corpus/README.md) for how labels are
captured and why a segment count is not evidence.

The exe bundles the built viewer, the bridge, and Node itself into one file
(via [`@yao-pkg/pkg`](https://github.com/yao-pkg/pkg)); it serves the viewer and
the WebSocket bridge on one port (default 8081) and embeds koffi's prebuilt
native module, which is extracted to a temp directory at first launch.

## Credits & references

- [`n64decomp/sm64`](https://github.com/n64decomp/sm64) — the collision algorithm
  ground truth (`src/engine/surface_collision.c`, `src/engine/surface_load.c`,
  `include/types.h`).
- **pannenkoek2012**, *"SM64's Invisible Walls Explained Once and for All"* — the
  definitive explanation of the phenomenon this tool visualizes.
- **STROOP** — reference for Project64 RAM base discovery and endianness handling.

## License

[GPL-3.0-or-later](LICENSE). You're free to use, modify, and redistribute this
project, but derivative works must also be released under the GPL.
