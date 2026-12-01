import React from "react";
import { AlertTriangle, X } from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";

export const RemoveConfirmModal: React.FC = () => {
  const { removeModalPhotoId, cancelRemovePhoto } = useUi();
  const { allPhotos, confirmRemovePhoto } = useCatalog();

  if (!removeModalPhotoId) return null;

  const photo = allPhotos.find((p) => p.id === removeModalPhotoId);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="remove-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) cancelRemovePhoto();
      }}
    >
      <div className="modal-card modal-card-sm">
        <div className="modal-header">
          <h2 id="remove-modal-title" className="modal-title modal-title-warn">
            <AlertTriangle size={16} />
            <span>Remove from Catalog</span>
          </h2>
          <button
            type="button"
            className="modal-close-btn"
            onClick={cancelRemovePhoto}
            aria-label="Cancel removal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <p className="confirm-copy">
            Remove <strong>{photo?.fileName ?? "this photo"}</strong> from
            catalog? Your original file on disk will{" "}
            <strong>NOT</strong> be deleted.
          </p>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="dk-btn dk-btn-ghost"
            onClick={cancelRemovePhoto}
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="confirm-remove-photo"
            className="dk-btn dk-btn-danger"
            onClick={() => void confirmRemovePhoto()}
          >
            Remove from Catalog
          </button>
        </div>
      </div>
    </div>
  );
};
