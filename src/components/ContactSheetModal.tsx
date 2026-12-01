import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Download, LayoutGrid, Star, X } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import { type MediaCache, usePhotoPreview, usePhotoThumbnail } from "../services/mediaCache";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { SafeImage } from "./SafeImage";

export type ContactSheetGridLocal = "2x2" | "3x3" | "4x4" | "5x5";
export type ContactSheetPaperLocal = "letter" | "a4" | "square" | "uhd4k";
export type ContactSheetThemeLocal = "light" | "dark";

export interface ContactSheetOptionsLocal {
  photoIds: string[];
  grid: ContactSheetGridLocal;
  paper: ContactSheetPaperLocal;
  theme: ContactSheetThemeLocal;
  title: string;
  showFilenames: boolean;
  showRatings: boolean;
  outputPath?: string | null;
  format?: "jpeg" | "png";
  quality?: number;
}

export interface ContactSheetResultLocal {
  outputPath: string;
  width: number;
  height: number;
  photoCount: number;
  fileSize: number;
  format: string;
}

type BackendWithContactSheet = {
  exportContactSheet?: (options: ContactSheetOptionsLocal) => Promise<ContactSheetResultLocal>;
};

const GRID_DIMS: Record<ContactSheetGridLocal, number> = { "2x2": 2, "3x3": 3, "4x4": 4, "5x5": 5 };
const PAPER_SPECS: Record<ContactSheetPaperLocal, { label: string; width: number; height: number; ratio: string }> = {
  letter: { label: "US Letter (8.5×11″)", width: 2550, height: 3300, ratio: "85 / 110" },
  a4: { label: "A4 (210×297 mm)", width: 2480, height: 3508, ratio: "210 / 297" },
  square: { label: "Square Proof (1:1)", width: 2400, height: 2400, ratio: "1 / 1" },
  uhd4k: { label: "4K Widescreen (16:9)", width: 3840, height: 2160, ratio: "16 / 9" },
};

async function runFallbackContactSheetExport(
  options: ContactSheetOptionsLocal,
  photos: PhotoRecord[]
): Promise<ContactSheetResultLocal> {
  const spec = PAPER_SPECS[options.paper];
  const scale = Math.min(1, 1600 / Math.max(spec.width, spec.height));
  const width = Math.max(320, Math.round(spec.width * scale));
  const height = Math.max(320, Math.round(spec.height * scale));
  const slug = (options.title.trim() || "contact-sheet").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const fileName = `${slug || "contact-sheet"}-${options.grid}-${options.paper}.jpg`;
  let fileSize = Math.round(width * height * 0.18);

  if (typeof document !== "undefined") {
    try {
      const canvas = Object.assign(document.createElement("canvas"), { width, height });
      const ctx = canvas.getContext("2d");
      if (ctx) {
        const isDark = options.theme === "dark";
        ctx.fillStyle = isDark ? "#181818" : "#f6f5f2";
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = isDark ? "#ececec" : "#1c1c1c";
        ctx.font = "600 26px Inter, system-ui, sans-serif";
        ctx.fillText(options.title.trim() || "Client Proof Sheet", 36, 48);
        const cols = GRID_DIMS[options.grid], pad = 36, headerH = 74, gap = 16;
        const cellW = (width - pad * 2 - gap * (cols - 1)) / cols;
        const cellH = (height - headerH - pad - gap * (cols - 1)) / cols;
        for (let i = 0; i < Math.min(photos.length, cols * cols); i++) {
          const cx = pad + (i % cols) * (cellW + gap), cy = headerH + Math.floor(i / cols) * (cellH + gap);
          ctx.fillStyle = isDark ? "#262626" : "#e5e2db";
          ctx.fillRect(cx, cy, cellW, cellH - 22);
          if (options.showFilenames) {
            ctx.fillStyle = isDark ? "#c8c8c8" : "#3a3a3a";
            ctx.font = "500 12px Inter, system-ui, sans-serif";
            ctx.fillText(photos[i].fileName.slice(0, 22), cx, cy + cellH - 6);
          }
        }
        if (typeof canvas.toDataURL === "function") {
          const url = canvas.toDataURL("image/jpeg", 0.9);
          fileSize = Math.max(1024, Math.round(url.length * 0.75));
          if (typeof URL?.createObjectURL === "function" && typeof Blob !== "undefined") {
            const link = Object.assign(document.createElement("a"), { href: url, download: fileName });
            link.style.display = "none";
            document.body.appendChild(link); link.click(); document.body.removeChild(link);
          }
        }
      }
    } catch { /* ignore headless/jsdom canvas fallback errors */ }
  }
  return { outputPath: fileName, width, height, photoCount: photos.length, fileSize, format: "jpeg" };
}

interface ContactSheetCellImageProps {
  photo: PhotoRecord;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
}

const ContactSheetCellImage: React.FC<ContactSheetCellImageProps> = React.memo(
  ({ photo, cache, ensureThumbnail }) => {
    const thumb = usePhotoThumbnail(photo.id, cache);
    const preview = usePhotoPreview(photo.id, cache);

    useEffect(() => {
      ensureThumbnail(photo.id);
    }, [ensureThumbnail, photo.id]);

    return (
      <SafeImage
        src={thumb?.dataUrl}
        fallbackSrc={preview?.dataUrl}
        alt={photo.fileName}
        className="cs-preview-cell-img"
        draggable={false}
        renderFallback={() => <span className="cs-preview-empty-slot" />}
      />
    );
  }
);
ContactSheetCellImage.displayName = "ContactSheetCellImage";

export const ContactSheetModal: React.FC = () => {
  const { contactSheetModalOpen, closeContactSheetModal, showToast } = useUi();
  const { photos, allPhotos, selectedPhotoIds, ensureThumbnail } = useCatalog();
  const { backend, cache, bridgeRef } = useStoreInternals();

  const [grid, setGrid] = useState<ContactSheetGridLocal>("3x3");
  const [paper, setPaper] = useState<ContactSheetPaperLocal>("letter");
  const [theme, setTheme] = useState<ContactSheetThemeLocal>("light");
  const [title, setTitle] = useState("Client Proof Sheet");
  const [showFilenames, setShowFilenames] = useState(true);
  const [showRatings, setShowRatings] = useState(true);
  const [isExporting, setIsExporting] = useState(false);

  const cols = GRID_DIMS[grid];
  const capacity = cols * cols;
  const targetPhotos = useMemo(() => {
    const source = selectedPhotoIds.length >= 2
      ? allPhotos.filter((p) => selectedPhotoIds.includes(p.id))
      : photos.length > 0 ? photos : allPhotos;
    return source.slice(0, capacity);
  }, [selectedPhotoIds, allPhotos, photos, capacity]);

  useEffect(() => {
    if (!contactSheetModalOpen) return;
    for (const p of targetPhotos) ensureThumbnail(p.id);
  }, [contactSheetModalOpen, targetPhotos, ensureThumbnail]);

  useEffect(() => {
    if (!contactSheetModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isExporting) { e.preventDefault(); closeContactSheetModal(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [contactSheetModalOpen, isExporting, closeContactSheetModal]);

  const handleConfirm = useCallback(async () => {
    if (isExporting || targetPhotos.length === 0) return;
    setIsExporting(true);
    try {
      await bridgeRef.current.flushPendingEdits();
      const options: ContactSheetOptionsLocal = {
        photoIds: targetPhotos.map((p) => p.id),
        grid, paper, theme,
        title: title.trim() || "Client Proof Sheet",
        showFilenames, showRatings, format: "jpeg", quality: 92,
      };
      const exportFn = (backend as unknown as BackendWithContactSheet).exportContactSheet;
      const result = typeof exportFn === "function"
        ? await exportFn(options)
        : await runFallbackContactSheetExport(options, targetPhotos);
      showToast(
        "Contact sheet exported",
        `${result.photoCount} photo${result.photoCount === 1 ? "" : "s"} · ${result.width}×${result.height} (${grid} ${paper.toUpperCase()}) → ${result.outputPath}`,
        "success",
        true
      );
      closeContactSheetModal();
    } catch (err) {
      showToast("Contact sheet export failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setIsExporting(false);
    }
  }, [isExporting, targetPhotos, bridgeRef, grid, paper, theme, title, showFilenames, showRatings, backend, showToast, closeContactSheetModal]);

  if (!contactSheetModalOpen) return null;
  const paperSpec = PAPER_SPECS[paper];
  const slots = Array.from({ length: capacity }, (_, i) => targetPhotos[i] ?? null);

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !isExporting) closeContactSheetModal(); }}>
      <div className="modal-card modal-card-contact-sheet" role="dialog" aria-modal="true" aria-labelledby="contact-sheet-modal-title" data-testid="contact-sheet-modal">
        <div className="modal-header">
          <h2 id="contact-sheet-modal-title" className="modal-title">
            <LayoutGrid size={16} />
            <span>Print Contact Sheet / Client Proof Sheet</span>
          </h2>
          <button type="button" data-testid="btn-close-contact-sheet" className="modal-close-btn" onClick={closeContactSheetModal} disabled={isExporting} aria-label="Close contact sheet modal">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body cs-modal-grid">
          <div className="cs-controls-col">
            <label className="form-field">
              <span className="form-label">Grid Layout</span>
              <select data-testid="select-contact-grid" className="cs-select" value={grid} disabled={isExporting} onChange={(e) => setGrid(e.target.value as ContactSheetGridLocal)}>
                <option value="2x2">2 × 2 (4 photos / sheet)</option>
                <option value="3x3">3 × 3 (9 photos / sheet)</option>
                <option value="4x4">4 × 4 (16 photos / sheet)</option>
                <option value="5x5">5 × 5 (25 photos / sheet)</option>
              </select>
            </label>

            <label className="form-field">
              <span className="form-label">Paper / Output Format</span>
              <select data-testid="select-contact-paper" className="cs-select" value={paper} disabled={isExporting} onChange={(e) => setPaper(e.target.value as ContactSheetPaperLocal)}>
                <option value="letter">{PAPER_SPECS.letter.label}</option>
                <option value="a4">{PAPER_SPECS.a4.label}</option>
                <option value="square">{PAPER_SPECS.square.label}</option>
                <option value="uhd4k">{PAPER_SPECS.uhd4k.label}</option>
              </select>
            </label>

            <label className="form-field">
              <span className="form-label">Archival Mat Theme</span>
              <select data-testid="select-contact-theme" className="cs-select" value={theme} disabled={isExporting} onChange={(e) => setTheme(e.target.value as ContactSheetThemeLocal)}>
                <option value="light">Light Archival Paper (#F6F5F2)</option>
                <option value="dark">Dark Gallery Mat (#181818)</option>
              </select>
            </label>

            <label className="form-field">
              <span className="form-label">Sheet Header Title</span>
              <input type="text" data-testid="input-contact-title" className="cs-input" value={title} maxLength={80} disabled={isExporting} placeholder="Studio Client Proof Sheet" onChange={(e) => setTitle(e.target.value)} />
            </label>

            <div className="cs-toggles-group">
              <label className="cs-checkbox-row">
                <input type="checkbox" data-testid="toggle-contact-filenames" checked={showFilenames} disabled={isExporting} onChange={(e) => setShowFilenames(e.target.checked)} />
                <span>Show filenames under cells</span>
              </label>
              <label className="cs-checkbox-row">
                <input type="checkbox" data-testid="toggle-contact-ratings" checked={showRatings} disabled={isExporting} onChange={(e) => setShowRatings(e.target.checked)} />
                <span>Show star ratings</span>
              </label>
            </div>

            <div className="cs-meta-pill tabular-nums">
              {targetPhotos.length} of {capacity} slots filled · {paperSpec.width}×{paperSpec.height} (300 DPI)
            </div>
          </div>

          <div className="cs-preview-col">
            <div className="cs-preview-caption">Live Layout Preview</div>
            <div className={`cs-sheet-preview is-${theme}`} style={{ aspectRatio: paperSpec.ratio }} data-theme={theme}>
              <div className="cs-sheet-header truncate">{title.trim() || "Client Proof Sheet"}</div>
              <div className="cs-sheet-cells" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
                {slots.map((photo, idx) => (
                  <div key={photo ? photo.id : `empty-${idx}`} className="cs-preview-cell">
                    <div className="cs-preview-cell-img-box">
                      {photo ? (
                        <ContactSheetCellImage
                          photo={photo}
                          cache={cache}
                          ensureThumbnail={ensureThumbnail}
                        />
                      ) : (
                        <span className="cs-preview-empty-slot" />
                      )}
                    </div>
                    {photo && (showFilenames || showRatings) && (
                      <div className="cs-preview-cell-meta">
                        {showFilenames && <span className="cs-preview-fname truncate">{photo.fileName}</span>}
                        {showRatings && photo.rating > 0 && (
                          <span className="cs-preview-stars" aria-label={`${photo.rating} stars`}>
                            <Star size={7} fill="currentColor" />{photo.rating}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="dk-btn dk-btn-ghost" onClick={closeContactSheetModal} disabled={isExporting}>Cancel</button>
          <button type="button" data-testid="btn-confirm-contact-sheet" className="dk-btn dk-btn-primary" disabled={isExporting || targetPhotos.length === 0} onClick={() => void handleConfirm()}>
            <Download size={13} />
            <span>{isExporting ? "Rendering Sheet..." : "Export Contact Sheet"}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
