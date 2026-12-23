// Windows' own "Select folder" dialog, over COM like webview.ts. It holds up
// whoever opens it until it is closed, so standalone.ts gives it a process of
// its own: the bridge must not stand still.

import koffi from "koffi";
import { com, guidBytes } from "./webview.js";

type Ptr = unknown;

const ole32 = koffi.load("ole32.dll");
const shell32 = koffi.load("shell32.dll");
const user32 = koffi.load("user32.dll");
const CoInitializeEx = ole32.func("long CoInitializeEx(void *reserved, uint32 kind)");
const CoTaskMemFree = ole32.func("void CoTaskMemFree(void *p)");
const CoCreateInstance = ole32.func(
  "long CoCreateInstance(void *clsid, void *outer, uint32 context, void *iid, _Out_ void **object)",
);
const SHCreateItemFromParsingName = shell32.func(
  "long SHCreateItemFromParsingName(str16 path, void *bind, void *iid, _Out_ void **item)",
);
const SHGetKnownFolderPath = shell32.func(
  "long SHGetKnownFolderPath(void *id, uint32 flags, intptr_t token, _Out_ void **path)",
);
const SetProcessDpiAwarenessContext = user32.func("bool SetProcessDpiAwarenessContext(intptr_t context)");

const P = {
  show: koffi.proto("long FP_Show(void *self, intptr_t owner)"),
  setInt: koffi.proto("long FP_SetInt(void *self, uint32 value)"),
  getPtr: koffi.proto("long FP_GetPtr(void *self, _Out_ void **value)"),
  setPtr: koffi.proto("long FP_SetPtr(void *self, void *value)"),
  setText: koffi.proto("long FP_SetText(void *self, str16 value)"),
  getName: koffi.proto("long FP_GetName(void *self, uint32 kind, _Out_ void **value)"),
};
const FILE_OPEN_DIALOG = guidBytes("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7");
const IFILE_OPEN_DIALOG = guidBytes("D57C7288-D4AD-4768-BE02-9D969532D960");
const ISHELL_ITEM = guidBytes("43826D1E-E718-42EE-BC55-A1E261C37BFE");
const PICTURES = guidBytes("33E28130-4E1E-4676-835A-98395C3BC3BB");
const FOS_PICKFOLDERS = 0x20;
const FOS_FORCEFILESYSTEM = 0x40;
const SIGDN_FILESYSPATH = 0x80058000;

function takeText(p: Ptr): string {
  const text = koffi.decode(p, "char16_t", -1) as string;
  CoTaskMemFree(p);
  return text;
}

/** The user's Pictures folder, wherever they (or OneDrive) moved it. */
export function picturesFolder(): string | null {
  const out: Ptr[] = [null];
  return (SHGetKnownFolderPath(PICTURES, 0, 0, out) as number) >= 0 && out[0] ? takeText(out[0]) : null;
}

/** Ask for a folder; null = cancelled. `owner`: the window it belongs to. */
export function pickFolder(title: string, current: string, owner: number): string | null {
  SetProcessDpiAwarenessContext(-4 /* per monitor, v2 */);
  CoInitializeEx(null, 2 /* COINIT_APARTMENTTHREADED */);
  const out: Ptr[] = [null];
  if ((CoCreateInstance(FILE_OPEN_DIALOG, null, 1, IFILE_OPEN_DIALOG, out) as number) < 0) {
    throw new Error("Windows didn't open the folder picker");
  }
  const dialog = out[0];
  com(dialog, 9 /* SetOptions */, P.setInt, FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);
  com(dialog, 17 /* SetTitle */, P.setText, title);
  const start: Ptr[] = [null];
  if ((SHCreateItemFromParsingName(current, null, ISHELL_ITEM, start) as number) >= 0) {
    com(dialog, 12 /* SetFolder */, P.setPtr, start[0]);
  }
  if (com(dialog, 3 /* Show */, P.show, owner) < 0) return null;
  const item: Ptr[] = [null];
  if (com(dialog, 20 /* GetResult */, P.getPtr, item) < 0) return null;
  const name: Ptr[] = [null];
  if (com(item[0], 5 /* GetDisplayName */, P.getName, SIGDN_FILESYSPATH, name) < 0 || !name[0]) return null;
  return takeText(name[0]);
}
