// Pictures of the stage. P saves a 16:9 one, of the 3D view alone: into the
// folder chosen in the settings when the exe is behind the page
// (bridge/src/screenshots.ts), as a download otherwise. Screenshot mode hides
// everything else, to see what will be in it: U toggles it, Esc leaves it. (Not
// a key near G, which would take the view away to the game's camera.)

import type { Viewer } from "./viewer";
import { UPDATE_HEADER } from "../net/update";
import {
  SHOTS_OPEN_PATH,
  SHOTS_PATH,
  SHOTS_PICK_PATH,
  SHOTS_SAVE_PATH,
  type ShotsStatus,
} from "../net/screenshots";
import { el, isTyping, prefs, segmented, show } from "./ui";

const SIZE_KEY = "ivw.shot.height";
const SIZES = ["1080", "1440", "2160"] as const;
type Size = (typeof SIZES)[number];
const SIZE_NAME: Record<Size, string> = { "1080": "1080p", "1440": "1440p", "2160": "4K" };

const ask = async (path: string, body?: Blob): Promise<ShotsStatus | null> => {
  try {
    const res = await fetch(path, { method: "POST", headers: { [UPDATE_HEADER]: "1" }, body });
    // The dev server answers everything, with its own page.
    if (!res.ok || !res.headers.get("content-type")?.includes("json")) return null;
    return (await res.json()) as ShotsStatus;
  } catch {
    return null;
  }
};

let encoder: Worker | null = null;
let pictures = 0;
/** See pngWorker.ts for why not canvas.toBlob. */
async function toPng(canvas: HTMLCanvasElement): Promise<Blob> {
  const worker = (encoder ??= new Worker(new URL("./pngWorker.ts", import.meta.url), { type: "module" }));
  const id = ++pictures;
  const picture = await createImageBitmap(canvas);
  return new Promise((resolve, reject) => {
    const settle = (png: Blob | null): void => {
      worker.removeEventListener("message", answered);
      worker.removeEventListener("error", failed);
      if (png) resolve(png);
      else reject(new Error("the picture couldn't be made"));
    };
    const answered = (e: MessageEvent<{ id: number; png: Blob | null }>): void => {
      if (e.data.id === id) settle(e.data.png);
    };
    const failed = (): void => settle(null);
    worker.addEventListener("message", answered);
    worker.addEventListener("error", failed);
    worker.postMessage({ id, picture }, [picture]);
  });
}

export function createScreenshots(
  container: HTMLElement,
  viewer: Viewer,
  /** What the picture is of: the start of its file name. */
  subject: () => string,
): { enter(): void; settings: HTMLElement } {
  // --- The mode ---
  const frame = el("div", "shot-frame");
  const note = el("div", "shot-note");
  note.setAttribute("role", "status");
  container.append(frame, note);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const on = (): boolean => container.classList.contains("screenshot-mode");
  const hush = (): void => {
    note.classList.remove("shown");
    frame.classList.remove("shown");
  };
  const say = (text: string, ms: number): void => {
    note.textContent = text;
    note.classList.add("shown");
    if (timer) clearTimeout(timer);
    timer = setTimeout(hush, ms);
  };
  /** Mark what a picture takes in, for a moment. */
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  const showFrame = (ms: number): void => {
    if (frameTimer) clearTimeout(frameTimer);
    frameTimer = setTimeout(() => frame.classList.remove("shown"), ms);
    const size = viewer.shotArea(16 / 9);
    if (!size) return;
    frame.style.width = `${size.width}px`;
    frame.style.height = `${size.height}px`;
    frame.classList.add("shown");
  };
  const setMode = (want: boolean): void => {
    container.classList.toggle("screenshot-mode", want);
    hush();
    if (!want) return;
    say("P saves a 16:9 screenshot. U or Esc brings the panels back.", 2500);
    showFrame(2500);
  };

  // --- Taking one ---
  let size: Size = SIZES.find((s) => s === prefs.get(SIZE_KEY)) ?? "1080";
  /** Whether the exe is there to save it; null until it has answered. */
  let folder: string | null = null;
  /** Pictures still being written. Several at once are fine: each is of the
   * moment P was pressed. */
  let saving = 0;
  const take = async (): Promise<void> => {
    if (saving >= 5) return;
    saving++;
    try {
      const height = Number(size);
      const canvas = viewer.capture((height * 16) / 9, height);
      const name = subject();
      showFrame(200);
      say("Saving…", 20_000);
      const png = await toPng(canvas);
      if (folder === null) {
        const url = URL.createObjectURL(png);
        const a = el("a");
        a.href = url;
        const now = new Date();
        const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
        a.download = `${name} ${local.toISOString().slice(0, 19).replace("T", " ").replace(/:/g, ".")}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        say("Screenshot downloaded", 2000);
        return;
      }
      const s = await ask(`${SHOTS_SAVE_PATH}?name=${encodeURIComponent(name)}`, png);
      if (!s) throw new Error("the program behind this page isn't answering");
      if (!s.saved) throw new Error(s.error);
      setFolder(s.folder);
      say(`Saved ${s.saved}`, 2000);
    } catch (err) {
      say(`Not saved: ${(err as Error).message}`, 6000);
    } finally {
      saving--;
    }
  };

  window.addEventListener("keydown", (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTyping(e)) return;
    if (e.code === "KeyU") setMode(!on());
    else if (e.code === "KeyP") void take();
    else if (e.code === "Escape" && on()) setMode(false);
  });

  // --- Settings ---
  const settings = el("div");
  const where = el("div", "hint");
  const path = el("div", "path");
  const change = el("button", "quiet", "Change folder…");
  const open = el("button", "quiet", "Open folder");
  const buttons = el("div", "btn-row");
  buttons.append(change, open);
  const problem = el("div", "hint error");
  show(problem, false);
  const setFolder = (f: string | null): void => {
    folder = f;
    path.textContent = f ?? "";
    path.title = f ?? "";
    show(path, f !== null);
    show(buttons, f !== null);
    where.textContent =
      f === null
        ? "P downloads a 16:9 picture of the view, without the panels."
        : "P saves a 16:9 picture of the view, without the panels, to:";
  };
  const then = async (what: string): Promise<void> => {
    const s = await ask(what);
    if (s) setFolder(s.folder);
    const error = s ? s.error : "the program behind this page isn't answering";
    problem.textContent = error ? `That didn't work: ${error}.` : "";
    show(problem, !!error);
  };
  change.addEventListener("click", () => {
    change.disabled = true;
    void then(SHOTS_PICK_PATH).finally(() => (change.disabled = false));
  });
  open.addEventListener("click", () => void then(SHOTS_OPEN_PATH));
  const sizes = segmented(
    "Screenshot size",
    SIZES.map((value) => ({
      value,
      text: SIZE_NAME[value],
      title: `${(Number(value) * 16) / 9} × ${value}, whatever the size of the window`,
    })),
    (value) => {
      size = value;
      prefs.set(SIZE_KEY, value);
      sizes.set(value);
    },
  );
  sizes.set(size);
  const sizeRow = el("div", "row");
  sizeRow.append(el("span", "name", "Size"), sizes.root);
  settings.append(where, path, buttons, problem, sizeRow);
  setFolder(null);
  void ask(SHOTS_PATH).then((s) => s && setFolder(s.folder));

  return { enter: () => setMode(true), settings };
}
