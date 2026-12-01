import React, { useEffect, useMemo, useRef, useState } from "react";
import { Aperture, ChevronDown, ChevronRight, RotateCcw, Sparkles, Upload, Wand2 } from "lucide-react";
import {
  DEFAULT_LENS_CORRECTIONS,
  LENS_SLIDER_SPECS,
  LensCorrectionKey,
  LensCorrectionsPatch,
  LensCorrectionsSlice,
  clampLensCorrections,
  clampLensSigned100,
  clampLensValue,
  formatLensValue,
  hasLensCorrectionsEdits,
} from "../types/lensWatermark";
import { useCatalog } from "../store/CatalogContext";
import { useOptionalViewport } from "../store/ViewportContext";
import { detectVerticalKeystone } from "../engine/autoStraighten";
import {
  ensureLensfunDbLoaded,
  getAllLensProfiles,
  importLensfunXml,
  isLensfunDbLoaded,
  matchLensProfile,
} from "../engine/lensProfiles";
import { computeLensAutoScale } from "../engine/lensWatermarkMath";
import { getSourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import { PrecisionSlider } from "./PrecisionSlider";

const ARROW_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

export interface PerspectiveSlice {
  perspectiveVertical?: number;
  perspectiveHorizontal?: number;
}

export interface LensCorrectionsPanelProps {
  /** Current Sprint 6 lens corrections + Sprint D9 perspective slice (compatible with EditSettings). */
  edits: LensCorrectionsSlice & PerspectiveSlice;
  /** Disables all sliders & reset controls when no photo is selected. */
  disabled?: boolean;
  /** Called live on every slider change with a partial lens or perspective patch. */
  onChange: (patch: LensCorrectionsPatch & PerspectiveSlice) => void;
  /** Called on slider release / reset to commit a History step. */
  onCommit: (label?: string) => void;
  /** Optional custom handler to reset all 4 lens sliders to 0 and commit. */
  onReset?: () => void;
  /** Initial expanded state of the collapsible accordion (defaults to collapsed). */
  defaultOpen?: boolean;
  /** Optional EXIF lens override for standalone rendering outside DarkKnightProvider. */
  lensModel?: string | null;
  /** Optional EXIF focal length (mm) override for standalone rendering. */
  focalLength?: number | null;
}

interface OpticalProfileHeaderProps {
  lensModel: string | null;
  focalLength: number | null;
  disabled: boolean;
  modified: boolean;
  onApplyProfile: (patch: LensCorrectionsPatch, label: string) => void;
  onResetAll: () => void;
}

const OpticalProfileHeader: React.FC<OpticalProfileHeaderProps> = ({
  lensModel,
  focalLength,
  disabled,
  modified,
  onApplyProfile,
  onResetAll,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [catalogVersion, setCatalogVersion] = useState<number>(0);
  const [catalogCount, setCatalogCount] = useState<number>(() => getAllLensProfiles().length);
  const [dbLoaded, setDbLoaded] = useState<boolean>(() => isLensfunDbLoaded());
  const [importStatus, setImportStatus] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void ensureLensfunDbLoaded()
      .then((total) => {
        if (!active) return;
        setCatalogCount(total);
        setDbLoaded(true);
        setCatalogVersion((v) => v + 1);
      })
      .catch(() => {
        /* Fallback cleanly to the 18 curated synchronous flagship profiles */
      });
    return () => {
      active = false;
    };
  }, []);

  const matchedProfile = useMemo(
    () => matchLensProfile(lensModel, focalLength),
    [lensModel, focalLength, catalogVersion]
  );

  const handleAutoProfile = () => {
    if (disabled || !matchedProfile) return;
    onApplyProfile(
      {
        lensDistortion: matchedProfile.distortion,
        lensDistortionK2: matchedProfile.distortionK2,
        lensVignette: matchedProfile.vignette,
        lensChromaticAberration: matchedProfile.chromaticAberration,
        lensConstrainCrop: true,
      },
      `Auto Lens Profile: ${matchedProfile.shortName}`
    );
  };

  const handleXmlFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text =
        typeof file.text === "function"
          ? await file.text()
          : await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result ?? ""));
              reader.onerror = () => reject(reader.error);
              reader.readAsText(file);
            });
      const imported = importLensfunXml(text);
      setCatalogCount(getAllLensProfiles().length);
      setCatalogVersion((v) => v + 1);
      setImportStatus(
        imported.length > 0
          ? `Imported ${imported.length} Lensfun ${imported.length === 1 ? "profile" : "profiles"}`
          : "No calibrated lenses found in XML"
      );
    } catch {
      setImportStatus("Failed to read Lensfun XML");
    }
  };

  return (
    <>
      <div className="color-panel-toolbar">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className="color-panel-subtitle">Optical Profile</span>
          <span
            data-testid="lens-catalog-count-badge"
            className="tabular-nums"
            title={
              dbLoaded
                ? `${catalogCount.toLocaleString()} calibrated optical profiles active (Curated + Worldwide Lensfun CC BY-SA 3.0)`
                : "Loading worldwide Lensfun optical database..."
            }
            style={{
              padding: "1px 5px", borderRadius: 3, background: "#1a2230",
              border: "1px solid #2e3d56", color: "#93b4e8", fontSize: 9.5, fontWeight: 600,
            }}
          >
            {dbLoaded ? `${catalogCount.toLocaleString()} lenses` : `${catalogCount}+ lenses`}
          </span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xml,text/xml,application/xml"
            data-testid="input-import-lensfun-xml"
            style={{ display: "none" }}
            onChange={(e) => {
              void handleXmlFileChange(e);
            }}
          />
          <button
            type="button"
            data-testid="btn-import-lensfun-xml"
            className="color-reset-btn"
            disabled={disabled}
            onClick={() => fileInputRef.current?.click()}
            title="Import custom Lensfun .xml optical calibration profile"
            aria-label="Import Lensfun XML"
          >
            <Upload size={11} />
            <span>Import .xml</span>
          </button>
          <button
            type="button"
            data-testid="btn-auto-lens-profile"
            className="color-reset-btn"
            disabled={disabled || !matchedProfile}
            onClick={handleAutoProfile}
            title={
              matchedProfile
                ? `Apply calibrated optical profile: ${matchedProfile.profile.displayName} (${Math.round(matchedProfile.focalMm)}mm)`
                : lensModel
                  ? `No built-in optical profile matched "${lensModel}"`
                  : "No EXIF lens metadata available for Auto Profile"
            }
            aria-label="Auto Lens Profile"
          >
            <Sparkles size={11} />
            <span>Auto Profile</span>
          </button>
          <button
            type="button"
            data-testid="btn-reset-lens"
            className="color-reset-btn"
            disabled={disabled || !modified}
            onClick={onResetAll}
            title="Reset Distortion, Chromatic Aberration, Defringe & Lens Vignette"
            aria-label="Reset Lens Corrections"
          >
            <RotateCcw size={11} />
            <span>Reset Lens</span>
          </button>
        </div>
      </div>

      {importStatus && (
        <div
          data-testid="lens-xml-import-status"
          style={{
            padding: "3px 8px", borderRadius: 3, background: "#1b241f",
            border: "1px solid #2e4b3c", color: "#9fd6b7", fontSize: 10,
          }}
        >
          {importStatus}
        </div>
      )}

      {matchedProfile && (
        <div
          data-testid="lens-profile-badge"
          data-lens-profile-id={matchedProfile.profile.id}
          title={`${matchedProfile.profile.displayName} (${matchedProfile.profile.mount})`}
          className="tabular-nums"
          style={{
            display: "flex", alignItems: "center", justifyContent: "space-between",
            gap: 6, padding: "4px 8px", borderRadius: 3, background: "#1b1f27",
            border: "1px solid #303c4e", color: "#c8d8f5", fontSize: 10.5, fontWeight: 500,
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {matchedProfile.badgeLabel}
          </span>
          <span style={{ color: "#8ba6d6", fontSize: 9.5, flexShrink: 0 }}>
            {matchedProfile.profile.mount}
          </span>
        </div>
      )}
    </>
  );
};

const ConnectedOpticalProfileHeader: React.FC<
  Omit<OpticalProfileHeaderProps, "lensModel" | "focalLength"> & {
    lensModel?: string | null;
    focalLength?: number | null;
  }
> = ({ lensModel, focalLength, ...rest }) => {
  const { selectedPhoto } = useCatalog();
  return (
    <OpticalProfileHeader
      {...rest}
      lensModel={lensModel ?? selectedPhoto?.exif?.lens ?? null}
      focalLength={focalLength ?? selectedPhoto?.exif?.focalLength ?? null}
    />
  );
};

export const LensCorrectionsPanel: React.FC<LensCorrectionsPanelProps> = ({
  edits,
  disabled = false,
  onChange,
  onCommit,
  onReset,
  defaultOpen = false,
  lensModel,
  focalLength,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen);
  const viewportCtx = useOptionalViewport();

  const clamped = clampLensCorrections(edits);
  const modified = hasLensCorrectionsEdits(clamped);
  const framingScale = useMemo(
    () =>
      clamped.lensConstrainCrop
        ? computeLensAutoScale(1.5, clamped.lensDistortion, clamped.lensDistortionK2)
        : 1.0,
    [clamped.lensConstrainCrop, clamped.lensDistortion, clamped.lensDistortionK2]
  );
  const hasFramingScale =
    clamped.lensConstrainCrop &&
    (Math.abs(clamped.lensDistortion) > 1e-4 ||
      Math.abs(clamped.lensDistortionK2) > 1e-4) &&
    Math.abs(framingScale - 1.0) > 0.002;
  const perspV = clampLensSigned100(edits.perspectiveVertical);
  const perspH = clampLensSigned100(edits.perspectiveHorizontal);
  const perspectiveModified =
    Math.abs(perspV) > 1e-4 || Math.abs(perspH) > 1e-4;
  const anyModified = modified || perspectiveModified;

  const handleApplyProfile = (patch: LensCorrectionsPatch, label: string) => {
    if (disabled) return;
    onChange(patch);
    onCommit(label);
  };

  const handleResetAll = () => {
    if (disabled) return;
    if (onReset) {
      onReset();
    } else {
      onChange({ ...DEFAULT_LENS_CORRECTIONS });
      onCommit("Reset Lens Corrections");
    }
  };

  const handleResetPerspective = () => {
    if (disabled || !perspectiveModified) return;
    onChange({ perspectiveVertical: 0, perspectiveHorizontal: 0 });
    onCommit("Reset Perspective");
  };

  const handleAutoUpright = () => {
    if (disabled) return;
    const buf = getSourceAnalysisBuffer();
    if (!buf) return;
    const { perspectiveVertical } = detectVerticalKeystone(
      buf.data,
      buf.width,
      buf.height
    );
    onChange({ perspectiveVertical });
    onCommit("Auto Upright");
  };

  const resetSingle = (key: LensCorrectionKey, label: string) => {
    if (disabled) return;
    onChange({ [key]: 0 });
    onCommit(`Reset ${label}`);
  };

  return (
    <div className="develop-lens-accordion">
      <section
        className="accordion-section color-accordion-section lens-accordion-section"
        data-testid="panel-lens-corrections"
        data-expanded={isOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          data-testid="accordion-header-lens-corrections"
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
            <Aperture size={12} className="accordion-icon" />
            <span>Lens Corrections</span>
          </span>
          {anyModified && (
            <span
              className="color-accordion-dot"
              title="Lens Corrections has active adjustments"
              aria-hidden="true"
            />
          )}
        </div>

        {isOpen && (
          <div className="color-panel-body lens-corrections-panel">
            {viewportCtx ? (
              <ConnectedOpticalProfileHeader
                lensModel={lensModel}
                focalLength={focalLength}
                disabled={disabled}
                modified={modified}
                onApplyProfile={handleApplyProfile}
                onResetAll={handleResetAll}
              />
            ) : (
              <OpticalProfileHeader
                lensModel={lensModel ?? null}
                focalLength={focalLength ?? null}
                disabled={disabled}
                modified={modified}
                onApplyProfile={handleApplyProfile}
                onResetAll={handleResetAll}
              />
            )}

            <div
              className="slider-row"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "4px 0 2px",
              }}
            >
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 11,
                  color: "#d4d8e0",
                  cursor: disabled ? "not-allowed" : "pointer",
                  userSelect: "none",
                }}
                title="Automatically scale warped frame to the largest inscribed rectangle with zero black borders"
              >
                <input
                  type="checkbox"
                  data-testid="toggle-lens-constrain-crop"
                  checked={clamped.lensConstrainCrop}
                  disabled={disabled}
                  onChange={(e) => {
                    const next = e.target.checked;
                    onChange({ lensConstrainCrop: next });
                    onCommit(next ? "Enable Constrain Crop" : "Disable Constrain Crop");
                  }}
                />
                <span>Constrain Crop (Auto-Scale)</span>
              </label>
              {hasFramingScale && (
                <span
                  data-testid="lens-framing-scale-badge"
                  className="tabular-nums"
                  title="Active inscribed-frame optical auto-scale multiplier"
                  style={{
                    padding: "1px 6px",
                    borderRadius: 3,
                    background: "#1f2735",
                    border: "1px solid #354764",
                    color: "#a7c4f2",
                    fontSize: 10,
                    fontWeight: 600,
                    flexShrink: 0,
                  }}
                >
                  {`Frame ${framingScale.toFixed(2)}×`}
                </span>
              )}
            </div>

            <div className="color-sliders-list lens-sliders-list">
              {LENS_SLIDER_SPECS.map((spec) => {
                const val = clamped[spec.key];
                const isModified = Math.abs(val) > 1e-4;
                const sliderId = `dk-slider-${spec.key}`;

                return (
                  <div
                    key={spec.key}
                    className={`slider-row ${isModified ? "is-modified" : ""}`}
                  >
                    <div className="slider-row-top">
                      <label
                        htmlFor={sliderId}
                        data-testid={`slider-label-${spec.key}`}
                        className="slider-label"
                        onDoubleClick={() => resetSingle(spec.key, spec.label)}
                        title={`${spec.hint} — double-click to reset`}
                      >
                        {spec.label}
                      </label>
                      <span
                        data-testid={`slider-value-${spec.key}`}
                        className="slider-value tabular-nums"
                        onDoubleClick={() => resetSingle(spec.key, spec.label)}
                        title="Double-click to reset"
                      >
                        {formatLensValue(spec.key, val)}
                      </span>
                    </div>

                    <div className="slider-track-wrap">
                      {spec.signed && (
                        <div className="slider-center-tick" aria-hidden="true" />
                      )}
                      <input
                        id={sliderId}
                        type="range"
                        data-testid={`slider-${spec.key}`}
                        min={spec.min}
                        max={spec.max}
                        step={spec.step}
                        value={val}
                        disabled={disabled}
                        className={`dk-range develop-range ${spec.trackClass ?? ""}`}
                        onChange={(e) =>
                          onChange({
                            [spec.key]: clampLensValue(
                              spec.key,
                              Number(e.target.value)
                            ),
                          })
                        }
                        onPointerUp={() => onCommit(spec.label)}
                        onMouseUp={() => onCommit(spec.label)}
                        onBlur={() => onCommit(spec.label)}
                        onKeyUp={(e) => {
                          if (ARROW_KEYS.has(e.key)) {
                            onCommit(spec.label);
                          }
                        }}
                        onDoubleClick={() => resetSingle(spec.key, spec.label)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div
              className="color-panel-toolbar"
              style={{
                borderTop: "1px solid #2b2b2b",
                paddingTop: 8,
                marginTop: 4,
              }}
            >
              <span className="color-panel-subtitle">Perspective / Upright</span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <button
                  type="button"
                  data-testid="btn-auto-upright"
                  className="color-reset-btn"
                  disabled={disabled}
                  onClick={handleAutoUpright}
                  title="Automatically level converging vertical architectural lines"
                  aria-label="Auto Upright"
                >
                  <Wand2 size={11} />
                  <span>Auto Upright</span>
                </button>
                <button
                  type="button"
                  data-testid="btn-reset-perspective"
                  className="color-reset-btn"
                  disabled={disabled || !perspectiveModified}
                  onClick={handleResetPerspective}
                  title="Reset Vertical & Horizontal Perspective Keystone"
                  aria-label="Reset Perspective"
                >
                  <RotateCcw size={11} />
                  <span>Reset Upright</span>
                </button>
              </div>
            </div>

            <div className="color-sliders-list lens-sliders-list">
              <PrecisionSlider
                sliderKey="perspectiveVertical"
                label="Vertical"
                value={perspV}
                min={-100}
                max={100}
                step={1}
                defaultValue={0}
                disabled={disabled}
                labelTitle="Vertical keystone upright tilt — double-click to reset"
                sliderTitle="Vertical perspective keystone (-100 to +100)"
                onChange={(v) => onChange({ perspectiveVertical: v })}
                onCommit={() => onCommit("Perspective Vertical")}
                onReset={() => {
                  onChange({ perspectiveVertical: 0 });
                  onCommit("Reset Perspective Vertical");
                }}
              />
              <PrecisionSlider
                sliderKey="perspectiveHorizontal"
                label="Horizontal"
                value={perspH}
                min={-100}
                max={100}
                step={1}
                defaultValue={0}
                disabled={disabled}
                labelTitle="Horizontal keystone facade perspective — double-click to reset"
                sliderTitle="Horizontal perspective keystone (-100 to +100)"
                onChange={(v) => onChange({ perspectiveHorizontal: v })}
                onCommit={() => onCommit("Perspective Horizontal")}
                onReset={() => {
                  onChange({ perspectiveHorizontal: 0 });
                  onCommit("Reset Perspective Horizontal");
                }}
              />
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
