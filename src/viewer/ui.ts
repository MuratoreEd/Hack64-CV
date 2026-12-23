// Small pieces the panels are built from.

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  text = "",
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

/** Settings that outlive the page. Without storage they just aren't kept. */
export const prefs = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  /** null forgets it. */
  set(key: string, value: string | null): void {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // private mode, or full
    }
  },
};

export const show = (e: HTMLElement, on: boolean): void => {
  e.style.display = on ? "" : "none";
};

/** Is this key press going into a text field? */
export function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return (
    t != null &&
    (t.tagName === "TEXTAREA" || t.isContentEditable || (t instanceof HTMLInputElement && t.type === "text"))
  );
}

export interface CheckRow {
  row: HTMLLabelElement;
  box: HTMLInputElement;
  count: HTMLSpanElement;
}

/** A checkbox with a name, maybe a color swatch, and a count at the end. */
export function checkRow(text: string, checked: boolean, onChange: (on: boolean) => void, swatch?: string): CheckRow {
  const row = el("label", "row");
  const box = el("input");
  box.type = "checkbox";
  box.checked = checked;
  box.addEventListener("change", () => onChange(box.checked));
  row.append(box);
  if (swatch !== undefined) {
    const s = el("span", "swatch");
    s.style.background = swatch;
    row.append(s);
  }
  const count = el("span", "count");
  row.append(el("span", "name", text), count);
  return { row, box, count };
}

/** Buttons side by side of which one is on. */
export function segmented<T extends string>(
  label: string,
  options: { value: T; text: string; title?: string }[],
  onPick: (value: T) => void,
): { root: HTMLDivElement; buttons: Record<T, HTMLButtonElement>; set(value: T): void } {
  const root = el("div", "segmented");
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", label);
  const buttons = {} as Record<T, HTMLButtonElement>;
  for (const o of options) {
    const b = el("button", "", o.text);
    b.type = "button";
    if (o.title) b.title = o.title;
    b.addEventListener("click", () => onPick(o.value));
    buttons[o.value] = b;
    root.append(b);
  }
  return {
    root,
    buttons,
    set(value) {
      for (const o of options) buttons[o.value].setAttribute("aria-pressed", String(o.value === value));
    },
  };
}

/** A part of the sidebar that folds away, and stays as the user left it. */
export function section(
  id: string,
  title: string,
  openAtFirst = true,
): { root: HTMLElement; head: HTMLElement; body: HTMLElement; count: HTMLSpanElement } {
  const key = `ivw.section.${id}`;
  const root = el("section", "sec");
  const head = el("div", "sec-head");
  const toggle = el("button", "sec-toggle");
  toggle.type = "button";
  const count = el("span", "count");
  toggle.append(el("span", "caret"), el("span", "", title));
  head.append(toggle, count);
  const body = el("div", "sec-body");
  root.append(head, body);
  const set = (open: boolean): void => {
    toggle.setAttribute("aria-expanded", String(open));
    show(body, open);
  };
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    set(open);
    prefs.set(key, open ? "1" : "0");
  });
  const kept = prefs.get(key);
  set(kept === null ? openAtFirst : kept === "1");
  return { root, head, body, count };
}
