import { useEffect, useRef } from "react";

export interface UseInboxKeybindingsOptions {
  hasActivePhoto: boolean;
  isBurstItem: boolean;
  isCleanupMode?: boolean;
  isDeleteAction?: boolean;
  canUndo: boolean;
  onKeep: () => void;
  onDiscard: () => void;
  onUndo: () => void;
  onNavigate: (delta: -1 | 1) => void;
  onToggleCompare: () => void;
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

      // Intercept Ctrl/Cmd+Z in Review when a recent swipe can be undone so Outbox stays in sync
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && key === "z" && cur.canUndo) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) return;
        cur.onUndo();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === " ") {
        if (!cur.hasActivePhoto) return;
        if (target?.closest('button, a, [role="button"], [role="tab"]')) return;
        if (e.repeat) return;
        e.preventDefault();
        cur.onKeep();
      } else if ((key === "p" || key === "y") && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onKeep();
      } else if (
        (key === "x" ||
          key === "n" ||
          ((cur.isCleanupMode || cur.isDeleteAction) &&
            (e.key === "Delete" || e.key === "Backspace"))) &&
        cur.hasActivePhoto
      ) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onDiscard();
      } else if (key === "z" && cur.canUndo) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onUndo();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        cur.onNavigate(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        cur.onNavigate(-1);
      } else if (key === "c" && cur.isBurstItem) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onToggleCompare();
      } else if (!cur.isCleanupMode && (e.key === "\\" || e.code === "Backslash") && cur.hasActivePhoto) {
        e.preventDefault();
        cur.onShowBeforeChange(true);
      } else if (!cur.isCleanupMode && key === "a" && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onToggleAuto();
      } else if (!cur.isCleanupMode && key === "h" && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onAutoLevel();
      } else if (!cur.isCleanupMode && (key === "d" || key === "e") && cur.hasActivePhoto) {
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
