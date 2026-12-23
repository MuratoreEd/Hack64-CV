// Screenshots, saved straight into a folder of the user's choice. The page
// sends a picture and a name for it; which folder it goes to is only ever
// chosen in Windows' own folder picker, and nothing is ever overwritten.

import type http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {
  SHOTS_OPEN_PATH,
  SHOTS_PATH,
  SHOTS_PICK_PATH,
  SHOTS_SAVE_PATH,
  type ShotsStatus,
} from "../../src/net/screenshots.js";
import { fromOurPage } from "./update.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A 4K picture is some 20 MB at worst. */
const MAX_BYTES = 64 * 1024 * 1024;

export interface ShotsOptions {
  /** Where the choice of folder is kept. */
  settingsFile: string;
  defaultFolder: string;
  /** Ask the user for a folder; null = they cancelled. */
  pick(current: string): Promise<string | null>;
  /** Show a folder in Explorer. */
  open(folder: string): void;
}

/** `name 2026-12-23 14.05.09`, without anything a file name can't have. */
export function shotName(name: string, at: Date): string {
  const clean = name
    .replace(/[^\p{L}\p{N} '!,()_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();
  const two = (n: number): string => String(n).padStart(2, "0");
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(two).join(".");
  return `${clean || "Screenshot"} ${date} ${time}`;
}

export class Screenshots {
  private picking = false;

  constructor(private readonly o: ShotsOptions) {}

  get folder(): string {
    try {
      const { screenshotFolder } = JSON.parse(fs.readFileSync(this.o.settingsFile, "utf8")) as Record<string, unknown>;
      if (typeof screenshotFolder === "string" && path.isAbsolute(screenshotFolder)) return screenshotFolder;
    } catch {
      // never chosen
    }
    return this.o.defaultFolder;
  }

  save(png: Buffer, name: string, at = new Date()): string {
    if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("that isn't a picture");
    const { folder } = this;
    fs.mkdirSync(folder, { recursive: true });
    const base = shotName(name, at);
    for (let n = 1; ; n++) {
      const file = n === 1 ? `${base}.png` : `${base} (${n}).png`;
      try {
        fs.writeFileSync(path.join(folder, file), png, { flag: "wx" });
        return file;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 99) throw err;
      }
    }
  }

  async pick(): Promise<void> {
    if (this.picking) return;
    this.picking = true;
    try {
      const folder = await this.o.pick(this.folder);
      if (!folder) return;
      fs.mkdirSync(path.dirname(this.o.settingsFile), { recursive: true });
      fs.writeFileSync(this.o.settingsFile, JSON.stringify({ screenshotFolder: folder }, null, 2));
    } finally {
      this.picking = false;
    }
  }

  open(): void {
    fs.mkdirSync(this.folder, { recursive: true });
    this.o.open(this.folder);
  }
}

export function readBody(
  req: http.IncomingMessage,
  max = MAX_BYTES,
  tooLarge = "the picture is too large",
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (part: Buffer) => {
      size += part.length;
      if (size <= max) parts.push(part);
      else {
        parts.length = 0;
        reject(new Error(tooLarge));
      }
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

function reason(err: unknown): string {
  const { code, message } = err as NodeJS.ErrnoException;
  if (code === "ENOENT" || code === "ENOTDIR") return "the folder isn't there";
  if (code === "EACCES" || code === "EPERM") return "Windows doesn't allow writing to that folder";
  if (code === "ENOSPC") return "the disk is full";
  return message;
}

/** Answer the viewer's screenshot requests. False = not one of them. */
export function serveScreenshots(shots: Screenshots, req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const what = url.pathname;
  if (![SHOTS_PATH, SHOTS_SAVE_PATH, SHOTS_PICK_PATH, SHOTS_OPEN_PATH].includes(what)) return false;
  if (req.method !== "POST" || !fromOurPage(req)) {
    res.writeHead(403).end();
    return true;
  }
  const act = async (): Promise<Partial<ShotsStatus>> => {
    if (what === SHOTS_SAVE_PATH) return { saved: shots.save(await readBody(req), url.searchParams.get("name") ?? "") };
    if (what === SHOTS_PICK_PATH) await shots.pick();
    if (what === SHOTS_OPEN_PATH) shots.open();
    return {};
  };
  void act()
    .catch((err: unknown) => ({ error: reason(err) }))
    .then((result) => {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ folder: shots.folder, ...result } satisfies ShotsStatus));
    });
  return true;
}
