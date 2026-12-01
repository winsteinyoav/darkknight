import React, { useState } from "react";
import { ChevronDown, ChevronRight, Contrast, RotateCcw } from "lucide-react";
import {
  ColorGradingPatch,
  ColorGradingSlice,
  DEFAULT_GRAIN_SIZE,
  DEFAULT_SPLIT_TONING,
  clampBalance,
  clampGrainSize,
  clampHue,
  clampPercent,
  hasDetailEdits,
  hasSplitToningEdits,
} from "../types/studioExport";
import {
  ColorWheelControl,
  ColorWheelZone,
  SplitBalanceControl,
} from "./ColorWheelControl";
import { DetailGrainSection } from "./DetailGrainSection";
import { PrecisionSlider } from "./PrecisionSlider";

const DEFAULT_SPLIT_BLENDING = 50;

export interface ThreeWayGradingExtraFields {
  splitMidtoneHue?: number;
  splitMidtoneSat?: number;
  splitShadowLum?: number;
  splitMidtoneLum?: number;
  splitHighlightLum?: number;
  splitBlending?: number;
}

export type ThreeWayGradingEdits = ColorGradingSlice & ThreeWayGradingExtraFields;
export type ThreeWayGradingPatch = Partial<ThreeWayGradingEdits>;
type ThreeWayGradingKey = keyof ThreeWayGradingEdits;

const DEFAULT_THREE_WAY_EXTRA: Readonly<Required<ThreeWayGradingExtraFields>> =
  Object.freeze({
    splitMidtoneHue: 0,
    splitMidtoneSat: 0,
    splitShadowLum: 0,
    splitMidtoneLum: 0,
    splitHighlightLum: 0,
    splitBlending: DEFAULT_SPLIT_BLENDING,
  });

interface GradingZoneSpec {
  zone: ColorWheelZone;
  title: string;
  hueKey: ThreeWayGradingKey;
  satKey: ThreeWayGradingKey;
  lumKey: ThreeWayGradingKey;
}

const GRADING_ZONES: readonly GradingZoneSpec[] = [
  {
    zone: "shadows",
    title: "Shadows",
    hueKey: "splitShadowHue",
    satKey: "splitShadowSat",
    lumKey: "splitShadowLum",
  },
  {
    zone: "midtones",
    title: "Midtones",
    hueKey: "splitMidtoneHue",
    satKey: "splitMidtoneSat",
    lumKey: "splitMidtoneLum",
  },
  {
    zone: "highlights",
    title: "Highlights",
    hueKey: "splitHighlightHue",
    satKey: "splitHighlightSat",
    lumKey: "splitHighlightLum",
  },
];

export interface ColorGradingPanelProps {
  /** Current 3-Way Color Grading & Detail slice (structurally compatible with EditSettings). */
  edits: ThreeWayGradingEdits;
  /** Disables all sliders & interactive controls when no photo is selected. */
  disabled?: boolean;
  /** Called live on every slider or wheel change with a partial patch. */
  onChange: (patch: ColorGradingPatch) => void;
  /** Called on slider release / single reset to push a History step. */
  onCommit: (label?: string) => void;
  /** Optional custom handler to reset Color Grading sliders and commit. */
  onResetGrading?: () => void;
  /** Optional custom handler to reset Sharpness, Grain Amount & Grain Size and commit. */
  onResetDetail?: () => void;
  /** Optional initial expanded state for each accordion section (defaults to collapsed). */
  defaultOpen?: {
    colorGrading?: boolean;
    detail?: boolean;
  };
}

export const ColorGradingPanel: React.FC<ColorGradingPanelProps> = ({
  edits,
  disabled = false,
  onChange,
  onCommit,
  onResetGrading,
  onResetDetail,
  defaultOpen,
}) => {
  const [gradingOpen, setGradingOpen] = useState<boolean>(
    Boolean(defaultOpen?.colorGrading)
  );
  const [detailOpen, setDetailOpen] = useState<boolean>(
    Boolean(defaultOpen?.detail)
  );
  const [localGrainSize, setLocalGrainSize] =
    useState<number>(DEFAULT_GRAIN_SIZE);

  const emitPatch = (patch: ThreeWayGradingPatch) => {
    onChange(patch as ColorGradingPatch);
  };

  const midtoneHue = clampHue(edits.splitMidtoneHue ?? 0);
  const midtoneSat = clampPercent(edits.splitMidtoneSat ?? 0);
  const shadowLum = clampBalance(edits.splitShadowLum ?? 0);
  const midtoneLum = clampBalance(edits.splitMidtoneLum ?? 0);
  const highlightLum = clampBalance(edits.splitHighlightLum ?? 0);
  const balance = clampBalance(edits.splitBalance);
  const blending = clampPercent(
    edits.splitBlending !== undefined ? edits.splitBlending : DEFAULT_SPLIT_BLENDING
  );

  const sharpness = clampPercent(edits.sharpness);
  const grainAmount = clampPercent(edits.grainAmount);
  const grainSize =
    edits.grainSize !== undefined
      ? clampGrainSize(edits.grainSize)
      : localGrainSize;

  const hasThreeWayExtraEdits =
    Math.abs(midtoneHue) > 1e-4 ||
    Math.abs(midtoneSat) > 1e-4 ||
    Math.abs(shadowLum) > 1e-4 ||
    Math.abs(midtoneLum) > 1e-4 ||
    Math.abs(highlightLum) > 1e-4 ||
    Math.abs(blending - DEFAULT_SPLIT_BLENDING) > 1e-4;

  const gradingModified = hasSplitToningEdits(edits) || hasThreeWayExtraEdits;
  const detailModified =
    hasDetailEdits(edits) || Math.abs(grainSize - DEFAULT_GRAIN_SIZE) > 1e-4;

  const handleResetGrading = () => {
    if (disabled) return;
    if (onResetGrading && !hasThreeWayExtraEdits) {
      onResetGrading();
      return;
    }
    emitPatch({ ...DEFAULT_SPLIT_TONING, ...DEFAULT_THREE_WAY_EXTRA });
    onCommit("Reset Color Grading");
    if (onResetGrading) onResetGrading();
  };

  const handleResetDetail = () => {
    if (disabled) return;
    setLocalGrainSize(DEFAULT_GRAIN_SIZE);
    if (onResetDetail) {
      onResetDetail();
    } else {
      onChange({
        sharpness: 0,
        grainAmount: 0,
        ...(edits.grainSize !== undefined
          ? { grainSize: DEFAULT_GRAIN_SIZE }
          : {}),
      });
      onCommit("Reset Detail & Grain");
    }
  };

  const resetField = (
    key: ThreeWayGradingKey,
    defaultValue: number,
    label: string
  ) => {
    if (disabled) return;
    if (key === "grainSize") setLocalGrainSize(defaultValue);
    emitPatch({ [key]: defaultValue });
    onCommit(`Reset ${label}`);
  };

  const resetWheelZone = (
    hueKey: ThreeWayGradingKey,
    satKey: ThreeWayGradingKey,
    title: string
  ) => {
    if (disabled) return;
    emitPatch({ [hueKey]: 0, [satKey]: 0 });
    onCommit(`Reset ${title}`);
  };

  return (
    <div className="develop-grading-accordion">
      <section
        className="accordion-section color-accordion-section"
        data-testid="panel-color-grading"
        data-expanded={gradingOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={gradingOpen}
          data-testid="accordion-header-color-grading"
          onClick={() => setGradingOpen((open) => !open)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setGradingOpen((open) => !open);
            }
          }}
        >
          <span className="accordion-title">
            {gradingOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Contrast size={12} className="accordion-icon" />
            <span>Color Grading</span>
          </span>
          {gradingModified && (
            <span
              className="color-accordion-dot"
              title="Color Grading has active adjustments"
              aria-hidden="true"
            />
          )}
        </div>

        {gradingOpen && (
          <div className="color-panel-body grading-panel">
            <div className="color-panel-toolbar">
              <span className="color-panel-subtitle">3-Way Grading</span>
              <button
                type="button"
                data-testid="btn-reset-grading"
                className="color-reset-btn"
                disabled={disabled || !gradingModified}
                onClick={handleResetGrading}
                title="Reset Shadows, Midtones, Highlights, Blending & Balance"
                aria-label="Reset Color Grading"
              >
                <RotateCcw size={11} />
                <span>Reset</span>
              </button>
            </div>

            {GRADING_ZONES.map(({ zone, title, hueKey, satKey, lumKey }) => (
              <ColorWheelControl
                key={zone}
                zone={zone}
                title={title}
                hueFieldKey={hueKey}
                satFieldKey={satKey}
                lumFieldKey={lumKey}
                hue={clampHue(edits[hueKey] ?? 0)}
                saturation={clampPercent(edits[satKey] ?? 0)}
                luminance={clampBalance(edits[lumKey] ?? 0)}
                disabled={disabled}
                onHueChange={(next) => emitPatch({ [hueKey]: next })}
                onSaturationChange={(next) => emitPatch({ [satKey]: next })}
                onWheelChange={(h, s) => emitPatch({ [hueKey]: h, [satKey]: s })}
                onLuminanceChange={(next) => emitPatch({ [lumKey]: next })}
                onCommit={onCommit}
                onResetHue={() => resetField(hueKey, 0, `${title} Hue`)}
                onResetSaturation={() => resetField(satKey, 0, `${title} Saturation`)}
                onResetWheel={() => resetWheelZone(hueKey, satKey, title)}
                onResetLuminance={() => resetField(lumKey, 0, `${title} Luminance`)}
              />
            ))}

            <div className="grading-controls-footer">
              <PrecisionSlider
                sliderKey="splitBlending"
                label="Blending"
                value={blending}
                min={0}
                max={100}
                step={1}
                defaultValue={DEFAULT_SPLIT_BLENDING}
                formatValue={(v) => String(Math.round(v))}
                disabled={disabled}
                labelTitle="Control overlap smoothness between Shadows, Midtones & Highlights — double-click to reset to 50"
                sliderTitle="Blending (0 to 100, default 50)"
                onChange={(next) => emitPatch({ splitBlending: clampPercent(next) })}
                onCommit={() => onCommit("Color Grading Blending")}
                onReset={() =>
                  resetField("splitBlending", DEFAULT_SPLIT_BLENDING, "Blending")
                }
              />

              <SplitBalanceControl
                balance={balance}
                disabled={disabled}
                onChange={(next) => emitPatch({ splitBalance: next })}
                onCommit={onCommit}
                onReset={() => resetField("splitBalance", 0, "Split Balance")}
              />
            </div>
          </div>
        )}
      </section>

      <DetailGrainSection
        isOpen={detailOpen}
        onToggleOpen={() => setDetailOpen((open) => !open)}
        sharpness={sharpness}
        grainAmount={grainAmount}
        grainSize={grainSize}
        modified={detailModified}
        disabled={disabled}
        onSharpnessChange={(next) => onChange({ sharpness: next })}
        onGrainAmountChange={(next) => onChange({ grainAmount: next })}
        onGrainSizeChange={(next) => {
          setLocalGrainSize(next);
          onChange({ grainSize: next });
        }}
        onCommit={onCommit}
        onResetAll={handleResetDetail}
        onResetField={(key, val, label) => resetField(key, val, label)}
      />
    </div>
  );
};
