import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Screenshots, serveScreenshots, shotName } from "./screenshots";
import { SHOTS_PATH, SHOTS_PICK_PATH, SHOTS_SAVE_PATH, type ShotsStatus } from "../../src/net/screenshots";
import { UPDATE_HEADER } from "../../src/net/update";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
const AT = new Date(2026, 11, 23, 4, 5, 6);

let dir: string;
let picked: string | null;
let shots: Screenshots;
let server: http.Server;
let base: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "shots-"));
  picked = null;
  shots = new Screenshots({
    settingsFile: path.join(dir, "data", "settings.json"),
    defaultFolder: path.join(dir, "default"),
    pick: async () => picked,
    open: () => {},
  });
  server = http.createServer((req, res) => {
    if (!serveScreenshots(shots, req, res)) res.writeHead(404).end();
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

describe("shotName", () => {
  it("keeps the level's name and adds the time", () => {
    expect(shotName("BOB-OMB BATTLEFIELD", AT)).toBe("BOB-OMB BATTLEFIELD 2026-12-23 04.05.06");
  });
  it("can't leave the folder or break a file name", () => {
    expect(shotName("..\\..\\x/<y>:|?*\0", AT)).toBe("x y 2026-12-23 04.05.06");
    expect(shotName("", AT)).toBe("Screenshot 2026-12-23 04.05.06");
  });
});

describe("Screenshots", () => {
  it("makes the folder, and never overwrites", () => {
    expect(shots.save(PNG, "A", AT)).toBe("A 2026-12-23 04.05.06.png");
    expect(shots.save(PNG, "A", AT)).toBe("A 2026-12-23 04.05.06 (2).png");
    expect(fs.readdirSync(path.join(dir, "default"))).toHaveLength(2);
  });
  it("remembers the folder that was picked, and keeps it on cancel", async () => {
    picked = path.join(dir, "mine");
    await shots.pick();
    expect(shots.folder).toBe(picked);
    picked = null;
    await shots.pick();
    expect(shots.folder).toBe(path.join(dir, "mine"));
  });
});

describe("serveScreenshots", () => {
  it("saves what our page sends", async () => {
    const s = (await (await post(`${SHOTS_SAVE_PATH}?name=Lvl`, PNG)).json()) as ShotsStatus;
    expect(s.saved).toMatch(/^Lvl .*\.png$/);
    expect(fs.readFileSync(path.join(s.folder, s.saved!))).toEqual(PNG);
  });
  it("saves nothing but pictures", async () => {
    const s = (await (await post(SHOTS_SAVE_PATH, Buffer.from("MZ not a picture"))).json()) as ShotsStatus;
    expect(s.error).toBeTruthy();
    expect(fs.existsSync(path.join(dir, "default"))).toBe(false);
  });
  it("turns every other page away", async () => {
    for (const p of [SHOTS_PATH, SHOTS_SAVE_PATH, SHOTS_PICK_PATH]) {
      expect((await post(p, PNG, { origin: "https://evil.example" })).status).toBe(403);
      expect((await post(p, PNG, { [UPDATE_HEADER]: "" })).status).toBe(403);
      expect((await fetch(base + p)).status).toBe(403);
    }
  });
});
