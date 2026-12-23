import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  GITHUB,
  Updater,
  besides,
  download,
  isNewer,
  parseRelease,
  selfCheck,
  selfCheckLine,
  serveUpdate,
  swap,
  type Release,
  type UpdaterOptions,
} from "./update";
import { UPDATE_CHECK_PATH, UPDATE_INSTALL_PATH, UPDATE_PATH } from "../../src/net/update";
import { updateNotice } from "../../src/viewer/updatePanel";

const NEW = Buffer.from("the new exe ".repeat(20_000));
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

let dir: string;
let exe: string;
let server: http.Server;
let base: string;
/** What the pretend GitHub does. */
let api: { status: number; body: unknown };
let file: (res: http.ServerResponse) => void;
let asked: number;

const release = (over: object = {}, asset: object = {}): object => ({
  tag_name: "v1.6.0",
  html_url: "https://github.com/MuratoreEd/Hack64-CV/releases/tag/v1.6.0",
  body: "New things",
  draft: false,
  prerelease: false,
  assets: [
    {
      name: "Hack64CV.exe",
      size: NEW.length,
      digest: `sha256:${sha(NEW)}`,
      browser_download_url: `${base}/dl/v1.6.0/Hack64CV.exe`,
      ...asset,
    },
  ],
  ...over,
});
const source = () => ({ api: `${base}/latest`, downloads: [`${base}/dl/`], assets: ["Scry64.exe", "Hack64CV.exe"] });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hack64cv-update-"));
  exe = path.join(dir, "Hack64CV.exe");
  fs.writeFileSync(exe, "the old exe");
  asked = 0;
  file = (res) => res.end(NEW);
  server = http.createServer((req, res) => {
    if (req.url === "/latest") {
      asked++;
      res.writeHead(api.status, { "content-type": "application/json" });
      res.end(JSON.stringify(api.body));
    } else file(res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = { status: 200, body: release() };
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const make = (over: Partial<UpdaterOptions> = {}) => {
  const calls: string[] = [];
  const updater = new Updater({
    version: "1.5.0",
    exe,
    source: source(),
    launch: () => (calls.push("launch"), true),
    quit: () => void calls.push("quit"),
    tryOut: async () => void calls.push("tryOut"),
    restartDelayMs: 0,
    ...over,
  });
  return { updater, calls };
};
/** The old exe is in place and nothing was left lying about. */
const untouched = (): void => {
  expect(fs.readdirSync(dir)).toEqual(["Hack64CV.exe"]);
  expect(fs.readFileSync(exe, "utf8")).toBe("the old exe");
};

describe("isNewer", () => {
  it("compares numbers, not text", () => {
    expect(isNewer("1.10.0", "1.9.9")).toBe(true);
    expect(isNewer("v2.0.0", "1.9.9")).toBe(true);
    expect(isNewer("1.5.0", "1.5.0")).toBe(false);
    expect(isNewer("1.4.9", "1.5.0")).toBe(false);
    expect(isNewer("1.6.0-beta", "1.5.0")).toBe(false);
  });
});

describe("parseRelease", () => {
  it("reads GitHub's answer", () => {
    expect(parseRelease(release(), source())).toMatchObject({ version: "1.6.0", size: NEW.length, sha256: sha(NEW) });
  });
  it("refuses what can't be installed safely", () => {
    const bad: unknown[] = [
      null,
      "text",
      {},
      release({ draft: true }),
      release({ prerelease: true }),
      release({ tag_name: "nightly" }),
      release({ assets: [] }),
      release({}, { name: "Other.exe" }),
      release({}, { digest: null }),
      release({}, { digest: "md5:abc" }),
      release({}, { size: 0 }),
      release({}, { size: 1e12 }),
      release({}, { browser_download_url: "https://evil.example/Hack64CV.exe" }),
    ];
    for (const b of bad) expect(parseRelease(b, source())).toBeNull();
  });
  it("only ever takes files from this project's releases, over https", () => {
    expect(GITHUB.api).toBe("https://api.github.com/repositories/1304610080/releases/latest");
    for (const from of GITHUB.downloads) {
      expect(from).toMatch(/^https:\/\/github\.com\/MuratoreEd\/(Scry64|Hack64-CV)\/releases\/download\/$/);
    }
  });
  it("takes the file under the new name or the old", () => {
    const { assets } = release() as { assets: { name: string; browser_download_url: string }[] };
    const renamed = { ...assets[0], name: "Scry64.exe", browser_download_url: `${base}/dl/v1.6.0/Scry64.exe` };
    expect(parseRelease(release({ assets: [assets[0], renamed] }), source())?.url).toMatch(/Scry64\.exe$/);
    expect(parseRelease(release({ assets: [renamed] }), source())?.url).toMatch(/Scry64\.exe$/);
    expect(parseRelease(release(), source())?.url).toMatch(/Hack64CV\.exe$/);
  });
  it("still answers the way copies named Hack64 CV expect", () => {
    expect(selfCheckLine("1.9.0")).toBe("hack64cv 1.9.0 ok");
  });
});

describe("Updater", () => {
  it("installs a newer release and keeps the old exe", async () => {
    const { updater, calls } = make();
    await updater.check();
    expect(updater.status).toMatchObject({ phase: "available", version: "1.6.0", notes: "New things" });
    await updater.install();
    expect(calls).toEqual(["tryOut", "launch", "quit"]);
    expect(fs.readFileSync(exe).equals(NEW)).toBe(true);
    expect(fs.readFileSync(besides(exe).previous, "utf8")).toBe("the old exe");
    expect(fs.existsSync(besides(exe).next)).toBe(false);
  });

  it("asks once for many tabs, and says nothing when this is the newest", async () => {
    api.body = release({ tag_name: "v1.5.0" });
    const { updater } = make();
    await Promise.all([updater.check(), updater.check()]);
    await updater.check();
    expect(asked).toBe(1);
    expect(updater.status.phase).toBe("current");
    await updater.check(Date.now() + 2 * 60 * 60 * 1000);
    expect(asked).toBe(2);
  });

  it("stays quiet when GitHub doesn't answer, and asks again next time", async () => {
    api.status = 403;
    const { updater } = make();
    await updater.check();
    expect(updater.status).toMatchObject({ phase: "idle", detail: "" });
    api.status = 200;
    await updater.check();
    expect(updater.status.phase).toBe("available");
  });

  it("does nothing when told to install without a release", async () => {
    const { updater, calls } = make();
    await updater.install();
    expect(calls).toEqual([]);
    untouched();
  });

  it("changes nothing when the download is cut off, altered or missing, and can try again", async () => {
    const { updater, calls } = make();
    await updater.check();
    const broken: ((res: http.ServerResponse) => void)[] = [
      (res) => {
        res.writeHead(200, { "content-length": NEW.length });
        res.write(NEW.subarray(0, 1000));
        setTimeout(() => res.destroy(), 20);
      },
      (res) => res.end(NEW.subarray(0, 1000)),
      (res) => res.end(Buffer.from(NEW).fill(0, 5, 6)),
      (res) => res.end(Buffer.concat([NEW, NEW])),
      (res) => res.writeHead(404).end(),
    ];
    for (const b of broken) {
      file = b;
      await updater.install();
      expect(updater.status.phase).toBe("failed");
      expect(updater.status.detail).not.toBe("");
      untouched();
    }
    expect(calls).toEqual([]);
    file = (res) => res.end(NEW);
    await updater.install();
    expect(calls).toEqual(["tryOut", "launch", "quit"]);
  });

  it("changes nothing when the new exe doesn't run", async () => {
    const { updater, calls } = make({ tryOut: () => Promise.reject(new Error("blocked")) });
    await updater.check();
    await updater.install();
    expect(updater.status.phase).toBe("failed");
    expect(calls).toEqual([]);
    untouched();
  });

  it("puts the old exe back when the new one can't be started", async () => {
    const { updater, calls } = make({ launch: () => false });
    await updater.check();
    await updater.install();
    expect(updater.status.phase).toBe("failed");
    expect(calls).toEqual(["tryOut"]);
    untouched();
  });

  it("leaves no half download when the program is closed", async () => {
    file = (res) => {
      res.writeHead(200, { "content-length": NEW.length });
      res.write(NEW.subarray(0, 1000));
    };
    const { updater } = make();
    await updater.check();
    const over = updater.install();
    while (updater.status.received === 0) await new Promise((r) => setTimeout(r, 5));
    updater.stop();
    await over;
    untouched();
  });
});

describe("download", () => {
  it("gives up on one that stalls", async () => {
    file = (res) => {
      res.writeHead(200, { "content-length": NEW.length });
      res.write(NEW.subarray(0, 1000));
    };
    const dest = besides(exe).next;
    const r = parseRelease(release(), source()) as Release;
    await expect(download(r, dest, () => {}, new AbortController().signal, 100)).rejects.toThrow();
    untouched();
  });
});

describe("selfCheck", () => {
  it("says so when the file isn't a program, or is one that says something else", async () => {
    await expect(selfCheck(exe, "1.6.0")).rejects.toThrow(/didn't start on this PC/);
    await expect(selfCheck(process.execPath, "1.6.0")).rejects.toThrow(/didn't start on this PC/);
  });
});

describe("swap", () => {
  it("replaces an earlier backup, and undoes itself when the new file is missing", async () => {
    const { next, previous } = besides(exe);
    fs.writeFileSync(previous, "older still");
    await expect(swap(exe, next, previous)).rejects.toThrow();
    untouched();
  });
});

describe("serveUpdate", () => {
  /** node:http, because fetch won't let Origin and Host be set. */
  const call = (port: number, method: string, url: string, headers: http.OutgoingHttpHeaders): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: url, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });

  it("takes orders from the viewer's own page only", async () => {
    const { updater } = make();
    const own = http.createServer((req, res) => {
      if (!serveUpdate(updater, req, res)) res.writeHead(404).end();
    });
    await new Promise<void>((r) => own.listen(0, "127.0.0.1", r));
    const { port } = own.address() as AddressInfo;
    const host = `localhost:${port}`;
    const ours = { host, origin: `http://${host}`, "x-hack64cv": "1" };
    try {
      const refused: http.OutgoingHttpHeaders[] = [
        { ...ours, origin: "https://evil.example" },
        { ...ours, origin: "null" },
        { ...ours, origin: "http://localhost:5173" },
        { ...ours, host: `evil.example:${port}`, origin: `http://evil.example:${port}` }, // rebinding
        { host, origin: `http://${host}` }, // no header: a form could send this
        { host, "x-hack64cv": "1" },
      ];
      for (const h of refused) {
        expect(await call(port, "POST", UPDATE_CHECK_PATH, h)).toBe(403);
        expect(await call(port, "POST", UPDATE_INSTALL_PATH, h)).toBe(403);
      }
      expect(await call(port, "GET", UPDATE_INSTALL_PATH, ours)).toBe(403);
      expect(asked).toBe(0);
      expect(await call(port, "GET", UPDATE_PATH, { host })).toBe(200);
      expect(await call(port, "POST", UPDATE_CHECK_PATH, ours)).toBe(200);
      expect(updater.status.phase).toBe("available");
      expect(await call(port, "GET", "/other", ours)).toBe(404);
    } finally {
      own.close();
    }
  });
});

describe("updateNotice", () => {
  it("shows nothing unless there is something to do or see", async () => {
    const { updater } = make();
    expect(updateNotice(updater.status)).toBeNull();
    await updater.check();
    expect(updateNotice(updater.status)?.text).toContain("1.6.0");
    expect(updateNotice({ ...updater.status, phase: "downloading", received: 1, size: 2 })?.progress).toBe(0.5);
    expect(updateNotice({ ...updater.status, phase: "failed", detail: "Why." })).toMatchObject({ error: true, button: "Try again" });
    expect(updateNotice({ ...updater.status, phase: "current" })).toBeNull();
  });
});
