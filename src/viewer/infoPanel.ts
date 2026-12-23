// The collision guide: what each kind of bad collision feels like in game,
// why SM64 does it, and how to fix it in a level. Opened from the HUD's "?"
// button, or from the inspector's "What is this?" for the kind clicked.
//
// Distances are world units at vanilla scale (Mario is 160 tall, his wall
// radius 50); a hack that scales its collision scales them with it.

import type { InvisibleWallKind } from "../probe/invisibleWalls";
import { ANOMALY_KIND_COLOR } from "./palette";

export type InfoTopic =
  | "overview"
  | InvisibleWallKind
  | "corner-bonk"
  | "two-sided-walls"
  | "tilted-walls"
  | "hidden-floors"
  | "objects";

interface Article {
  id: InfoTopic;
  title: string;
  /** The probe kind it describes, for the colour chip. */
  kind?: InvisibleWallKind;
  /** One line under the title. */
  lead: string;
  sections: { heading: string; paragraphs: string[] }[];
}

const ARTICLES: Article[] = [
  {
    id: "overview",
    title: "Reading the viewer",
    lead: "What the coloured boxes are, and how they're found.",
    sections: [
      {
        heading: "What the boxes mean",
        paragraphs: [
          "Each box marks spots where the level's collision misbehaves for Mario, with a " +
            "colour per kind of problem. Click a box for the details of that spot, then " +
            "\"What is this?\" for the page here that explains it.",
          "The boxes sit where Mario's centre would be, not where his body is. Mario is " +
            "about 100 units wide, so he usually runs into a problem a little before he " +
            "reaches its box.",
        ],
      },
      {
        heading: "How they're found",
        paragraphs: [
          "Nothing is guessed from how the level looks. The probe runs a copy of the game's " +
            "own collision code (finding floors, ceilings and walls, and the steps Mario " +
            "takes each frame) along every edge of the level's collision, and reports " +
            "where a step behaves differently from what the visible geometry suggests.",
          "Object collision (platforms, boxes, scenery objects) is drawn live, but its " +
            "problems are only worked out while the game is paused, so the probe has time " +
            "to do it properly.",
        ],
      },
    ],
  },
  {
    id: "exposed-ceiling",
    kind: "exposed-ceiling",
    title: "Invisible walls from ceilings",
    lead: "Mario is stopped by nothing, often in mid-air.",
    sections: [
      {
        heading: "What you see",
        paragraphs: [
          "Mario runs or jumps into empty space and stops as if he hit a wall. In the air " +
            "he bonks. It can happen far above any geometry.",
        ],
      },
      {
        heading: "Why it happens",
        paragraphs: [
          "Every step, the game finds the floor under Mario's next position, then the " +
            "ceiling above that floor. If that ceiling is lower than the top of Mario's " +
            "head, the step is refused.",
          "The ceiling it finds can be far below Mario: the underside of a platform he is " +
            "above, or the ceiling of a room below him. Anywhere over a ceiling and under " +
            "the next floor up is blocked, however much open air there is.",
          "Common causes: a ceiling triangle that sticks out past the wall around it, a " +
            "floating block with a bottom face but no top, and walls that lean over " +
            "slightly (see \"Walls that aren't walls\").",
        ],
      },
      {
        heading: "How to fix it",
        paragraphs: [
          "Trim ceilings so they don't stick out past their walls, give floating blocks a " +
            "top face wherever Mario can get above them, and make leaning walls exactly " +
            "vertical.",
        ],
      },
    ],
  },
  {
    id: "corner-bonk",
    title: "Bonks at block corners",
    lead: "A wall kick off a corner turns into a bonk.",
    sections: [
      {
        heading: "What you see",
        paragraphs: [
          "Jumping into a block right at one of its corners, Mario bonks and falls instead " +
            "of getting a wall kick. A little further along the face it works fine.",
        ],
      },
      {
        heading: "Why it happens",
        paragraphs: [
          "To find floors and ceilings the game rounds Mario's position to a whole " +
            "collision unit (toward zero in the unpatched game, always downward in hacks " +
            "that scale their collision), and it counts a triangle's edges and corners as " +
            "inside it.",
          "So just outside a block's corner, on the side the rounding pulls toward the " +
            "block, the lookup lands on the corner itself, under the block, and finds the " +
            "block's bottom face. That " +
            "\"ceiling\" is below Mario's head, so his step is refused with no wall to " +
            "kick off: he bonks.",
          "Walls don't push Mario away from a corner like that (see \"Leaky wall " +
            "edges\"), and sliding along the face carries him to it, so many approaches " +
            "end at the same spot.",
        ],
      },
      {
        heading: "How to fix it",
        paragraphs: [
          "Pull the block's bottom face in by one collision unit at those corners, or " +
            "remove the bottom face if Mario never needs to bump into the block from " +
            "below.",
        ],
      },
      {
        heading: "In the viewer",
        paragraphs: ["A single-column \"exposed ceiling\" box right at the block's corner."],
      },
    ],
  },
  {
    id: "leaky-wall",
    kind: "leaky-wall",
    title: "Leaky wall edges",
    lead: "Mario clips into a wall, gets pushed out, and does it again.",
    sections: [
      {
        heading: "What you see",
        paragraphs: [
          "Holding into a wall near one of its ends, Mario sinks partway into it, gets " +
            "pushed back out, sinks in again, over and over. Wall kicks there are " +
            "unreliable, while the other end of the same wall behaves normally.",
        ],
      },
      {
        heading: "Why it happens",
        paragraphs: [
          "A wall only pushes Mario if his centre lines up with it, and the game checks " +
            "that on just one axis: X for a wall facing mostly along Z, Z for one facing " +
            "mostly along X. It never measures distance along the wall.",
          "The push moves Mario out along the wall's normal. On a diagonal wall that " +
            "normal leans along the checked axis, so near the end it leans toward, the " +
            "push carries Mario past the wall's extent on that axis. Next frame the wall " +
            "doesn't see him, so he walks back in until he lines up again.",
          "The leaky strip is 50 × the lean wide on that axis: nothing on a wall running " +
            "straight along X or Z, up to about 35 units on a 45° wall. Along a long wall " +
            "the next triangle catches Mario where this one lets go, so it only matters at " +
            "free edges: outside corners, the ends of walls, thin posts.",
        ],
      },
      {
        heading: "How to fix it",
        paragraphs: [
          "Line the wall up with the X or Z axis, make the face wider so the strip is a " +
            "smaller part of it, or put another wall where it can catch Mario at that end.",
        ],
      },
      {
        heading: "In the viewer",
        paragraphs: [
          "By default (2D) the leaky strip is painted on the wall itself: the part of the " +
            "face to stay off if you want it to hold you or to wall kick from it. Switch " +
            "leaky edges to 3D in the settings to see the exact cells in front of the wall instead, where " +
            "Mario's centre can get closer than 50 units with nothing pushing him. Clicking " +
            "either tells you how close he can get and how much of the face leaks.",
          "Only the bad ones show by default: faces where the strip covers a third or more " +
            "of the face, like narrow posts and thin walls. The soft end of a long diagonal " +
            "wall leaks too, but it is a small part of the face; tick \"Include mild ones\" " +
            "under the leaky row to see those as well.",
        ],
      },
    ],
  },
  {
    id: "out-of-bounds",
    kind: "out-of-bounds",
    title: "Cracks with no floor",
    lead: "A thin line Mario can't cross.",
    sections: [
      {
        heading: "What you see",
        paragraphs: [
          "An invisible wall along a seam in the floor. In the air, touching it is a bonk.",
        ],
      },
      {
        heading: "Why it happens",
        paragraphs: [
          "If there is no floor under Mario's next position the game treats it as out of " +
            "bounds and refuses the step. Floor triangles that don't quite meet, or that " +
            "only meet once their positions are rounded, leave a gap one unit wide with no " +
            "floor in it.",
        ],
      },
      {
        heading: "How to fix it",
        paragraphs: [
          "Make neighbouring floor triangles share their vertices exactly, and remove tiny " +
            "slivers. The viewer only shows narrow cracks; the open edge of the level is " +
            "left out on purpose.",
        ],
      },
    ],
  },
  {
    id: "two-sided-walls",
    title: "Walls push from both sides",
    lead: "Why Mario gets shoved sideways near thin walls.",
    sections: [
      {
        heading: "What you see",
        paragraphs: [
          "Mario is pushed in an odd direction near a thin wall or a corner, or squeezes " +
            "through a thin wall.",
        ],
      },
      {
        heading: "Why it happens",
        paragraphs: [
          "In the unpatched game a wall pushes Mario whenever his centre is within 50 " +
            "units of its plane, in front of it or behind it, and always toward its front. " +
            "Behind a thin wall he is pushed through to the other side, and next to a " +
            "corner the face around the corner can grab him and push him its way. Several " +
            "walls in reach all push at once.",
          "Frame's collision patch makes walls one-sided; the viewer reads which wall " +
            "routine the ROM uses and simulates that one.",
        ],
      },
      {
        heading: "How to fix it",
        paragraphs: ["Keep solid geometry thicker than about 100 units where Mario can reach it."],
      },
    ],
  },
  {
    id: "tilted-walls",
    title: "Walls that aren't walls",
    lead: "A slightly leaning wall becomes a floor or a ceiling.",
    sections: [
      {
        heading: "Why it happens",
        paragraphs: [
          "The game sorts each triangle by its slope: it's a wall only if it is within a " +
            "hair of vertical (a normal Y under 0.01, about half a degree, in the unpatched " +
            "game). A wall leaning back is a steep floor, which Mario slides off; a wall " +
            "leaning over is a ceiling, which makes invisible walls around it (see " +
            "\"Invisible walls from ceilings\").",
          "The viewer reads the threshold from the ROM, and colours each triangle by what " +
            "the game thinks it is: floors blue, walls orange, ceilings purple.",
        ],
      },
      {
        heading: "How to fix it",
        paragraphs: [
          "Make walls exactly vertical. A purple triangle in the middle of a wall is the " +
            "giveaway.",
        ],
      },
    ],
  },
  {
    id: "hidden-floors",
    title: "Floors hidden by other floors",
    lead: "Why the game sometimes ignores a floor that's clearly there.",
    sections: [
      {
        heading: "Why it happens",
        paragraphs: [
          "The game keeps the floors in each area in a list sorted by the height of each " +
            "triangle's first vertex, and stops at the first one that is under Mario. A " +
            "steep ramp whose first vertex is high can come before a flat platform it " +
            "overlaps, so the platform is never found there.",
          "Mario then falls through, stands at the wrong height, or meets invisible walls " +
            "high above the platform. The viewer accounts for this when it works out how " +
            "far up an invisible wall goes.",
        ],
      },
      {
        heading: "How to fix it",
        paragraphs: [
          "Avoid steep triangles overlapping flat floors from above, or split them so they " +
            "don't share an area.",
        ],
      },
    ],
  },
  {
    id: "objects",
    title: "Object collision",
    lead: "Platforms, boxes and scenery objects.",
    sections: [
      {
        heading: "What the viewer does",
        paragraphs: [
          "Every solid object's collision is drawn where the object is now, built the way " +
            "the game builds it. Its invisible walls and leaky edges are only worked out " +
            "while the game is paused (or nothing is moving), and go away when things " +
            "move again.",
        ],
      },
      {
        heading: "Worth knowing",
        paragraphs: [
          "The game only loads an object's collision while Mario is within its collision " +
            "distance, and some objects stop being solid without disappearing (a defeated " +
            "boss). The viewer watches which objects the game actually treats as solid.",
        ],
      },
    ],
  },
];

export interface InfoPanel {
  open(topic?: InfoTopic): void;
  close(): void;
  toggle(): void;
}

const swatch = (c: number): string => "#" + c.toString(16).padStart(6, "0");

export function createInfoPanel(container: HTMLElement): InfoPanel {
  const panel = document.createElement("div");
  panel.className = "info-panel";
  panel.style.display = "none";

  const head = document.createElement("div");
  head.className = "info-head";
  const title = document.createElement("span");
  title.textContent = "Collision guide";
  const closeBtn = document.createElement("button");
  closeBtn.className = "info-close";
  closeBtn.textContent = "×";
  closeBtn.title = "Close (Esc)";
  closeBtn.addEventListener("click", () => close());
  head.append(title, closeBtn);

  const nav = document.createElement("div");
  nav.className = "info-nav";
  const body = document.createElement("div");
  body.className = "info-body";
  panel.append(head, nav, body);
  container.appendChild(panel);

  const navButtons = new Map<InfoTopic, HTMLButtonElement>();
  for (const a of ARTICLES) {
    const b = document.createElement("button");
    b.textContent = a.title;
    if (a.kind) {
      const chip = document.createElement("span");
      chip.className = "info-chip";
      chip.style.background = swatch(ANOMALY_KIND_COLOR[a.kind]);
      b.prepend(chip);
    }
    b.addEventListener("click", () => show(a.id));
    nav.appendChild(b);
    navButtons.set(a.id, b);
  }

  let current: InfoTopic = "overview";
  function show(id: InfoTopic): void {
    const a = ARTICLES.find((x) => x.id === id) ?? ARTICLES[0];
    current = a.id;
    for (const [k, b] of navButtons) b.classList.toggle("active", k === a.id);
    body.replaceChildren();
    const h = document.createElement("h2");
    h.textContent = a.title;
    const lead = document.createElement("p");
    lead.className = "info-lead";
    lead.textContent = a.lead;
    body.append(h, lead);
    for (const s of a.sections) {
      const sh = document.createElement("h3");
      sh.textContent = s.heading;
      body.appendChild(sh);
      for (const text of s.paragraphs) {
        const p = document.createElement("p");
        p.textContent = text;
        body.appendChild(p);
      }
    }
    body.scrollTop = 0;
  }

  function open(topic?: InfoTopic): void {
    show(topic ?? current);
    panel.style.display = "";
  }
  function close(): void {
    panel.style.display = "none";
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panel.style.display !== "none") close();
  });

  return {
    open,
    close,
    toggle: () => (panel.style.display === "none" ? open() : close()),
  };
}
