import React, { useEffect, useState } from "react";
import { Crosshair, RotateCcw } from "lucide-react";
import {
  HSL_BANDS,
  HslBandKey,
  HslChannel,
  HslSettings,
  cloneHslWithValue,
  formatSignedInt,
  hasHslEdits,
} from "../types/colorTools";
import { useOptionalViewport } from "../store/ViewportContext";

export type HslTab = "h" | "s" | "l" | "all";

const HSL_TABS: ReadonlyArray<{
  key: HslTab;
  label: string;
  shortLabel: string;
}> = [
  { key: "h", label: "Hue", shortLabel: "Hue" },
  { key: "s", label: "Saturation", shortLabel: "Sat" },
  { key: "l", label: "Luminance", shortLabel: "Lum" },
  { key: "all", label: "All", shortLabel: "All" },
];

const CHANNELS: ReadonlyArray<{ key: HslChannel; label: string }> = [
  { key: "h", label: "Hue" },
  { key: "s", label: "Saturation" },
  { key: "l", label: "Luminance" },
];

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

export interface HslColorPanelProps {
  hsl: HslSettings;
  disabled?: boolean;
  onChange: (nextHsl: HslSettings) => void;
  onCommit: (label?: string) => void;
  onReset: () => void;
  /** Optional initial active tab (defaults to "h"). */
  defaultTab?: HslTab;
  /** Optional root testid (omitted when wrapped by DevelopColorAccordion which owns `panel-hsl`). */
  testId?: string;
}

function channelHasEdits(hsl: HslSettings, channel: HslChannel): boolean {
  for (const band of HSL_BANDS) {
    if (Math.abs(hsl[band.key][channel]) > 1e-4) {
      return true;
    }
  }
  return false;
}

export const HslColorPanel: React.FC<HslColorPanelProps> = ({
  hsl,
  disabled = false,
  onChange,
  onCommit,
  onReset,
  defaultTab = "h",
  testId,
}) => {
  const [activeTab, setActiveTab] = useState<HslTab>(defaultTab);
  const viewport = useOptionalViewport();
  const setTatHslChannel = viewport?.setTatHslChannel;
  const tatActive = viewport?.tatMode === "hsl";
  const modified = hasHslEdits(hsl);

  useEffect(() => {
    setTatHslChannel?.(activeTab === "all" ? "s" : activeTab);
  }, [activeTab, setTatHslChannel]);

  const visibleChannels: ReadonlyArray<{ key: HslChannel; label: string }> =
    activeTab === "all"
      ? CHANNELS
      : CHANNELS.filter((ch) => ch.key === activeTab);

  const handleSliderChange = (
    band: HslBandKey,
    channel: HslChannel,
    value: number
  ) => {
    onChange(cloneHslWithValue(hsl, band, channel, value));
  };

  const handleResetSingle = (
    band: HslBandKey,
    bandLabel: string,
    channel: HslChannel,
    channelLabel: string
  ) => {
    if (disabled) return;
    onChange(cloneHslWithValue(hsl, band, channel, 0));
    onCommit(`Reset HSL ${bandLabel} ${channelLabel}`);
  };

  return (
    <div className="color-panel-body hsl-color-panel" data-testid={testId}>
      <div className="hsl-header-bar">
        <div className="hsl-tab-strip" role="tablist" aria-label="HSL Channels">
          {HSL_TABS.map((tab) => {
            const isActive = activeTab === tab.key;
            const isChannelMod =
              tab.key !== "all" && channelHasEdits(hsl, tab.key);
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                data-testid={`hsl-tab-${tab.key}`}
                className={`hsl-tab-btn ${isActive ? "is-active" : ""}`}
                onClick={() => setActiveTab(tab.key)}
                title={tab.label}
              >
                <span>{tab.label}</span>
                {isChannelMod && (
                  <span className="hsl-tab-dot" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>

        <div className="color-panel-toolbar-actions">
          <button
            type="button"
            data-testid="btn-tat-hsl"
            aria-pressed={tatActive}
            className={`tat-toggle-btn ${tatActive ? "is-active" : ""}`}
            disabled={disabled || !viewport}
            onClick={() => viewport?.toggleTatMode("hsl")}
            title="Targeted Adjustment Tool (TAT) — drag vertically on photo to adjust HSL (Shift = fine precision, Esc = exit)"
            aria-label="HSL Targeted Adjustment Tool"
          >
            <Crosshair size={11} />
            <span>TAT</span>
          </button>

          <button
            type="button"
            data-testid="btn-reset-hsl"
            className="color-reset-btn"
            disabled={disabled || !modified}
            onClick={onReset}
            title="Reset all 8 HSL channels"
            aria-label="Reset HSL"
          >
            <RotateCcw size={11} />
            <span>Reset</span>
          </button>
        </div>
      </div>

      <div className="hsl-channels-wrap">
        {visibleChannels.map((ch) => (
          <div key={ch.key} className="hsl-channel-group">
            {activeTab === "all" && (
              <div className="hsl-channel-group-title">{ch.label}</div>
            )}

            <div className="color-sliders-list">
              {HSL_BANDS.map((band) => {
                const val = hsl[band.key][ch.key];
                const isModified = Math.abs(val) > 1e-4;
                const sliderId = `dk-slider-hsl-${band.key}-${ch.key}`;

                return (
                  <div
                    key={`${band.key}-${ch.key}`}
                    className={`slider-row hsl-slider-row ${
                      isModified ? "is-modified" : ""
                    }`}
                  >
                    <div className="slider-row-top">
                      <label
                        htmlFor={sliderId}
                        data-testid={`slider-label-hsl-${band.key}-${ch.key}`}
                        className="slider-label hsl-band-label"
                        onDoubleClick={() =>
                          handleResetSingle(
                            band.key,
                            band.label,
                            ch.key,
                            ch.label
                          )
                        }
                        title={`Double-click to reset ${band.label} ${ch.label}`}
                      >
                        <span
                          className="hsl-swatch-dot"
                          style={{ backgroundColor: band.swatch }}
                          aria-hidden="true"
                        />
                        <span>{band.label}</span>
                      </label>
                      <span
                        data-testid={`slider-value-hsl-${band.key}-${ch.key}`}
                        className="slider-value tabular-nums"
                        onDoubleClick={() =>
                          handleResetSingle(
                            band.key,
                            band.label,
                            ch.key,
                            ch.label
                          )
                        }
                        title="Double-click to reset"
                      >
                        {formatSignedInt(val)}
                      </span>
                    </div>

                    <div className="slider-track-wrap">
                      <div className="slider-center-tick" aria-hidden="true" />
                      <input
                        id={sliderId}
                        type="range"
                        data-testid={`slider-hsl-${band.key}-${ch.key}`}
                        min={-100}
                        max={100}
                        step={1}
                        value={val}
                        disabled={disabled}
                        className="dk-range develop-range"
                        onChange={(e) =>
                          handleSliderChange(
                            band.key,
                            ch.key,
                            Number(e.target.value)
                          )
                        }
                        onPointerUp={() =>
                          onCommit(`HSL ${band.label} ${ch.label}`)
                        }
                        onMouseUp={() =>
                          onCommit(`HSL ${band.label} ${ch.label}`)
                        }
                        onBlur={() =>
                          onCommit(`HSL ${band.label} ${ch.label}`)
                        }
                        onKeyUp={(e) => {
                          if (ARROW_KEYS.has(e.key)) {
                            onCommit(`HSL ${band.label} ${ch.label}`);
                          }
                        }}
                        onDoubleClick={() =>
                          handleResetSingle(
                            band.key,
                            band.label,
                            ch.key,
                            ch.label
                          )
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
