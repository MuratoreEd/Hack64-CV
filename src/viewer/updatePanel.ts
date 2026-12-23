// "Version x is available": the notice at the top of the HUD in a public
// release, and the setting that turns the check off. The work is the exe's
// (bridge/src/update.ts); this asks for it and shows how it goes.

import { APP_VERSION } from "../version";
import {
  HEALTH_PATH,
  UPDATE_CHECK_PATH,
  UPDATE_HEADER,
  UPDATE_INSTALL_PATH,
  UPDATE_PATH,
  type UpdateStatus,
} from "../net/update";

/** "0": never contact GitHub. */
const CHECK_KEY = "hack64cv.updateCheck";
/** When an update restarted the viewer while it was connected: the page that
 * comes back, in a new window or this one, connects again. */
const RECONNECT_KEY = "hack64cv.reconnect";
const POLL_MS = 400;
/** How long the new version may take to come up. */
const RESTART_MS = 60_000;

const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** What the notice says, and what it offers. null = no notice. */
export function updateNotice(
  s: UpdateStatus,
): { text: string; button: string | null; progress: number | null; error: boolean } | null {
  switch (s.phase) {
    case "available":
      return { text: `Version ${s.version} is available`, button: `Update (${mb(s.size)})`, progress: null, error: false };
    case "downloading": {
      const text = `Downloading version ${s.version}… ${mb(s.received)} of ${mb(s.size)}`;
      return { text, button: null, progress: s.size ? s.received / s.size : 0, error: false };
    }
    case "installing":
      return { text: `Trying out version ${s.version}…`, button: null, progress: 1, error: false };
    case "restarting":
      return { text: `Starting version ${s.version}…`, button: null, progress: 1, error: false };
    case "failed":
      return { text: `Still on version ${APP_VERSION}. ${s.detail}`, button: "Try again", progress: null, error: true };
    default:
      return null;
  }
}

/** Is this the first page after an update that interrupted a connection? */
export function takeReconnect(): boolean {
  try {
    const at = Number(localStorage.getItem(RECONNECT_KEY));
    localStorage.removeItem(RECONNECT_KEY);
    return Date.now() - at < 2 * RESTART_MS;
  } catch {
    return false;
  }
}

/** `isLive`: whether the page is connected to the game. */
export function createUpdatePanel(isLive: () => boolean): {
  notice: HTMLElement;
  setting: HTMLElement;
} {
  const notice = document.createElement("div");
  notice.className = "update";
  notice.style.display = "none";
  const text = document.createElement("div");
  const bar = document.createElement("progress");
  const updateBtn = document.createElement("button");
  updateBtn.title = "Downloads it from GitHub and restarts this tool. Your game keeps running.";
  const news = document.createElement("details");
  const newsTitle = document.createElement("summary");
  newsTitle.textContent = "What's new";
  const newsText = document.createElement("div");
  newsText.className = "notes";
  news.append(newsTitle, newsText);
  const links = document.createElement("div");
  links.className = "links";
  const page = document.createElement("a");
  page.target = "_blank";
  page.rel = "noopener noreferrer";
  page.textContent = "Download page";
  const later = document.createElement("button");
  later.textContent = "Later";
  later.title = "Hides this until the viewer is opened again";
  links.append(page, later);
  notice.append(text, bar, updateBtn, news, links);

  let hidden = false;
  let following = false;

  const show = (s: UpdateStatus): void => {
    const n = hidden ? null : updateNotice(s);
    notice.style.display = n ? "" : "none";
    if (!n) return;
    text.textContent = n.text;
    text.className = n.error ? "error" : "";
    bar.style.display = n.progress === null ? "none" : "";
    bar.value = n.progress ?? 0;
    updateBtn.style.display = n.button ? "" : "none";
    updateBtn.textContent = n.button ?? "";
    news.style.display = s.notes && n.button ? "" : "none";
    if (newsText.textContent !== s.notes) newsText.textContent = s.notes;
    links.style.display = n.button ? "" : "none";
    page.style.display = s.page ? "" : "none";
    page.href = s.page;
  };
  const say = (message: string): void => {
    text.textContent = message;
    text.className = "error";
    bar.style.display = "none";
  };

  const ask = async (path: string, method: "GET" | "POST"): Promise<UpdateStatus | null> => {
    try {
      const res = await fetch(path, { method, headers: method === "POST" ? { [UPDATE_HEADER]: "1" } : {} });
      return res.ok ? ((await res.json()) as UpdateStatus) : null;
    } catch {
      return null;
    }
  };

  /** The exe is being replaced: load the new one's page once it is up. */
  const awaitRestart = async (version: string): Promise<void> => {
    // Now: in the app's own window this page goes away with the old version.
    try {
      if (isLive()) localStorage.setItem(RECONNECT_KEY, String(Date.now()));
    } catch {
      // no storage: the user connects by hand
    }
    const until = Date.now() + RESTART_MS;
    while (Date.now() < until) {
      await sleep(POLL_MS);
      try {
        const body = await (await fetch(HEALTH_PATH, { cache: "no-store" })).text();
        if (body.trim() !== `sm64-iwv ${version}`) continue; // the old one, on its way out
      } catch {
        continue;
      }
      location.reload();
      return;
    }
    say(`Version ${version} is installed but didn't come back up. Start the exe again, then reload this page.`);
  };

  /** Show an update under way until it is over. */
  const follow = async (): Promise<void> => {
    if (following) return;
    following = true;
    let version = "";
    let restarting = false;
    for (let lost = 0; lost < 3; ) {
      const s = await ask(UPDATE_PATH, "GET");
      if (!s) {
        if (restarting) break;
        lost++;
      } else {
        lost = 0;
        version = s.version;
        show(s);
        restarting = s.phase === "restarting";
        if (restarting) break;
        if (s.phase !== "downloading" && s.phase !== "installing") {
          following = false;
          return;
        }
      }
      await sleep(POLL_MS);
    }
    if (restarting) await awaitRestart(version);
    else say("The exe was closed before the update finished. Start it again, then reload this page.");
    following = false;
  };

  updateBtn.addEventListener("click", () => {
    updateBtn.blur();
    updateBtn.style.display = "none"; // one click, one update
    void ask(UPDATE_INSTALL_PATH, "POST").then(follow);
  });
  later.addEventListener("click", () => {
    hidden = true;
    notice.style.display = "none";
  });

  const setting = document.createElement("label");
  setting.title =
    "Asks GitHub for the newest version when the viewer opens. Off: this tool never contacts the internet.";
  const box = document.createElement("input");
  box.type = "checkbox";
  const name = document.createElement("span");
  name.textContent = "Check for updates";
  setting.append(box, name);
  const stored = (): boolean => {
    try {
      return localStorage.getItem(CHECK_KEY) !== "0";
    } catch {
      return true;
    }
  };
  box.checked = stored();
  const check = async (): Promise<void> => {
    const s = await ask(UPDATE_CHECK_PATH, "POST");
    if (s && box.checked) show(s);
  };
  box.addEventListener("change", () => {
    box.blur();
    try {
      localStorage.setItem(CHECK_KEY, box.checked ? "1" : "0");
    } catch {
      // not remembered, but heeded until the page is closed
    }
    hidden = !box.checked;
    if (box.checked) void check();
    else notice.style.display = "none";
  });

  void (async () => {
    // Another tab may have started one already.
    const s = await ask(UPDATE_PATH, "GET");
    if (s && (s.phase === "downloading" || s.phase === "installing" || s.phase === "restarting")) {
      await follow();
    } else if (box.checked) await check();
  })();

  return { notice, setting };
}
