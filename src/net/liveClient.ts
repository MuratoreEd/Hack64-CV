// Browser-side WebSocket client for the Project64 bridge. Keeps a copy of the
// game's memory from the streamed changes, reads each frame out of it
// (liveFrames.ts) and forwards it to the viewer.

import type { ServerMessage, ClientMessage, TeleportResult, WallsStatus } from "./protocol";
import { LiveFrames, type FrameHandlers } from "./liveFrames";
import { decodeRamFrame } from "./ramFrame";

export interface LiveHandlers extends FrameHandlers {
  /** `connected`: the socket is open. `active`: the client is connected,
   * connecting or retrying — i.e. the user's next click means "stop". */
  onStatus(text: string, connected: boolean, active: boolean): void;
  /** Whether the bridge currently has Project64 (and if not, why). */
  onBridge?(attached: boolean, detail: string): void;
  /** How drawing walls in the game is going. */
  onWalls?(status: WallsStatus): void;
  /** What became of moving Mario. */
  onTeleport?(result: TeleportResult): void;
  /** A range of the cartridge ROM that was asked for, or null if the bridge
   * has no ROM image (or the range is outside it). */
  onRom?(offset: number, length: number, bytes: Uint8Array | null): void;
}

/** How long after losing an established connection before trying again. */
const RETRY_MS = 2000;

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export class LiveClient {
  private ws: WebSocket | null = null;
  // The user asked for a connection and hasn't cancelled it: a connection that
  // drops is retried for as long as this holds.
  private wantOpen = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private frames: LiveFrames;

  constructor(
    private url: string,
    private handlers: LiveHandlers,
  ) {
    this.frames = new LiveFrames(handlers);
  }

  /** The raw pool exactly as the game holds it (canonical big-endian), for
   * ground-truth capture: the corpus stores bytes, not parsed surfaces, so a
   * replay can re-classify them under any collision profile. A copy. */
  get rawPool(): { buffer: ArrayBuffer; count: number; base: number } | null {
    return this.frames.rawPool;
  }

  get hasPool(): boolean {
    return this.frames.hasPool;
  }

  /** Have onRdram called with a copy of the whole memory, at the next frame
   * the game finishes. */
  requestSnapshot(): void {
    this.frames.requestSnapshot();
  }

  /** Connected, connecting, or waiting to retry. */
  get active(): boolean {
    return this.wantOpen;
  }

  /** Re-classify the current pool under a new wall threshold. No-op when the
   * threshold is unchanged or no pool has arrived yet. */
  setWallThreshold(threshold: number): void {
    this.frames.setWallThreshold(threshold);
  }

  connect(): void {
    if (this.wantOpen) return;
    this.wantOpen = true;
    this.open(false);
  }

  /** Close the connection (or stop retrying) and stay closed. */
  disconnect(): void {
    this.wantOpen = false;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.handlers.onStatus("disconnected", false, false);
  }

  private open(isRetry: boolean): void {
    if (this.ws) return;
    if (!isRetry) this.handlers.onStatus("connecting…", false, true);
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    this.frames.reset(); // the bridge starts a new viewer from nothing
    let opened = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      this.handlers.onStatus("connected", true, true);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // disconnect() already reported it
      this.ws = null;
      if (opened || isRetry) {
        // An established connection went away — the exe was closed or is being
        // rebuilt. Keep trying, so starting it again brings the viewer back
        // without a click.
        this.handlers.onStatus("bridge lost — reconnecting…", false, true);
        this.retry = setTimeout(() => {
          this.retry = null;
          if (this.wantOpen) this.open(true);
        }, RETRY_MS);
      } else {
        // The very first attempt failed: that is an answer to the user's
        // click, not something to retry behind their back.
        this.wantOpen = false;
        this.handlers.onStatus("error — is the bridge running?", false, false);
      }
    };
    // A failed connection fires error THEN close; close reports it.
    ws.onerror = () => {};
    ws.onmessage = (ev) => {
      if (this.ws === ws) this.onMessage(ev.data as string | ArrayBuffer);
    };
  }

  private onMessage(data: string | ArrayBuffer): void {
    if (typeof data !== "string") {
      const frame = decodeRamFrame(data);
      if (!frame) return; // not ours
      try {
        this.frames.take(frame);
      } finally {
        // Whatever became of it, it has been dealt with: without this the
        // bridge would wait for ever.
        this.send({ type: "ack", seq: frame.seq });
      }
      return;
    }
    let msg: ServerMessage;
    try {
      msg = JSON.parse(data) as ServerMessage;
    } catch {
      return; // not ours
    }
    if (msg.type === "bridge") {
      this.handlers.onBridge?.(msg.attached, msg.detail);
    } else if (msg.type === "walls") {
      this.handlers.onWalls?.(msg);
    } else if (msg.type === "teleport") {
      this.handlers.onTeleport?.(msg);
    } else if (msg.type === "rom") {
      const bytes = msg.base64 ? new Uint8Array(base64ToArrayBuffer(msg.base64)) : null;
      this.handlers.onRom?.(
        msg.offset,
        msg.length,
        bytes && bytes.length === msg.length ? bytes : null,
      );
    }
  }

  send(msg: ClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
