import { useEffect, useRef } from "react";

export interface UseInboxKeybindingsOptions {
  hasActivePhoto: boolean;
  canUndo: boolean;
  onKeep: () => void;
  onDiscard: () => void;
  onUndo: () => void;
  onNavigate: (delta: -1 | 1) => void;
  onToggleBlinkies?: () => void;
  onToggleAuto: () => void;
  onAutoLevel: () => void;
  onOpenEdit: () => void;
  onShowBeforeChange: (showing: boolean) => void;
}

export function useInboxKeybindings(opts: UseInboxKeybindingsOptions): void {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;

      const cur = optsRef.current;
      const key = e.key.toLowerCase();

      // Always intercept Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z in Review so it never falls through
      // to globalUndoStack (which would desync Outbox and Cleanup Trash).
      if ((e.ctrlKey || e.metaKey) && !e.altKey && key === "z") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.shiftKey && !e.repeat) {
          cur.onUndo();
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === " ") {
        if (!cur.hasActivePhoto) return;
        const targetEl = e.target instanceof Element ? e.target : null;
        const inReviewControls = Boolean(
          targetEl?.closest(
            '[data-testid="inbox-action-dock"], [data-testid="inbox-burst-strip"], [data-testid="inbox-polish-strip"]'
          )
        );
        if (!inReviewControls && targetEl?.closest('a[href], [role="dialog"]')) return;
        e.preventDefault();
        if (e.repeat) return;
        cur.onKeep();
      } else if ((key === "p" || key === "y") && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onKeep();
      } else if (
        (key === "x" || key === "n" || e.key === "Delete" || e.key === "Backspace") &&
        cur.hasActivePhoto
      ) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onDiscard();
      } else if (key === "z" && (cur.canUndo || cur.hasActivePhoto)) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onUndo();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        cur.onNavigate(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        cur.onNavigate(-1);
      } else if (key === "j" && cur.hasActivePhoto && cur.onToggleBlinkies) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onToggleBlinkies();
      } else if ((e.key === "\\" || e.code === "Backslash") && cur.hasActivePhoto) {
        e.preventDefault();
        cur.onShowBeforeChange(true);
      } else if (key === "a" && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onToggleAuto();
      } else if (key === "h" && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onAutoLevel();
      } else if ((key === "d" || key === "e") && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onOpenEdit();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "\\" || e.key === "|" || e.code === "Backslash") {
        optsRef.current.onShowBeforeChange(false);
      }
    };
    const clearBefore = () => optsRef.current.onShowBeforeChange(false);
    const onVisChange = () => {
      if (document.hidden) optsRef.current.onShowBeforeChange(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", clearBefore);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", clearBefore);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, []);
}
