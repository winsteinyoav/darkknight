import {
  BwMixAdjustments,
  CurvePoint,
  DkPresetFile,
  EditSettings,
  HSL_COLOR_BANDS,
  HslAdjustments,
  createDefaultBwMix,
  createDefaultEditSettings,
  createDefaultHslAdjustments,
  normalizeEditSettings,
  sanitizeCurvePoints,
} from "../../types/darkknight";
import { clamp01 } from "./luts";

function scaleCurvePoints(pts: readonly CurvePoint[], factor: number): CurvePoint[] {
  if (factor <= 1e-4) return [{ x: 0, y: 0 }, { x: 1, y: 1 }];
  return sanitizeCurvePoints(
    pts.map((p) => ({ x: p.x, y: clamp01(p.x + (p.y - p.x) * factor) }))
  );
}

/**
 * Proportionally scales a preset's numeric & curve adjustments by `amountPercent / 100`
 * (0% -> neutral baseline, 100% -> exact preset, 150% -> 1.5x clamped within valid ranges).
 */
export function scalePresetEdits(
  presetEdits: EditSettings,
  amountPercent: number
): EditSettings {
  const clampedAmt = Math.min(
    200,
    Math.max(0, Number.isFinite(amountPercent) ? amountPercent : 100)
  );
  const f = clampedAmt / 100.0;
  if (f <= 1e-4) return createDefaultEditSettings();

  const src = normalizeEditSettings(presetEdits);
  if (Math.abs(f - 1.0) < 1e-4) return src;

  const hsl: HslAdjustments = createDefaultHslAdjustments();
  const bwMix: BwMixAdjustments = createDefaultBwMix();
  for (const band of HSL_COLOR_BANDS) {
    hsl[band] = {
      h: src.hsl[band].h * f,
      s: src.hsl[band].s * f,
      l: src.hsl[band].l * f,
    };
    bwMix[band] = src.bwMix[band] * f;
  }

  return normalizeEditSettings({
    ...src,
    temperature: src.temperature * f,
    tint: src.tint * f,
    exposure: src.exposure * f,
    contrast: src.contrast * f,
    highlights: src.highlights * f,
    shadows: src.shadows * f,
    whites: src.whites * f,
    blacks: src.blacks * f,
    vibrance: src.vibrance * f,
    saturation: src.saturation * f,
    texture: src.texture * f,
    clarity: src.clarity * f,
    dehaze: src.dehaze * f,
    vignette: src.vignette * f,
    curveHighlights: src.curveHighlights * f,
    curveLights: src.curveLights * f,
    curveDarks: src.curveDarks * f,
    curveShadows: src.curveShadows * f,
    hsl,
    bwMix,
    splitHighlightSat: src.splitHighlightSat * f,
    splitMidtoneSat: src.splitMidtoneSat * f,
    splitShadowSat: src.splitShadowSat * f,
    splitBalance: src.splitBalance * f,
    splitShadowLum: src.splitShadowLum * f,
    splitMidtoneLum: src.splitMidtoneLum * f,
    splitHighlightLum: src.splitHighlightLum * f,
    splitBlending: 50 + (src.splitBlending - 50) * f,
    sharpness: src.sharpness * f,
    grainAmount: src.grainAmount * f,
    halationAmount: src.halationAmount * f,
    lensDistortion: src.lensDistortion * f,
    lensChromaticAberration: src.lensChromaticAberration * f,
    lensDefringe: src.lensDefringe * f,
    lensVignette: src.lensVignette * f,
    pointCurveRgb: scaleCurvePoints(src.pointCurveRgb, f),
    pointCurveRed: scaleCurvePoints(src.pointCurveRed, f),
    pointCurveGreen: scaleCurvePoints(src.pointCurveGreen, f),
    pointCurveBlue: scaleCurvePoints(src.pointCurveBlue, f),
    calShadowTint: src.calShadowTint * f,
    calRedHue: src.calRedHue * f,
    calRedSat: src.calRedSat * f,
    calGreenHue: src.calGreenHue * f,
    calGreenSat: src.calGreenSat * f,
    calBlueHue: src.calBlueHue * f,
    calBlueSat: src.calBlueSat * f,
  });
}

export function serializeDkPresetFile(preset: {
  name: string;
  category?: string | null;
  edits: EditSettings;
}): DkPresetFile {
  return {
    format: "darkknight-preset",
    version: 1,
    name: preset.name.trim() || "Untitled Preset",
    category: (preset.category ?? "User").trim() || "User",
    edits: normalizeEditSettings(preset.edits),
  };
}

export function parseDkPresetFile(rawJson: string): DkPresetFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Invalid JSON syntax in .dkpreset file");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Preset file must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== "darkknight-preset") {
    throw new Error("Unsupported preset format (expected 'darkknight-preset')");
  }
  if (obj.version !== 1) {
    throw new Error(
      `Unsupported preset version (expected 1, got ${String(obj.version)})`
    );
  }
  if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
    throw new Error("Preset file is missing a valid 'name'");
  }
  if (!obj.edits || typeof obj.edits !== "object" || Array.isArray(obj.edits)) {
    throw new Error("Preset file is missing valid 'edits' object");
  }
  return {
    format: "darkknight-preset",
    version: 1,
    name: obj.name.trim().slice(0, 64),
    category:
      typeof obj.category === "string" && obj.category.trim().length > 0
        ? obj.category.trim().slice(0, 32)
        : "User",
    edits: normalizeEditSettings(obj.edits as Partial<EditSettings>),
  };
}
