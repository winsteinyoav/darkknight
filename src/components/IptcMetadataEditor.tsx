import React, { useEffect, useMemo, useState } from "react";
import { Copyright, Layers, Save } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import type { IptcMetadataLocal } from "../store/storeTypes";
import { useCatalog } from "../store/CatalogContext";

function readPhotoIptc(photo: PhotoRecord | null): IptcMetadataLocal {
  const raw = (
    photo as (PhotoRecord & { iptc?: Partial<IptcMetadataLocal> | null }) | null
  )?.iptc;
  return {
    title: typeof raw?.title === "string" ? raw.title : null,
    caption: typeof raw?.caption === "string" ? raw.caption : null,
    creator: typeof raw?.creator === "string" ? raw.creator : null,
    copyright: typeof raw?.copyright === "string" ? raw.copyright : null,
  };
}

function toNullableString(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export const IptcMetadataEditor: React.FC = () => {
  const { selectedPhoto, selectedPhotoIds, updatePhotoIptcBatch } = useCatalog();
  const currentIptc = readPhotoIptc(selectedPhoto);

  const [title, setTitle] = useState<string>(currentIptc.title ?? "");
  const [caption, setCaption] = useState<string>(currentIptc.caption ?? "");
  const [creator, setCreator] = useState<string>(currentIptc.creator ?? "");
  const [copyright, setCopyright] = useState<string>(currentIptc.copyright ?? "");
  const [isSaving, setIsSaving] = useState<boolean>(false);

  const syncedKey = `${selectedPhoto?.id ?? ""}|${currentIptc.title ?? ""}|${currentIptc.caption ?? ""}|${currentIptc.creator ?? ""}|${currentIptc.copyright ?? ""}`;

  useEffect(() => {
    setTitle(currentIptc.title ?? "");
    setCaption(currentIptc.caption ?? "");
    setCreator(currentIptc.creator ?? "");
    setCopyright(currentIptc.copyright ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncedKey]);

  const batchPhotoIds = useMemo(() => {
    const ids = new Set<string>();
    for (const id of selectedPhotoIds) {
      if (id) ids.add(id);
    }
    if (selectedPhoto?.id) ids.add(selectedPhoto.id);
    return Array.from(ids);
  }, [selectedPhotoIds, selectedPhoto?.id]);

  if (!selectedPhoto) return null;

  const canBatchApply = selectedPhotoIds.length > 1;
  const buildPayload = (): IptcMetadataLocal => ({
    title: toNullableString(title),
    caption: toNullableString(caption),
    creator: toNullableString(creator),
    copyright: toNullableString(copyright),
  });

  const handleSaveSingle = async () => {
    if (isSaving) return;
    setIsSaving(true);
    try {
      await updatePhotoIptcBatch([selectedPhoto.id], buildPayload());
    } finally {
      setIsSaving(false);
    }
  };

  const handleApplyBatch = async () => {
    if (isSaving || !canBatchApply) return;
    setIsSaving(true);
    try {
      await updatePhotoIptcBatch(batchPhotoIds, buildPayload());
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="panel-section iptc-panel" data-testid="panel-iptc-metadata">
      <div className="panel-section-header panel-section-header-row">
        <span className="iptc-header-title">
          <Copyright size={11} />
          <span>IPTC / Copyright</span>
        </span>
      </div>

      <div className="iptc-form-grid">
        <label className="iptc-field">
          <span className="iptc-field-label">Title</span>
          <input
            type="text"
            data-testid="input-iptc-title"
            className="dk-input iptc-input"
            value={title}
            disabled={isSaving}
            placeholder="Artwork or story title"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label className="iptc-field">
          <span className="iptc-field-label">Caption</span>
          <textarea
            rows={2}
            data-testid="input-iptc-caption"
            className="dk-input iptc-textarea"
            value={caption}
            disabled={isSaving}
            placeholder="Description / editorial caption"
            onChange={(e) => setCaption(e.target.value)}
          />
        </label>

        <label className="iptc-field">
          <span className="iptc-field-label">Creator</span>
          <input
            type="text"
            data-testid="input-iptc-creator"
            className="dk-input iptc-input"
            value={creator}
            disabled={isSaving}
            placeholder="Photographer / studio"
            onChange={(e) => setCreator(e.target.value)}
          />
        </label>

        <label className="iptc-field">
          <span className="iptc-field-label">Copyright</span>
          <input
            type="text"
            data-testid="input-iptc-copyright"
            className="dk-input iptc-input"
            value={copyright}
            disabled={isSaving}
            placeholder="© 2026 Studio Name"
            onChange={(e) => setCopyright(e.target.value)}
          />
        </label>
      </div>

      <div className="iptc-actions-row">
        <button
          type="button"
          data-testid="btn-save-iptc"
          className="dk-btn dk-btn-primary dk-btn-sm iptc-save-btn"
          disabled={isSaving}
          onClick={() => void handleSaveSingle()}
          title="Save IPTC metadata to active photo"
        >
          <Save size={12} />
          <span>Save IPTC</span>
        </button>
        <button
          type="button"
          data-testid="btn-apply-iptc-batch"
          className="dk-btn dk-btn-secondary dk-btn-sm iptc-batch-btn"
          disabled={isSaving || !canBatchApply}
          onClick={() => void handleApplyBatch()}
          title={
            canBatchApply
              ? `Apply IPTC fields to all ${selectedPhotoIds.length} selected photos`
              : "Select 2 or more photos to batch-apply IPTC metadata"
          }
        >
          <Layers size={12} />
          <span>
            {canBatchApply
              ? `Apply to ${selectedPhotoIds.length} Selected`
              : "Apply to Selected"}
          </span>
        </button>
      </div>
    </div>
  );
};
