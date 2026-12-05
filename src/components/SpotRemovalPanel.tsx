import React, { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Crosshair,
  Eraser,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  DEFAULT_SPOT_FEATHER,
  DEFAULT_SPOT_OPACITY,
  DEFAULT_SPOT_RADIUS,
  MAX_SPOTS,
  SPOT_FEATHER_MAX,
  SPOT_FEATHER_MIN,
  SPOT_OPACITY_MAX,
  SPOT_OPACITY_MIN,
  SPOT_RADIUS_MAX,
  SPOT_RADIUS_MIN,
  SpotMode,
  SpotPatch,
  SpotRemoval,
  SpotToolDefaults,
  clampSpotFeather,
  clampSpotOpacity,
  clampSpotRadius,
  formatSpotModeLabel,
  formatSpotRadius,
} from "../types/masteryTools";

import { DevelopSliderRow } from "./DevelopSliderRow";

const SPOT_MODE_SPECS: ReadonlyArray<{
  mode: SpotMode;
  label: string;
  commitLabel: string;
  title: string;
  icon?: React.ReactNode;
}> = [
  {
    mode: "remove",
    label: "Remove",
    commitLabel: "Content-Aware Remove",
    title: "Remove — Non-generative PatchMatch content-aware fill",
    icon: <Eraser size={11} />,
  },
  {
    mode: "heal",
    label: "Heal",
    commitLabel: "Heal",
    title: "Heal — preserves source texture while matching target tone & color",
    icon: <Sparkles size={11} />,
  },
  {
    mode: "clone",
    label: "Clone",
    commitLabel: "Clone",
    title: "Clone — copies source pixels directly into target circle",
    icon: <Crosshair size={11} />,
  },
  {
    mode: "redeye",
    label: "Red-Eye",
    commitLabel: "Red-Eye",
    title: "Red-Eye — removes crimson flash reflection while preserving catchlights",
  },
  {
    mode: "peteye",
    label: "Pet-Eye",
    commitLabel: "Pet-Eye",
    title: "Pet-Eye — suppresses bright tapetum flash glare with natural catchlight",
  },
];

export interface SpotRemovalPanelProps {
  /** Current photo's Spot Removal pins (0..32). */
  spots: readonly SpotRemoval[];
  /** Currently selected spot ID, or null if none selected. */
  activeSpotId: string | null;
  /** Whether interactive canvas Spot Removal mode (Q) is active. */
  spotModeActive: boolean;
  /** Default brush mode/size/feather/opacity for new spots and idle inspector state. */
  toolDefaults: SpotToolDefaults;
  /** Disables all controls when no photo is selected. */
  disabled?: boolean;
  /** Toggles interactive canvas Spot Removal mode (Q). */
  onToggleSpotMode: () => void;
  /** Selects a spot pin from the list (or clears selection with null). */
  onSelectSpot: (id: string | null) => void;
  /** Updates default brush settings for newly placed spots. */
  onChangeToolDefaults: (patch: Partial<SpotToolDefaults>) => void;
  /** Updates an existing spot live (mode, radius, feather, opacity). */
  onUpdateSpot: (id: string, patch: SpotPatch) => void;
  /** Commits a live slider adjustment to undoable History. */
  onCommit: (label?: string) => void;
  /** Deletes a single spot pin by ID (commits History). */
  onDeleteSpot: (id: string) => void;
  /** Clears all spot pins on the photo in a single undoable History step. */
  onClearSpots: () => void;
  /** Initial expanded state of the collapsible accordion (defaults to false). */
  defaultOpen?: boolean;
}

export const SpotRemovalPanel: React.FC<SpotRemovalPanelProps> = ({
  spots,
  activeSpotId,
  spotModeActive,
  toolDefaults,
  disabled = false,
  onToggleSpotMode,
  onSelectSpot,
  onChangeToolDefaults,
  onUpdateSpot,
  onCommit,
  onDeleteSpot,
  onClearSpots,
  defaultOpen = false,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen);

  // Automatically reveal the inspector whenever the photographer presses Q or selects a spot
  useEffect(() => {
    if (spotModeActive || activeSpotId) {
      setIsOpen(true);
    }
  }, [spotModeActive, activeSpotId]);

  const activeSpot = spots.find((s) => s.id === activeSpotId) ?? null;
  const currentMode: SpotMode = activeSpot?.mode ?? toolDefaults.mode;
  const currentRadius = clampSpotRadius(
    activeSpot?.radius ?? toolDefaults.radius
  );
  const currentFeather = clampSpotFeather(
    activeSpot?.feather ?? toolDefaults.feather
  );
  const currentOpacity = clampSpotOpacity(
    activeSpot?.opacity ?? toolDefaults.opacity
  );

  const atLimit = spots.length >= MAX_SPOTS;

  const handleModeChange = (mode: SpotMode) => {
    if (disabled) return;
    onChangeToolDefaults({ mode });
    if (activeSpot && activeSpot.mode !== mode) {
      onUpdateSpot(activeSpot.id, { mode });
      const modeLabel =
        SPOT_MODE_SPECS.find((spec) => spec.mode === mode)?.commitLabel ?? "Heal";
      onCommit(`Spot Mode (${modeLabel})`);
    }
  };

  const handleRadiusChange = (raw: number) => {
    const radius = clampSpotRadius(raw);
    onChangeToolDefaults({ radius });
    if (activeSpot) {
      onUpdateSpot(activeSpot.id, { radius });
    }
  };

  const handleFeatherChange = (raw: number) => {
    const feather = clampSpotFeather(raw);
    onChangeToolDefaults({ feather });
    if (activeSpot) {
      onUpdateSpot(activeSpot.id, { feather });
    }
  };

  const handleOpacityChange = (raw: number) => {
    const opacity = clampSpotOpacity(raw);
    onChangeToolDefaults({ opacity });
    if (activeSpot) {
      onUpdateSpot(activeSpot.id, { opacity });
    }
  };

  const resetRadius = () => {
    if (disabled) return;
    handleRadiusChange(DEFAULT_SPOT_RADIUS);
    if (activeSpot) onCommit("Reset Spot Size");
  };

  const resetFeather = () => {
    if (disabled) return;
    handleFeatherChange(DEFAULT_SPOT_FEATHER);
    if (activeSpot) onCommit("Reset Spot Feather");
  };

  const resetOpacity = () => {
    if (disabled) return;
    handleOpacityChange(DEFAULT_SPOT_OPACITY);
    if (activeSpot) onCommit("Reset Spot Opacity");
  };

  const commitIfActiveSpot = (label: string) => {
    if (activeSpot) {
      onCommit(label);
    }
  };

  return (
    <div className="develop-spots-accordion" data-testid="panel-spots">
      <section
        className="accordion-section color-accordion-section spots-accordion-section"
        data-testid="panel-spot-removal"
        data-expanded={isOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          data-testid="accordion-header-spot-removal"
          onClick={() => setIsOpen((open) => !open)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setIsOpen((open) => !open);
            }
          }}
        >
          <span className="accordion-title">
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Eraser size={12} className="accordion-icon" />
            <span>
              Spot Removal{spots.length > 0 ? ` (${spots.length})` : ""}
            </span>
          </span>
          <span className="spots-header-indicators">
            <kbd className="spot-shortcut-kbd">Q</kbd>
            {(spots.length > 0 || spotModeActive) && (
              <span
                className="color-accordion-dot"
                title={
                  spotModeActive
                    ? "Spot Removal tool active (Q)"
                    : `${spots.length} spot${spots.length === 1 ? "" : "s"}`
                }
                aria-hidden="true"
              />
            )}
          </span>
        </div>

        {isOpen && (
          <div className="color-panel-body spots-panel-body">
            {/* Tool activation strip + counter */}
            <div className="spots-tool-bar">
              <button
                type="button"
                data-testid="btn-panel-spot-toggle"
                className={`spots-activate-btn ${
                  spotModeActive ? "is-active" : ""
                }`}
                aria-pressed={spotModeActive}
                disabled={disabled}
                onClick={onToggleSpotMode}
                title="Toggle on-canvas Spot Removal tool (Q)"
              >
                <Crosshair size={11} />
                <span>{spotModeActive ? "Tool Active" : "Pick on Photo"}</span>
              </button>
              <span className="spots-count-pill tabular-nums">
                {spots.length} / {MAX_SPOTS}
              </span>
            </div>

            {/* Remove | Heal | Clone | Red-Eye | Pet-Eye Mode Bar */}
            <div
              className="spot-mode-toggle"
              role="group"
              aria-label="Spot Removal Mode"
              style={{ flexWrap: "wrap" }}
            >
              {SPOT_MODE_SPECS.map((spec) => (
                <button
                  key={spec.mode}
                  type="button"
                  data-testid={`spot-mode-${spec.mode}`}
                  className={`spot-mode-btn ${
                    currentMode === spec.mode ? "is-active" : ""
                  }`}
                  aria-pressed={currentMode === spec.mode}
                  disabled={disabled}
                  onClick={() => handleModeChange(spec.mode)}
                  title={spec.title}
                >
                  {spec.icon}
                  <span>{spec.label}</span>
                </button>
              ))}
            </div>

            {/* Size / Feather / Opacity Sliders */}
            <div className="color-sliders-list spots-sliders-list">
              <DevelopSliderRow
                fieldKey="spot-radius"
                label="Size"
                labelTestId="slider-label-spot-radius"
                labelTitle="Brush radius relative to image height — double-click to reset"
                valueText={formatSpotRadius(currentRadius)}
                value={currentRadius}
                min={SPOT_RADIUS_MIN}
                max={SPOT_RADIUS_MAX}
                step={0.001}
                modified={Math.abs(currentRadius - DEFAULT_SPOT_RADIUS) > 1e-4}
                disabled={disabled}
                commitLabel="Spot Size"
                onChange={handleRadiusChange}
                onCommit={commitIfActiveSpot}
                onReset={resetRadius}
              />
              <DevelopSliderRow
                fieldKey="spot-feather"
                label="Feather"
                labelTestId="slider-label-spot-feather"
                labelTitle="Radial edge softness — double-click to reset"
                valueText={String(currentFeather)}
                value={currentFeather}
                min={SPOT_FEATHER_MIN}
                max={SPOT_FEATHER_MAX}
                step={1}
                modified={Math.abs(currentFeather - DEFAULT_SPOT_FEATHER) > 1e-4}
                disabled={disabled}
                commitLabel="Spot Feather"
                onChange={handleFeatherChange}
                onCommit={commitIfActiveSpot}
                onReset={resetFeather}
              />
              <DevelopSliderRow
                fieldKey="spot-opacity"
                label="Opacity"
                labelTestId="slider-label-spot-opacity"
                labelTitle="Spot blend strength — double-click to reset"
                valueText={`${currentOpacity}%`}
                value={currentOpacity}
                min={SPOT_OPACITY_MIN}
                max={SPOT_OPACITY_MAX}
                step={1}
                modified={Math.abs(currentOpacity - DEFAULT_SPOT_OPACITY) > 1e-4}
                disabled={disabled}
                commitLabel="Spot Opacity"
                onChange={handleOpacityChange}
                onCommit={commitIfActiveSpot}
                onReset={resetOpacity}
              />
            </div>

            {atLimit && (
              <div className="spots-limit-note">
                Maximum of {MAX_SPOTS} spots reached for this photo.
              </div>
            )}

            {/* Active Spot List */}
            {spots.length === 0 ? (
              <div className="spots-empty-state">
                Press <kbd>Q</kbd> and click on the photo to heal dust spots or
                blemishes.
              </div>
            ) : (
              <div className="spots-list" role="list" aria-label="Active spots">
                {spots.map((spot, idx) => {
                  const isActive = spot.id === activeSpotId;
                  return (
                    <div
                      key={spot.id}
                      role="listitem"
                      data-testid={`spot-list-item-${spot.id}`}
                      data-active={isActive ? "true" : "false"}
                      className={`spot-list-row ${isActive ? "is-active" : ""}`}
                      onClick={() => {
                        if (!disabled) onSelectSpot(spot.id);
                      }}
                    >
                      <div
                        data-testid={`spot-item-${spot.id}`}
                        data-active={isActive ? "true" : "false"}
                        className="spot-item-main"
                      >
                        <span className="spot-item-index tabular-nums">
                          #{idx + 1}
                        </span>
                        <span
                          className={`spot-mode-pill is-mode-${spot.mode}`}
                        >
                          {formatSpotModeLabel(spot.mode)}
                        </span>
                        <span className="spot-item-meta tabular-nums">
                          {formatSpotRadius(spot.radius)} · {spot.opacity}%
                        </span>
                      </div>

                      <button
                        type="button"
                        data-testid={`btn-delete-spot-${spot.id}`}
                        className="spot-delete-btn"
                        disabled={disabled}
                        aria-label={`Delete spot #${idx + 1}`}
                        title="Delete spot"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSpot(spot.id);
                        }}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Clear All Spots Footer */}
            <div className="spots-footer-row">
              <button
                type="button"
                data-testid="btn-clear-spots"
                className="spots-clear-btn"
                disabled={disabled || spots.length === 0}
                onClick={onClearSpots}
                title="Remove all spot pins in a single undoable step"
              >
                <Trash2 size={11} />
                <span>Clear All Spots</span>
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
