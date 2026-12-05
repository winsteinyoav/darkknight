import React, { useEffect } from "react";
import { X } from "lucide-react";

export interface MobileSlideDrawerProps {
  open: boolean;
  side: "left" | "right";
  title: string;
  testId?: string;
  onClose: () => void;
  children: React.ReactNode;
}

export const MobileSlideDrawer: React.FC<MobileSlideDrawerProps> = ({
  open,
  side,
  title,
  testId,
  onClose,
  children,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className={`mobile-drawer-backdrop is-${side}`}
      data-testid={testId ? `${testId}-backdrop` : undefined}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className={`mobile-drawer-panel is-${side}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
      >
        <div className="mobile-drawer-header">
          <span className="mobile-drawer-title">{title}</span>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label={`Close ${title}`}
          >
            <X size={16} />
          </button>
        </div>
        <div className="mobile-drawer-body">{children}</div>
      </aside>
    </div>
  );
};
