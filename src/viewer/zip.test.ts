import { describe, expect, it } from "vitest";
import { buildZip, crc32 } from "./zip";

describe("zip", () => {
  it("computes the standard CRC-32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("lays out stored entries a reader can find", () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([4, 5]);
    const zip = buildZip([
      { name: "a.png", data: a },
      { name: "b.png", data: b },
    ]);
    const v = new DataView(zip.buffer);
    // End of central directory: 2 entries, directory right after the data.
    const end = zip.length - 22;
    expect(v.getUint32(end, true)).toBe(0x06054b50);
    expect(v.getUint16(end + 10, true)).toBe(2);
    const dir = v.getUint32(end + 16, true);
    expect(dir).toBe(30 + 5 + 3 + 30 + 5 + 2);
    expect(v.getUint32(dir, true)).toBe(0x02014b50);
    // Second central entry points at the second local header, whose data
    // follows its name.
    const second = dir + 46 + 5;
    const local = v.getUint32(second + 42, true);
    expect(v.getUint32(local, true)).toBe(0x04034b50);
    expect([...zip.subarray(local + 30 + 5, local + 30 + 5 + 2)]).toEqual([4, 5]);
    expect(v.getUint32(local + 14, true)).toBe(crc32(b));
  });
});
