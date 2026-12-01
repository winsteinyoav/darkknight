import React, { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Palette,
  Sliders,
  TrendingUp,
} from "lucide-react";
import {
  ColorToolsPatch,
  ColorToolsSlice,
  formatSignedInt,
  hasCurveEdits,
  hasEffectsEdits,
  hasHslEdits,
} from "../types/colorTools";
import { ToneCurvePanel } from "./ToneCurvePanel";
import { HslColorPanel } from "./HslColorPanel";
import { EffectsPanel } from "./EffectsPanel";
import { PrecisionSlider } from "./PrecisionSlider";
import { CurveModeToggle, PointCurveEditor } from "./PointCurveEditor";
import {
  PointCurveChannel,
  PointCurvePatch,
  PointCurveSlice,
  ToneCurveMode,
  hasPointCurveEdits,
} from "../types/masteryTools";

export type D11ColorToolsSlice = ColorToolsSlice & { texture?: number };
export type D11ColorToolsPatch = ColorToolsPatch & { texture?: number };

export interface DevelopColorAccordionProps {
  /** Current Sprint 3+ color tools slice (structurally compatible with EditSettings). */
  edits: D11ColorToolsSlice;
  /** Disables all sliders & interactive controls when no photo is selected. */
  disabled?: boolean;
  /** Called live on every slider / curve drag update with a partial patch. */
  onChange: (patch: D11ColorToolsPatch) => void;
  /** Called on slider release / curve drag end / single reset to push a History step. */
  onCommit: (label?: string) => void;
  /** Resets all 4 Parametric Tone Curve sliders to 0 and commits. */
  onResetCurve: () => void;
  /** Resets all 24 HSL sliders (8 bands × H/S/L) to 0 and commits. */
  onResetHsl: () => void;
  /** Resets Clarity, Dehaze, and Post-Crop Vignette to 0 and commits. */
  onResetEffects: () => void;
  /** Optional Sprint 7 RGB/R/G/B Point Curve slice. */
  pointCurves?: PointCurveSlice;
  onChangePointCurves?: (patch: PointCurvePatch) => void;
  onResetPointCurve?: (channel?: PointCurveChannel) => void;
  /** Optional initial expanded state for each accordion section (defaults to collapsed). */
  defaultOpen?: {
    toneCurve?: boolean;
    hsl?: boolean;
    effects?: boolean;
  };
}

export const DevelopColorAccordion: React.FC<DevelopColorAccordionProps> = ({
  edits,
  disabled = false,
  onChange,
  onCommit,
  onResetCurve,
  onResetHsl,
  onResetEffects,
  pointCurves,
  onChangePointCurves,
  onResetPointCurve,
  defaultOpen,
}) => {
  const [curveOpen, setCurveOpen] = useState(Boolean(defaultOpen?.toneCurve));
  const [curveMode, setCurveMode] = useState<ToneCurveMode>("parametric");
  const [hslOpen, setHslOpen] = useState(Boolean(defaultOpen?.hsl));
  const [effectsOpen, setEffectsOpen] = useState(Boolean(defaultOpen?.effects));

  const textureVal = typeof edits.texture === "number" && Number.isFinite(edits.texture)
    ? edits.texture
    : 0;
  const curveModified =
    hasCurveEdits(edits) || (pointCurves ? hasPointCurveEdits(pointCurves) : false);
  const hslModified = hasHslEdits(edits.hsl);
  const effectsModified =
    hasEffectsEdits(edits) || Math.abs(textureVal) > 1e-4;

  const handleResetEffects = () => {
    if (disabled) return;
    if (Math.abs(textureVal) > 1e-4) {
      onChange({ clarity: 0, dehaze: 0, vignette: 0, texture: 0 });
      onCommit("Reset Effects");
      return;
    }
    onResetEffects();
  };

  return (
    <div className="develop-color-accordion">
      {/* TONE CURVE ACCORDION */}
      <section
        className="accordion-section color-accordion-section"
        data-testid="panel-tone-curve"
        data-expanded={curveOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={curveOpen}
          data-testid="accordion-header-tone-curve"
          onClick={() => setCurveOpen((open) => !open)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setCurveOpen((open) => !open);
            }
          }}
        >
          <span className="accordion-title">
            {curveOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <TrendingUp size={12} className="accordion-icon" />
            <span>Tone Curve</span>
          </span>
          {curveModified && (
            <span
              className="color-accordion-dot"
              title="Tone Curve has active adjustments"
              aria-hidden="true"
            />
          )}
        </div>

        {curveOpen && (
          <>
            {pointCurves && onChangePointCurves && (
              <div className="curve-mode-toggle-wrap">
                <CurveModeToggle
                  mode={curveMode}
                  onChange={setCurveMode}
                  disabled={disabled}
                />
              </div>
            )}
            {curveMode === "point" && pointCurves && onChangePointCurves ? (
              <PointCurveEditor
                curves={pointCurves}
                disabled={disabled}
                onChange={onChangePointCurves}
                onCommit={onCommit}
                onResetChannel={onResetPointCurve}
              />
            ) : (
              <ToneCurvePanel
                curve={{
                  curveHighlights: edits.curveHighlights,
                  curveLights: edits.curveLights,
                  curveDarks: edits.curveDarks,
                  curveShadows: edits.curveShadows,
                }}
                disabled={disabled}
                onChange={(patch) => onChange(patch)}
                onCommit={onCommit}
                onReset={onResetCurve}
              />
            )}
          </>
        )}
      </section>

      {/* HSL / COLOR MIXER ACCORDION */}
      <section
        className="accordion-section color-accordion-section"
        data-testid="panel-hsl"
        data-expanded={hslOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={hslOpen}
          data-testid="accordion-header-hsl"
          onClick={() => setHslOpen((open) => !open)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setHslOpen((open) => !open);
            }
          }}
        >
          <span className="accordion-title">
            {hslOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Palette size={12} className="accordion-icon" />
            <span>HSL / Color</span>
          </span>
          {hslModified && (
            <span
              className="color-accordion-dot"
              title="HSL / Color has active adjustments"
              aria-hidden="true"
            />
          )}
        </div>

        {hslOpen && (
          <HslColorPanel
            hsl={edits.hsl}
            disabled={disabled}
            onChange={(nextHsl) => onChange({ hsl: nextHsl })}
            onCommit={onCommit}
            onReset={onResetHsl}
          />
        )}
      </section>

      {/* EFFECTS & PRESENCE ACCORDION */}
      <section
        className="accordion-section color-accordion-section"
        data-testid="panel-effects"
        data-expanded={effectsOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={effectsOpen}
          data-testid="accordion-header-effects"
          onClick={() => setEffectsOpen((open) => !open)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setEffectsOpen((open) => !open);
            }
          }}
        >
          <span className="accordion-title">
            {effectsOpen ? (
              <ChevronDown size={13} />
            ) : (
              <ChevronRight size={13} />
            )}
            <Sliders size={12} className="accordion-icon" />
            <span>Effects</span>
          </span>
          {effectsModified && (
            <span
              className="color-accordion-dot"
              title="Effects has active adjustments"
              aria-hidden="true"
            />
          )}
        </div>

        {effectsOpen && (
          <>
            <div className="effects-texture-wrap">
              <PrecisionSlider
                id="dk-slider-texture"
                sliderKey="texture"
                label="Texture"
                value={textureVal}
                min={-100}
                max={100}
                step={1}
                defaultValue={0}
                formatValue={(v) => formatSignedInt(v)}
                disabled={disabled}
                labelTitle="Band-pass micro-contrast — double-click to reset"
                sliderTitle="Texture — band-pass micro-contrast (Hold Shift for fine precision)"
                onChange={(nextVal) => onChange({ texture: nextVal })}
                onCommit={() => onCommit("Texture")}
                onReset={() => {
                  if (disabled) return;
                  onChange({ texture: 0 });
                  onCommit("Reset Texture");
                }}
              />
            </div>
            <EffectsPanel
              effects={{
                clarity: edits.clarity,
                dehaze: edits.dehaze,
                vignette: edits.vignette,
              }}
              disabled={disabled}
              onChange={(patch) => onChange(patch)}
              onCommit={onCommit}
              onReset={handleResetEffects}
            />
          </>
        )}
      </section>
    </div>
  );
};
