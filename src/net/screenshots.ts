// Saving screenshots into a folder: what the page (src/viewer/screenshots.ts)
// asks of the exe (bridge/src/screenshots.ts). Plain HTTP, like the updates.
// All of it POST with UPDATE_HEADER, so that only the viewer's own page can.
//
// The page never names a folder: it asks for Windows' folder picker, and what
// the user picks there is remembered by the exe.

/** The folder in use. */
export const SHOTS_PATH = "/screenshots";
/** Body: the PNG. `?name=`: what the file is called, before the date. */
export const SHOTS_SAVE_PATH = "/screenshots/save";
/** Let the user pick another folder; answers once they have. */
export const SHOTS_PICK_PATH = "/screenshots/pick";
/** Show the folder in Explorer. */
export const SHOTS_OPEN_PATH = "/screenshots/open";

export interface ShotsStatus {
  folder: string;
  /** The file just saved (its name only). */
  saved?: string;
  /** Why it didn't work, in plain words. */
  error?: string;
}
