import React from "react";
import { MaskGeometryPatch, MaskLayer } from "../types/maskTypes";
import { PrecisionSlider } from "./PrecisionSlider";
import { isBrushMask } from "./brushPaintHelper";

export type MaskIntersectModeLocal = "none" | "luminance" | "colorRange";

export interface MaskIntersectConfigLocal {
  mode: MaskIntersectModeLocal;
  lumaMin: number;
  lumaMax: number;
  colorHue: number;
  colorRange: number;
  colorSatMin: number;
  feather: number;
}

export const DEFAULT_MASK_INTERSECT_LOCAL: Readonly<MaskIntersectConfigLocal> = Object.freeze({
  mode: "none", lumaMin: 0.5, lumaMax: 1.0,
  colorHue: 210, colorRange: 30, colorSatMin: 0.15, feather: 35,
});

const clampRange = (v: unknown, min: number, max: number, fb: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fb;

export function supportsMaskIntersect(mask: MaskLayer | null | undefined): boolean {
  return Boolean(
    mask &&
      (mask.type === "linear" ||
        mask.type === "radial" ||
        mask.type === "alphaMap" ||
        isBrushMask(mask))
  );
}

export function normalizeMaskIntersect(mask: MaskLayer): MaskIntersectConfigLocal {
  const raw = (mask as unknown as { intersect?: Partial<MaskIntersectConfigLocal> }).intersect;
  const mode: MaskIntersectModeLocal =
    raw?.mode === "luminance" || raw?.mode === "colorRange" ? raw.mode : "none";
  const lumaMin = clampRange(raw?.lumaMin, 0, 1, DEFAULT_MASK_INTERSECT_LOCAL.lumaMin);
  const lumaMax = Math.max(lumaMin, clampRange(raw?.lumaMax, 0, 1, DEFAULT_MASK_INTERSECT_LOCAL.lumaMax));
  return {
    mode, lumaMin, lumaMax,
    colorHue: clampRange(raw?.colorHue, 0, 360, DEFAULT_MASK_INTERSECT_LOCAL.colorHue),
    colorRange: clampRange(raw?.colorRange, 5, 90, DEFAULT_MASK_INTERSECT_LOCAL.colorRange),
    colorSatMin: clampRange(raw?.colorSatMin, 0, 1, DEFAULT_MASK_INTERSECT_LOCAL.colorSatMin),
    feather: clampRange(raw?.feather, 0, 100, DEFAULT_MASK_INTERSECT_LOCAL.feather),
  };
}

export interface MaskIntersectControlsProps {
  mask: MaskLayer;
  disabled?: boolean;
  onChangeGeometry: (id: string, patch: MaskGeometryPatch) => void;
  onCommit: (label?: string) => void;
}

export const MaskIntersectControls: React.FC<MaskIntersectControlsProps> = ({
  mask, disabled = false, onChangeGeometry, onCommit,
}) => {
  if (!supportsMaskIntersect(mask)) return null;
  const cfg = normalizeMaskIntersect(mask);

  const emit = (next: MaskIntersectConfigLocal, commitLabel?: string) => {
    onChangeGeometry(mask.id, { intersect: next } as unknown as MaskGeometryPatch);
    if (commitLabel) onCommit(commitLabel);
  };

  const minPct = Math.round(cfg.lumaMin * 100);
  const maxPct = Math.round(cfg.lumaMax * 100);

  return (
    <div className="mask-geometry-block mask-intersect-block" data-testid="mask-intersect-section">
      <div className="mask-intersect-header">
        <span className="mask-sub-header">Intersect With Range</span>
        <select
          data-testid="select-mask-intersect-mode"
          aria-label="Intersect Mask With Range"
          className={`mask-intersect-select ${cfg.mode !== "none" ? "is-active" : ""}`}
          value={cfg.mode}
          disabled={disabled}
          onChange={(e) => {
            const mode = e.target.value as MaskIntersectModeLocal;
            const name = mode === "luminance" ? "Luminance Range" : mode === "colorRange" ? "Color Range" : "None";
            emit({ ...cfg, mode }, `Mask Intersect: ${name}`);
          }}
        >
          <option value="none">None</option>
          <option value="luminance">Luminance Range</option>
          <option value="colorRange">Color Range</option>
        </select>
      </div>

      {cfg.mode === "luminance" && (
        <div className="mask-intersect-sliders">
          <div className="mask-luma-bar" aria-hidden="true">
            <div className="mask-luma-selection" style={{ left: `${minPct}%`, width: `${Math.max(2, maxPct - minPct)}%` }} />
          </div>
          <PrecisionSlider
            id="dk-slider-mask-intersect-min" sliderKey="mask-intersect-min" label="Luma Min"
            value={minPct} min={0} max={100} step={1} defaultValue={50} disabled={disabled}
            formatValue={(v) => `${Math.round(v)}%`}
            onChange={(v) => { const lumaMin = Math.round(v) / 100; emit({ ...cfg, lumaMin, lumaMax: Math.max(cfg.lumaMax, lumaMin) }); }}
            onCommit={() => onCommit("Mask Intersect Luma Min")}
            onReset={() => emit({ ...cfg, lumaMin: Math.min(DEFAULT_MASK_INTERSECT_LOCAL.lumaMin, cfg.lumaMax) }, "Reset Mask Intersect Luma Min")}
          />
          <PrecisionSlider
            id="dk-slider-mask-intersect-max" sliderKey="mask-intersect-max" label="Luma Max"
            value={maxPct} min={0} max={100} step={1} defaultValue={100} disabled={disabled}
            formatValue={(v) => `${Math.round(v)}%`}
            onChange={(v) => { const lumaMax = Math.round(v) / 100; emit({ ...cfg, lumaMin: Math.min(cfg.lumaMin, lumaMax), lumaMax }); }}
            onCommit={() => onCommit("Mask Intersect Luma Max")}
            onReset={() => emit({ ...cfg, lumaMax: Math.max(DEFAULT_MASK_INTERSECT_LOCAL.lumaMax, cfg.lumaMin) }, "Reset Mask Intersect Luma Max")}
          />
          <PrecisionSlider
            id="dk-slider-mask-intersect-feather" sliderKey="mask-intersect-feather" label="Feather"
            value={Math.round(cfg.feather)} min={0} max={100} step={1} defaultValue={35} disabled={disabled}
            formatValue={(v) => String(Math.round(v))}
            onChange={(v) => emit({ ...cfg, feather: Math.round(v) })}
            onCommit={() => onCommit("Mask Intersect Feather")}
            onReset={() => emit({ ...cfg, feather: DEFAULT_MASK_INTERSECT_LOCAL.feather }, "Reset Mask Intersect Feather")}
          />
        </div>
      )}

      {cfg.mode === "colorRange" && (
        <div className="mask-intersect-sliders">
          <div className="mask-intersect-hue-bar" aria-hidden="true">
            <div className="mask-intersect-hue-marker" style={{ left: `${(cfg.colorHue / 360) * 100}%` }} />
          </div>
          <PrecisionSlider
            id="dk-slider-mask-intersect-hue" sliderKey="mask-intersect-hue" label="Target Hue"
            value={Math.round(cfg.colorHue)} min={0} max={360} step={1} defaultValue={210} disabled={disabled}
            formatValue={(v) => `${Math.round(v)}°`}
            onChange={(v) => emit({ ...cfg, colorHue: Math.round(v) })}
            onCommit={() => onCommit("Mask Intersect Hue")}
            onReset={() => emit({ ...cfg, colorHue: DEFAULT_MASK_INTERSECT_LOCAL.colorHue }, "Reset Mask Intersect Hue")}
          />
          <PrecisionSlider
            id="dk-slider-mask-intersect-range" sliderKey="mask-intersect-range" label="Hue Range"
            value={Math.round(cfg.colorRange)} min={5} max={90} step={1} defaultValue={30} disabled={disabled}
            formatValue={(v) => `±${Math.round(v)}°`}
            onChange={(v) => emit({ ...cfg, colorRange: Math.round(v) })}
            onCommit={() => onCommit("Mask Intersect Hue Range")}
            onReset={() => emit({ ...cfg, colorRange: DEFAULT_MASK_INTERSECT_LOCAL.colorRange }, "Reset Mask Intersect Hue Range")}
          />
          <PrecisionSlider
            id="dk-slider-mask-intersect-feather" sliderKey="mask-intersect-feather" label="Feather"
            value={Math.round(cfg.feather)} min={0} max={100} step={1} defaultValue={35} disabled={disabled}
            formatValue={(v) => String(Math.round(v))}
            onChange={(v) => emit({ ...cfg, feather: Math.round(v) })}
            onCommit={() => onCommit("Mask Intersect Feather")}
            onReset={() => emit({ ...cfg, feather: DEFAULT_MASK_INTERSECT_LOCAL.feather }, "Reset Mask Intersect Feather")}
          />
        </div>
      )}
    </div>
  );
};
