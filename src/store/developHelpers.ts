import {
  EditSettings,
  MAX_MASK_LAYERS,
  MaskAdjustmentKey,
  MaskLayer,
  MaskType,
  RotationDegrees,
  clampMaskLayer,
  cloneMaskLayer,
  createDefaultHslAdjustments,
  createDefaultMaskAdjustments,
  createDefaultMaskLayer,
  formatMaskAdjustmentValue,
  generateMaskId,
  hasColorGradingEdits,
  hasCropEdits,
  hasDetailGrainEdits,
  hasHslEdits,
  hasLensCorrectionsEdits,
  hasMaskAdjustments,
  normalizeEditSettings,
  normalizeRotation,
} from "../types/darkknight";
import { getMaskAdjustmentLabel } from "./storeTypes";

export function buildRotatedEdits(
  edits: EditSettings,
  delta: 90 | -90
): EditSettings {
  const rotation: RotationDegrees = normalizeRotation(edits.rotation + delta);
  return normalizeEditSettings({ ...edits, rotation });
}

export function buildResetCropEdits(edits: EditSettings): EditSettings | null {
  if (!hasCropEdits(edits)) return null;
  return normalizeEditSettings({
    ...edits,
    cropX: 0,
    cropY: 0,
    cropW: 1,
    cropH: 1,
    straighten: 0,
    rotation: 0,
    flipH: false,
    flipV: false,
  });
}

export function buildResetToneCurveEdits(
  edits: EditSettings
): EditSettings | null {
  if (
    Math.abs(edits.curveHighlights) < 1e-4 &&
    Math.abs(edits.curveLights) < 1e-4 &&
    Math.abs(edits.curveDarks) < 1e-4 &&
    Math.abs(edits.curveShadows) < 1e-4
  ) {
    return null;
  }
  return normalizeEditSettings({
    ...edits,
    curveHighlights: 0,
    curveLights: 0,
    curveDarks: 0,
    curveShadows: 0,
  });
}

export function buildResetHslEdits(edits: EditSettings): EditSettings | null {
  if (!hasHslEdits(edits.hsl)) return null;
  return normalizeEditSettings({
    ...edits,
    hsl: createDefaultHslAdjustments(),
  });
}

export function buildResetEffectsEdits(
  edits: EditSettings
): EditSettings | null {
  if (
    Math.abs(edits.clarity) < 1e-4 &&
    Math.abs(edits.dehaze) < 1e-4 &&
    Math.abs(edits.vignette) < 1e-4
  ) {
    return null;
  }
  return normalizeEditSettings({
    ...edits,
    clarity: 0,
    dehaze: 0,
    vignette: 0,
  });
}

export function buildResetColorGradingEdits(
  edits: EditSettings
): EditSettings | null {
  if (!hasColorGradingEdits(edits)) return null;
  return normalizeEditSettings({
    ...edits,
    splitHighlightHue: 0,
    splitHighlightSat: 0,
    splitShadowHue: 0,
    splitShadowSat: 0,
    splitBalance: 0,
  });
}

export function buildResetDetailGrainEdits(
  edits: EditSettings
): EditSettings | null {
  if (!hasDetailGrainEdits(edits)) return null;
  return normalizeEditSettings({
    ...edits,
    sharpness: 0,
    grainAmount: 0,
  });
}

export function buildResetLensCorrectionsEdits(
  edits: EditSettings
): EditSettings | null {
  if (!hasLensCorrectionsEdits(edits)) return null;
  return normalizeEditSettings({
    ...edits,
    lensDistortion: 0,
    lensDistortionK2: 0,
    lensConstrainCrop: true,
    lensChromaticAberration: 0,
    lensDefringe: 0,
    lensVignette: 0,
  });
}

export function buildAddedMaskEdits(
  edits: EditSettings,
  type: MaskType
): { edits: EditSettings; mask: MaskLayer; label: string } | null {
  if (edits.masks.length >= MAX_MASK_LAYERS) return null;
  const existingNames = new Set(edits.masks.map((m) => m.name));
  let nextIdx = edits.masks.filter((m) => m.type === type).length + 1;
  let newMask = createDefaultMaskLayer(type, nextIdx);
  while (existingNames.has(newMask.name)) {
    nextIdx += 1;
    newMask = createDefaultMaskLayer(type, nextIdx);
  }
  const label =
    type === "linear"
      ? "Add Linear Gradient"
      : type === "radial"
        ? "Add Radial Gradient"
        : type === "luminance"
          ? "Add Luminance Range"
          : "Add Color Range";
  return {
    edits: normalizeEditSettings({
      ...edits,
      masks: [...edits.masks, newMask],
    }),
    mask: newMask,
    label,
  };
}

export function buildPatchedMaskEdits(
  edits: EditSettings,
  maskId: string,
  patch: Partial<MaskLayer>
): EditSettings | null {
  const idx = edits.masks.findIndex((m) => m.id === maskId);
  if (idx === -1) return null;
  const targetMask = edits.masks[idx];
  const mergedMask = clampMaskLayer(
    {
      ...targetMask,
      ...patch,
      id: targetMask.id,
      adjustments: patch.adjustments
        ? { ...targetMask.adjustments, ...patch.adjustments }
        : targetMask.adjustments,
    },
    idx + 1
  );
  const nextMasks = edits.masks.slice();
  nextMasks[idx] = mergedMask;
  return normalizeEditSettings({ ...edits, masks: nextMasks });
}

export function buildMaskAdjustmentEdits(
  edits: EditSettings,
  maskId: string,
  key: MaskAdjustmentKey,
  value: number
): { edits: EditSettings; label: string } | null {
  const idx = edits.masks.findIndex((m) => m.id === maskId);
  if (idx === -1) return null;
  const targetMask = edits.masks[idx];
  const updatedMask = clampMaskLayer(
    {
      ...targetMask,
      adjustments: { ...targetMask.adjustments, [key]: value },
    },
    idx + 1
  );
  const nextMasks = edits.masks.slice();
  nextMasks[idx] = updatedMask;
  const clampedVal = updatedMask.adjustments[key];
  return {
    edits: normalizeEditSettings({ ...edits, masks: nextMasks }),
    label: `Mask ${getMaskAdjustmentLabel(key)} ${formatMaskAdjustmentValue(key, clampedVal)}`,
  };
}

export function buildToggledMaskEdits(
  edits: EditSettings,
  maskId: string,
  field: "enabled" | "inverted"
): { edits: EditSettings; label: string } | null {
  const idx = edits.masks.findIndex((m) => m.id === maskId);
  if (idx === -1) return null;
  const targetMask = edits.masks[idx];
  const nextVal = !targetMask[field];
  const nextMasks = edits.masks.slice();
  nextMasks[idx] = { ...targetMask, [field]: nextVal };
  const label =
    field === "enabled"
      ? nextVal
        ? `Show ${targetMask.name}`
        : `Hide ${targetMask.name}`
      : nextVal
        ? `Invert ${targetMask.name}`
        : `Uninvert ${targetMask.name}`;
  return {
    edits: normalizeEditSettings({ ...edits, masks: nextMasks }),
    label,
  };
}

export function buildDuplicatedMaskEdits(
  edits: EditSettings,
  maskId: string
): { edits: EditSettings; mask: MaskLayer; label: string } | null {
  if (edits.masks.length >= MAX_MASK_LAYERS) return null;
  const idx = edits.masks.findIndex((m) => m.id === maskId);
  if (idx === -1) return null;
  const source = edits.masks[idx];
  const existingNames = new Set(edits.masks.map((m) => m.name));
  let copyName = `${source.name} Copy`;
  let suffix = 2;
  while (existingNames.has(copyName)) {
    copyName = `${source.name} Copy ${suffix}`;
    suffix += 1;
  }
  const duplicated = cloneMaskLayer(
    { ...source, name: copyName },
    generateMaskId()
  );
  const nextMasks = edits.masks.slice();
  nextMasks.splice(idx + 1, 0, duplicated);
  return {
    edits: normalizeEditSettings({ ...edits, masks: nextMasks }),
    mask: duplicated,
    label: `Duplicate ${source.name}`,
  };
}

export function buildDeletedMaskEdits(
  edits: EditSettings,
  maskId: string
): { edits: EditSettings; label: string; nextActiveId: string | null } | null {
  const idx = edits.masks.findIndex((m) => m.id === maskId);
  if (idx === -1) return null;
  const targetMask = edits.masks[idx];
  const nextMasks = edits.masks.filter((m) => m.id !== maskId);
  const nextActiveId = nextMasks[idx]?.id ?? nextMasks[idx - 1]?.id ?? null;
  return {
    edits: normalizeEditSettings({ ...edits, masks: nextMasks }),
    label: `Delete ${targetMask.name}`,
    nextActiveId,
  };
}

export function buildResetMaskEdits(
  edits: EditSettings,
  maskId: string
): { edits: EditSettings; label: string } | null {
  const idx = edits.masks.findIndex((m) => m.id === maskId);
  if (idx === -1) return null;
  const targetMask = edits.masks[idx];
  if (!hasMaskAdjustments(targetMask.adjustments)) return null;
  const nextMasks = edits.masks.slice();
  nextMasks[idx] = {
    ...targetMask,
    adjustments: createDefaultMaskAdjustments(),
  };
  return {
    edits: normalizeEditSettings({ ...edits, masks: nextMasks }),
    label: `Reset ${targetMask.name}`,
  };
}
