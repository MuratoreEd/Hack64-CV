// Decode a texture as the RDP would have it after loading.

import type { Ram } from "../ram";
import { decodeTexture, type DecodedTexture } from "../texture";
import type { FrameTexture } from "./state";

export function decodeFrameTexture(ram: Ram, t: FrameTexture): DecodedTexture | null {
  // Rows can be padded in texture memory: decode whole rows, then cut.
  const rowTexels = Math.floor((t.stride * 8) / (4 << t.siz));
  const full = decodeTexture(ram, t.addr, t.fmt, t.siz, rowTexels, t.height, t.tlut, 0);
  if (!full || rowTexels === t.width) return full;
  const rgba = new Uint8Array(t.width * t.height * 4);
  for (let y = 0; y < t.height; y++) {
    const from = y * rowTexels * 4;
    rgba.set(full.rgba.subarray(from, from + t.width * 4), y * t.width * 4);
  }
  return { width: t.width, height: t.height, rgba };
}

/** Whether `changed` (RamMirror.changed) says anything the image is made of
 * was written. */
export function textureChanged(
  t: FrameTexture,
  changed: (addr: number, len: number) => boolean,
): boolean {
  return (
    changed(t.addr, t.stride * t.height) || (t.fmt === 2 && changed(t.tlut, t.siz === 0 ? 32 : 512))
  );
}
