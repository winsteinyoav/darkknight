import { useSyncExternalStore } from "react";
import {
  EditSettings,
  PhotoRecord,
  clampEditSettings,
  createDefaultEditSettings,
  hasEdits,
} from "../types/darkknight";
import {
  AutoEnhanceResult,
  AutoStyle,
  computeDeepAutoEnhance,
} from "../engine/sceneAutoEnhance";
import { computeAutoBwMix } from "../engine/autoBwMix";
import { detectHorizonAngle } from "../engine/autoStraighten";
import { isJsdomEnv } from "../engine/previewImageCache";
import { decodeDataUrlToSmallRgba } from "./backend/browserExport";
import type { BackendService } from "./backend/types";

export type InboxAutoLook = "balanced" | "natural" | "vivid" | "filmic" | "bw";

export const INBOX_AUTO_LOOKS: ReadonlyArray<{
  key: InboxAutoLook;
  label: string;
}> = [
  { key: "balanced", label: "Balanced" },
  { key: "natural", label: "Natural" },
  { key: "vivid", label: "Vivid" },
  { key: "filmic", label: "Filmic" },
  { key: "bw", label: "B&W" },
];

const HANDLED_STORAGE_KEY = "dk_triage_auto_enhanced_v1";
const APPLIED_LOOK_MAP_KEY = "dk_triage_auto_look_map_v1";
const PREFERRED_LOOK_KEY = "dk_preferred_auto_look_v1";
const BURST_SENSITIVITY_KEY = "dk_burst_sensitivity_v1";
const HIGHLIGHT_BLINKIES_KEY = "dk_review_highlight_blinkies_v1";
const MAX_TRACKED_IDS = 4000;

export type BurstSensitivity = "strict" | "balanced" | "loose";

export const BURST_SENSITIVITY_OPTIONS: ReadonlyArray<{
  key: BurstSensitivity;
  label: string;
  maxHamming: number;
  desc: string;
}> = [
  { key: "strict", label: "Strict", maxHamming: 6, desc: "Groups only near-identical rapid bursts and exact duplicates." },
  { key: "balanced", label: "Balanced", maxHamming: 10, desc: "Groups typical camera bursts and close handheld retakes." },
  { key: "loose", label: "Loose", maxHamming: 14, desc: "Groups slightly reframed shots of the same subject or scene." },
];

const burstSensListeners = new Set<() => void>();
let burstSensCache: BurstSensitivity | null = null;

export function getBurstSensitivity(): BurstSensitivity {
  if (burstSensCache) return burstSensCache;
  try {
    const raw =
      typeof localStorage !== "undefined" ? localStorage.getItem(BURST_SENSITIVITY_KEY) : null;
    if (raw === "strict" || raw === "balanced" || raw === "loose") {
      burstSensCache = raw;
      return raw;
    }
  } catch {
    // ignore
  }
  return "balanced";
}

export function setBurstSensitivity(sens: BurstSensitivity): void {
  burstSensCache = sens;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(BURST_SENSITIVITY_KEY, sens);
    }
  } catch {
    // ignore
  }
  for (const fn of burstSensListeners) fn();
}

export function burstSensitivityToMaxHamming(sens: BurstSensitivity): number {
  return BURST_SENSITIVITY_OPTIONS.find((o) => o.key === sens)?.maxHamming ?? 10;
}

function subscribeBurstSens(fn: () => void): () => void {
  burstSensListeners.add(fn);
  return () => burstSensListeners.delete(fn);
}

export function useBurstSensitivity(): BurstSensitivity {
  return useSyncExternalStore(subscribeBurstSens, getBurstSensitivity, getBurstSensitivity);
}

const highlightBlinkiesListeners = new Set<() => void>();
let highlightBlinkiesCache: boolean | null = null;

export function getHighlightBlinkiesEnabled(): boolean {
  if (highlightBlinkiesCache !== null) return highlightBlinkiesCache;
  try {
    const raw =
      typeof localStorage !== "undefined" ? localStorage.getItem(HIGHLIGHT_BLINKIES_KEY) : null;
    if (raw === "0" || raw === "false") {
      highlightBlinkiesCache = false;
      return false;
    }
    if (raw === "1" || raw === "true") {
      highlightBlinkiesCache = true;
      return true;
    }
  } catch {
    // ignore
  }
  return true;
}

export function setHighlightBlinkiesEnabled(enabled: boolean): void {
  highlightBlinkiesCache = enabled;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(HIGHLIGHT_BLINKIES_KEY, enabled ? "1" : "0");
    }
  } catch {
    // ignore
  }
  for (const fn of highlightBlinkiesListeners) fn();
}

function subscribeHighlightBlinkies(fn: () => void): () => void {
  highlightBlinkiesListeners.add(fn);
  return () => highlightBlinkiesListeners.delete(fn);
}

export function useHighlightBlinkies(): boolean {
  return useSyncExternalStore(
    subscribeHighlightBlinkies,
    getHighlightBlinkiesEnabled,
    getHighlightBlinkiesEnabled
  );
}

interface AppliedLookEntry {
  look: InboxAutoLook;
  /** Compact tone/color fingerprint so manual edits in Develop are detected and never overwritten. */
  fp: string;
}

const lookPrefListeners = new Set<() => void>();
let preferredLookCache: InboxAutoLook | null = null;

function isValidInboxLook(raw: unknown): raw is InboxAutoLook {
  return (
    raw === "balanced" ||
    raw === "natural" ||
    raw === "vivid" ||
    raw === "filmic" ||
    raw === "bw"
  );
}

export function getPreferredAutoLook(): InboxAutoLook {
  if (preferredLookCache) return preferredLookCache;
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(PREFERRED_LOOK_KEY)
        : null;
    if (isValidInboxLook(raw)) {
      preferredLookCache = raw;
      return raw;
    }
  } catch {
    // ignore
  }
  return "balanced";
}

export function setPreferredAutoLook(look: InboxAutoLook): void {
  preferredLookCache = look;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREFERRED_LOOK_KEY, look);
    }
  } catch {
    // ignore
  }
  for (const fn of lookPrefListeners) fn();
}

function subscribeLookPref(fn: () => void): () => void {
  lookPrefListeners.add(fn);
  return () => lookPrefListeners.delete(fn);
}

export function usePreferredAutoLook(): InboxAutoLook {
  return useSyncExternalStore(subscribeLookPref, getPreferredAutoLook, getPreferredAutoLook);
}

export interface TriageAutoEnhanceStatus {
  active: boolean;
  completed: number;
  total: number;
}

let status: TriageAutoEnhanceStatus = { active: false, completed: 0, total: 0 };
const listeners = new Set<() => void>();
const inFlightIds = new Map<string, symbol>();
let handledCache: Set<string> | null = null;
let appliedLookCache: Map<string, AppliedLookEntry> | null = null;
let queueChain: Promise<void> = Promise.resolve();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistIdleId: number | null = null;
let persistDirty = false;
let persistLifecycleBound = false;

type WindowWithIdle = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

function emit(): void {
  for (const fn of listeners) fn();
}

function computeToneColorFingerprint(edits: EditSettings): string {
  const d = createDefaultEditSettings();
  const stripped = {
    ...edits,
    cropX: d.cropX,
    cropY: d.cropY,
    cropW: d.cropW,
    cropH: d.cropH,
    straighten: d.straighten,
    rotation: d.rotation,
    flipH: d.flipH,
    flipV: d.flipV,
  };
  const s = JSON.stringify(stripped);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36);
}

function loadHandledSet(): Set<string> {
  if (handledCache) return handledCache;
  const set = new Set<string>();
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(HANDLED_STORAGE_KEY)
        : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === "string" && id.length > 0) set.add(id);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  handledCache = set;
  return set;
}

function loadAppliedLookMap(): Map<string, AppliedLookEntry> {
  if (appliedLookCache) return appliedLookCache;
  const map = new Map<string, AppliedLookEntry>();
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(APPLIED_LOOK_MAP_KEY)
        : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, AppliedLookEntry>;
      if (parsed && typeof parsed === "object") {
        for (const [id, entry] of Object.entries(parsed)) {
          if (id && entry && isValidInboxLook(entry.look) && typeof entry.fp === "string") {
            map.set(id, { look: entry.look, fp: entry.fp });
          }
        }
      }
    }
  } catch {
    // ignore
  }
  appliedLookCache = map;
  return map;
}

function cancelScheduledHandledPersist(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (persistIdleId !== null && typeof window !== "undefined") {
    (window as WindowWithIdle).cancelIdleCallback?.(persistIdleId);
    persistIdleId = null;
  }
}

function bindHandledPersistLifecycleOnce(): void {
  if (persistLifecycleBound || typeof window === "undefined" || isJsdomEnv()) return;
  persistLifecycleBound = true;
  const onLifecycleFlush = () => {
    if (persistDirty) flushHandledSetNow();
  };
  window.addEventListener("pagehide", onLifecycleFlush);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && persistDirty) flushHandledSetNow();
    });
  }
}

export function flushHandledSetNow(): void {
  cancelScheduledHandledPersist();
  persistDirty = false;
  try {
    if (typeof localStorage === "undefined") return;
    if (handledCache) {
      const arr = Array.from(handledCache);
      const trimmed =
        arr.length > MAX_TRACKED_IDS ? arr.slice(arr.length - MAX_TRACKED_IDS) : arr;
      localStorage.setItem(HANDLED_STORAGE_KEY, JSON.stringify(trimmed));
    }
    if (appliedLookCache) {
      const entries = Array.from(appliedLookCache.entries());
      const trimmed =
        entries.length > MAX_TRACKED_IDS
          ? entries.slice(entries.length - MAX_TRACKED_IDS)
          : entries;
      localStorage.setItem(APPLIED_LOOK_MAP_KEY, JSON.stringify(Object.fromEntries(trimmed)));
    }
  } catch {
    // ignore quota errors
  }
}

function schedulePersistHandledSet(): void {
  persistDirty = true;
  bindHandledPersistLifecycleOnce();
  if (persistTimer !== null || persistIdleId !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const ric =
      typeof window !== "undefined" && !isJsdomEnv()
        ? (window as WindowWithIdle).requestIdleCallback
        : undefined;
    if (typeof ric === "function") {
      persistIdleId = ric(
        () => {
          persistIdleId = null;
          if (persistDirty) flushHandledSetNow();
        },
        { timeout: 1000 }
      );
    } else {
      flushHandledSetNow();
    }
  }, 250);
}

export function isAutoEnhanceHandled(photoId: string): boolean {
  return loadHandledSet().has(photoId);
}

/**
 * Records which Auto-Polish look produced a photo's current tone/color edits so switching
 * Pipeline Stage 2 styles can cleanly re-polish auto-graded photos without touching manual edits.
 */
export function recordAppliedAutoLook(
  photoId: string,
  look: InboxAutoLook | null,
  edits?: EditSettings
): void {
  if (!photoId) return;
  const map = loadAppliedLookMap();
  if (!look || !edits) {
    if (map.delete(photoId)) schedulePersistHandledSet();
    return;
  }
  map.set(photoId, { look, fp: computeToneColorFingerprint(edits) });
  schedulePersistHandledSet();
}

/**
 * Returns the exact Auto-Polish look currently active on `photo`, or `null` if untouched
 * or manually customized in Develop. Never fabricates a look from `defaultLook`.
 */
export function getAppliedAutoLook(photo: PhotoRecord | null | undefined): InboxAutoLook | null {
  if (!photo) return null;
  if (!hasToneOrColorEdits(photo.edits)) return null;
  const entry = loadAppliedLookMap().get(photo.id);
  if (entry && entry.fp === computeToneColorFingerprint(photo.edits)) {
    return entry.look;
  }
  if (photo.edits.bwEnabled) return "bw";
  return null;
}

/**
 * Returns true if this photo is safe to re-polish when the user switches the Pipeline Stage 2
 * Auto-Polish Look (either untouched, or its current edits match our recorded auto-polish pass).
 */
export function isPhotoEligibleForLookReapply(photo: PhotoRecord, nextLook: InboxAutoLook): boolean {
  if (photo.flag !== "none") return false;
  if (!hasToneOrColorEdits(photo.edits)) return true;
  const entry = loadAppliedLookMap().get(photo.id);
  if (!entry) return false;
  if (entry.fp !== computeToneColorFingerprint(photo.edits)) return false;
  return entry.look !== nextLook;
}

/**
 * Records that a photo has been auto-enhanced (or intentionally reset/edited by the user)
 * so the pre-filtration queue never overwrites manual decisions.
 */
export function markAutoEnhanceHandled(photoId: string): void {
  if (!photoId) return;
  const set = loadHandledSet();
  if (!set.has(photoId)) {
    set.add(photoId);
    schedulePersistHandledSet();
  }
}

export function resetTriageAutoEnhanceStateForTests(): void {
  cancelScheduledHandledPersist();
  persistDirty = false;
  handledCache = new Set<string>();
  appliedLookCache = new Map<string, AppliedLookEntry>();
  preferredLookCache = null;
  burstSensCache = null;
  inFlightIds.clear();
  queueChain = Promise.resolve();
  status = { active: false, completed: 0, total: 0 };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(HANDLED_STORAGE_KEY);
      localStorage.removeItem(APPLIED_LOOK_MAP_KEY);
      localStorage.removeItem(PREFERRED_LOOK_KEY);
      localStorage.removeItem(BURST_SENSITIVITY_KEY);
    }
  } catch {
    // ignore
  }
  emit();
  for (const fn of lookPrefListeners) fn();
  for (const fn of burstSensListeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot(): TriageAutoEnhanceStatus {
  return status;
}

export function useTriageAutoEnhanceStatus(): TriageAutoEnhanceStatus {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Returns true if the photo has tone/color/effect edits (excluding crop/straighten/
 * rotation/flip geometry) so 1-tap Level never masquerades as Auto-Enhance and toggling
 * Auto off never wipes user leveling/crop.
 */
export function hasToneOrColorEdits(edits: EditSettings): boolean {
  const d = createDefaultEditSettings();
  return hasEdits({
    ...edits,
    cropX: d.cropX,
    cropY: d.cropY,
    cropW: d.cropW,
    cropH: d.cropH,
    straighten: d.straighten,
    rotation: d.rotation,
    flipH: d.flipH,
    flipV: d.flipV,
  });
}

function preserveGeometryFields(source: EditSettings, target: EditSettings): EditSettings {
  return {
    ...target,
    cropX: source.cropX,
    cropY: source.cropY,
    cropW: source.cropW,
    cropH: source.cropH,
    straighten: source.straighten,
    rotation: source.rotation,
    flipH: source.flipH,
    flipV: source.flipV,
  };
}

function clampVal(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/**
 * Shapes scene-adaptive Auto-Enhance edits into 5 unmistakably distinct, photographer-grade
 * Pipeline Looks while preserving optical safety guards (highlights, skin tones, snow, night).
 */
export function shapeInboxLookEdits(
  result: AutoEnhanceResult,
  look: InboxAutoLook,
  rgba?: Uint8ClampedArray,
  width = 0,
  height = 0
): EditSettings {
  const e = result.edits;
  const m = result.metrics;
  const isMono = result.scene === "monochrome";
  const isNight = result.scene === "night";
  const isHighKey = m.p50 > 0.65 && m.clipHighRatio < 0.14;
  const hasSkin = m.skinFraction > 0.08;
  const noisy = m.estimatedNoise > 0.032;

  if (look === "natural") {
    return clampEditSettings({
      ...e,
      bwEnabled: false,
      contrast: clampVal(Math.max(e.contrast, isNight ? 2 : 5), -15, 24),
      curveLights: isHighKey ? 2 : 5,
      curveDarks: isNight ? 0 : -4,
      vibrance: isMono || m.meanSat >= 0.48 ? 0 : clampVal(Math.max(e.vibrance, 6), 0, 20),
      clarity: 0,
      dehaze: 0,
    });
  }

  if (look === "balanced") {
    return clampEditSettings({
      ...e,
      bwEnabled: false,
      contrast: clampVal(Math.max(e.contrast + 6, isNight ? 4 : isHighKey ? 6 : 12), -12, 32),
      highlights: clampVal(Math.min(e.highlights, m.p95 > 0.78 ? -14 : e.highlights), -75, 20),
      shadows: clampVal(Math.max(e.shadows, !isNight && !noisy && m.p05 < 0.18 ? 14 : e.shadows), -20, 52),
      whites: clampVal(Math.max(e.whites, !isHighKey && m.p99 < 0.94 ? 8 : e.whites), -25, 35),
      blacks: clampVal(Math.min(e.blacks, !isNight && !isHighKey && m.p01 > 0.02 ? -6 : e.blacks), -40, 20),
      curveLights: isHighKey ? 4 : 10,
      curveDarks: isNight ? -2 : -9,
      vibrance:
        isMono || m.meanSat >= 0.50
          ? 0
          : clampVal(Math.max(e.vibrance + 6, hasSkin ? 10 : 14), 0, hasSkin ? 20 : 28),
      clarity: isNight || noisy ? 0 : clampVal(Math.max(e.clarity, hasSkin ? 2 : 7), 0, hasSkin ? 3 : 16),
    });
  }

  if (look === "vivid") {
    const satBoost = isMono || m.meanSat >= 0.50 ? 0 : hasSkin ? 5 : 11;
    const vibFloor = isMono || m.meanSat >= 0.52 ? 0 : hasSkin ? 15 : 22;
    return clampEditSettings({
      ...e,
      bwEnabled: false,
      contrast: clampVal(Math.max(e.contrast + 12, isNight ? 10 : 20), -10, 42),
      highlights: clampVal(Math.min(e.highlights - 8, -10), -80, 10),
      shadows: clampVal(e.shadows + (isNight || noisy ? 0 : 10), -15, 58),
      whites: clampVal(e.whites + (isHighKey ? 0 : 10), -20, 40),
      blacks: clampVal(e.blacks - (isHighKey ? 2 : 10), -42, 12),
      curveHighlights: -6,
      curveLights: isHighKey ? 6 : 16,
      curveDarks: isNight ? -4 : -14,
      curveShadows: -4,
      vibrance: isMono || m.meanSat >= 0.52 ? 0 : clampVal(Math.max(e.vibrance + 12, vibFloor), 0, hasSkin ? 22 : 36),
      saturation: satBoost,
      clarity: isNight || noisy ? 0 : clampVal(Math.max(e.clarity + 6, hasSkin ? 3 : 12), 0, hasSkin ? 3 : 22),
      dehaze:
        isNight || isHighKey || noisy || hasSkin
          ? 0
          : clampVal(Math.max(e.dehaze + 5, 8), 0, 16),
    });
  }

  if (look === "filmic") {
    return clampEditSettings({
      ...e,
      bwEnabled: false,
      temperature: isMono ? 0 : clampVal(Math.min(isHighKey ? 8 : 45, e.temperature + 10), -40, 45),
      tint: isMono ? 0 : clampVal(e.tint + 3, -30, 30),
      contrast: clampVal(Math.max(e.contrast + 6, 10), -10, 30),
      highlights: clampVal(Math.min(e.highlights - 16, -18), -85, 0),
      blacks: clampVal(Math.max(e.blacks + 8, 8), -12, 22),
      curveHighlights: -16,
      curveLights: 8,
      curveDarks: -10,
      curveShadows: 14,
      vibrance: isMono ? 0 : clampVal(Math.min(e.vibrance, 8), 0, 12),
      saturation: isMono ? 0 : -8,
      clarity: isNight || noisy ? 0 : clampVal(Math.min(e.clarity, 3), 0, 4),
      dehaze: 0,
      splitShadowHue: 212,
      splitShadowSat: isMono ? 0 : 18,
      splitHighlightHue: 38,
      splitHighlightSat: isMono ? 0 : 16,
      splitBalance: 10,
      splitBlending: 55,
      vignette: -16,
    });
  }

  // "bw": High-acutance Leica-style obsidian monochrome (built on balanced, never filmic's lifted toe!)
  const bwMix =
    rgba && width >= 8 && height >= 8 ? computeAutoBwMix(rgba, width, height) : e.bwMix;
  return clampEditSettings({
    ...e,
    bwEnabled: true,
    bwMix,
    saturation: 0,
    vibrance: 0,
    contrast: clampVal(Math.max(e.contrast + 22, 24), 12, 52),
    whites: clampVal(Math.max(e.whites + 10, 10), -15, 42),
    blacks: clampVal(Math.min(e.blacks - 10, -10), -42, 8),
    curveLights: 14,
    curveDarks: -14,
    curveShadows: -4,
    clarity: isNight || noisy ? 0 : clampVal(Math.max(e.clarity + 12, 14), 0, 28),
    dehaze: isNight || isHighKey || noisy ? 0 : clampVal(Math.max(e.dehaze, 6), 0, 14),
    vignette: -14,
  });
}

/**
 * Computes tasteful, non-destructive scene-adaptive Auto-Enhance edits for a single photo
 * from a small 160x120 thumbnail RGBA buffer (~76 KB RAM — iPhone-safe!).
 */
export async function computePhotoAutoEnhanceEdits(
  photo: PhotoRecord,
  backend: BackendService,
  cachedThumbUrl?: string | null,
  look?: InboxAutoLook
): Promise<EditSettings | null> {
  if (typeof document === "undefined" || isJsdomEnv()) return null;
  let dataUrl = cachedThumbUrl?.trim() || "";
  if (!dataUrl || /^data:image\/svg\+xml/i.test(dataUrl)) {
    try {
      const resp = await backend.getPhotoThumbnail(photo.id);
      dataUrl = resp?.dataUrl?.trim() || "";
    } catch {
      return null;
    }
  }
  if (!dataUrl || /^data:image\/svg\+xml/i.test(dataUrl)) return null;
  let decoded = await decodeDataUrlToSmallRgba(dataUrl, 160);
  if (!decoded || decoded.width < 8 || decoded.height < 8) {
    // Fallback to preview URL if thumbnail failed transiently
    try {
      const prev = await backend.getPhotoPreview(photo.id);
      if (prev?.dataUrl && prev.dataUrl !== dataUrl) {
        decoded = await decodeDataUrlToSmallRgba(prev.dataUrl, 160);
      }
    } catch {
      // ignore
    }
  }
  if (!decoded || decoded.width < 8 || decoded.height < 8) return null;
  const chosenLook = look ?? getPreferredAutoLook();
  const baseStyle: AutoStyle = chosenLook === "bw" ? "balanced" : chosenLook;
  const baseEdits = preserveGeometryFields(photo.edits, createDefaultEditSettings());
  const result = computeDeepAutoEnhance(
    decoded.rgba,
    decoded.width,
    decoded.height,
    baseEdits,
    baseStyle
  );
  return shapeInboxLookEdits(result, chosenLook, decoded.rgba, decoded.width, decoded.height);
}

/**
 * Enqueues all unedited, not-yet-processed photos for serialized background Auto-Enhance
 * prior to filtration. Re-checks live handled/edits status right before decoding & writing
 * so manual edits or Auto toggles are NEVER overwritten.
 */
export function enqueuePreFiltrationAutoEnhance(params: {
  photos: readonly PhotoRecord[];
  priorityPhotoIds?: readonly string[];
  backend: BackendService;
  getCachedThumbUrl?: (photoId: string) => string | null;
  getLatestPhoto?: (photoId: string) => PhotoRecord | null;
  onPhotoEnhanced: (updated: PhotoRecord) => void;
  signal?: AbortSignal;
}): void {
  if (typeof document === "undefined" || isJsdomEnv()) return;
  if (params.signal?.aborted) return;
  const handled = loadHandledSet();
  const priorityRank = new Map<string, number>();
  if (params.priorityPhotoIds) {
    params.priorityPhotoIds.forEach((id, idx) => {
      if (!priorityRank.has(id)) priorityRank.set(id, idx);
    });
  }
  const candidates = params.photos
    .filter(
      (p) =>
        p.flag !== "reject" &&
        !handled.has(p.id) &&
        !inFlightIds.has(p.id) &&
        !hasToneOrColorEdits(p.edits)
    )
    .sort((a, b) => {
      const ra = priorityRank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = priorityRank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  if (candidates.length === 0) return;

  const batchToken = Symbol("autoEnhanceBatch");
  for (const p of candidates) inFlightIds.set(p.id, batchToken);
  status = {
    active: true,
    completed: status.active ? status.completed : 0,
    total: (status.active ? status.total : 0) + candidates.length,
  };
  emit();

  // Release ONLY this batch's entries on abort so a newer mount's Batch #2 is never wiped!
  const onAbort = () => {
    for (const p of candidates) {
      if (inFlightIds.get(p.id) === batchToken) inFlightIds.delete(p.id);
    }
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });

  queueChain = queueChain
    .then(async () => {
      for (const snapshot of candidates) {
        let skipped = false;
        try {
          if (params.signal?.aborted) {
            skipped = true;
            continue;
          }
          // Re-check live state before decoding so discarded photos & manual edits win
          const live = params.getLatestPhoto?.(snapshot.id) ?? snapshot;
          if (
            live.flag === "reject" ||
            isAutoEnhanceHandled(snapshot.id) ||
            hasToneOrColorEdits(live.edits)
          ) {
            skipped = true;
            continue;
          }

          const chosenLook = getPreferredAutoLook();
          const enhanced = await computePhotoAutoEnhanceEdits(
            live,
            params.backend,
            params.getCachedThumbUrl?.(snapshot.id),
            chosenLook
          );
          if (params.signal?.aborted) {
            skipped = true;
            continue;
          }
          // Never permanently blacklist a photo if thumbnail decode transiently returned null
          if (!enhanced) {
            skipped = true;
            continue;
          }

          // Re-check live state right before persisting
          const liveAfter = params.getLatestPhoto?.(snapshot.id) ?? live;
          if (
            liveAfter.flag === "reject" ||
            isAutoEnhanceHandled(snapshot.id) ||
            hasToneOrColorEdits(liveAfter.edits)
          ) {
            skipped = true;
            continue;
          }

          markAutoEnhanceHandled(snapshot.id);
          if (hasToneOrColorEdits(enhanced)) {
            const merged = preserveGeometryFields(liveAfter.edits, enhanced);
            recordAppliedAutoLook(snapshot.id, chosenLook, merged);
            const updated = await params.backend.updatePhotoEdits(
              snapshot.id,
              merged
            );
            // Always patch root CatalogProvider when DB write succeeded so UI & DB stay in sync
            params.onPhotoEnhanced(updated);
          }
        } catch {
          // Transient error: allow retry on next pass instead of permanently blacklisting
          skipped = true;
        } finally {
          const owned = inFlightIds.get(snapshot.id) === batchToken;
          if (owned) inFlightIds.delete(snapshot.id);
          if (skipped) {
            status = {
              active: inFlightIds.size > 0,
              completed: status.completed,
              total: Math.max(status.completed, status.total - 1),
            };
          } else {
            status = {
              active: inFlightIds.size > 0,
              completed: status.completed + 1,
              total: status.total,
            };
          }
          if (!status.active) {
            status = { active: false, completed: 0, total: 0 };
          }
          emit();
        }
        // Yield to UI/WebGL main thread between background photos so swiping stays locked at 60fps
        await new Promise<void>((r) => {
          const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
          if (typeof ric === "function") ric(() => r(), { timeout: 32 });
          else setTimeout(r, 8);
        });
      }
      params.signal?.removeEventListener("abort", onAbort);
      schedulePersistHandledSet();
      if (inFlightIds.size === 0 && status.active) {
        status = { active: false, completed: 0, total: 0 };
        emit();
      }
    })
    .catch(() => {
      params.signal?.removeEventListener("abort", onAbort);
      inFlightIds.clear();
      status = { active: false, completed: 0, total: 0 };
      emit();
    });
}

let reapplyGeneration = 0;

/**
 * Re-applies a newly selected Pipeline Stage 2 Auto-Polish Look to all unreviewed (`flag === "none"`)
 * photos that are untouched or were auto-polished by a previous look — NEVER overwriting manual
 * Develop edits or photos the user explicitly toggled Auto-Off on.
 * Returns the number of eligible pending photos queued.
 */
export function reapplyAutoLookToPendingPhotos(params: {
  photos: readonly PhotoRecord[];
  look: InboxAutoLook;
  priorityPhotoId?: string | null;
  backend: BackendService;
  getCachedThumbUrl?: (photoId: string) => string | null;
  getLatestPhoto?: (photoId: string) => PhotoRecord | null;
  onPhotoEnhanced: (updated: PhotoRecord) => void;
}): number {
  if (typeof document === "undefined" || isJsdomEnv()) return 0;
  const { photos, look, priorityPhotoId, backend, getCachedThumbUrl, getLatestPhoto, onPhotoEnhanced } = params;
  const candidates = photos
    .filter((p) => isPhotoEligibleForLookReapply(p, look))
    .sort((a, b) => {
      if (priorityPhotoId && a.id === priorityPhotoId) return -1;
      if (priorityPhotoId && b.id === priorityPhotoId) return 1;
      return 0;
    });
  if (candidates.length === 0) return 0;

  const gen = ++reapplyGeneration;
  const batchToken = Symbol("reapplyLookBatch");
  for (const p of candidates) inFlightIds.set(p.id, batchToken);
  status = { active: true, completed: 0, total: candidates.length };
  emit();

  queueChain = queueChain
    .then(async () => {
      for (const snapshot of candidates) {
        let skipped = false;
        try {
          if (gen !== reapplyGeneration) {
            skipped = true;
            continue;
          }
          const live = getLatestPhoto?.(snapshot.id) ?? snapshot;
          if (!isPhotoEligibleForLookReapply(live, look)) {
            skipped = true;
            continue;
          }
          const enhanced = await computePhotoAutoEnhanceEdits(
            live,
            backend,
            getCachedThumbUrl?.(snapshot.id),
            look
          );
          if (gen !== reapplyGeneration || !enhanced) {
            skipped = true;
            continue;
          }
          const liveAfter = getLatestPhoto?.(snapshot.id) ?? live;
          if (!isPhotoEligibleForLookReapply(liveAfter, look)) {
            skipped = true;
            continue;
          }
          markAutoEnhanceHandled(snapshot.id);
          const merged = preserveGeometryFields(liveAfter.edits, enhanced);
          recordAppliedAutoLook(snapshot.id, look, merged);
          const updated = await backend.updatePhotoEdits(snapshot.id, merged);
          onPhotoEnhanced(updated);
        } catch {
          skipped = true;
        } finally {
          if (inFlightIds.get(snapshot.id) === batchToken) inFlightIds.delete(snapshot.id);
          if (skipped) {
            status = {
              active: inFlightIds.size > 0,
              completed: status.completed,
              total: Math.max(status.completed, status.total - 1),
            };
          } else {
            status = {
              active: inFlightIds.size > 0,
              completed: status.completed + 1,
              total: status.total,
            };
          }
          if (!status.active) status = { active: false, completed: 0, total: 0 };
          emit();
        }
        await new Promise<void>((r) => setTimeout(r, 4));
      }
      schedulePersistHandledSet();
      if (inFlightIds.size === 0 && status.active) {
        status = { active: false, completed: 0, total: 0 };
        emit();
      }
    })
    .catch(() => {
      inFlightIds.clear();
      status = { active: false, completed: 0, total: 0 };
      emit();
    });

  return candidates.length;
}

/**
 * 1-tap Auto-Enhance On/Off helper for the active Inbox photo.
 */
export async function togglePhotoAutoEnhance(params: {
  photo: PhotoRecord;
  backend: BackendService;
  cachedThumbUrl?: string | null;
  look?: InboxAutoLook;
  onUpdated: (updated: PhotoRecord) => void;
}): Promise<"applied" | "reset" | "skipped"> {
  const { photo, backend, cachedThumbUrl, look, onUpdated } = params;
  markAutoEnhanceHandled(photo.id);
  if (hasToneOrColorEdits(photo.edits)) {
    const resetEdits = preserveGeometryFields(
      photo.edits,
      createDefaultEditSettings()
    );
    recordAppliedAutoLook(photo.id, null);
    flushHandledSetNow();
    const updated = await backend.updatePhotoEdits(photo.id, resetEdits);
    onUpdated(updated);
    return "reset";
  }
  const chosenLook = look ?? getPreferredAutoLook();
  const enhanced = await computePhotoAutoEnhanceEdits(
    photo,
    backend,
    cachedThumbUrl,
    chosenLook
  );
  if (!enhanced) return "skipped";
  const merged = preserveGeometryFields(photo.edits, enhanced);
  recordAppliedAutoLook(photo.id, chosenLook, merged);
  flushHandledSetNow();
  const updated = await backend.updatePhotoEdits(photo.id, merged);
  onUpdated(updated);
  return "applied";
}

/**
 * 1-tap Look Pill switch directly in Inbox (Balanced / Natural / Vivid / Filmic / B&W).
 * Preserves crop/leveling and persists your preferred default look for future imports.
 */
export async function applyInboxAutoLook(params: {
  photo: PhotoRecord;
  look: InboxAutoLook;
  backend: BackendService;
  cachedThumbUrl?: string | null;
  onUpdated: (updated: PhotoRecord) => void;
}): Promise<boolean> {
  const { photo, look, backend, cachedThumbUrl, onUpdated } = params;
  markAutoEnhanceHandled(photo.id);
  const enhanced = await computePhotoAutoEnhanceEdits(
    photo,
    backend,
    cachedThumbUrl,
    look
  );
  if (!enhanced) return false;
  setPreferredAutoLook(look);
  const merged = preserveGeometryFields(photo.edits, enhanced);
  recordAppliedAutoLook(photo.id, look, merged);
  flushHandledSetNow();
  const updated = await backend.updatePhotoEdits(photo.id, merged);
  onUpdated(updated);
  return true;
}

/**
 * 1-tap Auto-Level right in Inbox (<4ms horizon detection) with toggle-back to 0°.
 * Never marks tone Auto-Enhance as handled so leveling stays orthogonal to tone/look.
 */
export async function toggleInboxAutoLevel(params: {
  photo: PhotoRecord;
  backend: BackendService;
  cachedThumbUrl?: string | null;
  onUpdated: (updated: PhotoRecord) => void;
}): Promise<{ state: "leveled" | "reset" | "already-level"; angleDeg: number }> {
  const { photo, backend, cachedThumbUrl, onUpdated } = params;
  if (Math.abs(photo.edits.straighten) > 0.05) {
    const updated = await backend.updatePhotoEdits(photo.id, {
      ...photo.edits,
      straighten: 0,
    });
    onUpdated(updated);
    return { state: "reset", angleDeg: 0 };
  }
  let dataUrl = cachedThumbUrl?.trim() || "";
  if ((!dataUrl || /^data:image\/svg\+xml/i.test(dataUrl)) && typeof document !== "undefined" && !isJsdomEnv()) {
    try {
      const resp = await backend.getPhotoThumbnail(photo.id);
      dataUrl = resp?.dataUrl?.trim() || "";
    } catch {
      return { state: "already-level", angleDeg: 0 };
    }
  }
  if (!dataUrl || /^data:image\/svg\+xml/i.test(dataUrl)) return { state: "already-level", angleDeg: 0 };
  const decoded = await decodeDataUrlToSmallRgba(dataUrl, 160);
  if (!decoded || decoded.width < 12 || decoded.height < 12) {
    return { state: "already-level", angleDeg: 0 };
  }
  const detected = detectHorizonAngle(decoded.rgba, decoded.width, decoded.height);
  if (Math.abs(detected.angleDeg) < 0.25) {
    return { state: "already-level", angleDeg: 0 };
  }
  const updated = await backend.updatePhotoEdits(photo.id, {
    ...photo.edits,
    straighten: detected.angleDeg,
  });
  onUpdated(updated);
  return { state: "leveled", angleDeg: detected.angleDeg };
}
