import React from "react";
import { FolderOpen } from "lucide-react";
import {
  EXPORT_MAX_EDGE_PRESETS,
  EXPORT_NAMING_PRESETS,
} from "../types/studioExport";
import type { ExportWatermark } from "../types/lensWatermark";
import { ExportWatermarkControls } from "./ExportWatermarkControls";

export interface ExportWatermarkSectionProps {
  isBatch: boolean;
  isDesktop: boolean;
  isExporting: boolean;
  includeExif: boolean;
  onIncludeExifChange: (checked: boolean) => void;
  resizeEnabled: boolean;
  onResizeEnabledChange: (checked: boolean) => void;
  maxEdgeInput: string;
  parsedMaxEdge: number | null;
  onMaxEdgeInputChange: (val: string) => void;
  showSingleTemplate: boolean;
  onToggleSingleTemplate: () => void;
  namingTemplate: string;
  onNamingTemplateChange: (template: string) => void;
  livePreviewName: string;
  outputPath: string;
  onOutputPathChange: (path: string) => void;
  outputDir: string;
  onOutputDirChange: (dir: string) => void;
  canBrowse: boolean;
  onBrowse: () => void;
  watermark: ExportWatermark;
  onWatermarkChange: (next: ExportWatermark) => void;
  showProgressBar: boolean;
  progressCaption: string;
  computedProgressPct: number;
}

export const ExportWatermarkSection: React.FC<ExportWatermarkSectionProps> = ({
  isBatch,
  isDesktop,
  isExporting,
  includeExif,
  onIncludeExifChange,
  resizeEnabled,
  onResizeEnabledChange,
  maxEdgeInput,
  parsedMaxEdge,
  onMaxEdgeInputChange,
  showSingleTemplate,
  onToggleSingleTemplate,
  namingTemplate,
  onNamingTemplateChange,
  livePreviewName,
  outputPath,
  onOutputPathChange,
  outputDir,
  onOutputDirChange,
  canBrowse,
  onBrowse,
  watermark,
  onWatermarkChange,
  showProgressBar,
  progressCaption,
  computedProgressPct,
}) => (
  <>
    <div className="form-field export-metadata-field">
      <label htmlFor="export-include-exif-checkbox" className="export-checkbox-label">
        <input
          id="export-include-exif-checkbox"
          type="checkbox"
          data-testid="toggle-export-include-exif"
          className="export-checkbox"
          checked={includeExif}
          disabled={isExporting}
          onChange={(e) => onIncludeExifChange(e.target.checked)}
        />
        <span>Include Camera EXIF &amp; sRGB ICC Profile</span>
      </label>
      <span className="export-metadata-hint">
        {includeExif
          ? "Embeds sRGB IEC61966-2.1 ICC profile & camera EXIF metadata"
          : "Strips camera EXIF for privacy; retains sRGB ICC profile"}
      </span>
    </div>

    <div className="form-field">
      <div className="export-resize-header">
        <label htmlFor="export-resize-checkbox" className="export-checkbox-label">
          <input
            id="export-resize-checkbox"
            type="checkbox"
            data-testid="export-resize-toggle"
            className="export-checkbox"
            checked={resizeEnabled}
            disabled={isExporting}
            onChange={(e) => onResizeEnabledChange(e.target.checked)}
          />
          <span>Resize Longest Edge</span>
        </label>
        <div className="export-max-edge-input-wrap">
          <input
            id="export-max-edge-px"
            type="number"
            data-testid="export-max-edge-input"
            className="dk-text-input export-edge-number tabular-nums"
            min={64}
            max={16384}
            step={1}
            value={maxEdgeInput}
            disabled={!resizeEnabled || isExporting}
            onChange={(e) => onMaxEdgeInputChange(e.target.value)}
            aria-label="Maximum longest edge in pixels"
          />
          <span className="export-unit-suffix">px</span>
        </div>
      </div>

      {resizeEnabled && (
        <div className="export-edge-presets">
          {EXPORT_MAX_EDGE_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`export-preset-chip tabular-nums ${parsedMaxEdge === preset ? "is-active" : ""}`}
              disabled={isExporting}
              onClick={() => onMaxEdgeInputChange(String(preset))}
            >
              {preset}px
            </button>
          ))}
        </div>
      )}
    </div>

    {(isBatch || showSingleTemplate) && (
      <div className="form-field export-template-section">
        <div className="form-label-row">
          <label htmlFor="export-template-field" className="form-label">
            Naming Template
          </label>
          <span className="export-token-hint">
            {"{original}"} {"{date}"} {"{seq}"}
          </span>
        </div>

        <div className="export-template-presets">
          {EXPORT_NAMING_PRESETS.map((preset) => (
            <button
              key={preset.template}
              type="button"
              className={`export-preset-chip ${namingTemplate === preset.template ? "is-active" : ""}`}
              disabled={isExporting}
              onClick={() => onNamingTemplateChange(preset.template)}
              title={preset.label}
            >
              {preset.template}
            </button>
          ))}
        </div>

        <input
          id="export-template-field"
          type="text"
          data-testid="export-template-input"
          className="dk-text-input"
          value={namingTemplate}
          disabled={isExporting}
          onChange={(e) => onNamingTemplateChange(e.target.value)}
          placeholder="{original}_edited"
        />

        <div className="export-preview-box">
          <span className="export-preview-label">Preview</span>
          <code className="export-preview-filename tabular-nums" data-testid="export-filename-preview">
            {livePreviewName}
          </code>
        </div>
      </div>
    )}

    <div className="form-field">
      {!isBatch ? (
        <div className="form-label-row">
          <label htmlFor="export-path-input" className="form-label">
            {isDesktop ? "Destination Path" : "Output Filename"}
          </label>
          <button
            type="button"
            className="export-template-toggle-link"
            disabled={isExporting}
            onClick={onToggleSingleTemplate}
          >
            {showSingleTemplate ? "Hide naming template" : "Use naming template"}
          </button>
        </div>
      ) : (
        <label htmlFor="export-dir-input" className="form-label">
          {isDesktop ? "Destination Folder" : "Export Bundle Folder"}
        </label>
      )}
      <div className="export-path-row">
        <input
          id={isBatch ? "export-dir-input" : "export-path-input"}
          type="text"
          data-testid="export-filename-input"
          className="dk-text-input"
          value={isBatch ? outputDir : outputPath}
          disabled={isExporting}
          onChange={(e) =>
            isBatch
              ? onOutputDirChange(e.target.value)
              : onOutputPathChange(e.target.value)
          }
          required
        />
        {isDesktop && canBrowse && (
          <button
            type="button"
            className="dk-btn dk-btn-secondary"
            disabled={isExporting}
            onClick={onBrowse}
          >
            <FolderOpen size={14} />
            <span>{isBatch ? "Choose..." : "Browse..."}</span>
          </button>
        )}
      </div>
    </div>

    <ExportWatermarkControls
      value={watermark}
      onChange={onWatermarkChange}
      disabled={isExporting}
    />

    {showProgressBar && (
      <div className="export-progress-wrap">
        <div className="export-progress-meta">
          <span className="truncate">{progressCaption}</span>
          <span className="tabular-nums">{computedProgressPct}%</span>
        </div>
        <div
          className="export-progress-track"
          role="progressbar"
          aria-label="Export progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={computedProgressPct}
          data-testid="export-progress-bar"
        >
          <div
            className="export-progress-fill"
            style={{ width: `${computedProgressPct}%` }}
          />
        </div>
      </div>
    )}
  </>
);
