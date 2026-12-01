/**
 * Deepening Sprint D14 — Wide-Gamut Export Color Space Transforms (ARCH-058)
 *
 * Bit-for-bit D65 linear-light primary matrices & transfer curves matching
 * `src-tauri/src/imaging/color_space.rs` verbatim:
 *   - `"srgb"`      : exact identity fast-skip
 *   - `"displayP3"` : D65 Linear_sRGB -> Linear_DisplayP3 + exact sRGB OETF
 *   - `"adobeRgb"`  : D65 Linear_sRGB -> Linear_AdobeRGB(1998) + exact 256/563 TRC
 */

import {
  ExportColorSpace,
  sanitizeExportColorSpace,
} from "../types/darkknight";

export const ADOBE_RGB_INV_GAMMA = 256.0 / 563.0;

export const EXPORT_COLOR_SPACE_LABELS: Readonly<Record<ExportColorSpace, string>> =
  Object.freeze({
    srgb: "sRGB (Web Standard)",
    displayP3: "Display P3 (Wide Gamut)",
    adobeRgb: "Adobe RGB (1998 Print)",
  });

/** Exact D65 Linear_sRGB -> Linear_DisplayP3 3x3 matrix (row sums = 1.000000). */
export const LINEAR_SRGB_TO_DISPLAY_P3 = Object.freeze([
  0.822462, 0.177538, 0.0,
  0.033194, 0.966806, 0.0,
  0.017083, 0.072397, 0.91052,
] as const);

/** Exact D65 Linear_sRGB -> Linear_AdobeRGB(1998) 3x3 matrix (row sums = 1.000000). */
export const LINEAR_SRGB_TO_ADOBE_RGB = Object.freeze([
  0.715146, 0.284854, 0.0,
  0.0, 1.0, 0.0,
  0.0, 0.041166, 0.958834,
] as const);

function clamp01(c: number): number {
  if (!(c > 0)) return 0;
  return c >= 1 ? 1 : c;
}

/** Exact sRGB EOTF (IEC 61966-2-1). */
export function srgbToLinearExact(c: number): number {
  const x = clamp01(c);
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

/** Exact sRGB OETF (IEC 61966-2-1). */
export function linearToSrgbExact(c: number): number {
  const x = clamp01(c);
  return x <= 0.0031308
    ? 12.92 * x
    : 1.055 * Math.pow(x, 1.0 / 2.4) - 0.055;
}

/** Exact Adobe RGB (1998) TRC (`pow(c, 256/563)`). */
export function linearToAdobeRgbExact(c: number): number {
  const x = clamp01(c);
  return Math.pow(x, ADOBE_RGB_INV_GAMMA);
}

const SRGB_U8_TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_U8_TO_LINEAR[i] = srgbToLinearExact(i / 255.0);
}

/**
 * Converts a normalized sRGB `[0, 1]` pixel into the requested wide-gamut
 * export color space using exact D65 linear-light primary matrices & TRCs.
 */
export function convertSrgbPixelToExportColorSpace(
  r: number,
  g: number,
  b: number,
  colorSpace?: ExportColorSpace | null
): [number, number, number] {
  const space = sanitizeExportColorSpace(colorSpace);
  if (space === "srgb") {
    return [clamp01(r), clamp01(g), clamp01(b)];
  }

  const lr = srgbToLinearExact(r);
  const lg = srgbToLinearExact(g);
  const lb = srgbToLinearExact(b);

  if (space === "displayP3") {
    const pr = 0.822462 * lr + 0.177538 * lg;
    const pg = 0.033194 * lr + 0.966806 * lg;
    const pb = 0.017083 * lr + 0.072397 * lg + 0.91052 * lb;
    return [
      linearToSrgbExact(pr),
      linearToSrgbExact(pg),
      linearToSrgbExact(pb),
    ];
  }

  const ar = 0.715146 * lr + 0.284854 * lg;
  const ag = lg;
  const ab = 0.041166 * lg + 0.958834 * lb;
  return [
    linearToAdobeRgbExact(ar),
    linearToAdobeRgbExact(ag),
    linearToAdobeRgbExact(ab),
  ];
}

/**
 * Transforms an RGBA8 buffer from sRGB into `colorSpace`.
 * Fast-skips with zero allocations when `colorSpace` is omitted or `"srgb"`.
 */
export function applyExportColorSpaceRgba(
  rgba: Uint8ClampedArray,
  colorSpace?: ExportColorSpace | null
): Uint8ClampedArray {
  const space = sanitizeExportColorSpace(colorSpace);
  if (space === "srgb") {
    return rgba;
  }

  const out = new Uint8ClampedArray(rgba.length);
  const len = rgba.length;

  if (space === "displayP3") {
    for (let i = 0; i < len; i += 4) {
      const lr = SRGB_U8_TO_LINEAR[rgba[i]];
      const lg = SRGB_U8_TO_LINEAR[rgba[i + 1]];
      const lb = SRGB_U8_TO_LINEAR[rgba[i + 2]];
      const pr = 0.822462 * lr + 0.177538 * lg;
      const pg = 0.033194 * lr + 0.966806 * lg;
      const pb = 0.017083 * lr + 0.072397 * lg + 0.91052 * lb;
      out[i] = Math.round(linearToSrgbExact(pr) * 255);
      out[i + 1] = Math.round(linearToSrgbExact(pg) * 255);
      out[i + 2] = Math.round(linearToSrgbExact(pb) * 255);
      out[i + 3] = rgba[i + 3];
    }
    return out;
  }

  for (let i = 0; i < len; i += 4) {
    const lr = SRGB_U8_TO_LINEAR[rgba[i]];
    const lg = SRGB_U8_TO_LINEAR[rgba[i + 1]];
    const lb = SRGB_U8_TO_LINEAR[rgba[i + 2]];
    const ar = 0.715146 * lr + 0.284854 * lg;
    const ag = lg;
    const ab = 0.041166 * lg + 0.958834 * lb;
    out[i] = Math.round(linearToAdobeRgbExact(ar) * 255);
    out[i + 1] = Math.round(linearToAdobeRgbExact(ag) * 255);
    out[i + 2] = Math.round(linearToAdobeRgbExact(ab) * 255);
    out[i + 3] = rgba[i + 3];
  }
  return out;
}
