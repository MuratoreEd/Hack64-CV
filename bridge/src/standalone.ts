// Standalone (packaged .exe) entry point: one process that
//   1. serves the BUILT viewer (dist/, embedded in the exe) over HTTP,
//   2. runs the WebSocket bridge on the SAME port (session.ts — which waits
//      for Project64 instead of crashing when it isn't up yet, and re-attaches
//      automatically when the emulator is closed and reopened),
//   3. shows the viewer in a window of its own (appWindow.ts), and ends when
//      that is closed; in the browser where Windows has no WebView2, or with
//      --browser; not at all with --no-open,
//   4. if another instance is already serving, just brings that one up,
//   5. in a public release, updates itself when told to (update.ts).
//
// Dev never uses this file (start.cmd runs index.ts + Vite); it exists for
// `npm run build:exe`, which bundles it with esbuild and packs it with pkg.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { format } from "node:util";
import { spawn, type ChildProcess } from "node:child_process";
import { WebSocketServer } from "ws";
import { LOOPBACK_HOST, verifyClient } from "./wsGuard.js";
import { startBridgeSession, stopOnExit } from "./session.js";
import { parsePort } from "./args.js";
import { NO_WEBVIEW, allowForeground, messageBox, runWindow, showExisting, windowOf } from "./appWindow.js";
import { pickFolder, pickRom, picturesFolder } from "./folderPicker.js";
import { RomFiles, serveRomFiles } from "./romFile.js";
import { Screenshots, serveScreenshots } from "./screenshots.js";
import { SELF_CHECK_ARG, Updater, selfCheckLine, serveUpdate } from "./update.js";
import { endProcess, openFolder, openLink, startProgram } from "./win32.js";
import { HEALTH_PATH } from "../../src/net/update.js";
import { APP_VERSION as VERSION } from "../../src/version.js";

/** False in a public release (scripts/buildExe.mjs). Only those update
 * themselves: the everyday build would be replaced by one without its tools. */
declare const __DEV_TOOLS__: boolean;

const DEFAULT_PORT = 8081;
/** Started by the version it replaces, which is about to end. */
const AFTER_UPDATE_ARG = "--after-update";
const HANDOVER_MS = 20_000;
/** Use the default browser instead of a window. */
const BROWSER_ARG = "--browser";
/** This process is the window of another one (appWindow.ts). */
const WINDOW_ARG = "--window";
const OWNER_ARG = "--owner=";
/** This process is the folder picker of another one, starting at this folder. */
const PICK_ARG = "--pick-folder=";
/** The same for a ROM file. */
const PICK_ROM_ARG = "--pick-rom";

const APP_NAME = __DEV_TOOLS__ ? "Scry Dev" : "Scry";
/** A folder's name in `parent`: what it was called before the app was named
 * Scry, if that is there, so nobody's settings or pictures are left behind. */
const folderIn = (parent: string, name: string, before: string): string => {
  const old = path.join(parent, before);
  return fs.existsSync(old) ? old : path.join(parent, name);
};
/** The window's place, the page's settings and the log of the last run. */
const dataDir = folderIn(
  process.env.LOCALAPPDATA ?? os.tmpdir(),
  APP_NAME,
  __DEV_TOOLS__ ? "Dev64CV" : "Hack64CV",
);
const HEALTH_BODY = `sm64-iwv ${VERSION}`;

// Inside the pkg snapshot, __dirname points at the embedded app directory; the
// viewer build is staged next to this bundle as ./dist by scripts/buildExe.mjs.
const distDir = path.join(__dirname, "dist");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".map": "application/json",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// --- HTTP static serving of the embedded viewer ---

let updater: Updater | null = null;
let shots: Screenshots | null = null;
let roms: RomFiles | null = null;

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = (req.url ?? "/").split("?")[0];
  if (url === HEALTH_PATH) {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(HEALTH_BODY);
    return;
  }
  if (updater && serveUpdate(updater, req, res)) return;
  if (shots && serveScreenshots(shots, req, res)) return;
  if (roms && serveRomFiles(roms, req, res)) return;
  // Normalize and refuse anything that escapes the dist directory. (A bare
  // prefix test would also admit a sibling such as "dist-old/".)
  const rel = url === "/" ? "index.html" : url.replace(/^\/+/, "");
  const file = path.normalize(path.join(distDir, rel));
  const inside = path.relative(distDir, file);
  const escapes = inside === ".." || inside.startsWith(`..${path.sep}`);
  if (inside === "" || escapes || path.isAbsolute(inside)) {
    res.writeHead(403).end();
    return;
  }
  let body: Buffer;
  try {
    body = fs.readFileSync(file);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    // The exe is rebuilt constantly and its asset names only change when their
    // content does — but index.html keeps its name, and a cached copy would
    // go on loading the previous build's script.
    "cache-control": "no-cache",
  });
  res.end(body);
}

// --- Startup ---

/** There is no console to read what is going on in: keep it in a file. */
function startLog(): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const fd = fs.openSync(path.join(dataDir, "log.txt"), "w");
    for (const name of ["log", "warn", "error"] as const) {
      const print = console[name];
      console[name] = (...args: unknown[]) => {
        print(...args);
        try {
          fs.writeSync(fd, `${new Date().toTimeString().slice(0, 8)}  ${format(...args)}\n`);
        } catch {
          // disk full: go on without
        }
      };
    }
  } catch {
    // no log, then
  }
}

/** Show the viewer; `closed` when the user is done with it. */
function show(port: number, inBrowser: boolean, closed: () => void): void {
  const child = (args: string[], done: (code: number | null) => void): void => {
    // The script first: that is how pkg has the exe start as itself again.
    const p = spawn(process.execPath, [__filename, WINDOW_ARG, `--port=${port}`, `${OWNER_ARG}${process.pid}`, ...args], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    p.stdout.on("data", (text) => console.log(String(text).trimEnd()));
    p.on("error", () => done(NO_WEBVIEW));
    p.on("exit", done);
  };
  const browser = (): void => {
    openLink(`http://localhost:${port}`);
    child([BROWSER_ARG], closed);
  };
  if (inBrowser) return browser();
  allowForeground();
  child([], (code) => (code === NO_WEBVIEW ? browser() : closed()));
}

/** The window process: ends with the window. */
function windowProcess(args: string[], port: number): never {
  if (args.includes(BROWSER_ARG)) {
    messageBox(APP_NAME, `${APP_NAME} is running in your browser, at http://localhost:${port}\n\nPress OK to close it.`);
    endProcess(0);
  }
  const owner = Number(args.find((a) => a.startsWith(OWNER_ARG))?.slice(OWNER_ARG.length));
  fs.mkdirSync(dataDir, { recursive: true });
  endProcess(runWindow({ title: APP_NAME, port, dataDir, owner }));
}

/** A picker process: prints what was picked, if anything. */
function pickProcess(pick: () => string | null): never {
  try {
    const picked = pick();
    if (picked) fs.writeSync(1, picked);
    endProcess(0);
  } catch {
    endProcess(1);
  }
}

let picker: ChildProcess | null = null;
function ask(what: string, port: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    allowForeground();
    const p = spawn(process.execPath, [__filename, what, `--port=${port}`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    picker = p;
    const parts: Buffer[] = [];
    p.stdout.on("data", (d: Buffer) => parts.push(d));
    p.on("error", reject);
    p.on("close", (code) => {
      picker = null;
      if (code === 0) resolve(Buffer.concat(parts).toString("utf8") || null);
      else reject(new Error("Windows didn't open its file dialog"));
    });
  });
}

/** Is another instance of us already serving on this port? Asked of the
 * address we actually bind (not "localhost", which may resolve to ::1 first
 * and cost the full timeout before falling back). */
function alreadyRunning(port: number): Promise<boolean> {
  // (node:http, not fetch: ending the program soon after a fetch that got no
  // answer crashes Node on Windows.)
  return new Promise((resolve) => {
    const req = http.get({ host: LOOPBACK_HOST, port, path: HEALTH_PATH, timeout: 1500, agent: false }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve(text.startsWith("sm64-iwv")));
      res.on("error", () => resolve(false));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.on("close", () => resolve(false));
  });
}

/** Take the walls out of the game and close up; set once there is a bridge. */
let stopAll = (): void => {};

/** End with an explanation: the program has no console to print it to. */
function die(message: string): never {
  console.error(message);
  try {
    stopAll();
  } catch {
    // that may be what went wrong
  }
  if (!process.argv.includes("--no-open")) messageBox(APP_NAME, message, true);
  endProcess(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes(SELF_CHECK_ARG)) {
    // Getting here took loading everything; the viewer is the other half.
    try {
      fs.readFileSync(path.join(distDir, "index.html"));
      console.log(selfCheckLine(VERSION));
    } catch {
      process.exitCode = 1;
    }
    return;
  }
  const afterUpdate = args.includes(AFTER_UPDATE_ARG);
  // (1.5.0, which had a console window instead, starts us with both.)
  const noOpen = args.includes("--no-open") && !afterUpdate;
  const inBrowser = args.includes(BROWSER_ARG);

  let port: number;
  try {
    port = parsePort(args, DEFAULT_PORT);
  } catch (err) {
    die((err as Error).message);
  }
  if (args.includes(WINDOW_ARG)) windowProcess(args, port);
  const picking = args.find((a) => a.startsWith(PICK_ARG));
  if (picking !== undefined) {
    pickProcess(() => pickFolder("Where to save screenshots", picking.slice(PICK_ARG.length), windowOf(port)));
  }
  if (args.includes(PICK_ROM_ARG)) pickProcess(() => pickRom("Open a ROM", windowOf(port)));
  const url = `http://localhost:${port}`;

  if (afterUpdate) {
    const until = Date.now() + HANDOVER_MS;
    while (Date.now() < until && (await alreadyRunning(port))) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (await alreadyRunning(port)) {
    console.log(`Already running at ${url}.`);
    if (!noOpen && (inBrowser || !showExisting(port))) openLink(url);
    endProcess(0);
  }

  const server = http.createServer(serveStatic);
  // Origin allowlist: WebSockets ignore the same-origin policy, so without it
  // any page open in the user's browser could pull the emulator's RAM.
  const wss = new WebSocketServer({ server, verifyClient });
  // The http server's errors are re-emitted here; they're handled below.
  wss.on("error", () => {});

  server.on("error", (err: NodeJS.ErrnoException) => {
    die(
      err.code === "EADDRINUSE"
        ? `Port ${port} is taken by another program. Close it and start this again, or start this with --port=8082.`
        : `Server error: ${err.message}`,
    );
  });

  // Loopback only — the viewer and the emulator are both on this machine, and
  // the bridge hands out the emulator's entire address space.
  server.listen(port, LOOPBACK_HOST, () => {
    startLog();
    console.log(`${APP_NAME} v${VERSION} running at ${url}`);
    const stopBridge = startBridgeSession(wss);
    shots = new Screenshots({
      settingsFile: path.join(dataDir, "settings.json"),
      defaultFolder: folderIn(picturesFolder() ?? path.join(os.homedir(), "Pictures"), APP_NAME, __DEV_TOOLS__ ? "Dev64CV" : "Hack64 CV"),
      pick: (current) => ask(`${PICK_ARG}${current}`, port),
      open: openFolder,
    });
    roms = new RomFiles(() => ask(PICK_ROM_ARG, port));
    const stop = (): void => {
      picker?.kill();
      updater?.stop();
      stopBridge();
    };
    const quit = (): void => {
      stop();
      endProcess(0);
    };
    stopAll = stop;
    stopOnExit(stop);
    if (!__DEV_TOOLS__) {
      updater = new Updater({
        version: VERSION,
        exe: process.execPath,
        launch: (exe) => startProgram(exe, `--port=${port} ${AFTER_UPDATE_ARG}${inBrowser ? ` ${BROWSER_ARG}` : ""}`),
        quit,
      });
    }
    if (!noOpen) show(port, inBrowser, quit);
  });
}

process.on("uncaughtException", (err) => {
  die(`Unexpected error: ${err.stack ?? err.message}`);
});

void main();
