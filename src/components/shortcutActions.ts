import type { DarkKnightContextValue } from "../store/useDarkKnightStore";
import type { EditSettings, PhotoRecord } from "../types/darkknight";
import {
  peekGlobalRedo,
  peekGlobalUndo,
  redoGlobal,
  undoGlobal,
} from "../engine/globalUndoStack";
import { parsePhotoTimestampMs } from "../engine/triageQueue";
import {
  enqueueApprovedPhoto,
  getOutboxSnapshot,
  reconcileOutboxPhotoEdits,
  removeOutboxItem,
} from "../services/outboxStore";
import {
  stageForCleanupTrash,
  unstageFromCleanupTrash,
} from "../services/cleanupTrashStore";
import { isBrushMask, stepBrushRadius } from "./brushPaintHelper";
import { cycleCropGuideMode, triggerCropAspectFlip } from "./CropOverlayGuides";
import {
  setSideBySideBeforeAfter,
  toggleSideBySideBeforeAfter,
} from "./DevelopStageOverlays";
import { stepBrushFeather, toggleOverlayPinsHidden } from "./MaskCanvasOverlay";
import { saveInboxResumePhotoId } from "./useInboxBackgroundCache";

const HOLD_PEEK_THRESHOLD_MS = 220;
let backslashHoldCleanup: (() => void) | null = null;

const INBOX_RESUME_ANCHOR_KEY = "dk_inbox_resume_anchor_v1";

/**
 * Strict chronological ASC comparator matching Review (`triageQueue.ts`):
 * capture timestamp ascending (unknown timestamp 0 last), then filename (lowercase), then photo ID.
 */
export function comparePhotosChronologicalAsc(a: PhotoRecord, b: PhotoRecord): number {
  const tsA = parsePhotoTimestampMs(a);
  const tsB = parsePhotoTimestampMs(b);
  if (tsA !== tsB) {
    if (tsA === 0) return 1;
    if (tsB === 0) return -1;
    return tsA - tsB;
  }
  const nameCmp = a.fileName.toLowerCase().localeCompare(b.fileName.toLowerCase());
  if (nameCmp !== 0) return nameCmp;
  return a.id.localeCompare(b.id);
}

/** Returns a new array sorted in Review's strict chronological ASC order. */
export function sortPhotosChronologicalAsc(photos: readonly PhotoRecord[]): PhotoRecord[] {
  return [...photos].sort(comparePhotosChronologicalAsc);
}

/** Keeps Review's resume photo ID and chronological anchor in sync when returning from Develop. */
export function syncInboxResumeForPhoto(
  photoId: string,
  photo?: PhotoRecord | null
): void {
  saveInboxResumePhotoId(photoId);
  try {
    if (photo && typeof localStorage !== "undefined") {
      localStorage.setItem(
        INBOX_RESUME_ANCHOR_KEY,
        JSON.stringify({
          photoId: photo.id,
          sortTimestampMs: parsePhotoTimestampMs(photo),
          sortKey: photo.fileName.toLowerCase(),
        })
      );
    }
  } catch {
    // ignore storage errors
  }
}

/**
 * Flushes pending Develop edits, reconciles Outbox for kept picks, updates Inbox resume
 * position when returning to Review, and transitions to `targetModule`.
 */
export async function reconcileAndLeaveDevelop(
  targetModule: "inbox" | "library" | "pipeline",
  opts: {
    selectedPhotoId: string | null;
    selectedPhoto: PhotoRecord | null;
    flushPendingEdits?: (photoId?: string) => Promise<void>;
    findPhotoById?: (photoId: string | null) => PhotoRecord | null;
    setActiveModule: (mod: "inbox" | "library" | "pipeline") => void;
  }
): Promise<void> {
  const { selectedPhotoId, selectedPhoto, flushPendingEdits, findPhotoById, setActiveModule } = opts;
  if (selectedPhotoId) {
    try {
      await flushPendingEdits?.(selectedPhotoId);
    } catch {
      // Best-effort flush; never trap the user inside Develop
    }
    const fresh = findPhotoById?.(selectedPhotoId) ?? selectedPhoto;
    if (fresh && fresh.flag === "pick") {
      reconcileOutboxPhotoEdits(fresh);
    }
    if (targetModule === "inbox") {
      syncInboxResumeForPhoto(selectedPhotoId, fresh);
    }
  }
  setActiveModule(targetModule);
}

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
> & Partial<Pick<DarkKnightContextValue, "photos" | "selectPhoto" | "canUndo" | "canRedo" | "updateEditPatch" | "cycleLightsOut" | "toggleStackSelected" | "showToast" | "spotToolDefaults" | "setSpotToolDefaults" | "setShowBefore">> & {
  pastePreviousEdits?: (sourcePhotoId?: string) => boolean;
  flushPendingEdits?: (photoId?: string) => Promise<void>;
  findPhotoById?: (photoId: string | null) => PhotoRecord | null;
  onLeaveDevelop?: (targetModule: "inbox" | "library") => void | Promise<void>;
};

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
  if (e.altKey && !e.shiftKey && lower === "v") {
    if (ctx.selectedPhotoId) {
      e.preventDefault();
      ctx.pastePreviousEdits?.();
    }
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
  // Output (library), Pipeline, and Inbox do not accept Develop/legacy-grid single-key shortcuts
  if (
    ctx.activeModule === "library" ||
    ctx.activeModule === "pipeline" ||
    ctx.activeModule === "inbox"
  ) {
    return;
  }

  const key = e.key;
  const lower = key.toLowerCase();
  const cullTargetId = ctx.selectedPhotoId;

  const stepDevelopPhoto = (delta: number) => {
    if (ctx.photos && ctx.selectPhoto) {
      const ordered = sortPhotosChronologicalAsc(ctx.photos);
      if (ordered.length === 0) return;
      const curIdx = ordered.findIndex((p) => p.id === ctx.selectedPhotoId);
      if (curIdx === -1) {
        ctx.selectPhoto(ordered[0].id);
        return;
      }
      const nextIdx = Math.max(0, Math.min(ordered.length - 1, curIdx + delta));
      if (nextIdx !== curIdx) ctx.selectPhoto(ordered[nextIdx].id);
      return;
    }
    ctx.selectRelativePhoto(delta);
  };

  const triggerAutoAdvance = () => {
    if (!ctx.autoAdvance) return;
    stepDevelopPhoto(1);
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
    case "g":
      e.preventDefault();
      if (ctx.activeModule === "develop" && ctx.onLeaveDevelop) {
        void ctx.onLeaveDevelop("library");
      } else {
        ctx.setLibraryView("grid");
      }
      break;
    case "e": e.preventDefault(); ctx.setLibraryView("loupe"); break;
    case "c": e.preventDefault(); ctx.enterCompareView(); break;
    case "n": e.preventDefault(); ctx.enterSurveyView(); break;
    case "d": e.preventDefault(); ctx.setActiveModule("develop"); break;
    case "l": e.preventDefault(); ctx.cycleLightsOut?.(e.shiftKey ? -1 : 1); break;
    case "p":
      if (cullTargetId) {
        e.preventDefault();
        const targetId = cullTargetId;
        const targetPhoto =
          (ctx.selectedPhoto?.id === targetId ? ctx.selectedPhoto : null) ??
          ctx.findPhotoById?.(targetId) ??
          ctx.photos?.find((p) => p.id === targetId) ??
          null;
        const wasPick = targetPhoto?.flag === "pick";
        void Promise.resolve(ctx.setFlag("pick", targetId))
          .then(async () => {
            if (ctx.activeModule !== "develop" || wasPick) return;
            try {
              await ctx.flushPendingEdits?.(targetId);
            } catch {
              // best-effort flush before enqueueing to Outbox
            }
            const fresh = ctx.findPhotoById?.(targetId) ?? targetPhoto;
            unstageFromCleanupTrash([targetId]);
            if (fresh) {
              enqueueApprovedPhoto({ ...fresh, flag: "pick" });
            }
          })
          .catch(() => {});
        triggerAutoAdvance();
      }
      break;
    case "x":
      if (inDevelop && ctx.cropMode) {
        e.preventDefault();
        triggerCropAspectFlip();
        break;
      }
      if (cullTargetId) {
        e.preventDefault();
        const targetId = cullTargetId;
        void Promise.resolve(ctx.setFlag("reject", targetId))
          .then(() => {
            if (ctx.activeModule !== "develop") return;
            const existing = getOutboxSnapshot().byPhotoId.get(targetId);
            if (existing && existing.status !== "delivered") {
              removeOutboxItem(targetId);
            }
            stageForCleanupTrash([targetId]);
          })
          .catch(() => {});
        triggerAutoAdvance();
      }
      break;
    case "u":
      if (cullTargetId) {
        e.preventDefault();
        const targetId = cullTargetId;
        void Promise.resolve(ctx.setFlag("none", targetId))
          .then(() => {
            if (ctx.activeModule !== "develop") return;
            const existing = getOutboxSnapshot().byPhotoId.get(targetId);
            if (existing && existing.status !== "delivered") {
              removeOutboxItem(targetId);
            }
            unstageFromCleanupTrash([targetId]);
          })
          .catch(() => {});
        triggerAutoAdvance();
      }
      break;
    case "0": case "1": case "2": case "3": case "4": case "5":
      if (cullTargetId) { e.preventDefault(); void ctx.setRating(Number(lower), cullTargetId); triggerAutoAdvance(); }
      break;
    case "6": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("red", cullTargetId); } break;
    case "7": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("yellow", cullTargetId); } break;
    case "8": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("green", cullTargetId); } break;
    case "9": if (cullTargetId) { e.preventDefault(); void ctx.toggleColorLabel("blue", cullTargetId); } break;
    case "\\":
      if (inDevelopNoCrop) {
        e.preventDefault();
        if (e.repeat) break;
        setSideBySideBeforeAfter(false);
        backslashHoldCleanup?.();
        const downAt = Date.now();
        const toggleFn = ctx.toggleShowBefore;
        toggleFn();
        if (typeof window !== "undefined") {
          const cleanup = () => {
            window.removeEventListener("keyup", onKeyUp);
            window.removeEventListener("blur", onBlur);
            if (backslashHoldCleanup === cleanup) backslashHoldCleanup = null;
          };
          const onKeyUp = (upEvent: KeyboardEvent) => {
            if (upEvent.key !== "\\" && upEvent.code !== "Backslash") return;
            cleanup();
            if (Date.now() - downAt > HOLD_PEEK_THRESHOLD_MS) {
              toggleFn();
            }
          };
          const onBlur = () => {
            cleanup();
            if (Date.now() - downAt > HOLD_PEEK_THRESHOLD_MS) {
              toggleFn();
            }
          };
          backslashHoldCleanup = cleanup;
          window.addEventListener("keyup", onKeyUp);
          window.addEventListener("blur", onBlur);
        }
      }
      break;
    case "h":
      if (inDevelopNoCrop) {
        e.preventDefault();
        toggleOverlayPinsHidden();
      }
      break;
    case "y":
      if (inDevelopNoCrop) {
        e.preventDefault();
        if (e.shiftKey) {
          const next = toggleSideBySideBeforeAfter();
          if (next) ctx.setShowBefore?.(false);
        } else {
          setSideBySideBeforeAfter(false);
          ctx.toggleSplitView();
        }
      }
      break;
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
    case "}":
    case "]":
      if (inDevelop) {
        e.preventDefault();
        const isShiftBracket = e.shiftKey || key === "}";
        if (isShiftBracket && isBrushMaskActive(ctx)) {
          stepBrushFeather(10);
        } else if (isShiftBracket && ctx.spotMode && ctx.spotToolDefaults && ctx.setSpotToolDefaults) {
          ctx.setSpotToolDefaults({ feather: Math.min(100, Math.round(ctx.spotToolDefaults.feather + 10)) });
        } else if (isBrushMaskActive(ctx)) {
          stepBrushRadius(1);
        } else if (ctx.spotMode && ctx.spotToolDefaults && ctx.setSpotToolDefaults) {
          ctx.setSpotToolDefaults({ radius: Math.min(0.15, +(ctx.spotToolDefaults.radius + 0.006).toFixed(3)) });
        } else {
          ctx.rotate90CW();
        }
      }
      break;
    case "{":
    case "[":
      if (inDevelop) {
        e.preventDefault();
        const isShiftBracket = e.shiftKey || key === "{";
        if (isShiftBracket && isBrushMaskActive(ctx)) {
          stepBrushFeather(-10);
        } else if (isShiftBracket && ctx.spotMode && ctx.spotToolDefaults && ctx.setSpotToolDefaults) {
          ctx.setSpotToolDefaults({ feather: Math.max(0, Math.round(ctx.spotToolDefaults.feather - 10)) });
        } else if (isBrushMaskActive(ctx)) {
          stepBrushRadius(-1);
        } else if (ctx.spotMode && ctx.spotToolDefaults && ctx.setSpotToolDefaults) {
          ctx.setSpotToolDefaults({ radius: Math.max(0.005, +(ctx.spotToolDefaults.radius - 0.006).toFixed(3)) });
        } else {
          ctx.rotate90CCW();
        }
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
    case "o":
      if (inDevelop) {
        e.preventDefault();
        if (ctx.cropMode) cycleCropGuideMode();
        else ctx.toggleMaskOverlay();
      }
      break;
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
      stepDevelopPhoto(1);
      break;
    case "arrowleft":
      e.preventDefault();
      stepDevelopPhoto(-1);
      break;
    default:
      break;
  }
}
