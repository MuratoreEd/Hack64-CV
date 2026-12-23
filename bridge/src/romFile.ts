// Opens the ROM the user picks for the viewer, and saves the changed ROM next
// to it: one new file, brought up to date by every further save. The file that
// was opened, and any other that was there before, is never written to.

import type http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {
  ROM_ID_HEADER,
  ROM_NAME_HEADER,
  ROM_OPEN_PATH,
  ROM_READY_PATH,
  ROM_SAVE_PATH,
  changedRomName,
  type RomFileStatus,
} from "../../src/net/romFile.js";
import { readBody } from "./screenshots.js";
import { fromOurPage } from "./update.js";

/** An N64 cartridge holds 64 MB at most. */
const MAX_BYTES = 64 * 1024 * 1024;
const Z64 = 0x80371240;

export class RomFiles {
  private picking = false;
  /** The ROMs opened so far, and the file each one's changes went to. */
  private readonly opened: { file: string; saved: string | null }[] = [];

  /** `pick`: ask the user for a ROM file; null = they cancelled. */
  constructor(private readonly pick: () => Promise<string | null>) {}

  async open(): Promise<{ id: number; name: string; bytes: Buffer } | null> {
    if (this.picking) return null;
    this.picking = true;
    try {
      const file = await this.pick();
      if (!file) return null;
      if ((await fs.promises.stat(file)).size > MAX_BYTES) throw new Error("the file is too large for an N64 ROM");
      const bytes = await fs.promises.readFile(file);
      return { id: this.opened.push({ file, saved: null }) - 1, name: path.basename(file), bytes };
    } finally {
      this.picking = false;
    }
  }

  /** Returns the name of the file written. */
  save(id: number, rom: Buffer): string {
    const from = this.opened[id];
    if (!from) throw new Error("the ROM has to be opened again first");
    if (rom.length < 0x1000 || rom.readUInt32BE(0) !== Z64) throw new Error("that isn't a ROM");
    const folder = path.dirname(from.file);
    let { saved } = from;
    // Reserve a name nothing has yet.
    for (let n = 1; !saved; n++) {
      const file = path.join(folder, changedRomName(path.basename(from.file), n));
      try {
        fs.writeFileSync(file, "", { flag: "wx" });
        saved = file;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 999) throw err;
      }
    }
    // Written aside first: a full disk mustn't leave half a ROM.
    const part = `${saved}.part`;
    try {
      fs.writeFileSync(part, rom);
      fs.renameSync(part, saved);
    } catch (err) {
      fs.rmSync(part, { force: true });
      if (!from.saved) fs.rmSync(saved, { force: true });
      throw err;
    }
    from.saved = saved;
    return path.basename(saved);
  }
}

function reason(err: unknown): string {
  const { code, message } = err as NodeJS.ErrnoException;
  if (code === "ENOENT") return "the ROM's folder isn't there anymore";
  if (code === "EACCES" || code === "EPERM" || code === "EBUSY") {
    return "Windows doesn't allow it; the file may be open in another program, or its folder protected";
  }
  if (code === "ENOSPC") return "the disk is full";
  return message;
}

/** Answer the viewer's requests about ROM files. False = not one of them. */
export function serveRomFiles(roms: RomFiles, req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const what = url.pathname;
  if (![ROM_READY_PATH, ROM_OPEN_PATH, ROM_SAVE_PATH].includes(what)) return false;
  if (req.method !== "POST" || !fromOurPage(req)) {
    res.writeHead(403).end();
    return true;
  }
  const say = (status: RomFileStatus): void => {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(status));
  };
  const act = async (): Promise<void> => {
    if (what === ROM_READY_PATH) return say({});
    if (what === ROM_SAVE_PATH) {
      const id = Number(url.searchParams.get("id") ?? NaN);
      return say({ saved: roms.save(id, await readBody(req, MAX_BYTES, "the ROM is too large")) });
    }
    const rom = await roms.open();
    if (!rom) return void res.writeHead(204).end();
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
      [ROM_ID_HEADER]: String(rom.id),
      [ROM_NAME_HEADER]: encodeURIComponent(rom.name),
    });
    res.end(rom.bytes);
  };
  void act().catch((err: unknown) => say({ error: reason(err) }));
  return true;
}
