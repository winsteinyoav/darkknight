import { useEffect, useRef } from "react";
import {
  useCatalog,
  useDevelop,
  useUi,
  useViewport,
} from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { useCloudPublish } from "../store/CloudPublishContext";
import {
  handleModifiedShortcut,
  handleSingleKeyShortcut,
  reconcileAndLeaveDevelop,
  shouldIgnoreShortcut,
} from "./shortcutActions";

/**
 * Global keyboard manager implementing Sprint 01–10 & Deepening D1–D13 shortcuts verbatim.
 * Ignores shortcuts inside text inputs, textareas, and selects except Escape.
 */
export function useKeyboardShortcuts(): void {
  const ui = useUi();
  const viewport = useViewport();
  const catalog = useCatalog();
  const develop = useDevelop();
  const { bridgeRef } = useStoreInternals();
  const { publishModalOpen } = useCloudPublish();
  const leavingDevelopRef = useRef(false);
  const storeRef = useRef({
    ...ui,
    ...viewport,
    ...catalog,
    ...develop,
    selectedPhoto: develop.selectedPhoto,
    publishModalOpen,
  });
  storeRef.current = {
    ...ui,
    ...viewport,
    ...catalog,
    ...develop,
    selectedPhoto: develop.selectedPhoto,
    publishModalOpen,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const ctx = storeRef.current;

      // Escape closes the topmost active modal, exits active tool modes, or blurs focused inputs
      if (e.key === "Escape") {
        if (ctx.shortcutsModalOpen) {
          e.preventDefault();
          ctx.closeShortcutsModal();
          return;
        }
        if (ctx.catalogBackupModalOpen) {
          e.preventDefault();
          ctx.setCatalogBackupModalOpen(false);
          return;
        }
        if (ctx.dateShiftModalOpen) {
          e.preventDefault();
          ctx.closeDateShiftModal();
          return;
        }
        if (ctx.duplicateModalOpen || ctx.publishModalOpen) {
          // DuplicateReviewModal & GooglePhotosPublishModal own Escape cleanly
          return;
        }
        if (ctx.contactSheetModalOpen) {
          e.preventDefault();
          ctx.closeContactSheetModal();
          return;
        }
        if (ctx.copySettingsModalOpen) {
          e.preventDefault();
          ctx.closeCopySettingsModal();
          return;
        }
        if (ctx.smartCollectionModalOpen) {
          e.preventDefault();
          ctx.closeSmartCollectionModal();
          return;
        }
        if (ctx.enhanceModalOpen) {
          e.preventDefault();
          ctx.closeEnhanceModal();
          return;
        }
        if (ctx.exportModalOpen) {
          e.preventDefault();
          ctx.closeExportModal();
          return;
        }
        if (ctx.removeModalPhotoId) {
          e.preventDefault();
          ctx.cancelRemovePhoto();
          return;
        }
        if (ctx.cropMode) {
          e.preventDefault();
          ctx.exitCropMode();
          return;
        }
        if (ctx.maskMode) {
          e.preventDefault();
          ctx.exitMaskMode();
          return;
        }
        if (ctx.spotMode) {
          e.preventDefault();
          ctx.exitSpotMode();
          return;
        }
        if (ctx.wbPickerMode) {
          e.preventDefault();
          ctx.exitWbPickerMode();
          return;
        }
        if (ctx.tatMode !== "off" || ctx.maskColorPickerActive) {
          return;
        }
        if (ctx.lightsOutMode !== "normal") {
          e.preventDefault();
          ctx.resetLightsOut();
          return;
        }
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        return;
      }

      // Allow '?' to toggle/close shortcuts modal when it's open
      if (ctx.shortcutsModalOpen) {
        if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          ctx.closeShortcutsModal();
        }
        return;
      }

      // Block shortcuts while any other modal or mobile drawer is open
      if (
        ctx.exportModalOpen ||
        ctx.removeModalPhotoId ||
        ctx.copySettingsModalOpen ||
        ctx.smartCollectionModalOpen ||
        ctx.enhanceModalOpen ||
        ctx.catalogBackupModalOpen ||
        ctx.dateShiftModalOpen ||
        ctx.duplicateModalOpen ||
        ctx.contactSheetModalOpen ||
        ctx.publishModalOpen ||
        Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))
      ) {
        return;
      }

      // Ignore inside text inputs, textareas, selects (and arrow keys on range sliders)
      if (shouldIgnoreShortcut(e.target, e.key)) return;

      const mod = e.ctrlKey || e.metaKey;

      // Enter confirms & exits Crop Mode
      if (e.key === "Enter" && !mod && !e.altKey) {
        if (ctx.cropMode) {
          e.preventDefault();
          ctx.exitCropMode();
          return;
        }
      }

      // Global '?' -> Toggle Keyboard Shortcuts Cheat Sheet Modal
      if (e.key === "?" && !mod && !e.altKey) {
        e.preventDefault();
        ctx.toggleShortcutsModal();
        return;
      }

      if (handleModifiedShortcut(e, ctx)) return;

      // Ignore other modified combos (Ctrl/Cmd/Alt)
      if (mod || e.altKey) return;

      // Ignore single-key darkroom/triage shortcuts while configuring the Pipeline
      if (ctx.activeModule === "pipeline") {
        return;
      }

      // In Inbox mode, InboxView owns Space/P/X/C/\/Arrows/D; allow G -> Picks & L -> Lights Out
      if (ctx.activeModule === "inbox") {
        const lower = e.key.toLowerCase();
        if (lower === "g") {
          e.preventDefault();
          ctx.setActiveModule("library");
        } else if (lower === "l") {
          e.preventDefault();
          ctx.cycleLightsOut(e.shiftKey ? -1 : 1);
        }
        return;
      }

      // In Output (library) mode, OutboxView is mounted; never allow ghost photo-mutating
      // or navigation shortcuts (x, p, u, 0-9, arrows, d, c, n, etc.) to fire silently.
      // Keep only safe non-mutating global shortcuts (I -> Review, L -> Lights Out, plus ? / Esc / Ctrl+K above).
      if (ctx.activeModule === "library") {
        const lower = e.key.toLowerCase();
        if (lower === "i") {
          e.preventDefault();
          ctx.setActiveModule("inbox");
        } else if (lower === "l") {
          e.preventDefault();
          ctx.cycleLightsOut(e.shiftKey ? -1 : 1);
        }
        return;
      }

      const leaveDevelop = (targetModule: "inbox" | "library") => {
        if (leavingDevelopRef.current) return;
        leavingDevelopRef.current = true;
        const latest = storeRef.current;
        void reconcileAndLeaveDevelop(targetModule, {
          selectedPhotoId: latest.selectedPhotoId,
          selectedPhoto: latest.selectedPhoto,
          flushPendingEdits: (id) => bridgeRef.current.flushPendingEdits(id),
          findPhotoById: (id) => bridgeRef.current.findPhotoById(id),
          setActiveModule: latest.setActiveModule,
        }).finally(() => {
          leavingDevelopRef.current = false;
        });
      };

      const lowerKey = e.key.toLowerCase();
      if (lowerKey === "i" && !ctx.cropMode) {
        e.preventDefault();
        if (ctx.activeModule === "develop") {
          leaveDevelop("inbox");
        } else {
          ctx.setActiveModule("inbox");
        }
        return;
      }

      if (lowerKey === "g" && ctx.activeModule === "develop") {
        e.preventDefault();
        leaveDevelop("library");
        return;
      }

      handleSingleKeyShortcut(e, {
        ...ctx,
        flushPendingEdits: (id) => bridgeRef.current.flushPendingEdits(id),
        findPhotoById: (id) => bridgeRef.current.findPhotoById(id),
        onLeaveDevelop: leaveDevelop,
      });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
