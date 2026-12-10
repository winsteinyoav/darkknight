import React, { useEffect, useMemo, useState } from "react";
import { Download, Images, Share2, X } from "lucide-react";
import {
  PENDING_SHARE_EVENT,
  PendingNativeShare,
  SHAREABLE_EXPORT_FORMATS,
  canNativeShareImageFiles,
  clearPendingNativeShare,
  getPendingNativeShare,
  isMobileShareViewport,
  retryPendingNativeShare,
  triggerBrowserDownload,
} from "../services/backend/mobileShareExport";
import {
  BatchExportFormat,
  BatchExportOptions,
  BatchExportResult,
  DEFAULT_EXPORT_MAX_EDGE,
  DEFAULT_EXPORT_QUALITY,
  DEFAULT_NAMING_TEMPLATE,
  clampMaxEdge,
  clampQuality,
  formatExportFilename,
  getFormatExtension,
} from "../types/studioExport";
import { ExportWatermark, createDefaultWatermarkOptions } from "../types/lensWatermark";
import {
  OutputSharpeningOptions,
  createDefaultOutputSharpeningOptions,
} from "../types/ipc";
import {
  D14ExportColorSpace,
  ExportPresetsBar,
  sanitizeExportColorSpace,
} from "./ExportPresetsBar";
import { ExportFormatSection } from "./ExportFormatSection";
import { ExportWatermarkSection } from "./ExportWatermarkSection";
import {
  DEFAULT_EXPORT_BORDER_OPTIONS,
  ExportBorderOptionsLocal,
  ExportBorderSection,
} from "./ExportBorderSection";
import type { CreateExportPresetInput, ExportPresetRecord } from "../types/denoiseExportPresets";
import { usePhotoPreview, usePhotoThumbnail } from "../services/mediaCache";
import { useOptionalMediaCache } from "../store/UiContext";
import { isAndroidNativeRuntime } from "../services/androidNativeBridge";
import { getBackend } from "../services/backend";
import { isJsdomEnv } from "../engine/previewImageCache";

export interface ExportTargetPhoto {
  id: string;
  fileName: string;
  width: number;
  height: number;
  capturedAt?: string | null;
  importedAt?: string | null;
}

export interface BatchExportProgress {
  completed: number;
  total: number;
  currentFileName?: string;
}

export interface SingleExportSubmitOptions {
  format: BatchExportFormat;
  quality: number;
  outputPath: string;
  maxEdge: number | null;
  watermark?: ExportWatermark | null;
  includeExif?: boolean;
  outputSharpening?: OutputSharpeningOptions | null;
  colorSpace?: D14ExportColorSpace;
  border?: ExportBorderOptionsLocal | null;
}

export interface BatchExportModalProps {
  isOpen: boolean;
  photos: readonly ExportTargetPhoto[];
  thumbnails?: Record<string, string | { dataUrl: string } | undefined>;
  isDesktop?: boolean;
  defaultOutputDir?: string;
  progress?: BatchExportProgress | null;
  onClose: () => void;
  onBrowsePath?: (
    mode: "single" | "batch",
    defaultName: string,
    format: BatchExportFormat
  ) => Promise<string | null>;
  onExportSingle?: (
    photoId: string,
    options: SingleExportSubmitOptions
  ) => Promise<void> | void;
  onExportBatch?: (
    options: BatchExportOptions & { colorSpace?: D14ExportColorSpace; border?: ExportBorderOptionsLocal | null }
  ) => Promise<BatchExportResult | void> | BatchExportResult | void;
  exportPresets?: readonly ExportPresetRecord[];
  onSaveExportPreset?: (
    input: CreateExportPresetInput
  ) => Promise<ExportPresetRecord | void> | ExportPresetRecord | void;
  onDeleteExportPreset?: (
    presetId: string
  ) => Promise<boolean | void> | boolean | void;
}

function swapPathExtension(path: string, format: BatchExportFormat): string {
  const ext = getFormatExtension(format);
  const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dir = lastSep >= 0 ? path.slice(0, lastSep + 1) : "";
  const fileName = lastSep >= 0 ? path.slice(lastSep + 1) : path;
  return `${dir}${fileName.replace(/\.[^.]+$/, "")}.${ext}`;
}

function resolveThumbUrl(entry: string | { dataUrl: string } | undefined): string | null {
  return !entry ? null : typeof entry === "string" ? entry : entry.dataUrl;
}

export const BatchExportModal: React.FC<BatchExportModalProps> = ({
  isOpen,
  photos,
  thumbnails,
  isDesktop = false,
  defaultOutputDir = "DarkKnight_Export",
  progress = null,
  onClose,
  onBrowsePath,
  onExportSingle,
  onExportBatch,
  exportPresets,
  onSaveExportPreset,
  onDeleteExportPreset,
}) => {
  const [format, setFormat] = useState<BatchExportFormat>("jpeg");
  const [quality, setQuality] = useState<number>(DEFAULT_EXPORT_QUALITY);
  const [resizeEnabled, setResizeEnabled] = useState<boolean>(false);
  const [maxEdgeInput, setMaxEdgeInput] = useState<string>(String(DEFAULT_EXPORT_MAX_EDGE));
  const [namingTemplate, setNamingTemplate] = useState<string>(DEFAULT_NAMING_TEMPLATE);
  const [outputPath, setOutputPath] = useState<string>("");
  const [outputDir, setOutputDir] = useState<string>(defaultOutputDir);
  const [showSingleTemplate, setShowSingleTemplate] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [localProgressPct, setLocalProgressPct] = useState<number>(0);
  const [watermark, setWatermark] = useState<ExportWatermark>(() => createDefaultWatermarkOptions());
  const [outputSharpening, setOutputSharpening] = useState<OutputSharpeningOptions>(() =>
    createDefaultOutputSharpeningOptions()
  );
  const [colorSpace, setColorSpace] = useState<D14ExportColorSpace>("srgb");
  const [border, setBorder] = useState<ExportBorderOptionsLocal>(() => ({
    ...DEFAULT_EXPORT_BORDER_OPTIONS,
  }));
  const [includeExif, setIncludeExif] = useState<boolean>(true);
  const [pendingShare, setPendingShare] = useState<PendingNativeShare | null>(() =>
    getPendingNativeShare()
  );

  useEffect(() => {
    const sync = () => setPendingShare(getPendingNativeShare());
    window.addEventListener(PENDING_SHARE_EVENT, sync);
    return () => window.removeEventListener(PENDING_SHARE_EVENT, sync);
  }, []);

  useEffect(() => {
    if (!isOpen) clearPendingNativeShare();
  }, [isOpen]);

  // Clear pending share on unmount (ExportModalHost unmounts on close) and photo switch
  useEffect(() => () => clearPendingNativeShare(), []);

  const primaryPhoto = photos[0] ?? null;
  const isBatch = photos.length > 1;
  const isAndroidNative = isAndroidNativeRuntime();
  const useNativeMobileShareCta =
    !isDesktop &&
    !isBatch &&
    SHAREABLE_EXPORT_FORMATS.has(format) &&
    isMobileShareViewport() &&
    canNativeShareImageFiles();
  const photoIdsKey = useMemo(() => photos.map((p) => p.id).join(","), [photos]);
  useEffect(() => {
    clearPendingNativeShare();
  }, [photoIdsKey]);

  const cache = useOptionalMediaCache();
  const cachedThumbs = [
    usePhotoThumbnail(isOpen ? photos[0]?.id : null, cache),
    usePhotoThumbnail(isOpen ? photos[1]?.id : null, cache),
    usePhotoThumbnail(isOpen ? photos[2]?.id : null, cache),
  ];
  const cachedPreviews = [
    usePhotoPreview(isOpen ? photos[0]?.id : null, cache),
    usePhotoPreview(isOpen ? photos[1]?.id : null, cache),
    usePhotoPreview(isOpen ? photos[2]?.id : null, cache),
  ];

  // Ensure preview thumbnails are populated on-demand when Export modal opens
  // (e.g. from DevelopView/Review on Android Native where preview was loaded without thumbnail).
  useEffect(() => {
    if (!isOpen || isJsdomEnv()) return;
    const targets = photos.slice(0, 3);
    for (let idx = 0; idx < targets.length; idx++) {
      const p = targets[idx];
      if (!p) continue;
      if (
        resolveThumbUrl(thumbnails?.[p.id]) ||
        cache.getThumbnail(p.id)?.dataUrl ||
        cache.getPreview(p.id)?.dataUrl
      ) {
        continue;
      }
      const backend = getBackend();
      void cache
        .requestThumbnail(p.id, (id) => backend.getPhotoThumbnail(id))
        .catch(() => {});
    }
  }, [isOpen, photoIdsKey, photos, thumbnails, cache]);

  useEffect(() => {
    if (!isOpen || !primaryPhoto) return;
    const base = primaryPhoto.fileName.replace(/\.[^.]+$/, "");
    setOutputPath(`${base}_edited.${getFormatExtension(format)}`);
    setOutputDir(defaultOutputDir);
    setLocalProgressPct(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, photoIdsKey, defaultOutputDir]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isExporting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isExporting, onClose]);

  const parsedMaxEdge = useMemo(() => clampMaxEdge(Number(maxEdgeInput)), [maxEdgeInput]);
  const livePreviewName = useMemo(
    () =>
      primaryPhoto
        ? formatExportFilename(
            namingTemplate,
            primaryPhoto.fileName,
            1,
            primaryPhoto.capturedAt ?? primaryPhoto.importedAt,
            format
          )
        : "",
    [namingTemplate, primaryPhoto, format]
  );

  if (!isOpen || !primaryPhoto) return null;

  const effectiveMaxEdge = resizeEnabled ? parsedMaxEdge : null;
  const previewThumbs = photos
    .slice(0, 3)
    .map((p, idx) => ({
      id: p.id,
      fileName: p.fileName,
      url:
        resolveThumbUrl(thumbnails?.[p.id]) ??
        cachedThumbs[idx]?.dataUrl ??
        cachedPreviews[idx]?.dataUrl ??
        null,
    }))
    .filter((t) => t.url !== null);

  const handleFormatChange = (nextFormat: BatchExportFormat) => {
    setFormat(nextFormat);
    setOutputPath((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) {
        return `${primaryPhoto.fileName.replace(/\.[^.]+$/, "")}_edited.${getFormatExtension(nextFormat)}`;
      }
      return swapPathExtension(trimmed, nextFormat);
    });
  };

  const handleBrowse = async () => {
    if (!onBrowsePath) return;
    const picked = await onBrowsePath(
      isBatch ? "batch" : "single",
      isBatch ? outputDir : primaryPhoto.fileName,
      format
    );
    if (!picked) return;
    if (isBatch) setOutputDir(picked);
    else setOutputPath(picked);
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isExporting) return;

    const cleanQuality = clampQuality(quality);
    const cleanTemplate = namingTemplate.trim() || DEFAULT_NAMING_TEMPLATE;
    const maxEdgeVal = resizeEnabled ? parsedMaxEdge : null;
    setIsExporting(true);
    setLocalProgressPct(isBatch ? 15 : 50);

    let progressTimer: ReturnType<typeof setInterval> | null = null;
    if (isBatch && !progress) {
      progressTimer = setInterval(() => {
        setLocalProgressPct((prev) => (prev < 88 ? prev + 12 : prev));
      }, 120);
    }

    try {
      const activeWatermark = watermark.enabled ? watermark : null;
      const activeOutputSharpening = outputSharpening.enabled ? { ...outputSharpening } : undefined;
      if (!isBatch && onExportSingle) {
        const fallbackSingleName = showSingleTemplate
          ? livePreviewName
          : `${primaryPhoto.fileName.replace(/\.[^.]+$/, "")}_edited.${getFormatExtension(format)}`;
        await onExportSingle(primaryPhoto.id, {
          format,
          quality: cleanQuality,
          outputPath: showSingleTemplate ? livePreviewName : outputPath.trim() || fallbackSingleName,
          maxEdge: maxEdgeVal,
          watermark: activeWatermark,
          includeExif,
          colorSpace,
          border: { style: border.style, widthPct: border.widthPct },
          ...(activeOutputSharpening ? { outputSharpening: activeOutputSharpening } : {}),
        });
      } else if (onExportBatch) {
        await onExportBatch({
          photoIds: photos.map((p) => p.id),
          outputDir: outputDir.trim() || defaultOutputDir,
          format,
          quality: cleanQuality,
          maxEdge: maxEdgeVal,
          namingTemplate: cleanTemplate,
          watermark: activeWatermark,
          includeExif,
          colorSpace,
          border: { style: border.style, widthPct: border.widthPct },
          ...(activeOutputSharpening ? { outputSharpening: activeOutputSharpening } : {}),
        });
      }
      setLocalProgressPct(100);
    } finally {
      if (progressTimer) clearInterval(progressTimer);
      setIsExporting(false);
    }
  };

  const showProgressBar = isExporting || progress !== null;
  const computedProgressPct = progress
    ? progress.total > 0
      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
      : 0
    : localProgressPct;
  const progressCaption = progress
    ? `Exporting ${Math.min(progress.completed, progress.total)} of ${progress.total}${
        progress.currentFileName ? ` — ${progress.currentFileName}` : ""
      }`
    : isBatch
      ? `Exporting ${photos.length} photos...`
      : `Exporting ${primaryPhoto.fileName}...`;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isExporting) onClose();
      }}
    >
      <div
        className={`modal-card modal-card-export ${isAndroidNative ? "is-android-native" : ""}`.trim()}
        data-testid="export-modal"
      >
        <div className="modal-header">
          <div className="export-header-title-row">
            <h2 id="export-modal-title" className="modal-title">
              {isBatch ? <Images size={15} /> : <Download size={15} />}
              <span>{isBatch ? "Batch Export" : "Export Photo"}</span>
            </h2>
            <span
              className={`export-count-badge tabular-nums ${isBatch ? "is-batch" : ""}`}
              data-testid="export-photo-count"
            >
              {isBatch ? `${photos.length} selected photos` : "1 photo"}
            </span>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            disabled={isExporting}
            aria-label="Close export modal"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleConfirm(e)}>
          <div className="modal-body export-modal-body">
            <ExportPresetsBar
              presets={exportPresets}
              currentSettings={{
                format,
                quality: clampQuality(quality),
                maxEdge: effectiveMaxEdge,
                namingTemplate: namingTemplate.trim() || DEFAULT_NAMING_TEMPLATE,
                watermark: watermark.enabled ? watermark : null,
                outputSharpening: outputSharpening.enabled ? { ...outputSharpening } : null,
                colorSpace,
              }}
              disabled={isExporting}
              onApplyPreset={(preset) => {
                setFormat(preset.format);
                setQuality(clampQuality(preset.quality));
                if (preset.maxEdge !== null && preset.maxEdge > 0) {
                  setResizeEnabled(true);
                  setMaxEdgeInput(String(preset.maxEdge));
                } else {
                  setResizeEnabled(false);
                }
                setNamingTemplate(preset.namingTemplate || DEFAULT_NAMING_TEMPLATE);
                setOutputPath((prev) => (prev ? swapPathExtension(prev, preset.format) : prev));
                setWatermark(
                  preset.watermark && preset.watermark.enabled
                    ? { ...preset.watermark }
                    : { ...createDefaultWatermarkOptions(), enabled: false }
                );
                setOutputSharpening(
                  preset.outputSharpening && preset.outputSharpening.enabled
                    ? { ...preset.outputSharpening }
                    : createDefaultOutputSharpeningOptions()
                );
                setColorSpace(
                  sanitizeExportColorSpace((preset as { colorSpace?: string }).colorSpace)
                );
              }}
              onSavePreset={async (input) =>
                onSaveExportPreset ? await onSaveExportPreset(input) : undefined
              }
              onDeletePreset={async (presetId) =>
                onDeleteExportPreset ? await onDeleteExportPreset(presetId) : undefined
              }
            />

            <ExportFormatSection
              isBatch={isBatch}
              photoCount={photos.length}
              primaryFileName={primaryPhoto.fileName}
              primaryWidth={primaryPhoto.width}
              primaryHeight={primaryPhoto.height}
              previewThumbs={previewThumbs}
              effectiveMaxEdge={effectiveMaxEdge}
              format={format}
              colorSpace={colorSpace}
              quality={quality}
              outputSharpening={outputSharpening}
              disabled={isExporting}
              onFormatChange={handleFormatChange}
              onColorSpaceChange={setColorSpace}
              onQualityChange={setQuality}
              onOutputSharpeningChange={setOutputSharpening}
            />

            <ExportBorderSection border={border} disabled={isExporting} onChange={setBorder} />

            {isAndroidNative && (
              <div
                className="form-field export-android-dest-field"
                data-testid="export-android-destination"
              >
                <span className="form-label">Destination</span>
                <div className="export-android-dest-readout">
                  Destination: Android Gallery (Pictures/DarkKnight)
                </div>
              </div>
            )}

            <ExportWatermarkSection
              isBatch={isBatch}
              isDesktop={isDesktop}
              isExporting={isExporting}
              includeExif={includeExif}
              onIncludeExifChange={setIncludeExif}
              resizeEnabled={resizeEnabled}
              onResizeEnabledChange={setResizeEnabled}
              maxEdgeInput={maxEdgeInput}
              parsedMaxEdge={parsedMaxEdge}
              onMaxEdgeInputChange={setMaxEdgeInput}
              showSingleTemplate={showSingleTemplate}
              onToggleSingleTemplate={() => setShowSingleTemplate((prev) => !prev)}
              namingTemplate={namingTemplate}
              onNamingTemplateChange={setNamingTemplate}
              livePreviewName={livePreviewName}
              outputPath={outputPath}
              onOutputPathChange={setOutputPath}
              outputDir={outputDir}
              onOutputDirChange={setOutputDir}
              canBrowse={!isAndroidNative && Boolean(onBrowsePath)}
              onBrowse={() => void handleBrowse()}
              watermark={watermark}
              onWatermarkChange={setWatermark}
              showProgressBar={showProgressBar}
              progressCaption={progressCaption}
              computedProgressPct={computedProgressPct}
            />
          </div>

          <div className="modal-footer">
            {pendingShare && (
              <div
                className="mobile-pending-share-banner"
                data-testid="mobile-pending-share-banner"
              >
                <button
                  type="button"
                  data-testid="btn-tap-to-share-photo"
                  className="dk-btn dk-btn-primary mobile-pending-share-btn"
                  onClick={() =>
                    void retryPendingNativeShare().then((outcome) => {
                      if (outcome !== "cancelled") onClose();
                    })
                  }
                >
                  <Share2 size={15} />
                  <span>Photo Ready — Tap to Save / Share</span>
                </button>
                <button
                  type="button"
                  data-testid="btn-fallback-download-photo"
                  className="dk-btn dk-btn-ghost"
                  onClick={() => {
                    triggerBrowserDownload(pendingShare.blob, pendingShare.fileName);
                    clearPendingNativeShare();
                    onClose();
                  }}
                >
                  Download
                </button>
              </div>
            )}
            <button type="button" className="dk-btn dk-btn-ghost" disabled={isExporting} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" data-testid="btn-confirm-export" className="dk-btn dk-btn-primary" disabled={isExporting}>
              {useNativeMobileShareCta ? <Share2 size={14} /> : <Download size={14} />}
              <span>
                {isExporting
                  ? "Exporting..."
                  : isBatch
                    ? `Export ${photos.length} Photos`
                    : useNativeMobileShareCta
                      ? "Share / Save Photo"
                      : "Export Photo"}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
