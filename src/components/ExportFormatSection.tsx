import React from "react";
import { Layers } from "lucide-react";
import type { BatchExportFormat } from "../types/studioExport";
import { isRawFormat } from "../types/darkknight";
import type {
  OutputSharpenAmount,
  OutputSharpenTarget,
  OutputSharpeningOptions,
} from "../types/ipc";
import { D14ExportColorSpace, sanitizeExportColorSpace } from "./ExportPresetsBar";
import { SafeImage } from "./SafeImage";

export interface ExportPreviewThumb {
  id: string;
  fileName: string;
  url: string | null;
}

export interface ExportFormatSectionProps {
  isBatch: boolean;
  photoCount: number;
  primaryFileName: string;
  primaryWidth: number;
  primaryHeight: number;
  previewThumbs: readonly ExportPreviewThumb[];
  effectiveMaxEdge: number | null;
  format: BatchExportFormat;
  colorSpace: D14ExportColorSpace;
  quality: number;
  outputSharpening: OutputSharpeningOptions;
  disabled: boolean;
  onFormatChange: (format: BatchExportFormat) => void;
  onColorSpaceChange: (colorSpace: D14ExportColorSpace) => void;
  onQualityChange: (quality: number) => void;
  onOutputSharpeningChange: React.Dispatch<React.SetStateAction<OutputSharpeningOptions>>;
}

const FORMAT_OPTIONS: ReadonlyArray<{
  value: BatchExportFormat;
  label: string;
  title?: string;
}> = [
  { value: "jpeg", label: "JPEG" },
  { value: "png", label: "PNG" },
  { value: "webp", label: "WebP" },
  {
    value: "avif",
    label: "AVIF",
    title: "Modern AV1 image format — high perceptual quality at small file sizes",
  },
  {
    value: "tiff16",
    label: "TIFF 16-bit",
    title: "Uncompressed 16-bit RGB TIFF with embedded sRGB ICC profile",
  },
  {
    value: "tiff32f",
    label: "TIFF 32f HDR",
    title: "32-bit IEEE float Linear Rec.2020 HDR TIFF (unclamped highlight headroom)",
  },
  {
    value: "ultraHdrJpeg",
    label: "Ultra HDR",
    title: "ISO 21496-1 Gain-Map JPEG — SDR compatible, HDR on Chrome/macOS/iOS/Android",
  },
  {
    value: "hdrAvif",
    label: "HDR AVIF 10b",
    title: "10-bit BT.2020 SMPTE ST 2084 PQ HDR AVIF",
  },
];

export function computeResizedDims(width: number, height: number, maxEdge: number | null) {
  if (!maxEdge || maxEdge <= 0) return { width, height, resized: false };
  const longest = Math.max(width, height);
  if (longest <= maxEdge || longest <= 0) return { width, height, resized: false };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

export const ExportFormatSection: React.FC<ExportFormatSectionProps> = ({
  isBatch, photoCount, primaryFileName, primaryWidth, primaryHeight,
  previewThumbs, effectiveMaxEdge, format, colorSpace, quality,
  outputSharpening, disabled, onFormatChange, onColorSpaceChange,
  onQualityChange, onOutputSharpeningChange,
}) => {
  const isLossy =
    format === "jpeg" ||
    format === "webp" ||
    format === "avif" ||
    format === "ultraHdrJpeg" ||
    format === "hdrAvif";
  const singleDims = computeResizedDims(primaryWidth, primaryHeight, effectiveMaxEdge);
  const primaryExt = primaryFileName.split(".").pop() ?? "";
  const isRawSource = isRawFormat(primaryExt);
  const validBatchThumbs = previewThumbs.filter((t) => Boolean(t.url?.trim()));
  const qualityLabel =
    format === "webp" ? "WebP Quality"
    : format === "avif" || format === "hdrAvif" ? "AVIF Quality"
    : format === "jpeg" || format === "ultraHdrJpeg" ? "JPEG Quality"
    : format === "tiff16" || format === "tiff32f" ? "Bit Depth" : "Compression";

  return (
    <>
      <div className="export-target-summary">
        {isBatch ? (
          <div className="export-batch-thumbs" aria-hidden="true">
            {validBatchThumbs.length > 0 ? (
              validBatchThumbs.map((t, idx) => (
                <SafeImage
                  key={t.id}
                  src={t.url}
                  alt=""
                  className={`export-batch-thumb-card stack-${idx}`}
                  draggable={false}
                  renderFallback={() => (
                    <div className="export-batch-thumb-placeholder">
                      <Layers size={18} />
                    </div>
                  )}
                />
              ))
            ) : (
              <div className="export-batch-thumb-placeholder"><Layers size={18} /></div>
            )}
          </div>
        ) : (
          <SafeImage
            src={previewThumbs[0]?.url}
            alt={primaryFileName}
            className="export-target-thumb"
            draggable={false}
            renderFallback={() => (
              <div
                className="export-target-thumb photo-card-placeholder"
                aria-hidden="true"
              />
            )}
          />
        )}
        <div className="export-target-info">
          <div className="export-target-name">
            {isBatch ? `${primaryFileName} + ${photoCount - 1} more` : primaryFileName}
          </div>
          <div className="export-target-meta tabular-nums">
            {isBatch
              ? effectiveMaxEdge
                ? `Longest edge capped at ${effectiveMaxEdge} px (no upscaling)`
                : "Full original resolution per photo"
              : singleDims.resized
                ? `Resized: ${singleDims.width} × ${singleDims.height} px (from ${primaryWidth} × ${primaryHeight})`
                : `Full Resolution: ${primaryWidth} × ${primaryHeight} px`}
          </div>
          <div className="export-target-note">
            {isBatch ? "Original source files remain untouched." : "Original source file remains untouched."}
          </div>
        </div>
      </div>

      <div className="form-field">
        <label className="form-label">Format</label>
        <div className="format-toggle-row format-toggle-row-4">
          {FORMAT_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              data-testid={`export-format-${opt.value}`}
              className={`format-option-btn ${format === opt.value ? "is-active" : ""}`}
              disabled={disabled}
              onClick={() => onFormatChange(opt.value)}
              title={opt.title}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="form-field export-color-space-field">
        <label htmlFor="export-color-space-select" className="form-label">Color Space</label>
        {format === "tiff32f" || format === "ultraHdrJpeg" || format === "hdrAvif" ? (
          <div className="export-target-note" data-testid="hdr-colorspace-note">
            Linear Rec.2020 (HDR)
            {format === "ultraHdrJpeg"
              ? " + sRGB SDR Base"
              : format === "hdrAvif"
                ? " · SMPTE ST 2084 PQ 10-bit"
                : " · 32-bit IEEE Float"}
            {isRawSource ? " · Sensor RAW HDR" : " · Synthetic HDR (8-bit source)"}
          </div>
        ) : (
          <select
            id="export-color-space-select"
            data-testid="select-export-color-space"
            className="export-preset-select"
            value={colorSpace}
            disabled={disabled}
            onChange={(e) => onColorSpaceChange(sanitizeExportColorSpace(e.target.value))}
          >
            <option value="srgb">sRGB (Web / Standard)</option>
            <option value="displayP3">Display P3 (Wide Gamut)</option>
            <option value="adobeRgb">Adobe RGB (1998) (Print)</option>
          </select>
        )}
      </div>

      <div className="form-field">
        <div className="form-label-row">
          <label htmlFor="export-quality-range" className="form-label">{qualityLabel}</label>
          <span className="tabular-nums form-value">
            {isLossy
              ? `${quality}%`
              : format === "tiff32f"
                ? "32-bit Float HDR"
                : format === "tiff16"
                  ? "16-bit Lossless"
                  : "Lossless"}
          </span>
        </div>
        <input
          id="export-quality-range"
          type="range"
          data-testid="export-quality-slider"
          min={1}
          max={100}
          step={1}
          value={quality}
          disabled={!isLossy || disabled}
          onChange={(e) => onQualityChange(Number(e.target.value))}
          className="dk-range"
        />
      </div>

      <div className="form-field export-metadata-field">
        <label htmlFor="export-output-sharpen-checkbox" className="export-checkbox-label">
          <input
            id="export-output-sharpen-checkbox"
            type="checkbox"
            data-testid="toggle-export-output-sharpening"
            className="export-checkbox"
            checked={outputSharpening.enabled}
            disabled={disabled}
            onChange={(e) =>
              onOutputSharpeningChange((prev) => ({ ...prev, enabled: e.target.checked }))
            }
          />
          <span>Output Sharpening (Post-Resize)</span>
        </label>
        {outputSharpening.enabled && (
          <div className="export-watermark-sliders-grid">
            <div className="export-watermark-slider-col">
              <label htmlFor="export-sharpen-target" className="form-label">Sharpen For</label>
              <select
                id="export-sharpen-target" data-testid="select-export-sharpen-target"
                className="export-preset-select" value={outputSharpening.target} disabled={disabled}
                onChange={(e) => onOutputSharpeningChange((prev) => ({ ...prev, target: e.target.value as OutputSharpenTarget }))}
              >
                <option value="screen">Screen</option>
                <option value="matte">Matte Paper</option>
                <option value="glossy">Glossy Paper</option>
              </select>
            </div>
            <div className="export-watermark-slider-col">
              <label htmlFor="export-sharpen-amount" className="form-label">Amount</label>
              <select
                id="export-sharpen-amount" data-testid="select-export-sharpen-amount"
                className="export-preset-select" value={outputSharpening.amount} disabled={disabled}
                onChange={(e) => onOutputSharpeningChange((prev) => ({ ...prev, amount: e.target.value as OutputSharpenAmount }))}
              >
                <option value="low">Low</option>
                <option value="standard">Standard</option>
                <option value="high">High</option>
              </select>
            </div>
          </div>
        )}
      </div>
    </>
  );
};
