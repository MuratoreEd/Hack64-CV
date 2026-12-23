// Makes the packed exe an app of its own rather than a copy of node.exe: its
// icon, the name Windows shows for it (taskbar, Task Manager, "Pinned"), and
// no console window. The icon and name go into the plain node binary, BEFORE
// pkg appends the program to it: Windows' resource functions rewrite the file
// and would lose what is appended.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const koffi = createRequire(path.join(root, "bridge", "package.json"))("koffi");
// (BOOL is an int: declared as a one-byte bool, "discard: no" arrives as yes.)
const kernel32 = koffi.load("kernel32.dll");
const BeginUpdateResourceW = kernel32.func("intptr_t BeginUpdateResourceW(str16 file, int deleteAll)");
const UpdateResourceW = kernel32.func(
  "int UpdateResourceW(intptr_t h, intptr_t type, intptr_t name, uint16 lang, void *data, uint32 size)",
);
const EndUpdateResourceW = kernel32.func("int EndUpdateResourceW(intptr_t h, int discard)");

const RT_ICON = 3;
const RT_GROUP_ICON = 14;
const RT_VERSION = 16;
const ENGLISH = 1033;

const pad4 = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
const wide = (s) => Buffer.from(`${s}\0`, "utf16le");

/** One node of a VERSIONINFO tree: length, value length, is-text, key, value,
 * children, each part on a 4-byte boundary. */
function node(key, value, text, children = []) {
  const name = pad4(Buffer.concat([Buffer.alloc(6), wide(key)]));
  const parts = [name, value];
  for (const c of children) {
    parts.push(Buffer.alloc((4 - (parts.reduce((n, p) => n + p.length, 0) % 4)) % 4), c);
  }
  const out = Buffer.concat(parts);
  out.writeUInt16LE(out.length, 0);
  out.writeUInt16LE(text ? value.length / 2 : value.length, 2);
  out.writeUInt16LE(text ? 1 : 0, 4);
  return out;
}

function versionInfo(version, strings) {
  const [a, b, c] = version.split(".").map(Number);
  const fixed = Buffer.alloc(52);
  [0xfeef04bd, 0x10000, (a << 16) | b, c << 16, (a << 16) | b, c << 16, 0x3f, 0, 0x40004, 1].forEach((v, i) =>
    fixed.writeUInt32LE(v >>> 0, i * 4),
  );
  const none = Buffer.alloc(0);
  const table = node("040904b0", none, true, Object.entries(strings).map(([k, v]) => node(k, wide(v), true)));
  const translation = Buffer.from([0x09, 0x04, 0xb0, 0x04]);
  return node("VS_VERSION_INFO", fixed, false, [
    node("StringFileInfo", none, true, [table]),
    node("VarFileInfo", none, true, [node("Translation", translation, false)]),
  ]);
}

/** Give an exe (nothing appended yet) an icon, a name and a version. */
export function setIdentity(exe, { icon, name, version, file }) {
  const ico = fs.readFileSync(icon);
  const count = ico.readUInt16LE(4);
  const h = BeginUpdateResourceW(exe, 0);
  if (!h) throw new Error(`can't edit ${exe}`);
  const put = (type, id, data) => {
    if (!UpdateResourceW(h, type, id, ENGLISH, data, data ? data.length : 0)) {
      throw new Error(`resource ${type}/${id} of ${exe} failed`);
    }
  };
  // The .ico's directory, with each picture's file offset made its number.
  const group = Buffer.alloc(6 + 14 * count);
  ico.copy(group, 0, 0, 6);
  for (let i = 0; i < count; i++) {
    const at = 6 + 16 * i;
    ico.copy(group, 6 + 14 * i, at, at + 12);
    group.writeUInt16LE(i + 1, 6 + 14 * i + 12);
    const from = ico.readUInt32LE(at + 12);
    put(RT_ICON, i + 1, ico.subarray(from, from + ico.readUInt32LE(at + 8)));
  }
  put(RT_GROUP_ICON, 1, group);
  put(RT_VERSION, 1, versionInfo(version, {
    CompanyName: "Hack64",
    FileDescription: name,
    FileVersion: version,
    InternalName: name,
    LegalCopyright: "GPL-3.0-or-later. Includes Node.js (nodejs.org).",
    OriginalFilename: file,
    ProductName: name,
    ProductVersion: version,
  }));
  if (!EndUpdateResourceW(h, 0)) throw new Error(`saving ${exe} failed`);
}

/** Mark an exe as a windowed program: Windows then opens no console for it. */
export function setWindowed(exe) {
  const fd = fs.openSync(exe, "r+");
  try {
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0x3c);
    const pe = b.readUInt32LE(0);
    fs.readSync(fd, b, 0, 4, pe);
    if (b.readUInt32LE(0) !== 0x4550) throw new Error(`${exe} is not an exe`);
    const at = pe + 24 + 68; // OptionalHeader.Subsystem
    fs.readSync(fd, b, 0, 2, at);
    const was = b.readUInt16LE(0);
    if (was !== 2 && was !== 3) throw new Error(`${exe}: unexpected subsystem ${was}`);
    b.writeUInt16LE(2);
    fs.writeSync(fd, b, 0, 2, at);
  } finally {
    fs.closeSync(fd);
  }
}
