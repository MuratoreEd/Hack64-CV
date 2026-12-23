import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { RomFiles, serveRomFiles } from "./romFile";
import { ROM_ID_HEADER, ROM_NAME_HEADER, ROM_OPEN_PATH, ROM_READY_PATH, ROM_SAVE_PATH, changedRomName } from "../../src/net/romFile";
import { UPDATE_HEADER } from "../../src/net/update";

const rom = (fill: number): Buffer => {
  const b = Buffer.alloc(0x2000, fill);
  b.writeUInt32BE(0x80371240, 0);
  return b;
};
let dir: string;
let picked: string | null;
let roms: RomFiles;
let server: http.Server;
let base: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "roms-"));
  picked = path.join(dir, "Héll 2.0.z64");
  fs.writeFileSync(picked, rom(1));
  roms = new RomFiles(async () => picked);
  server = http.createServer((req, res) => {
    if (!serveRomFiles(roms, req, res)) res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});
const post = (url: string, body?: Buffer, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(base + url, { method: "POST", body: body && new Uint8Array(body), headers: { origin: base, [UPDATE_HEADER]: "1", ...headers } });
const read = (name: string): Buffer => fs.readFileSync(path.join(dir, name));

describe("changedRomName", () => {
  it("doesn't pile up", () => {
    expect(changedRomName("a.b.n64")).toBe("a.b (new textures).z64");
    expect(changedRomName("a (new textures).z64", 2)).toBe("a (new textures 2).z64");
    expect(changedRomName("a (new textures 2).z64")).toBe("a (new textures).z64");
  });
});

describe("RomFiles", () => {
  it("saves next to the original, always to the same file", async () => {
    const { id } = (await roms.open())!;
    for (const fill of [2, 3, 4]) expect(roms.save(id, rom(fill))).toBe("Héll 2.0 (new textures).z64");
    expect(fs.readdirSync(dir).sort()).toEqual(["Héll 2.0 (new textures).z64", "Héll 2.0.z64"]);
    expect(read("Héll 2.0 (new textures).z64").equals(rom(4))).toBe(true);
    expect(read("Héll 2.0.z64").equals(rom(1))).toBe(true);
  });

  it("never writes to a file that was there before, nor to the one opened", async () => {
    roms.save((await roms.open())!.id, rom(2));
    // The same ROM again, then the changed one itself.
    expect(roms.save((await roms.open())!.id, rom(3))).toBe("Héll 2.0 (new textures 2).z64");
    picked = path.join(dir, "Héll 2.0 (new textures).z64");
    expect(roms.save((await roms.open())!.id, rom(4))).toBe("Héll 2.0 (new textures 3).z64");
    expect(read("Héll 2.0 (new textures).z64").equals(rom(2))).toBe(true);
  });

  it("leaves nothing behind when it can't save", async () => {
    const { id } = (await roms.open())!;
    expect(() => roms.save(id, Buffer.from("no"))).toThrow(/isn't a ROM/);
    expect(() => roms.save(7, rom(2))).toThrow(/opened again/);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });
});

describe("serveRomFiles", () => {
  it("hands over the picked ROM and saves the changed one", async () => {
    expect(await (await post(ROM_READY_PATH)).json()).toEqual({});
    const res = await post(ROM_OPEN_PATH);
    expect(decodeURIComponent(res.headers.get(ROM_NAME_HEADER)!)).toBe("Héll 2.0.z64");
    expect(Buffer.from(await res.arrayBuffer()).equals(rom(1))).toBe(true);
    const saved = await post(`${ROM_SAVE_PATH}?id=${res.headers.get(ROM_ID_HEADER)}`, rom(9));
    expect(await saved.json()).toEqual({ saved: "Héll 2.0 (new textures).z64" });
    expect(read("Héll 2.0 (new textures).z64").equals(rom(9))).toBe(true);
  });

  it("answers a cancelled dialog, and turns other pages away", async () => {
    picked = null;
    expect((await post(ROM_OPEN_PATH)).status).toBe(204);
    expect((await post(ROM_OPEN_PATH, undefined, { origin: "https://example.com" })).status).toBe(403);
    expect(await (await post(ROM_SAVE_PATH, rom(1))).json()).toHaveProperty("error");
  });
});
