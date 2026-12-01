import React, { useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, Film, RotateCcw, Upload } from "lucide-react";
import type { EditSettings } from "../types/darkknight";
import {
  BUILTIN_LUT3D_OPTIONS,
  DEFAULT_LUT3D_LOCAL,
  Lut3dSettingsLocal,
  generateCubeLut17,
  normalizeLut3d,
  parseCubeLutText,
  triggerCubeFileDownload,
} from "./lut3dUiHelper";

export interface Lut3dPanelProps {
  edits: EditSettings;
  photoName?: string | null;
  disabled?: boolean;
  onPatch: (
    patch: Partial<EditSettings> & { lut3d?: Lut3dSettingsLocal },
    label?: string,
    commitHistory?: boolean
  ) => void;
  onCommit: (label?: string) => void;
  onNotify?: (message: string, detail?: string, type?: "success" | "info" | "error") => void;
  defaultOpen?: boolean;
}

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsText(file);
  });
}

export const Lut3dPanel: React.FC<Lut3dPanelProps> = ({
  edits,
  photoName,
  disabled = false,
  onPatch,
  onCommit,
  onNotify,
  defaultOpen = true,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(defaultOpen);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const lut = normalizeLut3d((edits as unknown as { lut3d?: unknown }).lut3d);
  const hasActiveLut = Boolean(lut.id);
  const isCustomLut = Boolean(lut.id && !BUILTIN_LUT3D_OPTIONS.some((opt) => opt.id === lut.id));
  const canReset = hasActiveLut || lut.intensity !== 100;

  const handleSelectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (disabled) return;
    const nextId = e.target.value;
    if (!nextId) {
      onPatch({ lut3d: { id: null, name: null, intensity: lut.intensity } }, "3D LUT: Off", true);
      return;
    }
    const builtin = BUILTIN_LUT3D_OPTIONS.find((opt) => opt.id === nextId);
    if (builtin) {
      onPatch(
        { lut3d: { id: builtin.id, name: builtin.name, intensity: lut.intensity } },
        `3D LUT: ${builtin.name}`,
        true
      );
    }
  };

  const handleIntensityChange = (nextVal: number) => {
    if (disabled) return;
    const clamped = Math.round(Math.max(0, Math.min(100, nextVal)));
    onPatch({ lut3d: { ...lut, intensity: clamped } }, undefined, false);
  };

  const handleResetIntensity = () => {
    if (disabled) return;
    onPatch({ lut3d: { ...lut, intensity: 100 } }, "Reset 3D LUT Intensity", true);
  };

  const handleReset = () => {
    if (disabled || !canReset) return;
    onPatch({ lut3d: { ...DEFAULT_LUT3D_LOCAL } }, "Reset 3D LUT", true);
  };

  const handleImportCube = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || disabled) return;
    try {
      const parsed = parseCubeLutText(await readFileAsText(file), file.name);
      if (!parsed.ok) {
        onNotify?.("Invalid .cube LUT file", parsed.error, "error");
        return;
      }
      onPatch({ lut3d: parsed.lut }, `Import 3D LUT: ${parsed.lut.name ?? file.name}`, true);
      onNotify?.("3D LUT imported", `${parsed.lut.name ?? file.name} (${parsed.lut.size ?? 17}³)`, "success");
    } catch (err) {
      onNotify?.("Failed to import .cube LUT", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleExportCube = () => {
    if (disabled) return;
    const baseName = photoName ? photoName.replace(/\.[^.]+$/, "") : "darkknight_grade";
    const fileName = `${baseName}_grade.cube`;
    triggerCubeFileDownload(generateCubeLut17(edits, `${baseName} Grade`), fileName);
    onNotify?.("Exported 3D LUT (.cube)", `${fileName} (17³ lattice)`, "success");
  };

  return (
    <div className="develop-lut3d-accordion">
      <section
        className="accordion-section color-accordion-section lut3d-accordion-section"
        data-testid="panel-lut3d"
        data-expanded={isOpen ? "true" : "false"}
      >
        <div
          className="accordion-header color-accordion-header"
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          data-testid="accordion-header-lut3d"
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
            <Film size={12} className="accordion-icon" />
            <span>3D LUT (.cube)</span>
          </span>
          {hasActiveLut && (
            <span className="color-accordion-dot" title={`Active 3D LUT: ${lut.name ?? lut.id}`} aria-hidden="true" />
          )}
        </div>

        {isOpen && (
          <div className="color-panel-body lut3d-panel-body">
            <div className="lut3d-select-row">
              <label htmlFor="dk-select-lut3d" className="lut3d-field-label">LUT Profile</label>
              <select
                id="dk-select-lut3d"
                data-testid="select-lut3d-builtin"
                className={`lut3d-select ${hasActiveLut ? "is-modified" : ""}`}
                value={lut.id ?? ""}
                disabled={disabled}
                onChange={handleSelectChange}
                aria-label="3D LUT Profile"
              >
                <option value="">None (Off)</option>
                {BUILTIN_LUT3D_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>{opt.name}</option>
                ))}
                {isCustomLut && lut.id && (
                  <option value={lut.id}>
                    {lut.name ?? lut.id.replace(/^custom:/, "")} (Custom .cube)
                  </option>
                )}
              </select>
            </div>

            <div className={`slider-row lut3d-intensity-row ${!hasActiveLut ? "is-muted" : ""}`}>
              <div className="slider-row-top">
                <label
                  htmlFor="dk-slider-lut3d-intensity"
                  className="slider-label"
                  title="Double-click to reset 3D LUT Intensity to 100%"
                  onDoubleClick={handleResetIntensity}
                >
                  Intensity
                </label>
                <span className="slider-value tabular-nums" data-testid="slider-value-lut3d-intensity">
                  {lut.intensity}%
                </span>
              </div>
              <input
                id="dk-slider-lut3d-intensity"
                type="range"
                data-testid="slider-lut3d-intensity"
                className="dk-range"
                min={0}
                max={100}
                step={1}
                value={lut.intensity}
                disabled={disabled}
                aria-label="3D LUT Intensity"
                onChange={(e) => handleIntensityChange(Number(e.target.value))}
                onPointerUp={() => onCommit("3D LUT Intensity")}
                onMouseUp={() => onCommit("3D LUT Intensity")}
                onKeyUp={() => onCommit("3D LUT Intensity")}
                onBlur={() => onCommit("3D LUT Intensity")}
                onDoubleClick={handleResetIntensity}
              />
            </div>

            <div className="lut3d-actions-row">
              <input
                ref={fileInputRef}
                type="file"
                accept=".cube"
                data-testid="input-import-cube-lut"
                className="sr-only-file-input"
                disabled={disabled}
                onChange={(e) => void handleImportCube(e)}
                aria-label="Import .cube 3D LUT file"
              />
              <button
                type="button"
                className="dk-btn dk-btn-secondary dk-btn-xs lut3d-action-btn"
                disabled={disabled}
                onClick={() => fileInputRef.current?.click()}
                title="Import an Adobe .cube 3D LUT file (17³ or 33³)"
              >
                <Upload size={11} /><span>Import .cube</span>
              </button>
              <button
                type="button"
                data-testid="btn-export-cube-lut"
                className="dk-btn dk-btn-secondary dk-btn-xs lut3d-action-btn"
                disabled={disabled}
                onClick={handleExportCube}
                title="Export current Develop grade as a 17³ .cube 3D LUT"
              >
                <Download size={11} /><span>Export .cube</span>
              </button>
              <button
                type="button"
                data-testid="btn-reset-lut3d"
                className="color-reset-btn lut3d-reset-btn"
                disabled={disabled || !canReset}
                onClick={handleReset}
                title="Reset 3D LUT to None (100%)"
                aria-label="Reset 3D LUT"
              >
                <RotateCcw size={11} /><span>Reset</span>
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
