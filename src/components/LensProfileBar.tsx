import React, { useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw, Sparkles, Upload } from "lucide-react";
import { LensCorrectionsPatch } from "../types/lensWatermark";
import { useCatalog } from "../store/CatalogContext";
import { useOptionalViewport } from "../store/ViewportContext";
import {
  ensureLensfunDbLoaded,
  getAllLensProfiles,
  importLensfunXml,
  isLensfunDbLoaded,
  matchLensProfile,
} from "../engine/lensProfiles";

export interface LensProfileBarProps {
  lensModel?: string | null;
  focalLength?: number | null;
  disabled: boolean;
  modified: boolean;
  onApplyProfile: (patch: LensCorrectionsPatch, label: string) => void;
  onResetAll: () => void;
}

interface StandaloneLensProfileBarProps {
  lensModel: string | null;
  focalLength: number | null;
  disabled: boolean;
  modified: boolean;
  onApplyProfile: (patch: LensCorrectionsPatch, label: string) => void;
  onResetAll: () => void;
}

const StandaloneLensProfileBar: React.FC<StandaloneLensProfileBarProps> = ({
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
              padding: "1px 5px",
              borderRadius: 3,
              background: "#1a2230",
              border: "1px solid #2e3d56",
              color: "#93b4e8",
              fontSize: 9.5,
              fontWeight: 600,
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
            padding: "3px 8px",
            borderRadius: 3,
            background: "#1b241f",
            border: "1px solid #2e4b3c",
            color: "#9fd6b7",
            fontSize: 10,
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
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            padding: "4px 8px",
            borderRadius: 3,
            background: "#1b1f27",
            border: "1px solid #303c4e",
            color: "#c8d8f5",
            fontSize: 10.5,
            fontWeight: 500,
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

const ConnectedLensProfileBar: React.FC<LensProfileBarProps> = ({
  lensModel,
  focalLength,
  ...rest
}) => {
  const { selectedPhoto } = useCatalog();
  return (
    <StandaloneLensProfileBar
      {...rest}
      lensModel={lensModel ?? selectedPhoto?.exif?.lens ?? null}
      focalLength={focalLength ?? selectedPhoto?.exif?.focalLength ?? null}
    />
  );
};

export const LensProfileBar: React.FC<LensProfileBarProps> = (props) => {
  const viewportCtx = useOptionalViewport();
  if (viewportCtx) {
    return <ConnectedLensProfileBar {...props} />;
  }
  return (
    <StandaloneLensProfileBar
      {...props}
      lensModel={props.lensModel ?? null}
      focalLength={props.focalLength ?? null}
    />
  );
};
