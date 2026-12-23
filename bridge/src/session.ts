// The bridge itself: attach to Project64, stream the game's memory to every
// connected viewer, answer their requests. Shared by the dev bridge (index.ts)
// and the packaged exe (standalone.ts) — they differ only in how the WebSocket
// server comes to exist, and two copies of this loop had already drifted (only
// the exe waited for Project64 and re-attached).
//
//   - Lazy, retried, self-healing attachment: the bridge can start before the
//     emulator and outlives it being closed and reopened.
//   - Viewers are told whether Project64 is attached (BridgeMessage), so
//     "connected" never silently means "connected to nothing".
//   - Memory is read once per game frame, whole, at a moment when it holds
//     still (frameWatch.ts), and each viewer is sent the pages that changed
//     since the last one IT got (ramFrame.ts). What the bytes mean is the
//     viewer's business.
//   - Viewers acknowledge what they have taken in. One that falls behind is
//     simply not sent to until it catches up, and then gets the difference in
//     one go: nothing queues, and what it shows is never old news.
//   - Walls in the game (gameWalls.ts) are drawn for one viewer at a time, the
//     last to ask, and only for as long as it stays.

import { WebSocket, type WebSocketServer } from "ws";
import { ProcessMemory, findProject64Pid, setFineTimers } from "./win32.js";
import { discoverRom, type RomImage } from "./rom.js";
import { discoverRdram, type Rdram } from "./rdram.js";
import { FrameWatch } from "./frameWatch.js";
import { GameWalls, MAX_QUADS, checkWallsMessage } from "./gameWalls.js";
import { Teleporter, checkTeleportMessage } from "./teleport.js";
import type { BridgeMessage, ClientMessage, ServerMessage, WallsMessage, WallsStatus } from "../../src/net/protocol.js";

/** How often to look for a finished frame while someone is watching. */
const POLL_MS = 2;
/** The game makes 30 frames a second: no use looking right after one. */
const AFTER_FRAME_MS = 16;
/** How often to look for Project64, or for a viewer. */
const IDLE_MS = 100;
/** How often the walls in the game are looked after. */
const WALLS_MS = 30;
const ATTACH_RETRY_MS = 2000;
const WAIT_LOG_MS = 10000;
/** Messages a viewer may have been sent and not acknowledged: one on its way
 * while it works through another. */
const MAX_IN_FLIGHT = 2;
/** Largest ROM range one request may ask for. */
const MAX_ROM_READ = 0x100000;

/** What one viewer has been sent. */
interface ViewerSync {
  /** PageLog.seq of the last message (0 = nothing yet: send it all). */
  sent: number;
  /** The unacknowledged ones. */
  inFlight: number[];
}

/** Take the walls out of the game before the program ends: Ctrl+C, or its
 * window being closed (Windows allows a few seconds for that). */
export function stopOnExit(stop: () => void): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.on(signal, () => {
      stop();
      process.exit(0);
    });
  }
}

/** Run the bridge on an existing WebSocket server. Returns a stop function. */
export function startBridgeSession(wss: WebSocketServer): () => void {
  // `rom`: the ROM image in the emulator's memory — looked for on the first
  // request for ROM bytes (undefined = not looked yet, null = not found).
  let attached: {
    proc: ProcessMemory;
    rd: Rdram;
    watch: FrameWatch;
    walls: GameWalls;
    teleport: Teleporter;
    rom?: RomImage | null;
  } | null = null;
  let nextAttachTry = 0;
  let lastWaitLog = 0;
  let waitingFor = "looking for Project64";
  let viewers = new WeakMap<WebSocket, ViewerSync>();
  /** Who wants walls in the game, and which. Outlives Project64's closing. */
  let wallsFor: WebSocket | null = null;
  let wallsWanted: WallsMessage | null = null;
  let wallsSaid = "";
  let wallsLooked = 0;

  const send = (ws: WebSocket, msg: ServerMessage): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const bridgeMessage = (): BridgeMessage => ({
    type: "bridge",
    attached: attached !== null,
    detail: attached ? "" : waitingFor,
  });
  const broadcastStatus = (): void => {
    const json = JSON.stringify(bridgeMessage());
    for (const ws of wss.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(json);
    }
  };
  const WALLS_OFF: WallsStatus = { type: "walls", state: "off", detail: "", shown: 0, total: 0 };
  /** Tell the viewer they are for how the walls are doing, if that changed. */
  const sayWalls = (): void => {
    if (!wallsFor || !attached) return;
    const status = attached.walls.status;
    const said = JSON.stringify(status);
    if (said === wallsSaid) return;
    wallsSaid = said;
    send(wallsFor, status);
  };
  const setWalls = (ws: WebSocket, m: WallsMessage): void => {
    if (!m.on && ws !== wallsFor) return;
    if (wallsFor && wallsFor !== ws) send(wallsFor, WALLS_OFF); // taken over
    wallsSaid = "";
    wallsFor = m.on ? ws : null;
    wallsWanted = m.on ? m : null;
    attached?.walls.set(wallsWanted);
    sayWalls();
  };

  /** Bring one viewer up to date, if it can take it and there is news. */
  const sync = (ws: WebSocket): void => {
    if (!attached || ws.readyState !== WebSocket.OPEN) return;
    const { rd, watch } = attached;
    let v = viewers.get(ws);
    if (!v) viewers.set(ws, (v = { sent: 0, inFlight: [] }));
    if (watch.log.seq === 0 || v.sent === watch.log.seq) return;
    if (v.inFlight.length >= MAX_IN_FLIGHT) return;
    ws.send(watch.log.message(v.sent, (b) => rd.canonicalize(b)));
    v.sent = watch.log.seq;
    v.inFlight.push(v.sent);
  };

  /** Try to attach to a running Project64. Throttled: RDRAM discovery scans
   * the whole process (~0.15 s), so attempts happen every ATTACH_RETRY_MS. */
  function ensureAttached(): boolean {
    if (attached) return true;
    const now = Date.now();
    if (now < nextAttachTry) return false;
    nextAttachTry = now + ATTACH_RETRY_MS;
    try {
      const pid = findProject64Pid();
      if (pid == null) throw new Error("Project64 is not running");
      const proc = new ProcessMemory(pid);
      let rd: Rdram | null;
      try {
        rd = discoverRdram(proc);
      } catch (err) {
        proc.close();
        throw err;
      }
      if (rd == null) {
        proc.close();
        throw new Error("load a US SM64 ROM and enter a level");
      }
      try {
        const watch = new FrameWatch(rd);
        const walls = new GameWalls(rd, watch.log, () => rd.openWriter());
        walls.set(wallsWanted);
        const teleport = new Teleporter(rd, () => rd.openWriter());
        attached = { proc, rd, watch, walls, teleport };
      } catch (err) {
        proc.close();
        throw err;
      }
      viewers = new WeakMap(); // a new log: everyone starts over
      console.log(
        `Attached to Project64 (pid ${pid}); RDRAM base 0x${rd.base.toString(16)}, byte order "${rd.order}".`,
      );
      broadcastStatus();
      return true;
    } catch (err) {
      const reason = (err as Error).message;
      if (reason !== waitingFor) {
        waitingFor = reason;
        broadcastStatus();
        lastWaitLog = 0; // a new reason is worth a line straight away
      }
      if (now - lastWaitLog > WAIT_LOG_MS) {
        console.log(`Waiting for Project64... (${reason})`);
        lastWaitLog = now;
      }
      return false;
    }
  }

  function detach(reason: string): void {
    if (!attached) return;
    console.log(`Lost Project64 (${reason}) - waiting for it to come back.`);
    attached.teleport.close();
    attached.walls.close();
    try {
      attached.proc.close();
    } catch {
      // handle already gone
    }
    attached = null;
    waitingFor = "Project64 was closed";
    broadcastStatus();
  }

  /** A viewer just joined: read memory now, frame or no frame. */
  let firstImage = false;

  wss.on("connection", (ws) => {
    console.log("viewer connected");
    // A socket error (the tab was killed mid-send) is an 'error' EVENT; with
    // no listener Node turns it into an uncaught exception and the whole
    // bridge dies.
    ws.on("error", (err) => console.warn("viewer socket error:", err.message));
    send(ws, bridgeMessage());
    // Its first image comes with the next poll (the last one read may be old:
    // nothing is read while nobody watches).
    firstImage = true;
    ws.on("message", (data) => {
      // A malformed message must not take the bridge down: an exception out
      // of this listener is an uncaught exception for the whole process.
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString()) as ClientMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      try {
        if (msg.type === "walls") {
          const m = checkWallsMessage(msg);
          if (m) setWalls(ws, m);
          else {
            // Never quietly: the viewer would go on showing the last answer.
            console.warn("In-game walls: refused a list of walls (malformed, or too long).");
            setWalls(ws, { type: "walls", on: false, level: 0, area: 0, groups: [] });
            send(ws, {
              ...WALLS_OFF,
              state: "failed",
              detail: `the list of walls is malformed, or has over ${MAX_QUADS.toLocaleString("en-US")} pieces`,
            });
          }
          return;
        }
        if (msg.type === "teleport") {
          const m = checkTeleportMessage(msg);
          if (!m) return;
          if (attached) attached.teleport.start(m, (r) => send(ws, r), Date.now());
          else send(ws, { type: "teleport", id: m.id, ok: false, detail: "Project64 isn't there.", from: null });
          return;
        }
        if (!attached) return; // the viewer gets data once Project64 is back
        if (msg.type === "ack") {
          const v = viewers.get(ws);
          if (!v) return;
          const { seq } = msg;
          v.inFlight = v.inFlight.filter((s) => s > seq);
          sync(ws); // it may have been waiting for room
        } else if (msg.type === "rom") {
          const { offset, length } = msg;
          let bytes: Buffer | null = null;
          if (
            Number.isInteger(offset) && Number.isInteger(length) &&
            offset >= 0 && length > 0 && length <= MAX_ROM_READ
          ) {
            if (attached.rom === undefined) {
              attached.rom = discoverRom(attached.proc);
              console.log(
                attached.rom
                  ? `ROM image found at 0x${attached.rom.base.toString(16)}.`
                  : "No ROM image found in Project64's memory.",
              );
            }
            bytes = attached.rom?.read(offset, length) ?? null;
          }
          send(ws, {
            type: "rom",
            offset,
            length,
            base64: bytes ? bytes.toString("base64") : "",
          });
        }
      } catch (err) {
        // A failed READ means the emulator (or its RDRAM mapping) is gone.
        detach((err as Error).message);
      }
    });
    ws.on("close", () => {
      console.log("viewer disconnected");
      try {
        setWalls(ws, { type: "walls", on: false, level: 0, area: 0, groups: [] });
      } catch (err) {
        detach((err as Error).message);
      }
    });
  });

  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const tick = (): void => {
    if (stopped) return;
    let wait = IDLE_MS;
    const watched = [...wss.clients].some((ws) => ws.readyState === WebSocket.OPEN);
    setFineTimers(watched && attached !== null);
    if (ensureAttached() && attached && watched) {
      wait = POLL_MS;
      try {
        const got = attached.watch.poll(Date.now(), firstImage);
        firstImage = false;
        if (got) {
          wait = AFTER_FRAME_MS;
          for (const ws of wss.clients) sync(ws);
        }
      } catch (err) {
        // A failed READ means the emulator (or its RDRAM mapping) is gone.
        detach((err as Error).message);
        wait = IDLE_MS;
      }
    }
    if (attached?.teleport.busy) {
      try {
        attached.teleport.tick(Date.now());
      } catch (err) {
        detach((err as Error).message);
      }
    }
    if (attached && Date.now() - wallsLooked >= WALLS_MS) {
      wallsLooked = Date.now();
      try {
        attached.walls.tick(wallsLooked);
        sayWalls();
      } catch (err) {
        detach((err as Error).message);
      }
    }
    timer = setTimeout(tick, wait);
  };
  timer = setTimeout(tick, 0);

  return () => {
    stopped = true;
    clearTimeout(timer);
    setFineTimers(false);
    if (attached) {
      attached.walls.close();
      try {
        attached.proc.close();
      } catch {
        // handle already gone
      }
      attached = null;
    }
  };
}
