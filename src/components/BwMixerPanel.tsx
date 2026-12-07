import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Contrast, RotateCcw, Wand2 } from "lucide-react";
import { PrecisionSlider } from "./PrecisionSlider";

export type BwMixBandKey =
  | "red" | "orange" | "yellow" | "green"
  | "aqua" | "blue" | "purple" | "magenta";

export interface BwMixAdjustmentsLocal {
  red: number; orange: number; yellow: number; green: number;
  aqua: number; blue: number; purple: number; magenta: number;
}

export interface BwMixerSlice {
  exposure?: number;
  bwEnabled?: boolean;
  bwMix?: Partial<BwMixAdjustmentsLocal>;
}

export interface BwSourceAnalysisBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export const DEFAULT_BW_MIX_LOCAL: Readonly<BwMixAdjustmentsLocal> = Object.freeze({
  red: 0, orange: 0, yellow: 0, green: 0,
  aqua: 0, blue: 0, purple: 0, magenta: 0,
});

export interface BwMixBandSpec {
  key: BwMixBandKey;
  label: string;
  centerHue: number;
  swatch: string;
}

export const BW_MIX_BANDS: readonly BwMixBandSpec[] = [
  { key: "red", label: "Reds", centerHue: 0, swatch: "#d9534f" },
  { key: "orange", label: "Oranges", centerHue: 30, swatch: "#e68a3e" },
  { key: "yellow", label: "Yellows", centerHue: 60, swatch: "#d9c24a" },
  { key: "green", label: "Greens", centerHue: 120, swatch: "#5aa864" },
  { key: "aqua", label: "Aquas", centerHue: 180, swatch: "#48a8b8" },
  { key: "blue", label: "Blues", centerHue: 240, swatch: "#4c7fd9" },
  { key: "purple", label: "Purples", centerHue: 275, swatch: "#8a63cc" },
  { key: "magenta", label: "Magentas", centerHue: 315, swatch: "#c9589f" },
];

const BAND_CENTERS: readonly number[] = [0, 30, 60, 120, 180, 240, 275, 315, 360];
const PANCHROMATIC_PRIOR: readonly number[] = [8, 18, 12, 6, -14, -26, -10, 4];

const clampMixInt = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const rounded = Math.round(Math.max(-100, Math.min(100, value)));
  return rounded === 0 ? 0 : rounded;
};

export function normalizeBwMix(input?: Partial<BwMixAdjustmentsLocal>): BwMixAdjustmentsLocal {
  return {
    red: clampMixInt(input?.red), orange: clampMixInt(input?.orange),
    yellow: clampMixInt(input?.yellow), green: clampMixInt(input?.green),
    aqua: clampMixInt(input?.aqua), blue: clampMixInt(input?.blue),
    purple: clampMixInt(input?.purple), magenta: clampMixInt(input?.magenta),
  };
}

/**
 * Computes balanced, contrast-separating 8-channel B&W luminance offsets
 * from a 160x120 RGBA source analysis buffer (with panchromatic fallback).
 */
export function computeAutoBwMixFromRgba(
  buf: BwSourceAnalysisBuffer | null
): BwMixAdjustmentsLocal {
  const weights = new Float64Array(8);
  const lumaSums = new Float64Array(8);
  let totalSatWeight = 0;
  let totalWeightedLuma = 0;

  if (buf && buf.data && buf.data.length >= 4) {
    const data = buf.data;
    for (let i = 0; i + 3 < data.length; i += 4) {
      const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
      const maxC = Math.max(r, g, b), minC = Math.min(r, g, b), delta = maxC - minC;
      const sat = maxC > 1e-5 ? delta / maxC : 0;
      if (sat < 0.08) continue;

      let hue = 0;
      if (delta > 1e-6) {
        if (maxC === r) hue = 60 * (((g - b) / delta) % 6);
        else if (maxC === g) hue = 60 * ((b - r) / delta + 2);
        else hue = 60 * ((r - g) / delta + 4);
        if (hue < 0) hue += 360;
      }

      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      let seg = 7;
      for (let k = 0; k < 8; k++) {
        if (hue >= BAND_CENTERS[k] && hue < BAND_CENTERS[k + 1]) { seg = k; break; }
      }
      const t = Math.max(0, Math.min(1, (hue - BAND_CENTERS[seg]) / Math.max(1, BAND_CENTERS[seg + 1] - BAND_CENTERS[seg])));
      const nextIdx = (seg + 1) % 8;
      const w0 = sat * (1 - t), w1 = sat * t;
      weights[seg] += w0; lumaSums[seg] += luma * w0;
      weights[nextIdx] += w1; lumaSums[nextIdx] += luma * w1;
      totalSatWeight += sat;
      totalWeightedLuma += luma * sat;
    }
  }

  if (totalSatWeight < 1e-3) {
    return { red: 8, orange: 18, yellow: 12, green: 4, aqua: -12, blue: -24, purple: -8, magenta: 4 };
  }

  const meanLuma = totalWeightedLuma / totalSatWeight;
  const raw = new Array<number>(8);
  let nonZeroCount = 0;
  for (let k = 0; k < 8; k++) {
    const priorScale = 0.35 + 0.65 * Math.min(1, (weights[k] / totalSatWeight) * 4.0);
    const separation = weights[k] > 1e-3 ? (lumaSums[k] / weights[k] - meanLuma) * 48 : 0;
    const val = Math.round(Math.max(-65, Math.min(65, PANCHROMATIC_PRIOR[k] * priorScale + separation)));
    raw[k] = val === 0 ? 0 : val;
    if (raw[k] !== 0) nonZeroCount++;
  }
  if (nonZeroCount === 0) { raw[1] = 14; raw[5] = -20; }

  return {
    red: raw[0], orange: raw[1], yellow: raw[2], green: raw[3],
    aqua: raw[4], blue: raw[5], purple: raw[6], magenta: raw[7],
  };
}

export interface BwMixerPanelProps {
  edits: BwMixerSlice;
  disabled?: boolean;
  onPatch: (patch: BwMixerSlice, label?: string, commitHistory?: boolean) => void;
  onCommit: (label?: string) => void;
  getSourceAnalysisBuffer?: () => BwSourceAnalysisBuffer | null;
  defaultOpen?: boolean;
}

export const BwMixerPanel: React.FC<BwMixerPanelProps> = ({
  edits, disabled = false, onPatch, onCommit, getSourceAnalysisBuffer, defaultOpen = false,
}) => {
  const bwEnabled = Boolean(edits.bwEnabled);
  const bwMix = normalizeBwMix(edits.bwMix);
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen || bwEnabled);

  useEffect(() => {
    if (bwEnabled) setIsOpen(true);
  }, [bwEnabled]);

  const hasNonZeroMix = BW_MIX_BANDS.some((b) => Math.abs(bwMix[b.key]) > 1e-4);

  const handleToggleBw = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (disabled) return;
    const nextEnabled = !bwEnabled;
    if (nextEnabled) setIsOpen(true);
    onPatch({ bwEnabled: nextEnabled }, "Toggle Black & White", true);
  };

  const handleAutoMix = () => {
    if (disabled) return;
    const autoMix = computeAutoBwMixFromRgba(getSourceAnalysisBuffer?.() ?? null);
    setIsOpen(true);
    onPatch({ bwEnabled: true, bwMix: autoMix }, "Auto B&W Mix", true);
  };

  const handleResetMix = () => {
    if (disabled || !hasNonZeroMix) return;
    onPatch({ bwMix: { ...DEFAULT_BW_MIX_LOCAL } }, "Reset B&W Mix", true);
  };

  return (
    <div className="develop-bw-accordion">
      <section
        className={`accordion-section color-accordion-section bw-mixer-section ${bwEnabled ? "is-bw-enabled" : ""}`}
        data-testid="panel-bw-mixer"
        data-expanded={isOpen ? "true" : "false"}
      >
        <div className="accordion-header color-accordion-header bw-mixer-header">
          <button
            type="button"
            className="accordion-title"
            aria-expanded={isOpen}
            data-testid="accordion-header-bw-mixer"
            onClick={() => setIsOpen((open) => !open)}
            style={{
              flex: 1,
              minWidth: 0,
              height: "100%",
              padding: 0,
              border: "none",
              background: "transparent",
              textAlign: "left",
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Contrast size={12} className="accordion-icon" />
            <span>B&amp;W Mixer</span>
          </button>
          <span className="bw-mixer-header-controls">
            {(bwEnabled || hasNonZeroMix) && (
              <span className="color-accordion-dot" title="Black & White Mixer active" aria-hidden="true" />
            )}
            <button
              type="button"
              data-testid="toggle-bw-mix"
              aria-pressed={bwEnabled}
              disabled={disabled}
              className={`bw-toggle-pill ${bwEnabled ? "is-active" : ""}`}
              title="Toggle Black & White Monochrome (V)"
              onClick={handleToggleBw}
            >
              B&amp;W
            </button>
          </span>
        </div>

        {isOpen && (
          <div className={`color-panel-body bw-mixer-body ${bwEnabled ? "" : "is-bw-inactive"}`}>
            <div className="color-panel-toolbar bw-mixer-toolbar">
              <button
                type="button"
                data-testid="btn-auto-bw-mix"
                className="bw-action-btn"
                disabled={disabled}
                onClick={handleAutoMix}
                title="Compute scene-adaptive 8-channel B&W luminance separation and enable B&W"
              >
                <Wand2 size={11} />
                <span>Auto Mix</span>
              </button>
              <button
                type="button"
                data-testid="btn-reset-bw-mix"
                className="color-reset-btn"
                disabled={disabled || !hasNonZeroMix}
                onClick={handleResetMix}
                title="Reset all 8 B&W luminance channels to 0"
              >
                <RotateCcw size={11} />
                <span>Reset Mix</span>
              </button>
            </div>

            <div className="color-sliders-list bw-mix-sliders-list">
              {BW_MIX_BANDS.map((band) => (
                <div key={band.key} className="bw-mix-slider-item">
                  <span className="bw-mix-band-dot" style={{ backgroundColor: band.swatch }} aria-hidden="true" />
                  <div className="bw-mix-slider-wrap">
                    <PrecisionSlider
                      id={`dk-slider-bwMix-${band.key}`}
                      sliderKey={`bwMix-${band.key}`}
                      label={band.label}
                      value={bwMix[band.key]}
                      min={-100}
                      max={100}
                      step={1}
                      defaultValue={0}
                      disabled={disabled}
                      labelTitle={`Double-click to reset ${band.label} B&W luminance`}
                      sliderTitle={`${band.label} B&W luminance (-100 to +100)`}
                      onChange={(v) => onPatch({ bwMix: { ...bwMix, [band.key]: clampMixInt(v) } }, undefined, false)}
                      onCommit={() => onCommit(`B&W ${band.label}`)}
                      onReset={() => onPatch({ bwMix: { ...bwMix, [band.key]: 0 } }, `Reset B&W ${band.label}`, true)}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
