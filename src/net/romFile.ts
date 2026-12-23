// Opening a ROM through the exe (bridge/src/romFile.ts) instead of the page's
// own file button: the page never learns where a file it is given lies, and a
// changed ROM belongs next to the one it was made from. All of it POST with
// UPDATE_HEADER, like the screenshots.
//
// The page never names a file: the user picks it in Windows' own dialog, and
// the page gets its bytes and a number to save under later.

/** Answers when the exe is there. */
export const ROM_READY_PATH = "/rom";
/** Let the user pick a ROM. Answers with its bytes, ROM_ID_HEADER and
 * ROM_NAME_HEADER; 204 when they cancelled. */
export const ROM_OPEN_PATH = "/rom/open";
/** Body: the changed ROM. `?id=`: the one it was made from. */
export const ROM_SAVE_PATH = "/rom/save";
export const ROM_ID_HEADER = "x-rom-id";
/** encodeURIComponent'ed. */
export const ROM_NAME_HEADER = "x-rom-name";

export interface RomFileStatus {
  /** The file just written (its name only). */
  saved?: string;
  /** Why it didn't work, in plain words. */
  error?: string;
}

/** What a changed ROM is called: `n` 1, 2, ... until one is free. */
export function changedRomName(fileName: string, n = 1): string {
  const stem = fileName.replace(/\.[^.]*$/, "").replace(/ \(new textures( \d+)?\)$/, "");
  return `${stem} (new textures${n > 1 ? ` ${n}` : ""}).z64`;
}
