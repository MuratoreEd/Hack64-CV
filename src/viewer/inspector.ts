// The card beside the sidebar about the wall that was clicked: where it is,
// what's behind it, and a way into the guide.

import type { InvisibleWallKind } from "../probe/invisibleWalls";
import { ANOMALY_KIND_LABEL } from "./palette";
import { el, show } from "./ui";

/** A picked anomaly, resolved to the surfaces behind it (built in main.ts,
 * which alone knows the surface pool and world scale). World units. */
export interface InspectorInfo {
  kind: InvisibleWallKind;
  /** The clicked box itself: adjacent blocked cells sharing one interval. */
  cells: { x: number; z: number; count: number; yLow: number; yHigh: number } | null;
  /** The whole run (segment) the box belongs to: its union interval and the
   * floor height Mario stood on when a step into it was blocked. */
  runLow: number;
  runHigh: number;
  standY: number;
  samples: number;
  blockerAddr: number;
  blockerKind: string | null;
  sourceAddr: number;
  sourceKind: string | null;
  /** When the blocking / marched surface is an object's: which object. */
  blockerObject?: string | null;
  sourceObject?: string | null;
  /** leaky-wall: how far past the push radius Mario's centre gets (world). */
  leakDepth?: number;
  /** leaky-wall: how much of the face the strip covers, 0..1. */
  leakShare?: number;
}

export const hex = (a: number): string => (a ? "0x" + (a >>> 0).toString(16) : "none");

export function createInspector(
  container: HTMLElement,
  onMore: (kind: InvisibleWallKind) => void,
  onClose: () => void,
): { set(info: InspectorInfo | null, color?: string): void } {
  const card = el("div", "inspector");
  const head = el("div", "insp-head");
  const title = el("span", "insp-title");
  const close = el("button", "insp-close", "×");
  close.title = "Close";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", onClose);
  head.append(title, close);
  const body = el("div", "insp-body");
  // Plain-language note under the numbers.
  const note = el("div", "insp-note");
  const more = el("button", "link", "What is this?");
  let kind: InvisibleWallKind = "exposed-ceiling";
  more.addEventListener("click", () => onMore(kind));
  card.append(head, body, note, more);
  show(card, false);
  container.append(card);

  return {
    set(info, color = "") {
      show(card, info !== null);
      if (!info) return;
      kind = info.kind;
      card.style.borderTopColor = color;
      title.textContent = ANOMALY_KIND_LABEL[info.kind];
      const lines: string[] = [];
      const c = info.cells;
      if (info.kind === "leaky-wall") {
        if (c) {
          lines.push(
            c.count === 1
              ? `column at (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`
              : `${c.count} columns around (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`,
          );
        }
        const closest = Math.max(0, 50 - (info.leakDepth ?? 0));
        lines.push(
          info.blockerObject
            ? `wall of ${info.blockerObject}`
            : `wall ${hex(info.blockerAddr)}`,
        );
        lines.push(`wall height ${info.runLow.toFixed(0)} → ${info.runHigh.toFixed(0)}`);
        const share = info.leakShare;
        if (share !== undefined) {
          lines.push(
            share >= 0.995
              ? "leaks across the whole face"
              : `leaks over ${Math.round(share * 100)}% of the face${share < 1 / 3 ? " (mild)" : ""}`,
          );
        }
        note.textContent =
          `Mario's centre gets as close as ${closest.toFixed(0)} units to this wall before ` +
          "anything pushes him (a wall should hold him at 50). Holding into it here, he " +
          "clips in and gets pushed back out, over and over." +
          (share !== undefined && share < 1 / 3
            ? " Mild: only the end of a wider face does this, so most of it holds."
            : "");
        show(note, true);
        body.textContent = lines.join("\n");
        return;
      }
      show(note, false);
      if (c) {
        // The clicked box's own numbers: every cell in it has this interval.
        lines.push(
          c.count === 1
            ? `column at (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`
            : `${c.count} columns around (${c.x.toFixed(0)}, ${c.z.toFixed(0)})`,
        );
        lines.push(`blocked y ${c.yLow.toFixed(0)} → ${c.yHigh.toFixed(0)}`);
      }
      if (info.blockerAddr) {
        lines.push(
          info.blockerObject
            ? `blocked by ${info.blockerKind ?? "surface"} of ${info.blockerObject}`
            : `blocked by ${info.blockerKind ?? "surface"} ${hex(info.blockerAddr)}`,
        );
      } else {
        lines.push("no blocking surface (missing floor)");
      }
      lines.push(`stepping from floor y ${info.standY.toFixed(0)}`);
      lines.push(
        info.sourceObject
          ? `edge ${info.sourceKind ?? "surface"} of ${info.sourceObject}`
          : `edge ${info.sourceKind ?? "surface"} ${hex(info.sourceAddr)}`,
      );
      lines.push(
        `run: ${info.samples} sample${info.samples === 1 ? "" : "s"}, ` +
          `y ${info.runLow.toFixed(0)} → ${info.runHigh.toFixed(0)} overall`,
      );
      body.textContent = lines.join("\n");
    },
  };
}
