// The RDP's colour combiner and blender as GLSL, one small program per
// setting the game uses. Colours stay in display space throughout, as they do
// on the N64: nothing here converts to linear.

import { combineFields, type CombineCycle } from "../gfx/frame/interpret";
import type { FrameMaterial } from "../gfx/frame/state";

const VERTEX = /* glsl */ `
attribute vec3 aOffset;
attribute vec4 aUv;
attribute vec4 aShade;
attribute vec4 aPrim;
attribute vec4 aEnv;
attribute vec4 aFogColor;
attribute vec2 aFog;
uniform float uScale;
uniform vec4 uFogDepth;
varying vec4 vUv;
varying vec4 vShade;
varying vec4 vPrim;
varying vec4 vEnv;
varying vec4 vFogColor;
varying float vFog;
void main() {
  vUv = aUv;
  vShade = aShade;
  vPrim = aPrim;
  vEnv = aEnv;
  vFogColor = aFogColor;
  vFog = 0.0;
#ifdef FLAT
  gl_Position = vec4(position.xy, 0.0, 1.0);
#else
  vec4 eye = modelViewMatrix * vec4(position, 1.0);
  eye.xyz += aOffset * uScale;
  // The RSP's fog: a line in the depth the game's own projection gives, per
  // corner and cut off there; big triangles look different per pixel. None
  // behind the eye.
  float z = eye.z / uScale;
  if (uFogDepth.w > 0.0 && z < 0.0) {
    float depth = (z * uFogDepth.x + uFogDepth.y) / (z * uFogDepth.z);
    vFog = clamp((depth * aFog.x + aFog.y) / 255.0, 0.0, 1.0);
  }
  gl_Position = projectionMatrix * eye;
#endif
}`;

const HEAD = /* glsl */ `
uniform sampler2D uTex0;
uniform sampler2D uTex1;
uniform float uAlphaRef;
uniform float uGhost;
uniform vec4 uFlat;
varying vec4 vUv;
varying vec4 vShade;
varying vec4 vPrim;
varying vec4 vEnv;
varying vec4 vFogColor;
varying float vFog;
`;

/** Below this much coverage a cut-out edge isn't drawn. */
const CUTOUT = "0.3";

export function vertexShader(flat: boolean): string {
  return (flat ? "#define FLAT\n" : "") + VERTEX;
}

/** What of a material decides its program (the rest is uniforms). */
export function programKey(m: FrameMaterial, flat: boolean): string {
  return [
    m.cc0, m.cc1, m.cycle, m.blend, +(m.alphaRef > 0), +m.fog, +(m.tex0 !== null), +(m.tex1 !== null),
    +flat, +(m.tex0?.linear ?? true),
  ].join(".");
}

/** `flat`: on the screen layer, where an unfiltered image (text, HUD) is laid
 * out for one texel per N64 pixel. The RDP samples at a pixel's corner, not
 * its centre, and mirrored glyphs rely on it. */
export function fragmentShader(m: FrameMaterial, flat: boolean): string {
  const out = [HEAD, "void main() {"];
  out.push("  vec2 uv0 = vUv.xy;");
  const snap = flat && m.tex0 !== null && !m.tex0.linear;
  if (snap) {
    out.push(
      "  vec2 px = vec2(gl_FragCoord.x - uFlat.x, uFlat.y - gl_FragCoord.y) / uFlat.zw;",
      "  vec2 back = (floor(px + 0.001) - px) * uFlat.zw;",
      "  uv0 += dFdx(vUv.xy) * back.x - dFdy(vUv.xy) * back.y + 0.03 / vec2(textureSize(uTex0, 0));",
    );
  }
  out.push(`  vec4 t0 = ${snap ? "textureLod(uTex0, uv0, 0.0)" : m.tex0 ? "texture2D(uTex0, uv0)" : "vec4(1.0)"};`);
  out.push(`  vec4 t1 = ${m.tex1 ? "texture2D(uTex1, vUv.zw)" : m.tex0 ? "t0" : "vec4(1.0)"};`);
  out.push("  vec4 c = vec4(0.0);");
  if (m.cycle === 2) out.push("  c = t0;");
  else if (m.cycle === 3) out.push("  c = vShade;");
  else {
    const [first, second] = combineFields(m.cc0, m.cc1);
    out.push(combine(first, false));
    if (m.cycle === 1) out.push(combine(second, true));
  }
  out.push("  c = clamp(c, 0.0, 1.0);");
  if (m.alphaRef > 0) out.push("  if (c.a < uAlphaRef) discard;");
  if (m.blend === "cutout") out.push(`  if (c.a < ${CUTOUT}) discard;`);
  if (m.blend !== "blend") out.push("  c.a = 1.0;");
  if (m.fog) out.push("  c.rgb = mix(c.rgb, vFogColor.rgb, vFog);");
  out.push("  c.a *= uGhost;", "  gl_FragColor = c;", "}");
  return out.join("\n");
}

function combine(c: CombineCycle, second: boolean): string {
  const [t0, t1] = second ? ["t1", "t0"] : ["t0", "t1"];
  const base = ["c", t0, t1, "vPrim", "vShade", "vEnv"];
  const rgb = (v: number): string => (v < 6 ? `${base[v]}.rgb` : "");
  const alpha = (v: number): string => (v < 6 ? `${base[v]}.a` : v === 6 ? "1.0" : "0.0");
  const a = rgb(c.a) || (c.a === 6 ? "vec3(1.0)" : c.a === 7 ? NOISE : "vec3(0.0)");
  const b = rgb(c.b) || "vec3(0.0)";
  const cRgb =
    rgb(c.c) ||
    (c.c >= 7 && c.c <= 12 ? `vec3(${base[c.c - 7]}.a)` : "vec3(0.0)");
  const d = rgb(c.d) || (c.d === 6 ? "vec3(1.0)" : "vec3(0.0)");
  const ac = c.ac >= 1 && c.ac < 6 ? `${base[c.ac]}.a` : "0.0";
  return (
    `  c = vec4((${a} - ${b}) * ${cRgb} + ${d}, ` +
    `(${alpha(c.aa)} - ${alpha(c.ab)}) * ${ac} + ${alpha(c.ad)});`
  );
}

const NOISE = "vec3(fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453))";
