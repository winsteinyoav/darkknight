import React from "react";
import { Trash2 } from "lucide-react";
import { formatFileSize, type PhotoRecord } from "../types/darkknight";

export interface TrashConfirmModalProps {
  open: boolean;
  busy: boolean;
  photos: readonly PhotoRecord[];
  destinationLabel: string;
  ariaLabel: string;
  title: React.ReactNode;
  body: React.ReactNode;
  modalTestId: string;
  cancelTestId: string;
  confirmTestId: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export const TrashConfirmModal: React.FC<TrashConfirmModalProps> = ({
  open,
  busy,
  photos,
  destinationLabel,
  ariaLabel,
  title,
  body,
  modalTestId,
  cancelTestId,
  confirmTestId,
  onCancel,
  onConfirm,
}) => {
  if (!open) return null;

  return (
    <div
      className="cmd-palette-backdrop"
      data-testid={modalTestId}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="trash-confirm-card">
        <div className="trash-confirm-head">
          <Trash2 size={20} className="trash-confirm-icon" />
          <h3>{title}</h3>
        </div>
        <p className="trash-confirm-body">{body}</p>
        <ul className="trash-confirm-preview">
          {photos.slice(0, 5).map((p) => (
            <li key={p.id}>
              <span>{p.fileName}</span>
              <span className="trash-confirm-file-size tabular-nums">
                {formatFileSize(p.fileSize)}
              </span>
            </li>
          ))}
          {photos.length > 5 && (
            <li className="is-more">
              + {photos.length - 5} more {photos.length - 5 === 1 ? "file" : "files"}…
            </li>
          )}
        </ul>
        <div className="trash-confirm-actions">
          <button
            type="button"
            className="dk-btn dk-btn-secondary"
            data-testid={cancelTestId}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="dk-btn dk-btn-danger"
            data-testid={confirmTestId}
            disabled={busy}
            onClick={onConfirm}
          >
            <Trash2 size={14} />
            <span>Move to {destinationLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
