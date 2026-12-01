import {
  BeforeAfterMode,
  MaskLayer,
  SpotRemoval,
  ZoomLevel,
} from "../types/darkknight";
import { DetailLoupeCenter, SpotToolDefaults, StoreBridge } from "./storeTypes";

export const ZERO_PAN_OFFSET: Readonly<{ x: number; y: number }> = Object.freeze({
  x: 0,
  y: 0,
});

export const DEFAULT_LOUPE_CENTER: Readonly<DetailLoupeCenter> = Object.freeze({
  x: 0.5,
  y: 0.5,
});

export const MIN_SPLIT_POSITION = 0.05;
export const MAX_SPLIT_POSITION = 0.95;

const VALID_NUMERIC_ZOOMS: readonly (0.5 | 1 | 2)[] = [0.5, 1, 2];

/** Clamps Before/After split divider position to `[0.05, 0.95]`. */
export function clampSplitPosition(pos: number): number {
  if (!Number.isFinite(pos)) return 0.5;
  return Math.max(MIN_SPLIT_POSITION, Math.min(MAX_SPLIT_POSITION, pos));
}

/** Validates/normalizes a ZoomLevel to `"fit" | 0.5 | 1 | 2`. */
export function clampZoom(level: ZoomLevel | number): ZoomLevel {
  if (level === "fit") return "fit";
  if (typeof level !== "number" || !Number.isFinite(level)) return "fit";
  let best: 0.5 | 1 | 2 = 1;
  let bestDiff = Infinity;
  for (const candidate of VALID_NUMERIC_ZOOMS) {
    const diff = Math.abs(level - candidate);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
}

/** Toggles between `"fit"` and `1` (100% 1:1). */
export function computeNextZoomToggle(current: ZoomLevel): ZoomLevel {
  return current === "fit" ? 1 : "fit";
}

/** Rounds and optionally clamps a viewport pan offset to finite integer CSS pixels. */
export function clampPanOffset(
  offset: { x: number; y: number },
  maxX?: number,
  maxY?: number
): { x: number; y: number } {
  let x = Number.isFinite(offset.x) ? Math.round(offset.x) : 0;
  let y = Number.isFinite(offset.y) ? Math.round(offset.y) : 0;
  if (typeof maxX === "number" && Number.isFinite(maxX) && maxX >= 0) {
    const limX = Math.round(maxX);
    x = Math.max(-limX, Math.min(limX, x));
  }
  if (typeof maxY === "number" && Number.isFinite(maxY) && maxY >= 0) {
    const limY = Math.round(maxY);
    y = Math.max(-limY, Math.min(limY, y));
  }
  return { x, y };
}

/** Clamps normalized 1:1 Detail Loupe center coordinates to `[0, 1]`. */
export function clampDetailLoupeCenter(
  center: DetailLoupeCenter
): DetailLoupeCenter {
  return {
    x: Number.isFinite(center.x) ? Math.max(0, Math.min(1, center.x)) : 0.5,
    y: Number.isFinite(center.y) ? Math.max(0, Math.min(1, center.y)) : 0.5,
  };
}

/** Computes next sanitized Spot Heal/Clone tool defaults. */
export function computeNextSpotDefaults(
  prev: SpotToolDefaults,
  patch: Partial<SpotToolDefaults>
): SpotToolDefaults {
  return {
    mode:
      patch.mode === "clone"
        ? "clone"
        : patch.mode === "heal"
          ? "heal"
          : prev.mode,
    radius:
      typeof patch.radius === "number" && Number.isFinite(patch.radius)
        ? Math.min(0.15, Math.max(0.005, patch.radius))
        : prev.radius,
    feather:
      typeof patch.feather === "number" && Number.isFinite(patch.feather)
        ? Math.min(100, Math.max(0, patch.feather))
        : prev.feather,
    opacity:
      typeof patch.opacity === "number" && Number.isFinite(patch.opacity)
        ? Math.min(100, Math.max(1, patch.opacity))
        : prev.opacity,
  };
}

/**
 * Reconciles active mask ID against the current mask list.
 * Keeps `currentId` if still present; otherwise selects `"first"` or `"last"` fallback.
 */
export function reconcileActiveMaskId(
  currentId: string | null,
  masks: readonly Pick<MaskLayer, "id">[],
  fallback: "first" | "last" = "first"
): string | null {
  if (masks.length === 0) return null;
  if (currentId !== null && masks.some((m) => m.id === currentId)) {
    return currentId;
  }
  return fallback === "last" ? masks[masks.length - 1].id : masks[0].id;
}

/**
 * Reconciles active spot ID against the current spot removal list.
 * Keeps `currentId` if still present; otherwise selects `"first"` or `"last"` fallback.
 */
export function reconcileActiveSpotId(
  currentId: string | null,
  spots: readonly Pick<SpotRemoval, "id">[],
  fallback: "first" | "last" = "first"
): string | null {
  if (spots.length === 0) return null;
  if (currentId !== null && spots.some((s) => s.id === currentId)) {
    return currentId;
  }
  return fallback === "last" ? spots[spots.length - 1].id : spots[0].id;
}

/** Picks a valid reference photo ID when entering Reference View. */
export function resolveReferencePhotoId(
  currentRefId: string | null,
  selectedId: string,
  orderedPhotoIds: readonly string[],
  exists: (id: string) => boolean
): string {
  if (currentRefId !== null && exists(currentRefId)) {
    return currentRefId;
  }
  return orderedPhotoIds.find((id) => id !== selectedId) ?? selectedId;
}

/** Pure toggle for `BeforeAfterMode` (`"before"` or `"split"`). */
export function computeNextBeforeAfterMode(
  prev: BeforeAfterMode,
  target: "before" | "split"
): BeforeAfterMode {
  return prev === target ? "off" : target;
}

/** Pure immutable toggle of a member inside a `ReadonlySet`. */
export function toggleSetMember<T>(
  prev: ReadonlySet<T>,
  member: T
): ReadonlySet<T> {
  const next = new Set(prev);
  if (next.has(member)) {
    next.delete(member);
  } else {
    next.add(member);
  }
  return next;
}

export type ViewportBridgeHooks = Pick<
  StoreBridge,
  | "resetViewportForNavigation"
  | "resetBeforeAfterMode"
  | "syncActiveMaskForPhoto"
  | "reconcileMaskSelection"
  | "clearMaskState"
  | "activateMask"
  | "exitCropModeIfActive"
  | "isCropModeActive"
  | "getActiveMaskId"
  | "syncActiveSpotForPhoto"
  | "reconcileSpotSelection"
  | "clearSpotState"
  | "activateSpot"
  | "exitSpotModeIfActive"
  | "getActiveSpotId"
  | "getSpotToolDefaults"
  | "exitWbPickerModeIfActive"
  | "exitReferenceViewIfActive"
>;

/** Assigns all viewport cross-slice hooks onto the shared mutable `StoreBridge`. */
export function attachViewportBridgeHooks(
  bridge: StoreBridge,
  hooks: ViewportBridgeHooks
): void {
  Object.assign(bridge, hooks);
}
