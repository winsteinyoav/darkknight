import React from "react";
import { AlertTriangle } from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { ModalShell } from "./ModalShell";

export const RemoveConfirmModal: React.FC = () => {
  const { removeModalPhotoId, cancelRemovePhoto } = useUi();
  const { allPhotos, confirmRemovePhoto } = useCatalog();

  if (!removeModalPhotoId) return null;

  const photo = allPhotos.find((p) => p.id === removeModalPhotoId);

  return (
    <ModalShell
      onClose={cancelRemovePhoto}
      cardClassName="modal-card modal-card-sm"
      titleId="remove-modal-title"
      titleClassName="modal-title modal-title-warn"
      title={
        <>
          <AlertTriangle size={16} />
          <span>Remove from Catalog</span>
        </>
      }
      closeAriaLabel="Cancel removal"
    >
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
    </ModalShell>
  );
};
