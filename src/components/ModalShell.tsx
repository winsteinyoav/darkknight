import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";

export interface ModalShellProps {
  open?: boolean;
  onClose: () => void;
  busy?: boolean;
  escapeEnabled?: boolean;
  captureEscape?: boolean;
  requireMouseDownOnBackdrop?: boolean;
  backdropTestId?: string;
  cardTestId?: string;
  cardClassName?: string;
  ariaLabel?: string;
  titleId?: string;
  title?: React.ReactNode;
  titleClassName?: string;
  headerExtra?: React.ReactNode;
  customHeader?: React.ReactNode;
  closeTestId?: string;
  closeAriaLabel?: string;
  children: React.ReactNode;
}

export const ModalShell: React.FC<ModalShellProps> = ({
  open = true,
  onClose,
  busy = false,
  escapeEnabled = true,
  captureEscape = false,
  requireMouseDownOnBackdrop = false,
  backdropTestId,
  cardTestId,
  cardClassName = "modal-card",
  ariaLabel,
  titleId,
  title,
  titleClassName = "modal-title",
  headerExtra,
  customHeader,
  closeTestId,
  closeAriaLabel = "Close",
  children,
}) => {
  const backdropMouseDownRef = useRef(false);

  useEffect(() => {
    if (!open || !escapeEnabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (captureEscape) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!busy) onClose();
        return;
      }
      if (!busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, captureEscape);
    return () => window.removeEventListener("keydown", onKeyDown, captureEscape);
  }, [open, escapeEnabled, captureEscape, busy, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      data-testid={backdropTestId}
      onMouseDown={
        requireMouseDownOnBackdrop
          ? (e) => {
              backdropMouseDownRef.current = e.target === e.currentTarget;
            }
          : undefined
      }
      onClick={(e) => {
        const startedOnBackdrop =
          !requireMouseDownOnBackdrop || backdropMouseDownRef.current;
        backdropMouseDownRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div
        className={cardClassName}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-label={ariaLabel}
        data-testid={cardTestId}
      >
        {customHeader ??
          (title !== undefined && (
            <div className="modal-header">
              {headerExtra ? (
                <div className="export-header-title-row">
                  <h2 id={titleId} className={titleClassName}>
                    {title}
                  </h2>
                  {headerExtra}
                </div>
              ) : (
                <h2 id={titleId} className={titleClassName}>
                  {title}
                </h2>
              )}
              <button
                type="button"
                data-testid={closeTestId}
                className="modal-close-btn"
                onClick={onClose}
                disabled={busy}
                aria-label={closeAriaLabel}
              >
                <X size={16} />
              </button>
            </div>
          ))}
        {children}
      </div>
    </div>
  );
};
