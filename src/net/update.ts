// How the exe tells the viewer about a newer release (bridge/src/update.ts,
// src/viewer/updatePanel.ts). Plain HTTP on the exe's own server rather than
// the bridge's WebSocket: that one only opens once "Connect" is clicked.

/** GET: where it stands. */
export const UPDATE_PATH = "/update";
/** POST: ask GitHub whether there is a newer release. */
export const UPDATE_CHECK_PATH = "/update/check";
/** POST: download the newer release, put it in place and start it. */
export const UPDATE_INSTALL_PATH = "/update/install";
/** Must be on every POST. A page from anywhere else can't send it without the
 * browser asking us first, and we never say yes. */
export const UPDATE_HEADER = "x-hack64cv";
export const HEALTH_PATH = "/iwv-health";

export interface UpdateStatus {
  /** idle: not asked yet, or GitHub couldn't be reached. current: this is the
   * newest. failed: an update was tried and this version is still in place. */
  phase:
    | "idle"
    | "checking"
    | "current"
    | "available"
    | "downloading"
    | "installing"
    | "restarting"
    | "failed";
  /** The newer version, once known ("" before). */
  version: string;
  /** Its release notes, as written (Markdown). */
  notes: string;
  /** Its page on GitHub, to get it by hand. */
  page: string;
  /** Bytes to download, and downloaded so far. */
  size: number;
  received: number;
  /** When failed: why, in plain words. */
  detail: string;
}
