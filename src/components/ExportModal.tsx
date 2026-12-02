import React, { useEffect, useState } from "react";
import { Download, FolderOpen, X } from "lucide-react";
import { getBackend } from "../services/backend";
import { usePhotoThumbnail } from "../services/mediaCache";
import {
  useDevelop,
  useMediaCache,
  useUi,
} from "../store/useDarkKnightStore";
import type { ExportFormat } from "../types/darkknight";
import { getFormatExtension } from "../types/studioExport";
import { SafeImage } from "./SafeImage";

function swapPathExtension(path: string, format: ExportFormat): string {
  const ext = getFormatExtension(format);
  const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dir = lastSep >= 0 ? path.slice(0, lastSep + 1) : "";
  const fileName = lastSep >= 0 ? path.slice(lastSep + 1) : path;
  const base = fileName.replace(/\.[^.]+$/, "");
  return `${dir}${base}.${ext}`;
}

export const ExportModal: React.FC = () => {
  const { exportModalOpen, isDesktop, closeExportModal } = useUi();
  const { selectedPhoto, exportSelectedPhoto } = useDevelop();
  const cache = useMediaCache();
  const thumb = usePhotoThumbnail(selectedPhoto?.id, cache);

  const [format, setFormat] = useState<ExportFormat>("jpeg");
  const [quality, setQuality] = useState<number>(90);
  const [includeExif, setIncludeExif] = useState<boolean>(true);
  const [outputPath, setOutputPath] = useState<string>("");
  const [isExporting, setIsExporting] = useState<boolean>(false);

  useEffect(() => {
    if (exportModalOpen && selectedPhoto) {
      const base = selectedPhoto.fileName.replace(/\.[^.]+$/, "");
      const ext = getFormatExtension(format);
      setOutputPath(`${base}_edited.${ext}`);
    }
    // Only reset default path when modal opens or active photo changes;
    // format toggles preserve directory prefixes via handleFormatChange.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exportModalOpen, selectedPhoto?.id]);

  if (!exportModalOpen || !selectedPhoto) return null;

  const isLossy =
    format === "jpeg" ||
    format === "webp" ||
    format === "avif" ||
    format === "ultraHdrJpeg" ||
    format === "hdrAvif";

  const handleFormatChange = (nextFormat: ExportFormat) => {
    setFormat(nextFormat);
    setOutputPath((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) {
        const base = selectedPhoto.fileName.replace(/\.[^.]+$/, "");
        return `${base}_edited.${getFormatExtension(nextFormat)}`;
      }
      return swapPathExtension(trimmed, nextFormat);
    });
  };

  const handleBrowse = async () => {
    const picked = await getBackend().pickExportPath(
      selectedPhoto.fileName,
      format
    );
    if (picked) setOutputPath(picked);
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isExporting) return;
    setIsExporting(true);
    try {
      await exportSelectedPhoto({
        format,
        quality,
        includeExif,
        outputPath:
          outputPath.trim() ||
          `${selectedPhoto.fileName.replace(/\.[^.]+$/, "")}_edited.${getFormatExtension(
            format
          )}`,
      });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeExportModal();
      }}
    >
      <div className="modal-card" data-testid="export-modal">
        <div className="modal-header">
          <h2 id="export-modal-title" className="modal-title">
            Export Photo
          </h2>
          <button
            type="button"
            className="modal-close-btn"
            onClick={closeExportModal}
            aria-label="Close export modal"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleConfirm(e)}>
          <div className="modal-body">
            <div className="export-target-summary">
              <SafeImage
                src={thumb?.dataUrl}
                alt={selectedPhoto.fileName}
                className="export-target-thumb"
                renderFallback={() => (
                  <div
                    className="export-target-thumb photo-card-placeholder"
                    aria-hidden="true"
                  />
                )}
              />
              <div className="export-target-info">
                <div className="export-target-name">
                  {selectedPhoto.fileName}
                </div>
                <div className="export-target-meta tabular-nums">
                  Full Resolution: {selectedPhoto.width} × {selectedPhoto.height} px
                </div>
                <div className="export-target-note">
                  Original source file remains untouched.
                </div>
              </div>
            </div>

            <div className="form-field">
              <label className="form-label">Format</label>
              <div className="format-toggle-row format-toggle-row-4">
                <button
                  type="button"
                  data-testid="export-format-jpeg"
                  className={`format-option-btn ${format === "jpeg" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("jpeg")}
                >
                  JPEG
                </button>
                <button
                  type="button"
                  data-testid="export-format-png"
                  className={`format-option-btn ${format === "png" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("png")}
                >
                  PNG
                </button>
                <button
                  type="button"
                  data-testid="export-format-webp"
                  className={`format-option-btn ${format === "webp" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("webp")}
                >
                  WebP
                </button>
                <button
                  type="button"
                  data-testid="export-format-avif"
                  className={`format-option-btn ${format === "avif" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("avif")}
                >
                  AVIF
                </button>
                <button
                  type="button"
                  data-testid="export-format-tiff16"
                  className={`format-option-btn ${format === "tiff16" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("tiff16")}
                >
                  TIFF 16-bit
                </button>
                <button
                  type="button"
                  data-testid="export-format-ultraHdrJpeg"
                  className={`format-option-btn ${format === "ultraHdrJpeg" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("ultraHdrJpeg")}
                  title="ISO 21496-1 Ultra HDR Gain-Map JPEG"
                >
                  Ultra HDR
                </button>
                <button
                  type="button"
                  data-testid="export-format-hdrAvif"
                  className={`format-option-btn ${format === "hdrAvif" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("hdrAvif")}
                  title="10-bit BT.2020 SMPTE ST 2084 PQ HDR AVIF"
                >
                  HDR AVIF
                </button>
                <button
                  type="button"
                  data-testid="export-format-tiff32f"
                  className={`format-option-btn ${format === "tiff32f" ? "is-active" : ""}`}
                  onClick={() => handleFormatChange("tiff32f")}
                  title="32-bit IEEE Float Linear Rec.2020 HDR TIFF"
                >
                  TIFF 32f
                </button>
              </div>
            </div>

            <div className="form-field">
              <div className="form-label-row">
                <label
                  htmlFor="export-quality-range"
                  className="form-label"
                >
                  {format === "webp"
                    ? "WebP Quality"
                    : format === "avif"
                      ? "AVIF Quality"
                      : format === "jpeg"
                        ? "JPEG Quality"
                        : format === "tiff16"
                          ? "Bit Depth"
                          : "Compression"}
                </label>
                <span className="tabular-nums form-value">
                  {isLossy
                    ? `${quality}%`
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
                disabled={!isLossy}
                onChange={(e) => setQuality(Number(e.target.value))}
                className="dk-range"
              />
            </div>

            <div className="form-field export-metadata-field">
              <label
                htmlFor="export-modal-include-exif"
                className="export-checkbox-label"
              >
                <input
                  id="export-modal-include-exif"
                  type="checkbox"
                  data-testid="toggle-export-include-exif"
                  className="export-checkbox"
                  checked={includeExif}
                  disabled={isExporting}
                  onChange={(e) => setIncludeExif(e.target.checked)}
                />
                <span>Include Camera EXIF &amp; sRGB ICC Profile</span>
              </label>
            </div>

            <div className="form-field">
              <label htmlFor="export-path-input" className="form-label">
                {isDesktop ? "Destination Path" : "Output Filename"}
              </label>
              <div className="export-path-row">
                <input
                  id="export-path-input"
                  type="text"
                  data-testid="export-filename-input"
                  className="dk-text-input"
                  value={outputPath}
                  onChange={(e) => setOutputPath(e.target.value)}
                  required
                />
                {isDesktop && (
                  <button
                    type="button"
                    className="dk-btn dk-btn-secondary"
                    onClick={() => void handleBrowse()}
                  >
                    <FolderOpen size={14} />
                    <span>Browse...</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="dk-btn dk-btn-ghost"
              onClick={closeExportModal}
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="btn-confirm-export"
              className="dk-btn dk-btn-primary"
              disabled={isExporting}
            >
              <Download size={14} />
              <span>{isExporting ? "Exporting..." : "Export Photo"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
