// The RDP's mode words, boiled down to what a GPU needs to be told.

export const GEO = {
  zbuffer: 0x00000001,
  shade: 0x00000004,
  cullFront: 0x00001000,
  cullBack: 0x00002000,
  fog: 0x00010000,
  lighting: 0x00020000,
  textureGen: 0x00040000,
} as const;

// Othermode, low word.
const Z_CMP = 0x10;
const Z_UPD = 0x20;
const ZMODE_DEC = 0xc00;
const CVG_X_ALPHA = 0x1000;
const FORCE_BL = 0x4000;

export interface RenderMode {
  blend: "opaque" | "cutout" | "blend";
  alphaTest: boolean;
  depthTest: boolean;
  depthWrite: boolean;
  decal: boolean;
  /** The first blender cycle mixes in the fog colour by shade alpha. */
  fog: boolean;
}

/** The blender's setup (`lo`: othermode low word). `cycle`: see FrameMaterial. */
export function renderMode(lo: number, cycle: number): RenderMode {
  // Two-cycle blending does its real work in the second cycle's fields.
  const shift = cycle === 1 ? 0 : 2;
  const mux = (lo >>> 16) >>> shift;
  const p = (mux >> 12) & 3; // first colour in
  const a = (mux >> 8) & 3; // its factor
  const m = (mux >> 4) & 3; // second colour in
  const b = mux & 3; // its factor
  // in * A_IN + memory * (1 - A): the one transparency SM64 uses.
  const mixes = (lo & FORCE_BL) !== 0 && p === 0 && a === 0 && m === 1 && b === 0;
  const cutout = (lo & CVG_X_ALPHA) !== 0;
  return {
    blend: cycle >= 2 ? "cutout" : cutout && !mixes ? "cutout" : mixes ? "blend" : "opaque",
    alphaTest: (lo & 3) === 1,
    depthTest: (lo & Z_CMP) !== 0 && cycle < 2,
    depthWrite: (lo & Z_UPD) !== 0 && cycle < 2,
    decal: (lo & ZMODE_DEC) === ZMODE_DEC,
    fog: cycle === 1 && (lo >>> 30) === 3 && ((lo >>> 26) & 3) === 2,
  };
}

/** The render mode the game sets for each of its eight drawing layers
 * (renderModeTable_1Cycle, with the depth buffer on; the fog variant is
 * chosen by the level's own lists). Low word of othermode. */
export const LAYER_RENDER_MODE: readonly number[] = [
  0x0f0a4000, // force: OPA_SURF
  0x00552078, // opaque: AA_ZB_OPA_SURF
  0x00552d58, // opaque decal: AA_ZB_OPA_DECAL
  0x00552478, // opaque inter: AA_ZB_OPA_INTER
  0x00553078, // alpha: AA_ZB_TEX_EDGE
  0x005049d8, // transparent: AA_ZB_XLU_SURF
  0x00504dd8, // transparent decal: AA_ZB_XLU_DECAL
  0x005045d8, // transparent inter: AA_ZB_XLU_INTER
];
