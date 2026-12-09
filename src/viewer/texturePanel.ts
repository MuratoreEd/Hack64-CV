// Texture viewer: every image the level's terrain draws with (and its sky
// panorama), browsable and downloadable as PNG, one at a time or all in a ZIP.
// The images are the decoded ones the textured view uses (gfx/texture.ts), so
// what's saved is exactly what's on screen, at the texture's own size.

import type { LevelModel } from "../gfx/level";
import type { SkyboxImage } from "../gfx/skybox";
import { buildZip } from "./zip";

interface Entry {
  /** File name, without the extension. */
  name: string;
  /** First detail line under the preview, then the rest. */
  title: string;
  details: string[];
  width: number;
  height: number;
  /** RGBA8, row 0 = top. */
  rgba: Uint8Array;
}

export interface TexturePanel {
  open(): void;
  close(): void;
  toggle(): void;
  /** The level's textures (null: no textured level). */
  setModel(model: LevelModel | null): void;
}

const FMT_NAMES: Record<number, string> = { 0: "RGBA", 1: "YUV", 2: "CI", 3: "IA", 4: "I" };
const hex = (v: number): string => (v >>> 0).toString(16).toUpperCase().padStart(8, "0");

function formatName(fmt: number, siz: number): string {
  return `${FMT_NAMES[fmt] ?? `fmt${fmt}`}${4 << siz}`;
}

function entriesOf(model: LevelModel): Entry[] {
  const out: Entry[] = [];
  for (const t of model.textures) {
    const { source: s, texture: tex, triangles } = t;
    const format = formatName(s.fmt, s.siz);
    const ci = s.fmt === 2;
    const details = [`${tex.width}×${tex.height} · ${format}`];
    if (ci) {
      details.push(
        `palette 0x${hex(s.tlutSegAddr)}` + (s.siz === 0 ? ` (#${s.palette})` : ""),
      );
    }
    details.push(`${triangles} triangle${triangles === 1 ? "" : "s"}`);
    out.push({
      name:
        `${hex(s.segAddr)}_${format.toLowerCase()}_${tex.width}x${tex.height}` +
        (ci ? `_pal${hex(s.tlutSegAddr)}${s.siz === 0 ? `-${s.palette}` : ""}` : ""),
      title: `0x${hex(s.segAddr)}`,
      details,
      width: tex.width,
      height: tex.height,
      rgba: tex.rgba,
    });
  }
  if (model.skybox) out.push(skyEntry(model.skybox));
  return out;
}

function skyEntry(sky: SkyboxImage): Entry {
  // Stored bottom row first (for WebGL): flip it upright.
  const { width: w, height: h } = sky;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    rgba.set(sky.rgba.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  }
  return {
    name: `skybox_${w}x${h}`,
    title: "Sky panorama",
    details: [`${w}×${h} · assembled from the 32×32 RGBA16 sky tiles`],
    width: w,
    height: h,
    rgba,
  };
}

function toCanvas(e: Entry): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = e.width;
  c.height = e.height;
  const img = new ImageData(new Uint8ClampedArray(e.rgba), e.width, e.height);
  c.getContext("2d")!.putImageData(img, 0, 0);
  return c;
}

function pngOf(e: Entry): Promise<Blob> {
  return new Promise((resolve, reject) =>
    toCanvas(e).toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encode failed"))), "image/png"),
  );
}

function save(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Size a canvas on screen: the largest whole zoom that fits `box` (pixels
 * stay square and sharp), or shrunk to fit when even 1× is too big. */
function fit(c: HTMLCanvasElement, w: number, h: number, box: number, maxZoom: number): void {
  const zoom = Math.min(maxZoom, Math.floor(Math.min(box / w, box / h)));
  const z = zoom >= 1 ? zoom : Math.min(box / w, box / h);
  c.style.width = `${Math.round(w * z)}px`;
  c.style.height = `${Math.round(h * z)}px`;
}

/** `stageName` names the ZIP ("level9-area1"). */
export function createTexturePanel(
  container: HTMLElement,
  stageName: () => string,
): TexturePanel {
  const panel = document.createElement("div");
  panel.className = "info-panel tex-panel";
  panel.style.display = "none";

  const head = document.createElement("div");
  head.className = "info-head";
  const title = document.createElement("span");
  title.textContent = "Level textures";
  const count = document.createElement("span");
  count.className = "tex-count";
  const closeBtn = document.createElement("button");
  closeBtn.className = "info-close";
  closeBtn.textContent = "×";
  closeBtn.title = "Close (Esc)";
  closeBtn.addEventListener("click", () => close());
  head.append(title, count, closeBtn);

  // The selected texture, big, with what it is and a download button.
  const detail = document.createElement("div");
  detail.className = "tex-detail";
  const previewBox = document.createElement("div");
  previewBox.className = "tex-preview";
  const meta = document.createElement("div");
  meta.className = "tex-meta";
  detail.append(previewBox, meta);

  const bar = document.createElement("div");
  bar.className = "tex-bar";
  const allBtn = document.createElement("button");
  allBtn.textContent = "Download all (.zip)";
  const barNote = document.createElement("span");
  barNote.className = "tex-note";
  bar.append(allBtn, barNote);

  const grid = document.createElement("div");
  grid.className = "tex-grid";

  const empty = document.createElement("div");
  empty.className = "tex-empty";
  empty.textContent =
    "No textured level yet. Connect to Project64 in a level, or load a ROM and pick a stage.";

  panel.append(head, detail, bar, grid, empty);
  container.appendChild(panel);

  let entries: Entry[] = [];
  let selected = 0;
  let rendered = false;
  const tiles: HTMLButtonElement[] = [];

  function select(i: number): void {
    selected = i;
    tiles.forEach((t, j) => t.classList.toggle("active", j === i));
    const e = entries[i];
    previewBox.replaceChildren();
    meta.replaceChildren();
    if (!e) return;
    const c = toCanvas(e);
    fit(c, e.width, e.height, 200, 8);
    previewBox.appendChild(c);
    const h = document.createElement("div");
    h.className = "tex-title";
    h.textContent = e.title;
    meta.appendChild(h);
    for (const line of e.details) {
      const d = document.createElement("div");
      d.textContent = line;
      meta.appendChild(d);
    }
    const dl = document.createElement("button");
    dl.textContent = "Download PNG";
    dl.title = `${e.name}.png`;
    dl.addEventListener("click", () => {
      dl.blur();
      void pngOf(e).then((b) => save(b, `${e.name}.png`));
    });
    meta.appendChild(dl);
  }

  // Built on first open (and again on a new level while open), not on every
  // snapshot in the background.
  function render(): void {
    rendered = true;
    const has = entries.length > 0;
    count.textContent = has ? String(entries.length) : "";
    detail.style.display = bar.style.display = grid.style.display = has ? "" : "none";
    empty.style.display = has ? "none" : "";
    barNote.textContent = "";
    grid.replaceChildren();
    tiles.length = 0;
    entries.forEach((e, i) => {
      const t = document.createElement("button");
      t.className = "tex-tile";
      t.title = `${e.title} · ${e.details[0]}`;
      const c = toCanvas(e);
      fit(c, e.width, e.height, 56, 4);
      const label = document.createElement("span");
      label.textContent = `${e.width}×${e.height}`;
      t.append(c, label);
      t.addEventListener("click", () => {
        t.blur();
        select(i);
      });
      grid.appendChild(t);
      tiles.push(t);
    });
    select(Math.min(selected, entries.length - 1));
  }

  allBtn.addEventListener("click", async () => {
    allBtn.blur();
    allBtn.disabled = true;
    barNote.textContent = "Packing…";
    try {
      const files = await Promise.all(
        entries.map(async (e) => ({
          name: `${e.name}.png`,
          data: new Uint8Array(await (await pngOf(e)).arrayBuffer()),
        })),
      );
      save(new Blob([buildZip(files)], { type: "application/zip" }), `textures_${stageName()}.zip`);
      barNote.textContent = `${files.length} PNGs`;
    } catch (err) {
      barNote.textContent = `Failed: ${(err as Error).message}`;
    } finally {
      allBtn.disabled = false;
    }
  });

  const isOpen = (): boolean => panel.style.display !== "none";
  function open(): void {
    if (!rendered) render();
    panel.style.display = "";
  }
  function close(): void {
    panel.style.display = "none";
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) close();
  });

  return {
    open,
    close,
    toggle: () => (isOpen() ? close() : open()),
    setModel(model) {
      const next = model ? entriesOf(model) : [];
      // The live view rebuilds the model on every snapshot: keep the panel
      // (and the selection) when the textures are the same ones.
      const same =
        next.length === entries.length && next.every((e, i) => e.name === entries[i].name);
      if (same) return;
      entries = next;
      selected = 0;
      rendered = false;
      if (isOpen()) render();
    },
  };
}
