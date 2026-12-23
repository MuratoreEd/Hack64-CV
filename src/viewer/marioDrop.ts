// The little Mario in the corner: picked up and dragged into the level, he is
// put down there in the running game. What's under him is judged all the
// while (collision/landing.ts, asked through `aim`); a risky spot asks first,
// one without a floor sends him back to his corner. Enemies nearby are only
// pointed out, while he's held and once more when he's there.

import type { Landing } from "../collision/landing";
import type { Vec3 } from "../net/protocol";

export interface MarioDropCallbacks {
  /** What is at this point of the window; null: not the level. */
  aim(clientX: number, clientY: number): Landing | null;
  /** Mark this landing in the level (null: none). */
  mark(landing: Landing | null): void;
  /** Put him there. The answer goes to `done` or `failed`. */
  drop(pos: Vec3): void;
}

export interface MarioDrop {
  /** Whether there is a game to put him in. */
  setAvailable(on: boolean): void;
  /** He's there. `back`: where he was, null when that's what was asked. */
  done(back: Vec3 | null): void;
  failed(why: string): void;
  /** Another level: there is no going back, and no spot to ask about. */
  reset(): void;
}

/** Our own little fellow, held by the cap. */
const FIGURE = `<svg viewBox="0 0 40 64" width="40" height="64" aria-hidden="true">
<g stroke="#12141a" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">
<path d="M13 44 L11 59 M27 44 L29 59" stroke="#2456c8" stroke-width="7"/>
<path d="M6 60 h9 M25 60 h9" stroke="#6b3a1e" stroke-width="6"/>
<path d="M11 31 L4 41 M29 31 L36 41" stroke="#d02020" stroke-width="6"/>
<circle cx="4" cy="42" r="3.2" fill="#fff"/><circle cx="36" cy="42" r="3.2" fill="#fff"/>
<rect x="10" y="26" width="20" height="21" rx="7" fill="#d02020"/>
<path d="M12 36 h16 v7 a5 5 0 0 1 -5 5 h-6 a5 5 0 0 1 -5 -5 z M14 28 v9 M26 28 v9" fill="#2456c8" stroke="#2456c8" stroke-width="2.4"/>
<circle cx="20" cy="17" r="9.5" fill="#f3bf94"/>
<circle cx="16.5" cy="16.5" r="1.1" fill="#12141a"/><circle cx="23.5" cy="16.5" r="1.1" fill="#12141a"/>
<path d="M14 22 q6 -3.5 12 0" fill="none" stroke="#4a2a16" stroke-width="2.6"/>
<circle cx="20" cy="19" r="2.2" fill="#eaa877" stroke-width="1"/>
<path d="M9 13 q1 -10 11 -10 t11 10 q-11 -4 -22 0 z" fill="#d02020"/>
</g></svg>`;
const FEET = 62;

const HINT = "Drag him into the level to put Mario there in the game.";
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
};

export function createMarioDrop(container: HTMLElement, callbacks: MarioDropCallbacks): MarioDrop {
  const corner = el("div", "drop-corner");
  corner.style.display = "none";
  const card = el("div", "drop-card");
  card.setAttribute("role", "alertdialog");
  const says = el("div", "drop-says");
  says.setAttribute("role", "status");
  const back = el("button", "drop-back", "Put him back");
  back.title = "Put Mario back where he was before you moved him";
  const peg = el("button", "drop-peg");
  peg.innerHTML = FIGURE;
  peg.title = HINT;
  peg.setAttribute("aria-label", HINT);
  corner.append(card, says, back, peg);
  const ghost = el("div", "drop-ghost");
  ghost.innerHTML = FIGURE;
  const label = el("div", "drop-label");
  container.append(corner, ghost, label);

  let was: Vec3 | null = null;
  let drag: { x: number; y: number; lastX: number; swing: number; speed: number; pointer: number } | null = null;
  let landing: Landing | null = null;
  let waiting = false;
  let quiet: ReturnType<typeof setTimeout> | null = null;

  const say = (text: string, bad = false): void => {
    says.textContent = text;
    says.classList.toggle("bad", bad);
    says.style.display = text ? "" : "none";
    if (quiet) clearTimeout(quiet);
    quiet = text ? setTimeout(() => say(""), bad ? 9000 : 5000) : null;
  };
  const showBack = (): void => {
    back.style.display = was && !waiting ? "" : "none";
  };
  const closeCard = (): void => {
    card.replaceChildren();
    card.style.display = "none";
    if (!drag) callbacks.mark(null);
  };
  /** What to look out for where he was sent. */
  let alert = "";
  const send = (pos: Vec3, watchOut = ""): void => {
    alert = watchOut;
    waiting = true;
    peg.classList.add("away");
    showBack();
    say("");
    callbacks.drop(pos);
  };
  const settled = (): void => {
    waiting = false;
    peg.classList.remove("away");
    callbacks.mark(null);
    showBack();
  };

  const ask = (l: Landing): void => {
    const yes = el("button", "drop-yes", "Drop Mario here anyway");
    const no = el("button", "drop-no", "Cancel");
    yes.addEventListener("click", () => {
      card.style.display = "none";
      send(l.pos!, l.alert);
    });
    no.addEventListener("click", closeCard);
    const row = el("div", "drop-row");
    row.append(no, yes);
    card.replaceChildren(el("strong", "", "Are you sure?"), ...[...l.reasons, ...(l.alert ? [l.alert] : [])].map((r) => el("p", "", r)), row);
    card.style.display = "";
    no.focus();
  };

  const stop = (): void => {
    if (!drag) return;
    drag = null;
    ghost.style.display = label.style.display = "none";
    peg.classList.remove("away");
  };
  const cancel = (): void => {
    if (!drag) return;
    stop();
    callbacks.mark(null);
  };

  /** Once per screen frame while he's held: the camera or the floor may move
   * under him even if the mouse doesn't. */
  const hold = (): void => {
    if (!drag) return;
    requestAnimationFrame(hold);
    drag.speed = drag.speed * 0.86 - drag.swing * 0.09 + (drag.x - drag.lastX) * 0.12;
    drag.swing = Math.max(-55, Math.min(55, drag.swing + drag.speed));
    drag.lastX = drag.x;
    ghost.style.transform = `translate(${drag.x - 20}px, ${drag.y - 4}px) rotate(${drag.swing.toFixed(1)}deg)`;
    const over = document.elementFromPoint(drag.x, drag.y);
    landing = over instanceof HTMLCanvasElement ? callbacks.aim(drag.x, drag.y + FEET - 4) : null;
    callbacks.mark(landing);
    label.style.display = landing ? "" : "none";
    if (!landing) return;
    const { verdict, alert: watchOut, note, reasons } = landing;
    const safe = verdict === "safe";
    label.dataset.verdict = safe && watchOut ? "risky" : verdict;
    const about = safe ? [watchOut || note ? note : "Safe to land"] : reasons;
    label.textContent = [...about, watchOut ? `⚠ ${watchOut}` : ""].filter(Boolean).join(" ");
    const left = drag.x + 30 + label.offsetWidth > window.innerWidth;
    label.style.transform = `translate(${drag.x + (left ? -30 - label.offsetWidth : 30)}px, ${drag.y + 8}px)`;
  };

  peg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || waiting) return;
    e.preventDefault();
    closeCard();
    say("");
    try {
      peg.setPointerCapture(e.pointerId);
    } catch {
      // pointer already gone
    }
    landing = null;
    drag = { x: e.clientX, y: e.clientY, lastX: e.clientX, swing: 0, speed: 0, pointer: e.pointerId };
    peg.classList.add("away");
    ghost.style.display = "";
    hold();
  });
  peg.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    if (e.buttons === 0) return cancel(); // the release was missed
    drag.x = e.clientX;
    drag.y = e.clientY;
  });
  peg.addEventListener("pointerup", (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    const over = document.elementFromPoint(e.clientX, e.clientY);
    const l = over instanceof HTMLCanvasElement ? callbacks.aim(e.clientX, e.clientY + FEET - 4) : null;
    stop();
    callbacks.mark(l?.pos ? l : null);
    if (!l) {
      if (over && peg.contains(over)) say(HINT);
    } else if (!l.pos) say(l.reasons.join(" "), true);
    else if (l.verdict === "safe") send(l.pos, l.alert);
    else ask(l);
  });
  peg.addEventListener("pointercancel", cancel);
  peg.addEventListener("click", (e) => {
    if (e.detail === 0) say(HINT); // from the keyboard
    peg.blur(); // or Space (fly up) would press it again
  });
  window.addEventListener("blur", cancel);
  window.addEventListener("keydown", (e) => {
    if (e.code !== "Escape") return;
    cancel();
    if (card.style.display !== "none") closeCard();
  });
  back.addEventListener("click", () => {
    back.blur();
    if (was) send(was);
  });

  ghost.style.display = label.style.display = "none";
  closeCard();
  say("");
  showBack();

  return {
    setAvailable(on) {
      if ((corner.style.display === "") === on) return;
      corner.style.display = on ? "" : "none";
      if (!on) this.reset();
    },
    done(from) {
      was = from;
      settled();
      if (!from) say("Mario's back where he was.");
      else say(alert ? `Mario's there. ⚠ ${alert}` : "Mario's there.", !!alert);
    },
    failed(why) {
      settled();
      say(why, true);
    },
    reset() {
      was = null;
      cancel();
      closeCard();
      settled();
    },
  };
}
