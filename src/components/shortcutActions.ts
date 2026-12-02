import type { DarkKnightContextValue } from "../store/useDarkKnightStore";
import type { EditSettings } from "../types/darkknight";
import {
  peekGlobalRedo,
  peekGlobalUndo,
  redoGlobal,
  undoGlobal,
} from "../engine/globalUndoStack";
import { isBrushMask, stepBrushRadius } from "./brushPaintHelper";

const RANGE_PASSTHROUGH_KEYS = new Set([
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
]);
const INTERACTIVE_FOCUS_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="slider"], [tabindex="0"]';
const PANEL_TAB_ALLOWED_SELECTOR =
  '[data-testid="app-shell"], .develop-stage-viewport, .loupe-stage, .center-stage';

export function canTabTogglePanels(): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return true;
  if (!(active instanceof HTMLElement)) return false;
  if (active.matches(INTERACTIVE_FOCUS_SELECTOR)) return false;
  return active.matches(PANEL_TAB_ALLOWED_SELECTOR);
}

export function shouldIgnoreShortcut(target: EventTarget | null, key: string): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT") {
    const inputType = (target as HTMLInputElement).type.toLowerCase();
    return inputType === "range" ? RANGE_PASSTHROUGH_KEYS.has(key) : true;
  }
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export type ShortcutDispatchContext = Pick<
  DarkKnightContextValue,
  | "activeModule" | "libraryView" | "selectedPhotoId" | "selectedPhoto" | "compareCandidateId"
  | "cropMode" | "maskMode" | "activeMaskId"
  | "spotMode" | "activeSpotId" | "autoAdvance" | "clipboard" | "gridColumnCount"
  | "setActiveModule" | "setLibraryView" | "enterCompareView" | "enterSurveyView"
  | "cycleCompareCandidate" | "selectAllPhotos" | "createVirtualCopy" | "setFlag"
  | "setRating" | "toggleColorLabel" | "toggleShowBefore" | "toggleSplitView"
  | "toggleCropMode" | "toggleMaskMode" | "toggleMaskOverlay" | "addMask"
  | "toggleSpotMode" | "deleteSpot" | "toggleWbPickerMode" | "toggleReferenceView"
  | "toggleAutoAdvance" | "toggleLeftPanel" | "toggleRightPanel" | "toggleBothPanels"
  | "toggleSoloStage" | "rotate90CW" | "rotate90CCW" | "toggleZoomFit100"
  | "toggleClippingOverlays" | "toggleSoftProofMode" | "selectRelativePhoto"
  | "openExportModal" | "openCopySettingsModal" | "openSyncSettingsModal"
  | "openEnhanceModal" | "applyAutoEnhance" | "pasteSettings" | "undo" | "redo"
> & Partial<Pick<DarkKnightContextValue, "canUndo" | "canRedo" | "updateEditPatch" | "cycleLightsOut" | "toggleStackSelected" | "showToast" | "spotToolDefaults" | "setSpotToolDefaults">>;

function isBrushMaskActive(ctx: ShortcutDispatchContext): boolean {
  const masks = ctx.selectedPhoto?.edits?.masks;
  if (!ctx.maskMode || !ctx.activeMaskId || !masks) return false;
  const active = masks.find((m) => m.id === ctx.activeMaskId);
  return isBrushMask(active);
}

/** Handles Ctrl/Cmd modified shortcuts. Returns true if consumed. */
export function handleModifiedShortcut(
  e: KeyboardEvent,
  ctx: ShortcutDispatchContext
): boolean {
  const key = e.key;
  const lower = key.toLowerCase();
  if (!(e.ctrlKey || e.metaKey)) return false;

  if (e.shiftKey && lower === "e") {
    if (ctx.selectedPhotoId) { e.preventDefault(); ctx.openExportModal(); }
    return true;
  }
  if (e.shiftKey && lower === "i") {
    if (ctx.selectedPhotoId) { e.preventDefault(); ctx.openEnhanceModal(); }
    return true;
  }
  if (e.shiftKey && lower === "c") {
    if (ctx.selectedPhotoId) { e.preventDefault(); ctx.openCopySettingsModal(); }
    return true;
  }
  if (e.shiftKey && lower === "v") {
    if (ctx.selectedPhotoId && ctx.clipboard) { e.preventDefault(); ctx.pasteSettings(); }
    return true;
  }
  if (e.shiftKey && lower === "s") {
    if (ctx.selectedPhotoId) { e.preventDefault(); ctx.openSyncSettingsModal(); }
    return true;
  }
  if ((e.shiftKey && lower === "z") || (!e.shiftKey && lower === "y")) {
    e.preventDefault();
    if (ctx.activeModule === "develop" && ctx.selectedPhotoId) {
      if (ctx.redo() !== false) return true;
    }
    const topRedo = peekGlobalRedo();
    if (topRedo) {
      void redoGlobal()
        .then((res) => {
          if (res) ctx.showToast?.(`Redid: ${res.label}`, undefined, "info");
        })
        .catch((err) => {
          ctx.showToast?.("Redo failed", err instanceof Error ? err.message : String(err), "error");
        });
    }
    return true;
  }
  if (!e.shiftKey && lower === "z") {
    e.preventDefault();
    if (ctx.activeModule === "develop" && ctx.selectedPhotoId) {
      if (ctx.undo() !== false) return true;
    }
    const topUndo = peekGlobalUndo();
    if (topUndo) {
      void undoGlobal()
        .then((res) => {
          if (res) ctx.showToast?.(`Undid: ${res.label}`, undefined, "info");
        })
        .catch((err) => {
          ctx.showToast?.("Undo failed", err instanceof Error ? err.message : String(err), "error");
        });
    }
    return true;
  }
  if (!e.shiftKey && !e.altKey && (key === "'" || e.code === "Quote")) {
    if (ctx.selectedPhotoId) { e.preventDefault(); void ctx.createVirtualCopy(); }
    return true;
  }
  if (!e.shiftKey && !e.altKey && lower === "g") {
    e.preventDefault();
    void ctx.toggleStackSelected?.();
    return true;
  }
  if (!e.shiftKey && !e.altKey && lower === "a") {
    if (ctx.activeModule === "library" && ctx.libraryView === "grid") {
      e.preventDefault();
      ctx.selectAllPhotos();
    }
    return true;
  }
  return false;
}

/** Handles unmodified (and Shift-only) single-key darkroom hotkeys. */
export function handleSingleKeyShortcut(
  e: KeyboardEvent,
  ctx: ShortcutDispatchContext
): void {
  const key = e.key;
  const lower = key.toLowerCase();
  const isCompareView = ctx.activeModule === "library" && ctx.libraryView === "compare";
  const cullTargetId = isCompareView
    ? (ctx.compareCandidateId ?? ctx.selectedPhotoId)
    : ctx.selectedPhotoId;

  const triggerAutoAdvance = () => {
    if (!ctx.autoAdvance) return;
    if (isCompareView) ctx.cycleCompareCandidate(1);
    else ctx.selectRelativePhoto(1);
  };

  if (key === "CapsLock") { e.preventDefault(); ctx.toggleAutoAdvance(); return; }
  if (key === "F7" && !e.shiftKey) { e.preventDefault(); ctx.toggleLeftPanel(); return; }
  if (key === "F8" && !e.shiftKey) { e.preventDefault(); ctx.toggleRightPanel(); return; }
  if (key === "Tab") {
    if (canTabTogglePanels()) {
      e.preventDefault();
      if (e.shiftKey) ctx.toggleSoloStage();
      else ctx.toggleBothPanels();
    }
    return;
  }

  const inDevelop = ctx.activeModule === "develop" && Boolean(ctx.selectedPhotoId);
  const inDevelopNoCrop = inDevelop && !ctx.cropMode;

  switch (lower) {
    case "a":
      if (e.shiftKey && inDevelopNoCrop) { e.preventDefault(); ctx.applyAutoEnhance(); }
      break;
    case "g": e.preventDefault(); ctx.setLibraryView("grid"); break;
    case "e": e.preventDefault(); ctx.setLibraryView("loupe"); break;
    case "c": e.preventDefault(); ctx.enterCompareView(); break;
    case "n": e.preventDefault(); ctx.enterSurveyView(); break;
    case "d": e.preventDefault(); ctx.setActiveModule("develop"); break;
    case "l": e.preventDefault(); ctx.cycleLightsOut?.(e.shiftKey ? -1 : 1); break;
    case "p":
      if (cullTargetId) { e.preventDefault(); void ctx.setFlag("pick", cullTargetId); triggerAutoAdvance(); }
      break;
    case "x":
      if (cullTargetId) { e.preventDefault(); void ctx.setFlag("reject", cullTargetId); triggerAutoAdvance(); }
      break;
    case "u":
      if (cullTargetId) { e.preventDefault(); void ctx.setFlag("none", cullTargetId); triggerAutoAdvance(); }
      break;
    case "0": case "1": case "2": case "3": case "4": case "5":
      if (cullTargetId) { e.preventDefault(); void ctx.setRating(Number(lower), cullTargetId); triggerAutoAdvance(); }
      break;
    case "6": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("red", cullTargetId); } break;
    case "7": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("yellow", cullTargetId); } break;
    case "8": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("green", cullTargetId); } break;
    case "9": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("blue", cullTargetId); } break;
    case "\\": if (inDevelopNoCrop) { e.preventDefault(); ctx.toggleShowBefore(); } break;
    case "y": if (inDevelopNoCrop) { e.preventDefault(); ctx.toggleSplitView(); } break;
    case "r":
      if (inDevelop) {
        e.preventDefault();
        if (e.shiftKey) ctx.toggleReferenceView();
        else ctx.toggleCropMode();
      }
      break;
    case "w": if (inDevelopNoCrop) { e.preventDefault(); ctx.toggleWbPickerMode(); } break;
    case "v":
      if (inDevelop && !e.shiftKey) {
        e.preventDefault();
        const bwEnabled = Boolean(
          (ctx.selectedPhoto?.edits as { bwEnabled?: boolean } | undefined)?.bwEnabled
        );
        ctx.updateEditPatch?.(
          { bwEnabled: !bwEnabled } as Partial<EditSettings>,
          "Toggle Black & White",
          true
        );
      }
      break;
    case "]":
      if (inDevelop) {
        e.preventDefault();
        if (isBrushMaskActive(ctx)) stepBrushRadius(1);
        else if (ctx.spotMode && ctx.spotToolDefaults && ctx.setSpotToolDefaults) {
          ctx.setSpotToolDefaults({ radius: Math.min(0.15, +(ctx.spotToolDefaults.radius + 0.006).toFixed(3)) });
        } else ctx.rotate90CW();
      }
      break;
    case "[":
      if (inDevelop) {
        e.preventDefault();
        if (isBrushMaskActive(ctx)) stepBrushRadius(-1);
        else if (ctx.spotMode && ctx.spotToolDefaults && ctx.setSpotToolDefaults) {
          ctx.setSpotToolDefaults({ radius: Math.max(0.005, +(ctx.spotToolDefaults.radius - 0.006).toFixed(3)) });
        } else ctx.rotate90CCW();
      }
      break;
    case "k":
      if (inDevelop) {
        e.preventDefault();
        ctx.addMask("brush" as Parameters<typeof ctx.addMask>[0]);
      }
      break;
    case "z": if (inDevelopNoCrop) { e.preventDefault(); ctx.toggleZoomFit100(); } break;
    case "j": if (inDevelop) { e.preventDefault(); ctx.toggleClippingOverlays(); } break;
    case "s": if (e.shiftKey && inDevelopNoCrop) { e.preventDefault(); ctx.toggleSoftProofMode(); } break;
    case "m":
      if (inDevelop) {
        e.preventDefault();
        if (e.shiftKey) ctx.addMask("radial");
        else ctx.toggleMaskMode();
      }
      break;
    case "o": if (inDevelopNoCrop) { e.preventDefault(); ctx.toggleMaskOverlay(); } break;
    case "q": if (inDevelop) { e.preventDefault(); ctx.toggleSpotMode(); } break;
    case "delete":
    case "backspace":
      if (ctx.activeModule === "develop" && ctx.spotMode && ctx.activeSpotId) {
        e.preventDefault();
        ctx.deleteSpot(ctx.activeSpotId);
      }
      break;
    case "arrowright":
      e.preventDefault();
      if (isCompareView) ctx.cycleCompareCandidate(1);
      else ctx.selectRelativePhoto(1);
      break;
    case "arrowleft":
      e.preventDefault();
      if (isCompareView) ctx.cycleCompareCandidate(-1);
      else ctx.selectRelativePhoto(-1);
      break;
    case "arrowdown":
      if (ctx.activeModule === "library" && ctx.libraryView === "grid") {
        e.preventDefault();
        ctx.selectRelativePhoto(Math.max(1, ctx.gridColumnCount));
      }
      break;
    case "arrowup":
      if (ctx.activeModule === "library" && ctx.libraryView === "grid") {
        e.preventDefault();
        ctx.selectRelativePhoto(-Math.max(1, ctx.gridColumnCount));
      }
      break;
    default:
      break;
  }
}
