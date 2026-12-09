import { CurvePoint, EditSettings, HSL_COLOR_BANDS } from "../types/darkknight";

function serializeCurve(pts: readonly CurvePoint[]): string {
  let out = `${pts.length}`;
  for (let i = 0; i < pts.length; i++) {
    out += `,${pts[i].x}:${pts[i].y}`;
  }
  return out;
}

/**
 * ARCH-056: Deterministic Pass-1 Dirty-Signature Hash.
 *
 * Captures strictly EVERY input that affects the Pass-1 `RGBA16F` FBO:
 *   - sourceVersion, output dimensions, applyCrop, showBefore
 *   - Stage A: crop, perspective, straighten, rotation, flips, lens corrections, spots
 *   - Stage B: cameraProfile, processVersion, basic tone/WB/color, camera calibration
 *   - Stage C: parametric 4-zone curve & point curves (RGB/R/G/B)
 *   - Stage D: 8-channel HSL
 *   - Stage D.5: 8-channel B&W Luminance Mixer
 *   - Stage E.1: v1-only per-pixel Dehaze (v2+ runs Spatial DCP Dehaze in Pass 2!)
 *
 * Explicitly EXCLUDES Pass-2-only controls (Clarity, Texture, v2 Dehaze, Vignette,
 * 3-Way Color Grading, NR, Sharpness, Grain, Masks, Split position/orientation, Overlays)
 * so scrubbing any Pass-2 control bypasses Pass 1 draw completely!
 */
export function computePass1Signature(
  sourceVersion: number,
  outW: number,
  outH: number,
  applyCrop: boolean,
  showBefore: boolean,
  edits: EditSettings
): string {
  const geomPart =
    `${sourceVersion}|${outW}x${outH}|${applyCrop ? 1 : 0}|${showBefore ? 1 : 0}|` +
    `${edits.cropX},${edits.cropY},${edits.cropW},${edits.cropH}|` +
    `${edits.perspectiveVertical},${edits.perspectiveHorizontal}|` +
    `${edits.straighten},${edits.rotation},${edits.flipH ? 1 : 0},${edits.flipV ? 1 : 0}`;

  if (showBefore) {
    return `B|${geomPart}`;
  }

  let hslPart = "";
  for (let i = 0; i < HSL_COLOR_BANDS.length; i++) {
    const b = edits.hsl[HSL_COLOR_BANDS[i]];
    if (b.h !== 0 || b.s !== 0 || b.l !== 0) {
      hslPart += `${i}:${b.h},${b.s},${b.l};`;
    }
  }

  let bwPart = edits.bwEnabled ? "1:" : "0";
  if (edits.bwEnabled) {
    const bm = edits.bwMix;
    bwPart += `${bm.red},${bm.orange},${bm.yellow},${bm.green},${bm.aqua},${bm.blue},${bm.purple},${bm.magenta}`;
  }

  let spotsPart = "";
  const spots = edits.spots;
  for (let i = 0; i < spots.length; i++) {
    const s = spots[i];
    spotsPart += `${s.mode}:${s.targetX},${s.targetY},${s.sourceX},${s.sourceY},${s.radius},${s.feather},${s.opacity};`;
  }

  const v1Dehaze = edits.processVersion <= 1 ? edits.dehaze : 0;

  return (
    `A|${geomPart}|` +
    `${edits.lensDistortion},${edits.lensDistortionK2},${edits.lensConstrainCrop ? 1 : 0},${edits.lensChromaticAberration},${edits.lensCaBlue},${edits.lensDefringe},${edits.lensDefringeGreen},${edits.lensVignette},${edits.lensVignetteK2},${edits.lensTcaRed?.join(",") ?? ""},${edits.lensTcaBlue?.join(",") ?? ""},${edits.lensVignettePoly?.join(",") ?? ""}|` +
    `${edits.cameraProfile}|${edits.processVersion}|` +
    `${edits.temperature},${edits.tint},${edits.exposure},${edits.contrast},` +
    `${edits.highlights},${edits.shadows},${edits.whites},${edits.blacks},${edits.vibrance},${edits.saturation}|` +
    `${edits.calShadowTint},${edits.calRedHue},${edits.calRedSat},${edits.calGreenHue},${edits.calGreenSat},${edits.calBlueHue},${edits.calBlueSat}|` +
    `${edits.curveShadows},${edits.curveDarks},${edits.curveLights},${edits.curveHighlights}|` +
    `${serializeCurve(edits.pointCurveRgb)}/${serializeCurve(edits.pointCurveRed)}/${serializeCurve(edits.pointCurveGreen)}/${serializeCurve(edits.pointCurveBlue)}|` +
    `${hslPart}|${bwPart}|${v1Dehaze}|${spotsPart}`
  );
}
