import React from "react";
import {
  CopyPlus,
  Flag as FlagIcon,
  FolderMinus,
  Sparkles,
  Star,
  Trash2,
  X as XIcon,
} from "lucide-react";
import {
  COLOR_LABELS,
  ColorLabel,
  formatCapturedDate,
  formatFileSize,
  hasEdits,
  isRawFormat,
} from "../types/darkknight";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { IptcMetadataEditor } from "./IptcMetadataEditor";
import { KeywordPanel } from "./KeywordPanel";

export const InspectorPanel: React.FC = () => {
  const { requestRemovePhoto, openEnhanceModal } = useUi();
  const {
    selectedPhoto,
    selectedPhotoIds,
    activeCollectionId,
    collections,
    setFlag,
    setRating,
    setColorLabel,
    createVirtualCopy,
    removePhotoFromCollection,
  } = useCatalog();

  if (!selectedPhoto) {
    return (
      <aside className="side-panel side-panel-right">
        <div className="panel-section">
          <div className="panel-section-header">Inspector</div>
          <p className="panel-muted">Select a photo to inspect metadata & EXIF.</p>
        </div>
      </aside>
    );
  }

  const { exif } = selectedPhoto;
  const cameraDisplay =
    exif.cameraModel && exif.cameraMake
      ? exif.cameraModel.toLowerCase().includes(exif.cameraMake.toLowerCase())
        ? exif.cameraModel
        : `${exif.cameraMake} ${exif.cameraModel}`
      : exif.cameraModel || exif.cameraMake || "—";

  const activeCollection = activeCollectionId
    ? collections.find((c) => c.id === activeCollectionId) ?? null
    : null;

  return (
    <aside className="side-panel side-panel-right">
      {selectedPhotoIds.length > 1 && (
        <div className="inspector-multi-banner tabular-nums">
          <span>{selectedPhotoIds.length} photos selected</span>
          <span className="inspector-multi-sub">Inspecting active photo</span>
        </div>
      )}

      <div className="panel-section">
        <div className="panel-section-header">File Info</div>
        <dl className="meta-table">
          <dt>File Name</dt>
          <dd className="truncate" title={selectedPhoto.fileName}>
            {selectedPhoto.fileName}
          </dd>
          {selectedPhoto.isVirtualCopy && (
            <>
              <dt>Virtual Copy</dt>
              <dd className="inspector-vc-label">
                <span className="inspector-vc-pill">VC</span>
                <span>{selectedPhoto.copyName ?? "Copy"}</span>
              </dd>
            </>
          )}
          <dt>Dimensions</dt>
          <dd className="tabular-nums">
            {selectedPhoto.width} × {selectedPhoto.height} px
          </dd>
          <dt>Format</dt>
          <dd className="inspector-format-val">
            {isRawFormat(selectedPhoto.format) ? (
              <span
                className="inspector-raw-badge"
                data-testid="inspector-raw-badge"
                title={`Camera RAW (${selectedPhoto.format.toUpperCase()})`}
              >
                {selectedPhoto.format.toUpperCase()}
              </span>
            ) : (
              selectedPhoto.format.toUpperCase()
            )}
          </dd>
          <dt>File Size</dt>
          <dd className="tabular-nums">
            {formatFileSize(selectedPhoto.fileSize)}
          </dd>
          <dt>Develop</dt>
          <dd>{hasEdits(selectedPhoto.edits) ? "Edited (±)" : "Unmodified"}</dd>
        </dl>
      </div>

      <div className="panel-section">
        <div className="panel-section-header">EXIF Metadata</div>
        <dl className="meta-table">
          <dt>Camera</dt>
          <dd className="truncate" title={cameraDisplay}>
            {cameraDisplay}
          </dd>
          <dt>Lens</dt>
          <dd className="truncate" title={exif.lens ?? undefined}>
            {exif.lens ?? "—"}
          </dd>
          <dt>Focal Length</dt>
          <dd className="tabular-nums">
            {exif.focalLength != null ? `${exif.focalLength} mm` : "—"}
          </dd>
          <dt>Aperture</dt>
          <dd className="tabular-nums">
            {exif.aperture != null ? `f/${exif.aperture}` : "—"}
          </dd>
          <dt>Shutter</dt>
          <dd className="tabular-nums">{exif.shutterSpeed ?? "—"}</dd>
          <dt>ISO</dt>
          <dd className="tabular-nums">{exif.iso ?? "—"}</dd>
          <dt>Captured</dt>
          <dd className="tabular-nums">
            {formatCapturedDate(selectedPhoto.capturedAt)}
          </dd>
        </dl>
      </div>

      <IptcMetadataEditor />

      <div className="panel-section">
        <div className="panel-section-header">Culling & Labels</div>
        <div className="inspector-cull-row">
          <span className="cull-label">Flag</span>
          <div className="pill-group">
            <button
              type="button"
              className={`filter-pill ${selectedPhoto.flag === "pick" ? "is-active" : ""}`}
              onClick={() => void setFlag("pick")}
              title="Pick (P)"
            >
              <FlagIcon size={11} /> Pick
            </button>
            <button
              type="button"
              className={`filter-pill ${selectedPhoto.flag === "none" ? "is-active" : ""}`}
              onClick={() => void setFlag("none")}
              title="Unflag (U)"
            >
              None
            </button>
            <button
              type="button"
              className={`filter-pill ${selectedPhoto.flag === "reject" ? "is-active" : ""}`}
              onClick={() => void setFlag("reject")}
              title="Reject (X)"
            >
              <XIcon size={11} /> Reject
            </button>
          </div>
        </div>

        <div className="inspector-cull-row">
          <span className="cull-label">Rating</span>
          <div className="inspector-stars">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                className={`rating-star-btn ${selectedPhoto.rating >= star ? "is-filled" : ""}`}
                onClick={() =>
                  void setRating(selectedPhoto.rating === star ? 0 : star)
                }
                title={`Rate ${star} (${star})`}
              >
                <Star
                  size={13}
                  fill={selectedPhoto.rating >= star ? "currentColor" : "none"}
                />
              </button>
            ))}
          </div>
        </div>

        <div className="inspector-cull-row">
          <span className="cull-label">Color</span>
          <div className="inspector-colors">
            {COLOR_LABELS.map((c) => (
              <button
                key={c.key}
                type="button"
                className={`color-swatch-btn ${selectedPhoto.colorLabel === c.key ? "is-active" : ""}`}
                onClick={() =>
                  void setColorLabel(
                    (selectedPhoto.colorLabel === c.key
                      ? "none"
                      : c.key) as ColorLabel
                  )
                }
                title={`${c.label}${c.shortcut ? ` (${c.shortcut})` : ""}`}
              >
                <span
                  className="color-swatch-dot"
                  style={{ backgroundColor: c.hex }}
                />
              </button>
            ))}
          </div>
        </div>
      </div>

      <KeywordPanel />

      <div className="panel-section panel-section-bottom inspector-studio-actions">
        <button
          type="button"
          data-testid="btn-open-enhance"
          className="dk-btn dk-btn-secondary btn-enhance-accent full-width"
          onClick={openEnhanceModal}
          title="Enhance & Super Resolution 2× / 4× (Ctrl/Cmd+Shift+I)"
        >
          <Sparkles size={13} />
          <span>Enhance / Super Res...</span>
        </button>

        <button
          type="button"
          data-testid="btn-create-virtual-copy"
          className="dk-btn dk-btn-secondary full-width"
          onClick={() => void createVirtualCopy(selectedPhoto.id)}
          title="Create non-destructive Virtual Copy (Ctrl/Cmd+')"
        >
          <CopyPlus size={13} />
          <span>Create Virtual Copy</span>
        </button>

        {activeCollection && (
          <button
            type="button"
            className="dk-btn dk-btn-ghost full-width"
            onClick={() => {
              const ids =
                selectedPhotoIds.length > 0
                  ? selectedPhotoIds
                  : [selectedPhoto.id];
              void removePhotoFromCollection(activeCollection.id, ids);
            }}
            title={`Remove from "${activeCollection.name}"`}
          >
            <FolderMinus size={13} />
            <span className="truncate">
              Remove from {activeCollection.name}
            </span>
          </button>
        )}

        <button
          type="button"
          data-testid="btn-remove-photo"
          className="dk-btn dk-btn-danger full-width"
          onClick={() => requestRemovePhoto(selectedPhoto.id)}
        >
          <Trash2 size={13} />
          <span>Remove from Catalog</span>
        </button>
      </div>
    </aside>
  );
};
