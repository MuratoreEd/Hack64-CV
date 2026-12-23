// Texture viewer: every image the level's terrain draws with (and its sky
// panorama), browsable and downloadable as PNG, one at a time or all in a ZIP.
// The images are the decoded ones the textured view uses (gfx/texture.ts), so
// what's saved is exactly what's on screen, at the texture's own size.
// Pictures a hack split over several textures are put back together first
// (gfx/pictures.ts). While a ROM is open its textures can be replaced too
// (rom/textureEdit.ts): a new picture is cut up the way the old one was.

import type { LevelModel } from "../gfx/level";
import { findPictures, joinPicture, pictureGrid, textureId, type SplitPicture } from "../gfx/pictures";
import type { SkyboxImage } from "../gfx/skybox";
import { encodeTexture, textureBytes, type Drawn, type TextureEdits } from "../rom/textureEdit";
import { segmented } from "./ui";
import { buildZip } from "./zip";

/** The open ROM, for replacing textures in it. */
export interface TextureEditor {
  edits: TextureEdits;
  segments: ReadonlyMap<number, Uint8Array>;
  /** Draw the level again: its textures have changed. */
  refresh(): void;
  /** Save the changed ROM as a new file; says where it went. */
  save(): Promise<string>;
}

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
  /** What it is made of, and where each texture goes, in pixels of the
   * image (a padded one sticks out). None for the sky. */
  parts: (Drawn & { x: number; y: number; w: number; h: number })[];
}

export interface TexturePanel {
  open(): void;
  close(): void;
  toggle(): void;
  /** The level's textures (null: no textured level). */
  setModel(model: LevelModel | null, editor?: TextureEditor | null): void;
}

const FMT_NAMES: Record<number, string> = { 0: "RGBA", 1: "YUV", 2: "CI", 3: "IA", 4: "I" };
const hex = (v: number): string => (v >>> 0).toString(16).toUpperCase().padStart(8, "0");

function formatName(fmt: number, siz: number): string {
  return `${FMT_NAMES[fmt] ?? `fmt${fmt}`}${4 << siz}`;
}

function pictureEntry(p: SplitPicture, drawn: ReadonlyMap<string, Drawn>): Entry | null {
  const parts: Entry["parts"] = [];
  const { xs, ys } = pictureGrid(p);
  // The textures as they are now: the picture may date from before a change.
  const now: SplitPicture = { ...p, tiles: [] };
  for (const t of p.tiles) {
    const d = drawn.get(t.id);
    if (!d) return null;
    now.tiles.push({ ...t, texture: d.texture });
    parts.push({
      ...d,
      x: xs[t.col] - p.shown.x0, y: ys[t.row] - p.shown.y0,
      w: xs[t.col + 1] - xs[t.col], h: ys[t.row + 1] - ys[t.row],
    });
  }
  const image = joinPicture(now);
  const { width: W, height: H } = image;
  const first = parts[0].source.segAddr;
  const missing = p.cols * p.rows - parts.length;
  return {
    name: `picture_${hex(first)}_${W}x${H}`,
    title: `Picture in ${parts.length} pieces`,
    details: [
      `${W}×${H} · ${p.cols} across, ${p.rows} down`,
      ...(missing ? [`${missing} place${missing === 1 ? "" : "s"} in it ${missing === 1 ? "has" : "have"} no piece of its own`] : []),
    ],
    width: W,
    height: H,
    rgba: image.rgba,
    parts,
  };
}

function entriesOf(model: LevelModel, editor: TextureEditor | null): Entry[] {
  const out: Entry[] = [];
  const drawn = new Map<string, Drawn>(model.textures.map((t) => [textureId(t), t]));
  const key = [...drawn.keys()].sort().join();
  let pictures = editor?.edits.pictures.get(key);
  if (!pictures) {
    pictures = findPictures(model.batches);
    editor?.edits.pictures.set(key, pictures);
  }
  for (const p of pictures) {
    const e = pictureEntry(p, drawn);
    if (e) out.push(e);
  }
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
      parts: [{ source: s, texture: tex, x: 0, y: 0, w: tex.width, h: tex.height }],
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
    parts: [],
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

type Fit = "crop" | "stretch";

/** A picture put in place of a texture. */
interface Placed {
  file: File;
  fit: Fit;
  copies: boolean;
}

/** A new image cut up into `e`'s textures, each in its own format and size. */
async function cutUp(file: File, e: Entry, fitting: Fit): Promise<Uint8Array[]> {
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error("that file isn't a picture this can read");
  }
  try {
    let [sw, sh] = [image.width, image.height];
    if (fitting === "crop") {
      const shape = e.width / e.height;
      if (sw / sh > shape) sw = sh * shape;
      else sh = sw / shape;
    }
    const [sx, sy] = [(image.width - sw) / 2, (image.height - sh) / 2];
    // At its new size, its edge texels repeated outwards: padding isn't
    // shown, but filtering mixes the nearest of it in.
    const pad = 64;
    const whole = document.createElement("canvas");
    whole.width = e.width + 2 * pad;
    whole.height = e.height + 2 * pad;
    const all = whole.getContext("2d")!;
    all.imageSmoothingQuality = "high";
    all.drawImage(image, sx, sy, sw, sh, pad, pad, e.width, e.height);
    for (let i = 1; i <= pad; i++) {
      all.drawImage(whole, pad, pad, 1, e.height, pad - i, pad, 1, e.height);
      all.drawImage(whole, pad + e.width - 1, pad, 1, e.height, pad + e.width - 1 + i, pad, 1, e.height);
    }
    for (let i = 1; i <= pad; i++) {
      all.drawImage(whole, 0, pad, whole.width, 1, 0, pad - i, whole.width, 1);
      all.drawImage(whole, 0, pad + e.height - 1, whole.width, 1, 0, pad + e.height - 1 + i, whole.width, 1);
    }
    return e.parts.map(({ source, texture: t, x, y, w, h }) => {
      const c = document.createElement("canvas");
      c.width = t.width;
      c.height = t.height;
      const g = c.getContext("2d")!;
      // A texture with nothing see-through in it may be drawn without its
      // alpha: a see-through picture goes on white then.
      if (t.rgba.every((v, i) => i % 4 !== 3 || v === 255)) {
        g.fillStyle = "#fff";
        g.fillRect(0, 0, t.width, t.height);
      }
      g.imageSmoothingQuality = "high";
      g.drawImage(whole, pad + x, pad + y, w, h, 0, 0, t.width, t.height);
      const { data } = g.getImageData(0, 0, t.width, t.height);
      return encodeTexture(new Uint8Array(data.buffer), t.width, t.height, source.fmt, source.siz)!;
    });
  } finally {
    image.close();
  }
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
  const saveBtn = document.createElement("button");
  saveBtn.className = "tex-save";
  saveBtn.textContent = "Save changed ROM";
  saveBtn.title = "Saves a new file next to the ROM you opened, which stays as it is. Saving again updates the new file.";
  bar.append(allBtn, saveBtn, barNote);

  const grid = document.createElement("div");
  grid.className = "tex-grid";

  const empty = document.createElement("div");
  empty.className = "tex-empty";
  empty.textContent =
    "No textured level yet. Connect to Project64 in a level, or load a ROM and pick a stage.";

  panel.append(head, detail, bar, grid, empty);
  container.appendChild(panel);

  let model: LevelModel | null = null;
  let editor: TextureEditor | null = null;
  let fitting: Fit = "crop";
  let withCopies = true;
  /** The pictures put in so far, by ROM and by where they went: to put them
   * in again when the fit is changed. */
  const placed = new WeakMap<TextureEdits, Map<string, Placed>>();
  let latest = 0;
  /** What the last replacement had to say, for the entry it was about. */
  let said = { name: "", text: "", bad: false };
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
    addReplacing(e);
  }

  /** The controls to replace `e`, under its details. */
  function addReplacing(e: Entry): void {
    const line = (text: string, className = "tex-hint"): HTMLDivElement => {
      const d = document.createElement("div");
      d.className = className;
      d.textContent = text;
      meta.appendChild(d);
      return d;
    };
    if (e.parts.length === 0) return;
    if (!editor) {
      line("To replace it, open the ROM file or click Browse this ROM.");
      return;
    }
    const { edits, segments, refresh } = editor;
    const places: { at: number; size: number }[] = [];
    for (const p of e.parts) {
      const at = edits.locate(p, segments);
      if (typeof at === "string") {
        line(at);
        return;
      }
      places.push({ at, size: textureBytes(p) });
    }

    const mine = placed.get(edits) ?? new Map<string, Placed>();
    placed.set(edits, mine);
    const key = places.map((p) => p.at).join();
    const there = mine.get(key);
    if (there) {
      fitting = there.fit;
      withCopies = there.copies;
    }

    const pick = document.createElement("input");
    pick.type = "file";
    pick.accept = "image/*";
    pick.style.display = "none";
    const replace = document.createElement("button");
    replace.textContent = "Replace…";
    replace.title = `Any picture will do; it is resized to ${e.width}×${e.height}`;
    replace.addEventListener("click", () => {
      replace.blur();
      pick.click();
    });
    pick.addEventListener("change", () => {
      const file = pick.files?.[0];
      pick.value = "";
      if (file) void put({ file, fit: fitting, copies: withCopies });
    });
    const put = async (picture: Placed): Promise<void> => {
      const turn = ++latest;
      try {
        const bytes = await cutUp(picture.file, e, picture.fit);
        if (turn !== latest) return; // changed again meanwhile
        edits.restore(places);
        edits.replace(places.map((p, i) => ({ at: p.at, bytes: bytes[i] })), picture.copies);
        mine.set(key, picture);
        said = { name: e.name, text: "Replaced. It's in the level now; save the ROM to keep it.", bad: false };
        refresh();
      } catch (err) {
        said = { name: e.name, text: `Not replaced: ${(err as Error).message}.`, bad: true };
        select(selected);
      }
    };
    meta.append(replace, pick);
    if (places.some((p) => edits.isChanged(p.at, p.size))) {
      const undo = document.createElement("button");
      undo.className = "plain";
      undo.textContent = "Put original back";
      undo.addEventListener("click", () => {
        latest++;
        mine.delete(key);
        edits.restore(places);
        said = { name: "", text: "", bad: false };
        refresh();
      });
      meta.append(undo);
    }

    const fits = segmented<Fit>(
      "Fit",
      [
        { value: "crop", text: "Crop", title: "Keep the picture's proportions and cut off what doesn't fit" },
        { value: "stretch", text: "Stretch", title: "Use the whole picture, squeezed into the same shape" },
      ],
      (v) => {
        if (v === fitting) return;
        fits.set((fitting = v));
        if (there) void put({ ...there, fit: v, copies: withCopies });
      },
    );
    fits.set(fitting);
    meta.append(fits.root);

    const n = edits.countCopies(places);
    if (n > 0) {
      const row = document.createElement("label");
      row.className = "tex-copies";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = withCopies;
      box.addEventListener("change", () => {
        withCopies = box.checked;
        if (there) void put({ ...there, fit: fitting, copies: withCopies });
      });
      row.append(box, `Also the ${n === 1 ? "copy" : `${n} copies`} elsewhere in the ROM`);
      meta.append(row);
    }
    if (said.name === e.name) line(said.text, said.bad ? "tex-said bad" : "tex-said");
  }

  // Built on first open (and again on a new level while open), not on every
  // snapshot in the background.
  function render(): void {
    rendered = true;
    entries = model ? entriesOf(model, editor) : [];
    saveBtn.style.display = editor?.edits.changed ? "" : "none";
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
      label.textContent = e.parts.length > 1 ? `${e.parts.length} pieces` : `${e.width}×${e.height}`;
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

  saveBtn.addEventListener("click", () => {
    saveBtn.blur();
    if (!editor) return;
    saveBtn.disabled = true;
    barNote.textContent = "Saving…";
    editor
      .save()
      .catch((err: Error) => `Not saved: ${err.message}`)
      .then((text) => (barNote.textContent = text))
      .finally(() => (saveBtn.disabled = false));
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
    setModel(next, nextEditor = null) {
      // The live view rebuilds the model on every snapshot: keep the panel
      // when the textures are the same ones, and the selection when only
      // their pixels changed.
      const images = (m: LevelModel | null): Drawn[] => m?.textures ?? [];
      const [was, now] = [images(model), images(next)];
      const sameList =
        editor?.edits === nextEditor?.edits &&
        !model?.skybox === !next?.skybox &&
        was.length === now.length &&
        now.every((t, i) => textureId(t) === textureId(was[i]));
      const same = sameList && now.every((t, i) => t.texture.rgba.every((v, k) => v === was[i].texture.rgba[k]));
      model = next;
      editor = nextEditor;
      // (An edit can leave the pixels as they were, but not what it says.)
      if (same && !editor) return;
      if (!sameList) selected = 0;
      rendered = false;
      if (isOpen()) {
        const scrolled = grid.scrollTop;
        render();
        if (sameList) grid.scrollTop = scrolled;
      }
    },
  };
}
