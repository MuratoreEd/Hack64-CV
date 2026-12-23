// Updating the public exe from its GitHub releases: ask which is the newest,
// download it, make sure it is what GitHub says it is and that it runs, put it
// where the running one is, start it.
//
//   - Nothing is asked unless the viewer says so (its "Check for updates"
//     setting), and nothing is installed without a click.
//   - The running exe can't be overwritten, but Windows does let it be
//     renamed: it stays next to the new one as "<name>-previous.exe".
//   - Until that rename everything happens in a file of its own, so a download
//     that breaks off or a release that doesn't run changes nothing.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { isAllowedOrigin } from "../../src/net/origin.js";
import {
  UPDATE_CHECK_PATH,
  UPDATE_HEADER,
  UPDATE_INSTALL_PATH,
  UPDATE_PATH,
  type UpdateStatus,
} from "../../src/net/update.js";

export interface ReleaseSource {
  /** Answers with the newest release (never a draft or a prerelease). */
  api: string;
  /** Where a release's files must come from: any of these. */
  downloads: string[];
  /** The file to take from it: the first of these it has. */
  assets: string[];
}

/** The repository goes by its number, which stays when it is renamed. Copies
 * up to 1.8.0 (Hack64 CV) go by its old name, and refuse files from any other:
 * don't rename it without leaving them a release there (README.md). */
export const GITHUB: ReleaseSource = {
  api: "https://api.github.com/repositories/1304610080/releases/latest",
  downloads: [
    "https://github.com/MuratoreEd/Scry64/releases/download/",
    "https://github.com/MuratoreEd/Hack64-CV/releases/download/",
  ],
  assets: ["Scry64.exe", "Hack64CV.exe"],
};

/** Run with this, the exe says which version it is and ends: how a download
 * is tried out before it replaces anything. */
export const SELF_CHECK_ARG = "--self-check";
/** Copies from before the app was called Scry wait for exactly this: it keeps
 * the old name for good. */
export const selfCheckLine = (version: string): string => `hack64cv ${version} ok`;

const CHECK_TIMEOUT_MS = 10_000;
/** An answer is good for this long: every tab that opens asks. */
const CHECK_AGAIN_MS = 60 * 60 * 1000;
/** A download that brings nothing for this long has died. */
const STALL_MS = 30_000;
/** Starting 90 MB nobody has seen before: virus scanners take their time. */
const SELF_CHECK_MS = 90_000;
/** The viewer polls: let it see "restarting" before the server goes away. */
const RESTART_DELAY_MS = 1500;
const MAX_SIZE = 500 * 1024 * 1024;
const MAX_NOTES = 20_000;

export interface Release {
  version: string;
  notes: string;
  page: string;
  url: string;
  size: number;
  sha256: string;
}

function versionParts(text: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return m ? m.slice(1).map(Number) : null;
}

/** Is version `a` newer than `b`? False when either isn't one. */
export function isNewer(a: string, b: string): boolean {
  const x = versionParts(a);
  const y = versionParts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** GitHub's description of a release, if it is one we could install: null if
 * it lacks our file, or the checksum to hold the download against. */
export function parseRelease(json: unknown, source: ReleaseSource): Release | null {
  const r = json as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || r.draft === true || r.prerelease === true) return null;
  const parts = typeof r.tag_name === "string" ? versionParts(r.tag_name) : null;
  if (!parts || !Array.isArray(r.assets)) return null;
  const files = r.assets as (Record<string, unknown> | null)[];
  const a = source.assets.map((name) => files.find((x) => x?.name === name)).find((x) => x);
  if (!a) return null;
  const { browser_download_url: url, size, digest } = a;
  const sha = typeof digest === "string" ? /^sha256:([0-9a-f]{64})$/i.exec(digest) : null;
  if (typeof url !== "string" || !source.downloads.some((from) => url.startsWith(from)) || !sha) return null;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_SIZE) return null;
  return {
    version: parts.join("."),
    notes: typeof r.body === "string" ? r.body.slice(0, MAX_NOTES) : "",
    page: typeof r.html_url === "string" && r.html_url.startsWith("https://github.com/") ? r.html_url : "",
    url,
    size,
    sha256: sha[1].toLowerCase(),
  };
}

/** Something to tell the user as it is. */
class UpdateError extends Error {}

function explain(err: unknown): string {
  if (err instanceof UpdateError) return err.message;
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "EBUSY") {
    return "Windows didn't allow replacing the file in its folder. Move the exe somewhere else, or download the new one by hand.";
  }
  if (code === "ENOSPC") return "The disk is full.";
  return "The download didn't work. Check your internet connection and try again.";
}

/** Fetch the release into `dest`: exactly the bytes GitHub has, or throw. */
export async function download(
  release: Release,
  dest: string,
  onProgress: (received: number) => void,
  signal: AbortSignal,
  stallMs = STALL_MS,
): Promise<void> {
  // Opened first: a folder that can't be written to is no reason to download.
  const fd = fs.openSync(dest, "w");
  let whole = false;
  const stalled = new AbortController();
  let timer = setTimeout(() => stalled.abort(), stallMs);
  try {
    const res = await fetch(release.url, {
      headers: { "user-agent": "Scry" },
      signal: AbortSignal.any([signal, stalled.signal]),
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const hash = createHash("sha256");
    let received = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), stallMs);
      received += chunk.length;
      if (received > release.size) break;
      hash.update(chunk);
      for (let at = 0; at < chunk.length; ) at += fs.writeSync(fd, chunk, at);
      onProgress(received);
    }
    if (received !== release.size || hash.digest("hex") !== release.sha256) {
      throw new UpdateError("The download didn't arrive in one piece. Try again.");
    }
    whole = true;
  } finally {
    clearTimeout(timer);
    fs.closeSync(fd);
    if (!whole) fs.rmSync(dest, { force: true });
  }
}

/** Does the downloaded exe start, and is it the version it was offered as? */
export function selfCheck(exe: string, version: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // (Throws, rather than calling back, for a file Windows can't run at all.)
    execFile(
      exe,
      [SELF_CHECK_ARG],
      { timeout: SELF_CHECK_MS, windowsHide: true },
      (err, stdout) => {
        if (!err && String(stdout).trim() === selfCheckLine(version)) resolve();
        else reject(err ?? new Error(`it said "${String(stdout).slice(0, 100)}"`));
      },
    );
  }).catch((err: Error) => {
    console.log(`The new version didn't run: ${err.message}`);
    throw new UpdateError("The new version didn't start on this PC (an antivirus may have stopped it).");
  });
}

/** Rename, giving a virus scanner that is still holding the file a moment. */
async function rename(from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (tries >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/** The files next to `exe` that an update uses. */
export function besides(exe: string): { next: string; previous: string } {
  const base = path.join(path.dirname(exe), path.basename(exe, path.extname(exe)));
  return { next: `${base}-new.exe`, previous: `${base}-previous.exe` };
}

/** Put `next` in `exe`'s place, keeping what was there as `previous`. All or
 * nothing: on an error `exe` is what it was. */
export async function swap(exe: string, next: string, previous: string): Promise<void> {
  fs.rmSync(previous, { force: true });
  await rename(exe, previous);
  try {
    await rename(next, exe);
  } catch (err) {
    await rename(previous, exe);
    throw err;
  }
}

export interface UpdaterOptions {
  /** This version, and the file it runs from. */
  version: string;
  exe: string;
  source?: ReleaseSource;
  /** Start the new exe, which waits for this one to be gone. False = it
   * didn't start. */
  launch(exe: string): boolean;
  /** End this program. */
  quit(): void;
  /** For tests. */
  tryOut?: (exe: string, version: string) => Promise<void>;
  restartDelayMs?: number;
}

export class Updater {
  private release: Release | null = null;
  private phase: UpdateStatus["phase"] = "idle";
  private received = 0;
  private detail = "";
  private checkedAt = 0;
  private checking: Promise<void> | null = null;
  private stopping = new AbortController();

  constructor(private o: UpdaterOptions) {}

  get status(): UpdateStatus {
    const r = this.release;
    return {
      phase: this.phase,
      version: r?.version ?? "",
      notes: r?.notes ?? "",
      page: r?.page ?? "",
      size: r?.size ?? 0,
      received: this.received,
      detail: this.detail,
    };
  }

  /** Ask for the newest release, unless that was done lately. Never throws:
   * being offline is nothing to bother anyone with. */
  check(now = Date.now()): Promise<void> {
    if (this.checking) return this.checking;
    const settled = this.phase === "current" || this.phase === "available";
    if (this.phase !== "idle" && !(settled && now - this.checkedAt >= CHECK_AGAIN_MS)) {
      return Promise.resolve();
    }
    this.phase = "checking";
    this.checking = this.ask().then((release) => {
      this.checking = null;
      this.release = release && isNewer(release.version, this.o.version) ? release : null;
      this.phase = this.release ? "available" : release ? "current" : "idle";
      if (release) this.checkedAt = now;
    });
    return this.checking;
  }

  private async ask(): Promise<Release | null> {
    const source = this.o.source ?? GITHUB;
    try {
      const res = await fetch(source.api, {
        headers: { "user-agent": "Scry", accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      return res.ok ? parseRelease(await res.json(), source) : null;
    } catch {
      return null;
    }
  }

  /** Install the release found. Resolves when it is over, one way or another
   * (see `status`); ignored unless there is one waiting. */
  async install(): Promise<void> {
    const release = this.release;
    if (!release || (this.phase !== "available" && this.phase !== "failed")) return;
    const { exe } = this.o;
    const { next, previous } = besides(exe);
    this.phase = "downloading";
    this.received = 0;
    this.detail = "";
    console.log(`Downloading v${release.version}...`);
    try {
      await download(release, next, (n) => (this.received = n), this.stopping.signal);
      this.phase = "installing";
      try {
        await (this.o.tryOut ?? selfCheck)(next, release.version);
        if (this.stopping.signal.aborted) throw new Error("closing");
        await swap(exe, next, previous);
      } catch (err) {
        fs.rmSync(next, { force: true });
        throw err;
      }
      this.phase = "restarting";
      console.log(`Restarting as v${release.version}...`);
      await new Promise((r) => setTimeout(r, this.o.restartDelayMs ?? RESTART_DELAY_MS));
      if (!this.o.launch(exe)) {
        await rename(exe, next);
        await rename(previous, exe);
        fs.rmSync(next, { force: true });
        throw new UpdateError("The new version didn't start, so this one was put back.");
      }
      this.o.quit();
    } catch (err) {
      this.phase = "failed";
      this.detail = explain(err);
      console.log(`Update failed: ${this.detail} (${(err as Error).message})`);
    }
  }

  /** The program is ending: leave no half-finished download behind. */
  stop(): void {
    this.stopping.abort();
    if (this.phase !== "downloading") return;
    try {
      fs.rmSync(besides(this.o.exe).next, { force: true });
    } catch {
      // still open; the next update writes over it
    }
  }
}

/** Is this request from the viewer's own page? Any site open in the browser
 * can send a POST to localhost; none can put our address in Origin, and one
 * that points its own name at 127.0.0.1 shows up as that name. */
export function fromOurPage(req: http.IncomingMessage): boolean {
  const { origin, host } = req.headers;
  return (
    !!origin && origin === `http://${host}` && isAllowedOrigin(origin) && req.headers[UPDATE_HEADER] === "1"
  );
}

/** Answer the viewer's update requests. False = not one of them. */
export function serveUpdate(
  updater: Updater,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  const url = (req.url ?? "").split("?")[0];
  const post = url === UPDATE_CHECK_PATH || url === UPDATE_INSTALL_PATH;
  if (!post && url !== UPDATE_PATH) return false;
  const answer = (): void => {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(updater.status));
  };
  if (!post) {
    answer();
  } else if (req.method !== "POST" || !fromOurPage(req)) {
    res.writeHead(403).end();
  } else if (url === UPDATE_CHECK_PATH) {
    void updater.check().then(answer);
  } else {
    void updater.install();
    answer();
  }
  return true;
}
