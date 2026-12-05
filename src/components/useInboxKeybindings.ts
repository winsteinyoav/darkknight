import { useEffect, useRef } from "react";

export interface UseInboxKeybindingsOptions {
  hasActivePhoto: boolean;
  isBurstItem: boolean;
  onKeep: () => void;
  onDiscard: () => void;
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
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const cur = optsRef.current;
      const key = e.key.toLowerCase();

      if (e.key === " ") {
        if (!cur.hasActivePhoto) return;
        if (target?.closest('button, a, [role="button"], [role="tab"]')) return;
        if (e.repeat) return;
        e.preventDefault();
        cur.onKeep();
      } else if (key === "p" && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onKeep();
      } else if (key === "x" && cur.hasActivePhoto) {
        if (e.repeat) return;
        e.preventDefault();
        cur.onDiscard();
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
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", clearBefore);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", clearBefore);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, []);
}
