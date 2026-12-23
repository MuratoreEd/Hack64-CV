// A web page inside a window of ours: the WebView2 runtime that comes with
// Windows 11 (and, through Edge, nearly every Windows 10), driven over COM
// with koffi. No library is shipped for it. Microsoft's own loader does what
// `runtimeLibrary` and `createWebView` do here: find the installed runtime in
// the registry and call the one function it exports.

import koffi from "koffi";
import fs from "node:fs";
import path from "node:path";

type Ptr = unknown;

const advapi32 = koffi.load("advapi32.dll");
const RegGetValueW = advapi32.func(
  "long RegGetValueW(intptr_t hkey, str16 subKey, str16 value, uint32 flags, void *type, void *data, void *size)",
);
const HKEY_CURRENT_USER = -0x7fffffff;
const HKEY_LOCAL_MACHINE = -0x7ffffffe;
const RRF_RT_REG_SZ = 2;
const RRF_SUBKEY_WOW6432KEY = 0x20000;
const RUNTIME_KEY =
  "SOFTWARE\\Microsoft\\EdgeUpdate\\ClientState\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

function registryText(root: number, key: string, value: string): string | null {
  const data = Buffer.alloc(2048);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  if (RegGetValueW(root, key, value, RRF_RT_REG_SZ | RRF_SUBKEY_WOW6432KEY, null, data, size) !== 0) return null;
  return data.toString("utf16le", 0, size.readUInt32LE()).replace(/\0+$/, "");
}

/** The installed runtime's library, or null if this PC has none. */
export function runtimeLibrary(): string | null {
  for (const root of [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER]) {
    const dir = registryText(root, RUNTIME_KEY, "EBWebView");
    if (!dir) continue;
    const file = path.join(dir, "EBWebView", "x64", "EmbeddedBrowserWebView.dll");
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// --- COM ---------------------------------------------------------------------

const RECT = koffi.struct("WV_RECT", { left: "long", top: "long", right: "long", bottom: "long" });
void RECT;
const proto = (text: string) => koffi.proto(text);
const P = {
  addRef: proto("uint32 WV_AddRef(void *self)"),
  invoke: proto("long WV_Invoke(void *self, intptr_t a, void *b)"),
  query: proto("long WV_Query(void *self, void *iid, void *out)"),
  createController: proto("long WV_CreateController(void *self, intptr_t hwnd, void *handler)"),
  setBounds: proto("long WV_SetBounds(void *self, WV_RECT bounds)"),
  setInt: proto("long WV_SetInt(void *self, int value)"),
  getPtr: proto("long WV_GetPtr(void *self, _Out_ void **value)"),
  getText: proto("long WV_GetText(void *self, _Out_ void **value)"),
  call: proto("long WV_Call(void *self)"),
  setText: proto("long WV_SetText(void *self, str16 value)"),
  addHandler: proto("long WV_AddHandler(void *self, void *handler, _Out_ int64 *token)"),
};
const PTR = koffi.sizeof("void *");

/** Call method number `slot` of a COM object. */
export function com(object: Ptr, slot: number, type: koffi.IKoffiCType, ...args: unknown[]): number {
  const table = koffi.decode(object, "void *");
  return koffi.call(koffi.decode(table, slot * PTR, "void *"), type, object, ...args) as number;
}
function check(hr: number, what: string): void {
  if (hr < 0) throw new Error(`${what} failed (0x${(hr >>> 0).toString(16)})`);
}

/** Little-endian bytes of "XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX". */
export function guidBytes(guid: string): Buffer {
  const [a, b, c, d, e] = guid.split("-");
  const out = Buffer.alloc(16);
  out.writeUInt32LE(parseInt(a, 16), 0);
  out.writeUInt16LE(parseInt(b, 16), 4);
  out.writeUInt16LE(parseInt(c, 16), 6);
  Buffer.from(d + e, "hex").copy(out, 8);
  return out;
}
const IUNKNOWN = guidBytes("00000000-0000-0000-C000-000000000046");
const E_NOINTERFACE = 0x80004002 | 0;

/** An object with the one method a WebView2 handler has. Lives as long as
 * the program: there are only ever a few. */
function handler(iid: string, invoke: (a: number | bigint, b: Ptr) => void): Ptr {
  const own = guidBytes(iid);
  const object = koffi.alloc("void *", 1);
  const table = koffi.alloc("void *", 4);
  const methods = [
    koffi.register((_self: Ptr, id: Ptr, out: Ptr) => {
      const asked = Buffer.from(koffi.decode(id, "uint8_t", 16) as Uint8Array);
      const ours = asked.equals(own) || asked.equals(IUNKNOWN);
      koffi.encode(out, "void *", ours ? object : null);
      return ours ? 0 : E_NOINTERFACE;
    }, koffi.pointer(P.query)),
    koffi.register(() => 1, koffi.pointer(P.addRef)),
    koffi.register(() => 1, koffi.pointer(P.addRef)),
    koffi.register((_self: Ptr, a: number | bigint, b: Ptr) => {
      invoke(a, b);
      return 0;
    }, koffi.pointer(P.invoke)),
  ];
  methods.forEach((m, i) => koffi.encode(table, i * PTR, "void *", m));
  koffi.encode(object, "void *", table);
  return object;
}

const ole32 = koffi.load("ole32.dll");
const CoInitializeEx = ole32.func("long CoInitializeEx(void *reserved, uint32 kind)");
const CoTaskMemFree = ole32.func("void CoTaskMemFree(void *p)");

export interface WebView {
  resize(width: number, height: number): void;
  /** The window was moved: menus and tooltips have to follow. */
  moved(): void;
  /** Give the page the keyboard. */
  focus(): void;
  setVisible(on: boolean): void;
  close(): void;
}

/** Fill `hwnd` with the page at `url`. The answer comes through the window's
 * message loop: call on the thread that runs it. `dataDir`: where the page's
 * settings are kept. `openLink`: a link that wants a window of its own. */
export function createWebView(
  hwnd: number | bigint,
  url: string,
  dataDir: string,
  openLink: (url: string) => void,
  done: (view: WebView | null, error: string) => void,
): void {
  const fail = (err: unknown): void => done(null, (err as Error).message);
  try {
    const file = runtimeLibrary();
    if (!file) throw new Error("WebView2 is not installed");
    CoInitializeEx(null, 2 /* COINIT_APARTMENTTHREADED */);
    const create = koffi
      .load(file)
      .func(
        "long CreateWebViewEnvironmentWithOptionsInternal(bool checkRunning, int kind, str16 dataDir, void *options, void *handler)",
      );
    const onController = handler("6C4819F3-C9B7-4260-8127-C9F5BDE7F68C", (hr, controller) => {
      try {
        check(Number(hr), "creating the view");
        com(controller, 1, P.addRef);
        const out: Ptr[] = [null];
        check(com(controller, 25 /* get_CoreWebView2 */, P.getPtr, out), "get_CoreWebView2");
        const page = out[0];
        const onNewWindow = handler("D4C185FE-C81C-4989-97AF-2D3FA7AB5651", (_sender, args) => {
          const text: Ptr[] = [null];
          com(args, 6 /* put_Handled */, P.setInt, 1);
          if (com(args, 3 /* get_Uri */, P.getText, text) < 0 || !text[0]) return;
          const link = koffi.decode(text[0], "char16_t", -1) as string;
          CoTaskMemFree(text[0]);
          openLink(link);
        });
        com(page, 44 /* add_NewWindowRequested */, P.addHandler, onNewWindow, [0]);
        check(com(page, 5 /* Navigate */, P.setText, url), "Navigate");
        done(
          {
            resize: (w, h) =>
              void com(controller, 6 /* put_Bounds */, P.setBounds, { left: 0, top: 0, right: w, bottom: h }),
            moved: () => void com(controller, 23 /* NotifyParentWindowPositionChanged */, P.call),
            focus: () => void com(controller, 12 /* MoveFocus */, P.setInt, 0),
            setVisible: (on) => void com(controller, 4 /* put_IsVisible */, P.setInt, on ? 1 : 0),
            close: () => void com(controller, 24 /* Close */, P.call),
          },
          "",
        );
      } catch (err) {
        fail(err);
      }
    });
    const onEnvironment = handler("4E8A3389-C9D8-4BD2-B6B5-124FEE6CC14D", (hr, environment) => {
      try {
        check(Number(hr), "starting WebView2");
        com(environment, 1, P.addRef);
        check(com(environment, 3 /* CreateCoreWebView2Controller */, P.createController, hwnd, onController), "creating the view");
      } catch (err) {
        fail(err);
      }
    });
    check(create(true, 0, dataDir, null, onEnvironment) as number, "starting WebView2");
  } catch (err) {
    fail(err);
  }
}
