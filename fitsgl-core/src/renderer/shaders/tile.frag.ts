/**
 * Tile fragment shader (GLSL ES 3.00) — the single "mega-shader" (decision D5).
 *
 * One program with uniform branches covers every v1.0 display mode so the shader
 * is not rewritten per feature:
 *   - `u_mode`        0 = single-band, 1 = RGB composite (the M4 slot), 2 = weighted
 *                     multi-band trilogy composite (N bands, each with an (R,G,B)
 *                     contribution weight — Dan Coe's faithful trilogy).
 *   - `u_stretchMode` 0 = linear, 1 = log, 2 = asinh, 3 = trilogy, 4 = sqrt — see `stretch.ts`.
 *   - `u_useColormap` single-band only: 0 = grayscale, 1 = sample `u_colormap`.
 *
 * The raw float values live untouched in the R32F textures; this shader does the
 * min/max normalization, the (optional non-linear) stretch, and the grey/LUT
 * mapping on the fly, so changing stretch or colormap never refetches data.
 * NaN pixels (blank/edge padding, preserved bit-exact through the decode path)
 * are emitted as the OPAQUE background colour `u_bg`, not transparent. The
 * settled look is identical (the canvas clears to that same colour), but an
 * opaque no-data pixel OCCLUDES whatever coarse fallback tile was painted beneath
 * it this frame instead of revealing it — so a coarser level's nanmean-grown edge
 * can no longer bleed through the finer level's NaN holes (the zoom-out edge
 * flash). Full alpha is deliberate: it must occlude even mid-crossfade, when the
 * tile on top is otherwise drawn at `u_opacity < 1`. In RGB mode a NaN contributes
 * 0 to its channel and the pixel is background only when all three are NaN (D8).
 *
 * `highp float` is required: R32F samples span the full float range and `mediump`
 * would collapse large pixel values. The asinh/log softening constants are
 * inlined from `stretch.ts` (the same source the tested pure functions use), so
 * the GLSL curve and the TS reference cannot drift.
 */

import { ASINH_SOFTENING, LOG_SOFTENING, MAX_BANDS, TEMPERATURE_GAIN } from '../stretch.js';

/** Format a JS number as a GLSL `float` literal (always with a decimal point). */
function glslFloat(n: number): string {
  return Number.isInteger(n) ? `${n}.0` : `${n}`;
}

/**
 * Emit a literal-indexed dispatch over the `u_band[]` sampler array. GLSL ES
 * 3.00 (spec §4.1.7) requires a sampler-array index to be a *constant integral
 * expression* — a loop induction variable is not one, so `u_band[i]` is invalid
 * even though some drivers unroll the loop and tolerate it. Comparing `idx`
 * against each literal index keeps every `u_band[N]` a compile-time constant.
 */
function bandSamplerDispatch(): string {
  let body = '';
  for (let i = 0; i < MAX_BANDS; i++) {
    body += `  if (idx == ${i}) return sampleXf(u_band[${i}], u_bandXf[${i}], off);\n`;
  }
  return body;
}

export const TILE_FRAG = `#version 300 es
precision highp float;

// Single-band tile, or the R channel in RGB composite mode.
uniform sampler2D u_tile;
// G/B channels for RGB composite mode (the M4 slot; viewer wires these later).
uniform sampler2D u_tileG;
uniform sampler2D u_tileB;
// 1-D palette sampled by the single-band colormap path.
uniform sampler2D u_colormap;

uniform int u_mode;         // 0 = single-band, 1 = RGB composite, 2 = weighted multi-band
uniform int u_stretchMode;  // 0 = linear, 1 = log, 2 = asinh, 3 = trilogy, 4 = sqrt
uniform int u_useColormap;  // single-band: 0 = grayscale, 1 = colormap LUT

uniform float u_min;        // single-band display interval
uniform float u_max;
uniform vec3 u_minRGB;      // RGB mode per-channel interval (M4 slot); trilogy: black points x0
uniform vec3 u_maxRGB;
uniform float u_opacity;    // crossfade-in ramp (1 = fully settled); scales alpha
uniform float u_trilogyK;   // trilogy softening (mode 3); solved on the host from noiselum
uniform float u_trilogyLsat;// trilogy RGB: bias-subtracted luminance mapping to 1
uniform float u_saturation; // composite color saturation (1 = identity, 0 = grayscale)
uniform float u_temperature;// composite white balance (0 = identity, >0 warm, <0 cool)
uniform vec3 u_bg;          // opaque background colour; NaN/no-data pixels emit this

// Declared before the uniform block below: GLSL ES requires the array-size
// identifier to exist before it is used as a uniform array length.
const int MAX_BANDS = ${MAX_BANDS};

// Weighted multi-band trilogy (u_mode == 2): one entry per participating band.
uniform sampler2D u_band[MAX_BANDS]; // band textures, bound by the viewer's unit map
uniform vec3 u_weight[MAX_BANDS];    // per-band (R,G,B) contribution weight
uniform float u_bx0[MAX_BANDS];      // per-band trilogy black point (x0)
uniform float u_bx2[MAX_BANDS];      // per-band trilogy white point (x2)
uniform float u_bk[MAX_BANDS];       // per-band trilogy softening (k)
uniform int u_nBands;                // number of participating bands (<= MAX_BANDS)
uniform vec3 u_weightSum;            // host-precomputed Σ weights per channel

// Per-channel texcoord transform (nested grids), in the channel texture's own
// texels: the draw's source rect spans xy texels starting at texel zw (see
// bandTexTransform). Channel 0 is the single band / R, 1 = G, 2 = B, i = band i
// in multi-band mode. A band on the reference grid gets the identity sentinel
// (0, 0, 0, 0) and samples v_uv exactly as before; a nested coarser band (2^k
// pixel scale) maps the reference tile onto the sub-rectangle of its own texture
// that covers the same sky, so NEAREST picking upsamples it at draw time
// — the one narrow exception to "no in-browser resampling" (D7), exact because
// the grids nest (see nestedGridOffset).
uniform vec4 u_bandXf[MAX_BANDS];

const float LOG_A = ${glslFloat(LOG_SOFTENING)};
const float ASINH_A = ${glslFloat(ASINH_SOFTENING)};
const float TEMPERATURE_GAIN = ${glslFloat(TEMPERATURE_GAIN)};

in vec2 v_uv;
out vec4 outColor;

// Sample one channel's texture through its transform \`xf\` (see u_bandXf); \`off\`
// reports a point past the band's texture (no data: treated exactly like a NaN
// pixel, never the edge texel repeated by CLAMP_TO_EDGE).
//  - Identity (zero extent; every same-grid band): \`texture(tex, v_uv)\`, the
//    pre-nesting sample, untouched — same-grid rendering is bit-identical.
//  - Nested: NEAREST by hand, in the band's texel units. \`v_uv\` is clamped to
//    the source rect first, as CLAMP_TO_EDGE treated it: under MSAA a pixel on a
//    tile seam is shaded at its centre for BOTH quads, so the quad not holding the
//    centre sees v_uv slightly past [0, 1] — its own edge, not missing data. The
//    texel is then floor(v_uv · extent) + offset; the clamped far edge maps to the
//    texel CONTAINING it (ceil(extent) − 1: an extent ending mid coarse pixel, as
//    a reference tile trimmed to an odd width does, keeps that pixel). The offset
//    is an integer and the extent a world size over a power of two, so the floor
//    resolves texel-boundary ties exactly as a build-time upsampled band's own
//    NEAREST would. A texel past the texture (a coarse band one pixel short at the
//    far edge) is off: no data.
float sampleXf(sampler2D tex, vec4 xf, out bool off) {
  off = false;
  if (xf.x == 0.0) return texture(tex, v_uv).r;
  vec2 t = min(floor(clamp(v_uv, 0.0, 1.0) * xf.xy), ceil(xf.xy) - 1.0);
  ivec2 i = ivec2(t + xf.zw);
  ivec2 sz = textureSize(tex, 0);
  off = any(greaterThanEqual(i, sz)) || any(lessThan(i, ivec2(0)));
  return texelFetch(tex, clamp(i, ivec2(0), sz - 1), 0).r;
}

// Stretch transfer on an already-normalized [0,1] value. Mirrors stretch.ts.
// k is consulted only by trilogy (mode 3); the other modes ignore it.
float applyStretch(float norm, float k) {
  if (u_stretchMode == 1) {
    return log(LOG_A * norm + 1.0) / log(LOG_A + 1.0);
  } else if (u_stretchMode == 2) {
    return asinh(norm / ASINH_A) / asinh(1.0 / ASINH_A);
  } else if (u_stretchMode == 3) {
    if (!(k > 0.0)) return norm; // k -> 0 (and NaN) limit is linear; mirrors stretch.ts !(k > 0)
    return log(k * norm + 1.0) / log(k + 1.0);
  } else if (u_stretchMode == 4) {
    return sqrt(norm);
  }
  return norm; // linear
}

// Normalize over [lo, hi], clamp, then stretch. Mirrors stretch.ts scaleValue.
float scaleChannel(float v, float lo, float hi, float k) {
  float norm = clamp((v - lo) / (hi - lo), 0.0, 1.0);
  return applyStretch(norm, k);
}

// Composite color saturation about the channel-mean luminance (the same simple
// average the trilogy shared-luminance path uses, not a perceptual weighting —
// channels are fluxes, not display primaries). 1 = identity, 0 = grayscale,
// >1 boosts separation. Mirrors stretch.ts applySaturation.
vec3 saturateRGB(vec3 c) {
  if (u_saturation == 1.0) return c;
  float lum = (c.r + c.g + c.b) / 3.0;
  return clamp(mix(vec3(lum), c, u_saturation), 0.0, 1.0);
}

// Composite white balance: R gains 1 + g*t, B gains 1 - g*t (mean gain 1, so
// brightness holds). 0 = identity. Mirrors stretch.ts applyTemperature.
vec3 temperatureRGB(vec3 c) {
  if (u_temperature == 0.0) return c;
  float d = TEMPERATURE_GAIN * u_temperature;
  return clamp(c * vec3(1.0 + d, 1.0, 1.0 - d), 0.0, 1.0);
}

// The post-stretch composite color pipeline: saturation, then temperature.
vec3 colorAdjust(vec3 c) {
  return temperatureRGB(saturateRGB(c));
}

// Sample band texture \`idx\` from the sampler array via literal-constant indices
// (see bandSamplerDispatch / GLSL ES 3.00 §4.1.7): a sampler-array subscript must
// be a constant integral expression, which a loop variable is not.
float sampleBand(int idx, out bool off) {
${bandSamplerDispatch()}  off = true;
  return 0.0;
}

void main() {
  if (u_mode == 1) {
    // RGB composite (M4). Per-channel NaN -> 0; transparent only if all NaN (D8).
    bool ro, go, bo;
    float r = sampleXf(u_tile, u_bandXf[0], ro);
    float g = sampleXf(u_tileG, u_bandXf[1], go);
    float b = sampleXf(u_tileB, u_bandXf[2], bo);
    bool rn = isnan(r) || ro;
    bool gn = isnan(g) || go;
    bool bn = isnan(b) || bo;
    if (rn && gn && bn) {
      // No data in any channel: opaque background, so it occludes the fallback
      // beneath rather than letting a coarse ancestor bleed through (full alpha,
      // not u_opacity, so it holds even mid-crossfade).
      outColor = vec4(u_bg, 1.0);
      return;
    }
    if (u_stretchMode == 3) {
      // Color-preserving trilogy: bias-subtract each channel by its own black
      // point (u_minRGB = x0), stretch the shared luminance, then rescale the
      // triple by z/L so hue/ratios are preserved (decision: shared luminance).
      float rb = rn ? 0.0 : max(r - u_minRGB.r, 0.0);
      float gb = gn ? 0.0 : max(g - u_minRGB.g, 0.0);
      float bb = bn ? 0.0 : max(b - u_minRGB.b, 0.0);
      float L = (rb + gb + bb) / 3.0;
      float norm = clamp(L / u_trilogyLsat, 0.0, 1.0);
      float z = applyStretch(norm, u_trilogyK);
      float scale = L > 0.0 ? z / L : 0.0;
      vec3 tri = vec3(
        clamp(rb * scale, 0.0, 1.0),
        clamp(gb * scale, 0.0, 1.0),
        clamp(bb * scale, 0.0, 1.0));
      outColor = vec4(colorAdjust(tri), u_opacity);
      return;
    }
    float rs = rn ? 0.0 : scaleChannel(r, u_minRGB.r, u_maxRGB.r, u_trilogyK);
    float gs = gn ? 0.0 : scaleChannel(g, u_minRGB.g, u_maxRGB.g, u_trilogyK);
    float bs = bn ? 0.0 : scaleChannel(b, u_minRGB.b, u_maxRGB.b, u_trilogyK);
    outColor = vec4(colorAdjust(vec3(rs, gs, bs)), u_opacity);
    return;
  }

  if (u_mode == 2) {
    // Weighted multi-band trilogy (Dan Coe's faithful composite). Each band is
    // trilogy-stretched by its OWN levels to s_i in [0,1] (u_stretchMode == 3 so
    // scaleChannel takes the trilogy arm with the band's own k); the channels are
    // weighted averages num/u_weightSum, with the Σ weights precomputed on the
    // host so a zero-weight channel is exactly 0. A NaN band contributes 0 to
    // every channel; the pixel is opaque background only when ALL participating
    // bands are NaN (generalizes the D8 all-three-NaN rule). The loop bound is the
    // fixed MAX_BANDS with an early break; the sampler array is indexed only by
    // literal constants inside sampleBand() (GLSL ES 3.00 §4.1.7 forbids indexing
    // a sampler array with the loop induction variable).
    vec3 num = vec3(0.0);
    int nanCount = 0;
    for (int i = 0; i < MAX_BANDS; i++) {
      if (i >= u_nBands) break;
      bool off;
      float v = sampleBand(i, off);
      if (isnan(v) || off) { nanCount++; continue; }
      float s = scaleChannel(v, u_bx0[i], u_bx2[i], u_bk[i]);
      num += u_weight[i] * s;
    }
    if (nanCount == u_nBands) {
      outColor = vec4(u_bg, 1.0);
      return;
    }
    vec3 rgb = vec3(
      u_weightSum.r > 0.0 ? num.r / u_weightSum.r : 0.0,
      u_weightSum.g > 0.0 ? num.g / u_weightSum.g : 0.0,
      u_weightSum.b > 0.0 ? num.b / u_weightSum.b : 0.0);
    outColor = vec4(colorAdjust(clamp(rgb, 0.0, 1.0)), u_opacity);
    return;
  }

  // Single-band. NaN (blank/edge padding) is opaque background — occludes the
  // fallback beneath instead of revealing it (full alpha, not u_opacity).
  bool off;
  float v = sampleXf(u_tile, u_bandXf[0], off);
  if (isnan(v) || off) {
    outColor = vec4(u_bg, 1.0);
    return;
  }
  float s = scaleChannel(v, u_min, u_max, u_trilogyK);
  if (u_useColormap == 1) {
    // Sample the LUT along its width at the row centre; CLAMP_TO_EDGE pins the
    // [0,1] endpoints to the first/last texel.
    outColor = vec4(texture(u_colormap, vec2(s, 0.5)).rgb, u_opacity);
  } else {
    outColor = vec4(s, s, s, u_opacity);
  }
}
`;
