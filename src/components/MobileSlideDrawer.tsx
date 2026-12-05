import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";

export interface MobileSlideDrawerProps {
  open: boolean;
  side: "left" | "right";
  title: string;
  testId?: string;
  onClose: () => void;
  children: React.ReactNode;
}

const INPUT_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export const MobileSlideDrawer: React.FC<MobileSlideDrawerProps> = ({
  open,
  side,
  title,
  testId,
  onClose,
  children,
}) => {
  const swipeStartRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const activeTag = (document.activeElement as HTMLElement | null)?.tagName ?? "";
      if (INPUT_TAGS.has(activeTag)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onClose();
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
        onPointerDown={(e) => {
          if (e.pointerType !== "touch") return;
          if ((e.target as HTMLElement | null)?.closest("input, textarea, select")) return;
          swipeStartRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
        }}
        onPointerUp={(e) => {
          const start = swipeStartRef.current;
          if (!start || e.pointerType !== "touch" || start.pointerId !== e.pointerId) return;
          swipeStartRef.current = null;
          const dx = e.clientX - start.x;
          const dy = e.clientY - start.y;
          const dismissed = side === "left" ? dx < -64 : dx > 64;
          if (dismissed && Math.abs(dx) > Math.abs(dy) * 1.6) {
            onClose();
          }
        }}
        onPointerCancel={(e) => {
          if (swipeStartRef.current?.pointerId === e.pointerId) {
            swipeStartRef.current = null;
          }
        }}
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
