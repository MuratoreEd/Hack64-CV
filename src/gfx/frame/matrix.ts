// The game's matrices: row-major, row vectors (v * M).

import type { Ram } from "../ram";
import type { Mat4 } from "./state";

export function identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

/** a * b: apply `a` first. */
export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      out[r * 4 + c] =
        a[r * 4] * b[c] + a[r * 4 + 1] * b[4 + c] + a[r * 4 + 2] * b[8 + c] + a[r * 4 + 3] * b[12 + c];
    }
  }
  return out;
}

/** The inverse of a rotation and translation (a camera). */
export function invertRigid(m: Mat4): Mat4 {
  const out = identity();
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[r * 4 + c] = m[c * 4 + r];
  for (let c = 0; c < 3; c++) {
    out[12 + c] = -(m[12] * out[c] + m[13] * out[4 + c] + m[14] * out[8 + c]);
  }
  return out;
}

export function isRigid(m: Mat4): boolean {
  for (let r = 0; r < 3; r++) {
    for (let q = r; q < 3; q++) {
      const dot = m[r * 4] * m[q * 4] + m[r * 4 + 1] * m[q * 4 + 1] + m[r * 4 + 2] * m[q * 4 + 2];
      if (Math.abs(dot - (r === q ? 1 : 0)) > 0.002) return false;
    }
  }
  return Math.abs(m[3]) + Math.abs(m[7]) + Math.abs(m[11]) < 1e-4 && Math.abs(m[15] - 1) < 1e-4;
}

/** An Mtx as the RSP reads it: sixteen integer halves, then the fractions.
 * Some hacks (Peach's Ruby) scale every matrix whole, w included, to keep big
 * levels within range. That changes nothing on screen, so it is undone here:
 * a matrix that places things always comes out with w = 1. */
export function readFixedMatrix(ram: Ram, addr: number): Mat4 {
  const m = new Float64Array(16);
  for (let i = 0; i < 16; i++) m[i] = ram.s16(addr + i * 2) + ram.u16(addr + 32 + i * 2) / 65536;
  const w = m[15];
  if (w !== 1 && w > 0 && m[3] === 0 && m[7] === 0 && m[11] === 0) for (let i = 0; i < 16; i++) m[i] /= w;
  return m;
}

export function readFloatMatrix(ram: Ram, addr: number): Mat4 {
  const m = new Float64Array(16);
  for (let i = 0; i < 16; i++) m[i] = ram.f32(addr + i * 4);
  return m;
}

/** Whether two matrices place things alike, up to fixed-point rounding. */
export function sameMatrix(a: Mat4, b: Mat4): boolean {
  for (let i = 0; i < 16; i++) if (!(Math.abs(a[i] - b[i]) <= (i >= 12 ? 0.02 : 1e-4))) return false;
  return true;
}

// The engine's own sines: a table of 4096 steps a turn.
const sin = (a: number): number => Math.sin((((a & 0xffff) >> 4) * Math.PI) / 2048);
const cos = (a: number): number => sin(a + 0x4000);

/** mtxf_rotate_xyz_and_translate: parts of a model. */
export function rotateXyz(t: readonly number[], r: readonly number[]): Mat4 {
  const [sx, cx, sy, cy, sz, cz] = [sin(r[0]), cos(r[0]), sin(r[1]), cos(r[1]), sin(r[2]), cos(r[2])];
  return Float64Array.of(
    cy * cz, cy * sz, -sy, 0,
    sx * sy * cz - cx * sz, sx * sy * sz + cx * cz, sx * cy, 0,
    cx * sy * cz + sx * sz, cx * sy * sz - sx * cz, cx * cy, 0,
    t[0], t[1], t[2], 1,
  );
}

/** mtxf_rotate_zxy_and_translate: whole objects. */
export function rotateZxy(t: readonly number[], r: readonly number[]): Mat4 {
  const [sx, cx, sy, cy, sz, cz] = [sin(r[0]), cos(r[0]), sin(r[1]), cos(r[1]), sin(r[2]), cos(r[2])];
  return Float64Array.of(
    cy * cz + sx * sy * sz, cx * sz, -sy * cz + sx * cy * sz, 0,
    -cy * sz + sx * sy * cz, cx * cz, sy * sz + sx * cy * cz, 0,
    cx * sy, -sx, cx * cy, 0,
    t[0], t[1], t[2], 1,
  );
}

/** mtxf_billboard: at `t` seen through `m`, facing the eye. */
export function billboardAt(m: Mat4, t: readonly number[], roll: number): Mat4 {
  const out = identity();
  out[0] = out[5] = cos(roll);
  out[1] = sin(roll);
  out[4] = -out[1];
  for (let c = 0; c < 3; c++) out[12 + c] = t[0] * m[c] + t[1] * m[4 + c] + t[2] * m[8 + c] + m[12 + c];
  return out;
}

/** mtxf_scale_vec3f: scale a model before `m` places it. */
export function scaled(m: Mat4, s: readonly number[]): Mat4 {
  const out = Float64Array.from(m);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) out[r * 4 + c] *= s[r];
  return out;
}
