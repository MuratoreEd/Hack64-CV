// The app's window: the viewer's page in a window of its own, so it has a
// taskbar button that is this exe's and can be pinned.
//
// It runs as a second process of the same exe (standalone.ts starts it). A
// window needs a message loop, which stands still while someone drags or
// resizes it; the bridge must not. It ends when its window is closed, which
// ends the program, or by itself when the program is gone.

import koffi from "koffi";
import fs from "node:fs";
import path from "node:path";
import { createWebView, type WebView } from "./webview.js";
import { openLink } from "./win32.js";

const user32 = koffi.load("user32.dll");
const kernel32 = koffi.load("kernel32.dll");
const dwmapi = koffi.load("dwmapi.dll");
const shell32 = koffi.load("shell32.dll");
const gdi32 = koffi.load("gdi32.dll");

const WndProc = koffi.proto("intptr_t AW_WndProc(intptr_t hwnd, uint32 msg, uintptr_t w, intptr_t l)");
const WNDCLASSEXW = koffi.struct("AW_WNDCLASSEXW", {
  size: "uint32",
  style: "uint32",
  proc: koffi.pointer(WndProc),
  classExtra: "int",
  windowExtra: "int",
  instance: "intptr_t",
  icon: "intptr_t",
  cursor: "intptr_t",
  background: "intptr_t",
  menu: "intptr_t",
  name: "str16",
  smallIcon: "intptr_t",
});
const RegisterClassExW = user32.func("uint16 RegisterClassExW(AW_WNDCLASSEXW *c)");
const CreateWindowExW = user32.func(
  "intptr_t CreateWindowExW(uint32 ex, str16 cls, str16 title, uint32 style, int x, int y, int w, int h, intptr_t parent, intptr_t menu, intptr_t instance, void *param)",
);
const DefWindowProcW = user32.func("intptr_t DefWindowProcW(intptr_t hwnd, uint32 msg, uintptr_t w, intptr_t l)");
const DestroyWindow = user32.func("bool DestroyWindow(intptr_t hwnd)");
const ShowWindow = user32.func("bool ShowWindow(intptr_t hwnd, int how)");
const IsIconic = user32.func("bool IsIconic(intptr_t hwnd)");
const SetForegroundWindow = user32.func("bool SetForegroundWindow(intptr_t hwnd)");
const FindWindowW = user32.func("intptr_t FindWindowW(str16 cls, str16 title)");
const GetClientRect = user32.func("bool GetClientRect(intptr_t hwnd, void *rect)");
const SetWindowPos = user32.func("bool SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int w, int h, uint32 flags)");
const GetWindowPlacement = user32.func("bool GetWindowPlacement(intptr_t hwnd, void *p)");
const SetWindowPlacement = user32.func("bool SetWindowPlacement(intptr_t hwnd, void *p)");
const GetMessageW = user32.func("int GetMessageW(void *msg, intptr_t hwnd, uint32 first, uint32 last)");
const TranslateMessage = user32.func("bool TranslateMessage(void *msg)");
const DispatchMessageW = user32.func("intptr_t DispatchMessageW(void *msg)");
const PostQuitMessage = user32.func("void PostQuitMessage(int code)");
const SetTimer = user32.func("uintptr_t SetTimer(intptr_t hwnd, uintptr_t id, uint32 ms, void *fn)");
const LoadCursorW = user32.func("intptr_t LoadCursorW(intptr_t instance, intptr_t name)");
const GetDpiForSystem = user32.func("uint32 GetDpiForSystem()");
const SetProcessDpiAwarenessContext = user32.func("bool SetProcessDpiAwarenessContext(intptr_t context)");
const MessageBoxW = user32.func("int MessageBoxW(intptr_t hwnd, str16 text, str16 title, uint32 type)");
const AllowSetForegroundWindow = user32.func("bool AllowSetForegroundWindow(uint32 pid)");
const GetModuleHandleW = kernel32.func("intptr_t GetModuleHandleW(void *name)");
const OpenProcess = kernel32.func("intptr_t OpenProcess(uint32 access, int inherit, uint32 pid)");
const RtlMoveMemory = kernel32.func("void RtlMoveMemory(void *to, intptr_t from, size_t n)");
const WaitForSingleObject = kernel32.func("uint32 WaitForSingleObject(intptr_t handle, uint32 ms)");
const DwmSetWindowAttribute = dwmapi.func("long DwmSetWindowAttribute(intptr_t hwnd, uint32 what, void *value, uint32 size)");
const ExtractIconExW = shell32.func("uint32 ExtractIconExW(str16 file, int index, void *large, void *small, uint32 n)");
const CreateSolidBrush = gdi32.func("intptr_t CreateSolidBrush(uint32 color)");

const WM_DESTROY = 0x2;
const WM_MOVE = 0x3;
const WM_SIZE = 0x5;
const WM_SETFOCUS = 0x7;
const WM_CLOSE = 0x10;
const WM_ENDSESSION = 0x16;
const WM_TIMER = 0x113;
const WM_DPICHANGED = 0x2e0;
const WS_OVERLAPPEDWINDOW = 0xcf0000;
const WS_CLIPCHILDREN = 0x2000000;
const CW_USEDEFAULT = -0x80000000;
const SW_SHOWNORMAL = 1;
const SW_SHOWMINIMIZED = 2;
const SW_RESTORE = 9;
const SIZE_MINIMIZED = 1;
const SYNCHRONIZE = 0x100000;
/** sizeof(WINDOWPLACEMENT); showCmd is at 8. */
const PLACEMENT_SIZE = 44;
/** The page's own background (src/style.css), as 0xBBGGRR. */
const BACKGROUND = 0x17110f;

/** What the window process ends with when it can't show the page. */
export const NO_WEBVIEW = 3;

/** The app's old name, so that a copy from then is found too. */
const className = (port: number): string => `Hack64CV-${port}`;

/** Bring the window of the copy already running on this port to the front.
 * False = it has none (an older version, or one shown in the browser). */
export function showExisting(port: number): boolean {
  const hwnd = FindWindowW(className(port), null) as number;
  if (!hwnd) return false;
  if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
  SetForegroundWindow(hwnd);
  return true;
}

/** The window shown for this port; 0 = none. */
export function windowOf(port: number): number {
  return Number(FindWindowW(className(port), null));
}

/** Let the window process put its window in front of everything: only the
 * program that was just double-clicked may, and it can pass that on. */
export function allowForeground(): void {
  AllowSetForegroundWindow(0xffffffff /* ASFW_ANY */);
}

/** A plain message, and the only window there is until it is closed. */
export function messageBox(title: string, text: string, error = false): void {
  MessageBoxW(0, text, title, (error ? 0x10 : 0x40) | 0x10000 /* MB_SETFOREGROUND */);
}

export interface WindowOptions {
  title: string;
  port: number;
  /** Where the page's settings and the window's place are kept. */
  dataDir: string;
  /** The program this is the window of. */
  owner: number;
}

/** Show the window and stay until it is closed. Returns the exit code. */
export function runWindow(o: WindowOptions): number {
  const placeFile = path.join(o.dataDir, "window.dat");
  SetProcessDpiAwarenessContext(-4 /* per monitor, v2 */);
  process.env.WEBVIEW2_DEFAULT_BACKGROUND_COLOR = "FF0F1117"; // no white flash
  const owner = OpenProcess(SYNCHRONIZE, 0, o.owner) as number;
  const instance = GetModuleHandleW(null) as number;
  let view: WebView | null = null;
  let code = 0;

  const fit = (hwnd: number): void => {
    const r = Buffer.alloc(16);
    GetClientRect(hwnd, r);
    view?.resize(r.readInt32LE(8), r.readInt32LE(12));
  };
  const savePlace = (hwnd: number): void => {
    const p = Buffer.alloc(PLACEMENT_SIZE);
    p.writeUInt32LE(PLACEMENT_SIZE);
    if (!GetWindowPlacement(hwnd, p)) return;
    if (p.readUInt32LE(8) === SW_SHOWMINIMIZED) p.writeUInt32LE(SW_SHOWNORMAL, 8);
    try {
      fs.writeFileSync(placeFile, p);
    } catch {
      // it opens where Windows likes next time
    }
  };

  const proc = koffi.register((hwnd: number, msg: number, w: number, l: number): number | bigint => {
    switch (msg) {
      case WM_SIZE:
        view?.setVisible(w !== SIZE_MINIMIZED);
        if (w !== SIZE_MINIMIZED) fit(hwnd);
        return 0;
      case WM_MOVE:
        view?.moved();
        return 0;
      case WM_SETFOCUS:
        view?.focus();
        return 0;
      case WM_DPICHANGED: {
        const r = Buffer.alloc(16); // the RECT Windows suggests
        RtlMoveMemory(r, l, 16);
        const [left, top, right, bottom] = [0, 4, 8, 12].map((at) => r.readInt32LE(at));
        SetWindowPos(hwnd, 0, left, top, right - left, bottom - top, 0x14 /* no zorder, no activate */);
        return 0;
      }
      case WM_TIMER:
        if (owner && WaitForSingleObject(owner, 0) === 0) DestroyWindow(hwnd);
        return 0;
      case WM_CLOSE:
        DestroyWindow(hwnd);
        return 0;
      case WM_ENDSESSION:
        if (w) savePlace(hwnd);
        return 0;
      case WM_DESTROY:
        savePlace(hwnd);
        view?.close();
        view = null;
        PostQuitMessage(code);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, w, l) as number | bigint;
  }, koffi.pointer(WndProc));

  const icons = [Buffer.alloc(8), Buffer.alloc(8)];
  ExtractIconExW(process.execPath, 0, icons[0], icons[1], 1);
  RegisterClassExW({
    size: koffi.sizeof(WNDCLASSEXW),
    style: 0,
    proc,
    classExtra: 0,
    windowExtra: 0,
    instance,
    icon: icons[0].readBigInt64LE(),
    cursor: LoadCursorW(0, 32512 /* IDC_ARROW */),
    background: CreateSolidBrush(BACKGROUND),
    menu: 0,
    name: className(o.port),
    smallIcon: icons[1].readBigInt64LE(),
  });
  const scale = (GetDpiForSystem() as number) / 96;
  const hwnd = CreateWindowExW(
    0, className(o.port), o.title, WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
    CW_USEDEFAULT, CW_USEDEFAULT, Math.round(1280 * scale), Math.round(860 * scale),
    0, 0, instance, null,
  ) as number;
  if (!hwnd) return NO_WEBVIEW;
  const on = Buffer.alloc(4);
  on.writeUInt32LE(1);
  DwmSetWindowAttribute(hwnd, 20 /* dark title bar */, on, 4);
  const color = Buffer.alloc(4);
  color.writeUInt32LE(BACKGROUND);
  DwmSetWindowAttribute(hwnd, 35 /* its color; Windows 11 */, color, 4);

  createWebView(hwnd, `http://localhost:${o.port}/`, o.dataDir, openLink, (v, error) => {
    if (!v) {
      console.log(`No app window: ${error}`);
      code = NO_WEBVIEW;
      DestroyWindow(hwnd);
      return;
    }
    view = v;
    // Only now is there something to see: without a page, no empty window
    // flashes up before the browser opens instead.
    let place: Buffer | null = null;
    try {
      place = fs.readFileSync(placeFile);
    } catch {
      // first time
    }
    if (place?.length !== PLACEMENT_SIZE || !SetWindowPlacement(hwnd, place)) ShowWindow(hwnd, SW_SHOWNORMAL);
    SetForegroundWindow(hwnd);
    fit(hwnd);
    v.focus();
  });
  SetTimer(hwnd, 1, 1000, null);

  const msg = Buffer.alloc(48);
  while ((GetMessageW(msg, 0, 0, 0) as number) > 0) {
    TranslateMessage(msg);
    DispatchMessageW(msg);
  }
  return Number(msg.readBigUInt64LE(16)); // WM_QUIT's wParam
}
