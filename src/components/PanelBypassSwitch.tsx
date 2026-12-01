import React from "react";
import {
  EditSettings,
  createDefaultHslAdjustments,
  createIdentityCurve,
} from "../types/darkknight";

export type DevelopPanelSection =
  | "basic"
  | "toneCurve"
  | "hsl"
  | "effects"
  | "colorGrading"
  | "detail"
  | "noiseReduction"
  | "lens"
  | "calibration";

export const DEVELOP_PANEL_SECTION_LABELS: Record<DevelopPanelSection, string> = {
  basic: "Basic",
  toneCurve: "Tone Curve",
  hsl: "HSL / Color",
  effects: "Effects",
  colorGrading: "Color Grading",
  detail: "Detail & Grain",
  noiseReduction: "Noise Reduction",
  lens: "Lens Corrections",
  calibration: "Camera Calibration",
};

/**
 * Pure view-layer A/B bypass helper (Guardrail #4).
 * Returns a cloned EditSettings with ONLY bypassed sections reset to neutral
 * defaults — never mutates persisted photo.edits or undo History.
 */
export function applyPanelBypasses(
  edits: EditSettings,
  bypassed: ReadonlySet<DevelopPanelSection>
): EditSettings {
  const next: EditSettings = { ...edits };
  if (bypassed.size === 0) return next;

  if (bypassed.has("basic")) {
    Object.assign(next, {
      temperature: 0, tint: 0, exposure: 0, contrast: 0,
      highlights: 0, shadows: 0, whites: 0, blacks: 0,
      vibrance: 0, saturation: 0,
    });
  }
  if (bypassed.has("toneCurve")) {
    Object.assign(next, {
      curveHighlights: 0, curveLights: 0, curveDarks: 0, curveShadows: 0,
      pointCurveRgb: createIdentityCurve(),
      pointCurveRed: createIdentityCurve(),
      pointCurveGreen: createIdentityCurve(),
      pointCurveBlue: createIdentityCurve(),
    });
  }
  if (bypassed.has("hsl")) {
    next.hsl = createDefaultHslAdjustments();
  }
  if (bypassed.has("effects")) {
    Object.assign(next, { clarity: 0, dehaze: 0, vignette: 0, texture: 0 });
  }
  if (bypassed.has("colorGrading")) {
    Object.assign(next, {
      splitHighlightHue: 0, splitHighlightSat: 0,
      splitShadowHue: 0, splitShadowSat: 0, splitBalance: 0,
    });
  }
  if (bypassed.has("detail")) {
    Object.assign(next, { sharpness: 0, grainAmount: 0 });
  }
  if (bypassed.has("noiseReduction")) {
    Object.assign(next, {
      nrLuminance: 0, nrColor: 0, nrDetail: 50, nrSmoothness: 50, nrNightMode: false,
    });
  }
  if (bypassed.has("lens")) {
    Object.assign(next, {
      lensDistortion: 0,
      lensDistortionK2: 0,
      lensConstrainCrop: true,
      lensChromaticAberration: 0,
      lensDefringe: 0,
      lensVignette: 0,
    });
  }
  if (bypassed.has("calibration")) {
    Object.assign(next, {
      calShadowTint: 0, calRedHue: 0, calRedSat: 0,
      calGreenHue: 0, calGreenSat: 0, calBlueHue: 0, calBlueSat: 0,
    });
  }

  return next;
}

export interface PanelBypassSwitchProps {
  section: DevelopPanelSection;
  bypassed: boolean;
  onToggle: (section: DevelopPanelSection) => void;
  disabled?: boolean;
  label?: string;
}

export const PanelBypassSwitch: React.FC<PanelBypassSwitchProps> = ({
  section,
  bypassed,
  onToggle,
  disabled = false,
  label,
}) => {
  const sectionLabel = label ?? DEVELOP_PANEL_SECTION_LABELS[section];
  const enabled = !bypassed;

  return (
    <button
      type="button"
      role="switch"
      data-testid={`btn-bypass-${section}`}
      aria-checked={enabled}
      aria-label={`Toggle ${sectionLabel} adjustments`}
      disabled={disabled}
      title={enabled ? `Bypass ${sectionLabel} (A/B compare)` : `Re-enable ${sectionLabel}`}
      className={`panel-bypass-switch ${enabled ? "is-enabled" : "is-bypassed"}`}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onToggle(section);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      }}
    >
      <span className="panel-bypass-track" aria-hidden="true">
        <span className="panel-bypass-thumb" />
      </span>
    </button>
  );
};
