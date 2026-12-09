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
  computeIsoNoiseFloor,
} from "../engine/sceneAutoEnhance";
import { applyFullPipelineToRgba } from "../engine/colorPipeline";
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

function roundExposureStep(v: number): number {
  return Math.round(v * 20) / 20 || 0;
}

interface ClipCrushStats {
  blackChan: number;
  blackAny: number;
  blackLuma: number;
  whiteChan: number;
  whiteAny: number;
  whiteLuma: number;
}

function buildGuardSample(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): { buf: Uint8ClampedArray; w: number; h: number } {
  const total = width * height;
  const step = total <= 4800 ? 1 : Math.max(2, Math.ceil(Math.sqrt(total / 4800)));
  if (step === 1) {
    return { buf: rgba, w: width, h: height };
  }
  const sw = Math.max(8, Math.ceil(width / step));
  const sh = Math.max(8, Math.ceil(height / step));
  const buf = new Uint8ClampedArray(sw * sh * 4);
  for (let sy = 0; sy < sh; sy++) {
    const srcY = Math.min(height - 1, sy * step);
    const srcRow = srcY * width;
    const dstRow = sy * sw;
    for (let sx = 0; sx < sw; sx++) {
      const srcX = Math.min(width - 1, sx * step);
      const so = (srcRow + srcX) << 2;
      const doff = (dstRow + sx) << 2;
      buf[doff] = rgba[so];
      buf[doff + 1] = rgba[so + 1];
      buf[doff + 2] = rgba[so + 2];
      buf[doff + 3] = 255;
    }
  }
  return { buf, w: sw, h: sh };
}

function measureClipCrush(rgba: Uint8ClampedArray, pxCount: number): ClipCrushStats {
  let bChan = 0;
  let bAny = 0;
  let bLum = 0;
  let wChan = 0;
  let wAny = 0;
  let wLum = 0;
  const len = pxCount << 2;
  for (let i = 0; i < len; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    if (r <= 2) bChan++;
    if (g <= 2) bChan++;
    if (b <= 2) bChan++;
    if (r <= 2 || g <= 2 || b <= 2) bAny++;
    if (r >= 254) wChan++;
    if (g >= 254) wChan++;
    if (b >= 254) wChan++;
    if (r >= 254 || g >= 254 || b >= 254) wAny++;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum <= 2.0) bLum++;
    if (lum >= 254.0) wLum++;
  }
  const invPx = 1 / Math.max(1, pxCount);
  const invCh = 1 / Math.max(1, pxCount * 3);
  return {
    blackChan: bChan * invCh,
    blackAny: bAny * invPx,
    blackLuma: bLum * invPx,
    whiteChan: wChan * invCh,
    whiteAny: wAny * invPx,
    whiteLuma: wLum * invPx,
  };
}

/**
 * Post-shaping projection guard: validates shaped look edits through the real pipeline
 * on a fast sample buffer and pulls back aggressive tone/color sliders if newly crushed
 * blacks (<= 2) or newly blown highlights (>= 254) exceed safe optical budgets.
 */
export function guardAutoLookEditsAgainstClipAndCrush(
  edits: EditSettings,
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  opts: { isDarkOrSunset: boolean; isHighKey: boolean; isMono: boolean }
): EditSettings {
  if (width < 8 || height < 8 || rgba.length < width * height * 4) return edits;
  const sample = buildGuardSample(rgba, width, height);
  const pxCount = sample.w * sample.h;
  const base = measureClipCrush(sample.buf, pxCount);
  const blackBudget = opts.isDarkOrSunset ? 0.012 : 0.020;
  const whiteBudget = opts.isHighKey ? 0.0 : 0.008;

  const d = createDefaultEditSettings();
  const work: EditSettings = {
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
  const dst = new Uint8ClampedArray(sample.buf.length);

  for (let iter = 0; iter < 40; iter++) {
    applyFullPipelineToRgba(sample.buf, sample.w, sample.h, dst, sample.w, sample.h, work);
    const out = measureClipCrush(dst, pxCount);

    const newBlackChan = out.blackChan - base.blackChan;
    const newBlackAny = out.blackAny - base.blackAny;
    const newBlackLuma = out.blackLuma - base.blackLuma;
    const newBlack = Math.max(newBlackChan, newBlackAny, newBlackLuma);

    const newWhiteChan = out.whiteChan - base.whiteChan;
    const newWhiteAny = out.whiteAny - base.whiteAny;
    const newWhiteLuma = out.whiteLuma - base.whiteLuma;
    const newWhite = Math.max(newWhiteChan, newWhiteAny, newWhiteLuma);

    if (newBlack <= blackBudget && newWhite <= whiteBudget) break;

    let changed = false;

    if (newBlack > blackBudget) {
      const chromaBlackCrush = newBlackAny > newBlackLuma + 0.004;
      if (chromaBlackCrush && work.dehaze > 0) {
        work.dehaze = Math.max(0, work.dehaze - 3);
        changed = true;
      } else if (chromaBlackCrush && work.saturation > 1) {
        work.saturation = Math.max(1, work.saturation - 2);
        changed = true;
      } else if (chromaBlackCrush && work.vibrance > 0) {
        work.vibrance = Math.max(0, work.vibrance - 4);
        changed = true;
      } else if (work.curveShadows < 0) {
        work.curveShadows = Math.min(0, work.curveShadows + 2);
        changed = true;
      } else if (work.blacks < 0) {
        work.blacks = Math.min(0, work.blacks + 4);
        changed = true;
      } else if (work.dehaze > 0) {
        work.dehaze = Math.max(0, work.dehaze - 3);
        changed = true;
      } else if (work.curveDarks < 0) {
        work.curveDarks = Math.min(0, work.curveDarks + 3);
        changed = true;
      } else if (work.vignette < 0) {
        work.vignette = Math.min(0, work.vignette + 4);
        changed = true;
      } else if (work.saturation > 0) {
        work.saturation = Math.max(0, work.saturation - 2);
        changed = true;
      } else if (work.contrast > 0) {
        work.contrast = Math.max(0, work.contrast - 3);
        changed = true;
      } else if (work.clarity > 0) {
        work.clarity = Math.max(0, work.clarity - 3);
        changed = true;
      } else if (work.vibrance > 0) {
        work.vibrance = Math.max(0, work.vibrance - 4);
        changed = true;
      } else if (work.exposure < 0) {
        work.exposure = roundExposureStep(Math.min(0, work.exposure + 0.05));
        changed = true;
      } else if (work.shadows < 0) {
        work.shadows = Math.min(0, work.shadows + 4);
        changed = true;
      } else if (work.blacks < 16) {
        work.blacks = Math.min(16, work.blacks + 3);
        changed = true;
      } else if (!opts.isMono && (Math.abs(work.temperature) > 3 || Math.abs(work.tint) > 3)) {
        work.temperature = Math.trunc(work.temperature * 0.75);
        work.tint = Math.trunc(work.tint * 0.75);
        changed = true;
      }
    }

    if (newWhite > whiteBudget) {
      const chromaWhiteClip = newWhiteAny > newWhiteLuma + 0.003;
      if (chromaWhiteClip && work.dehaze > 0) {
        work.dehaze = Math.max(0, work.dehaze - 3);
        changed = true;
      } else if (chromaWhiteClip && work.saturation > 1) {
        work.saturation = Math.max(1, work.saturation - 2);
        changed = true;
      } else if (chromaWhiteClip && work.vibrance > 0) {
        work.vibrance = Math.max(0, work.vibrance - 4);
        changed = true;
      } else if (work.curveLights > 0) {
        work.curveLights = Math.max(0, work.curveLights - 3);
        changed = true;
      } else if (work.whites > 0) {
        work.whites = Math.max(0, work.whites - 4);
        changed = true;
      } else if (work.saturation > 0) {
        work.saturation = Math.max(0, work.saturation - 1);
        changed = true;
      } else if (work.clarity > 0) {
        work.clarity = Math.max(0, work.clarity - 3);
        changed = true;
      } else if (work.contrast > 4) {
        work.contrast = Math.max(4, work.contrast - 3);
        changed = true;
      } else if (work.highlights > -85) {
        work.highlights = Math.max(-85, work.highlights - 5);
        changed = true;
      } else if (work.curveHighlights > -25) {
        work.curveHighlights = Math.max(-25, work.curveHighlights - 3);
        changed = true;
      } else if (work.whites > -30) {
        work.whites = Math.max(-30, work.whites - 4);
        changed = true;
      } else if (work.exposure > -1.5) {
        work.exposure = roundExposureStep(work.exposure - 0.05);
        changed = true;
      }
    }

    if (!changed) break;
  }

  return clampEditSettings(preserveGeometryFields(edits, work));
}

/**
 * Shapes scene-adaptive Auto-Enhance edits into 5 unmistakably distinct, photographer-grade
 * Pipeline Looks while preserving optical safety guards (highlights, black-crush, high-ISO noise,
 * skin tones, snow, night, and monochrome neutrality).
 */
export function shapeInboxLookEdits(
  result: AutoEnhanceResult,
  look: InboxAutoLook,
  rgba?: Uint8ClampedArray,
  width = 0,
  height = 0,
  exifIso?: number | null
): EditSettings {
  const e = result.edits;
  const m = result.metrics;
  const effectiveNoise = Math.max(m.estimatedNoise, computeIsoNoiseFloor(exifIso));
  const isMono = result.scene === "monochrome" || (m.p90Sat < 0.09 && m.meanSat < 0.035);
  const isNight = result.scene === "night";
  const isSunset = result.scene === "sunset";
  const isHighKey = m.p50 > 0.65 && m.clipHighRatio < 0.14;
  const isDarkScene =
    isNight || m.p50 < 0.26 || (e.shadows >= 12 && e.blacks >= 0 && e.exposure >= 0);
  const hasSkin = m.skinFraction > 0.08;
  const noisy = effectiveNoise > 0.032;
  const veryNoisy = effectiveNoise >= 0.048;

  let shaped: EditSettings;

  if (look === "natural") {
    shaped = clampEditSettings({
      ...e,
      bwEnabled: false,
      temperature: isMono ? 0 : e.temperature,
      tint: isMono ? 0 : e.tint,
      contrast: veryNoisy
        ? clampVal(e.contrast, -15, 6)
        : isDarkScene
          ? clampVal(Math.max(e.contrast, isNight ? 2 : 4), -15, 12)
          : clampVal(Math.max(e.contrast, 5), -15, hasSkin ? 18 : 24),
      blacks:
        isDarkScene || veryNoisy
          ? clampVal(Math.max(e.blacks, 0), 0, 20)
          : hasSkin
            ? clampVal(e.blacks, -15, 20)
            : e.blacks,
      whites: isHighKey ? clampVal(Math.min(e.whites, 0), -25, 0) : e.whites,
      curveLights: isHighKey ? 0 : hasSkin ? 2 : 5,
      curveDarks: isDarkScene || veryNoisy ? 0 : hasSkin ? -2 : -4,
      vibrance:
        isMono || m.meanSat >= 0.48
          ? 0
          : clampVal(Math.max(e.vibrance, hasSkin ? 4 : 6), 0, hasSkin ? 8 : 20),
      saturation: 0,
      clarity: 0,
      dehaze: 0,
    });
  } else if (look === "balanced") {
    shaped = clampEditSettings({
      ...e,
      bwEnabled: false,
      temperature: isMono ? 0 : e.temperature,
      tint: isMono ? 0 : e.tint,
      contrast: veryNoisy
        ? clampVal(e.contrast, -12, 6)
        : isDarkScene
          ? clampVal(Math.max(e.contrast + (isNight ? 0 : 2), isNight ? 2 : 6), -12, 14)
          : noisy
            ? clampVal(Math.min(e.contrast + 3, 12), -12, 12)
            : isMono
              ? clampVal(Math.max(e.contrast + 4, 8), -12, 16)
              : hasSkin
                ? clampVal(Math.max(e.contrast + 6, isHighKey ? 6 : 12), -12, 22)
                : clampVal(Math.max(e.contrast + 6, isHighKey ? 6 : 12), -12, 32),
      highlights: clampVal(
        Math.min(e.highlights, m.p95 > 0.78 && !isHighKey ? -14 : e.highlights),
        -75,
        20
      ),
      shadows: clampVal(
        Math.max(e.shadows, !isNight && !noisy && !isDarkScene && m.p05 < 0.18 ? 14 : e.shadows),
        -20,
        veryNoisy ? 8 : 52
      ),
      whites: isHighKey
        ? clampVal(Math.min(e.whites, 0), -25, 0)
        : clampVal(Math.max(e.whites, m.p99 < 0.94 ? 8 : e.whites), -25, 35),
      blacks:
        isDarkScene || veryNoisy
          ? clampVal(Math.max(e.blacks, 0), 0, 20)
          : noisy
            ? clampVal(e.blacks, -8, 20)
            : hasSkin
              ? clampVal(Math.min(e.blacks, !isHighKey && m.p01 > 0.02 ? -6 : e.blacks), -15, 20)
              : clampVal(Math.min(e.blacks, !isHighKey && m.p01 > 0.02 ? -6 : e.blacks), -40, 20),
      curveLights: isHighKey ? 0 : isMono ? 6 : hasSkin ? 7 : 10,
      curveDarks: isDarkScene || veryNoisy ? 0 : isMono ? -5 : noisy ? -3 : hasSkin ? -6 : -9,
      vibrance:
        isMono || m.meanSat >= 0.50
          ? 0
          : hasSkin
            ? clampVal(Math.min(Math.max(e.vibrance + 3, 6), 10), 0, 10)
            : veryNoisy
              ? clampVal(Math.min(e.vibrance + 3, 12), 0, 12)
              : clampVal(Math.max(e.vibrance + 6, 14), 0, 28),
      saturation: 0,
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : hasSkin
              ? clampVal(Math.min(Math.max(e.clarity, 2), 2), 0, 2)
              : clampVal(Math.max(e.clarity, 7), 0, 16),
      dehaze: isNight || isHighKey || noisy || hasSkin || isMono ? 0 : e.dehaze,
    });
  } else if (look === "vivid") {
    const satBoost = isMono || m.meanSat >= 0.50 ? 0 : hasSkin ? 2 : veryNoisy ? 4 : 11;
    const vibFloor = isMono || m.meanSat >= 0.52 ? 0 : hasSkin ? 10 : veryNoisy ? 8 : 22;
    shaped = clampEditSettings({
      ...e,
      bwEnabled: false,
      temperature: isMono ? 0 : e.temperature,
      tint: isMono ? 0 : e.tint,
      contrast: veryNoisy
        ? clampVal(Math.min(e.contrast + 4, 8), -10, 8)
        : isDarkScene
          ? clampVal(Math.max(e.contrast + 4, isNight ? 6 : 10), -10, 18)
          : noisy
            ? clampVal(Math.min(e.contrast + 6, 16), -10, 16)
            : isMono
              ? clampVal(Math.max(e.contrast + 6, 12), -10, 18)
              : hasSkin
                ? clampVal(Math.max(e.contrast + 12, 22), -10, 28)
                : clampVal(Math.max(e.contrast + 12, 20), -10, 42),
      highlights: isHighKey
        ? clampVal(Math.min(e.highlights, -4), -22, 0)
        : clampVal(Math.min(e.highlights - 8, -10), -80, 10),
      shadows: clampVal(
        e.shadows + (isNight || noisy || isDarkScene ? 0 : hasSkin ? 28 : 10),
        -15,
        veryNoisy ? 8 : 58
      ),
      whites: isHighKey
        ? clampVal(Math.min(e.whites, 0), -20, 0)
        : clampVal(e.whites + (hasSkin ? 12 : 10), -20, hasSkin ? 24 : 40),
      blacks:
        isDarkScene || veryNoisy
          ? clampVal(Math.max(e.blacks, 0), 0, 12)
          : noisy
            ? clampVal(Math.max(e.blacks, -6), -6, 12)
            : hasSkin
              ? clampVal(e.blacks - (isHighKey ? 2 : 3), -12, 12)
              : clampVal(e.blacks - (isHighKey ? 2 : 10), -42, 12),
      curveHighlights: hasSkin ? 0 : -6,
      curveLights: isHighKey ? 0 : isMono ? 7 : hasSkin ? 16 : 16,
      curveDarks: isDarkScene || veryNoisy ? 0 : isMono ? -6 : noisy ? -5 : hasSkin ? -4 : -14,
      curveShadows: isDarkScene || veryNoisy || noisy || hasSkin || isMono ? 0 : -4,
      vibrance:
        isMono || m.meanSat >= 0.52
          ? 0
          : hasSkin
            ? clampVal(Math.min(Math.max(e.vibrance + 6, vibFloor), 14), 0, 14)
            : veryNoisy
              ? clampVal(Math.min(Math.max(e.vibrance + 4, vibFloor), 14), 0, 14)
              : clampVal(Math.max(e.vibrance + 12, vibFloor), 0, 36),
      saturation: satBoost,
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : hasSkin
              ? clampVal(Math.max(e.clarity, 3), 0, 3)
              : clampVal(Math.max(e.clarity + 6, 12), 0, 22),
      dehaze:
        isNight || isHighKey || noisy || hasSkin || isMono
          ? 0
          : clampVal(Math.max(e.dehaze + 5, 8), 0, 16),
    });
  } else if (look === "filmic") {
    shaped = clampEditSettings({
      ...e,
      bwEnabled: false,
      temperature: isMono ? 0 : clampVal(Math.min(isHighKey ? 8 : 45, e.temperature + 10), -40, 45),
      tint: isMono ? 0 : clampVal(e.tint + 3, -30, 30),
      contrast: veryNoisy
        ? clampVal(e.contrast, -10, 8)
        : isDarkScene
          ? clampVal(Math.max(e.contrast + 2, 6), -10, 14)
          : clampVal(Math.max(e.contrast + 6, 10), -10, hasSkin ? 22 : 30),
      highlights: clampVal(Math.min(e.highlights - 16, -18), -85, 0),
      blacks: clampVal(Math.max(e.blacks + 8, 8), -12, 22),
      curveHighlights: -16,
      curveLights: isHighKey ? 0 : 8,
      curveDarks: isDarkScene || veryNoisy ? 0 : -10,
      curveShadows: 14,
      vibrance: isMono ? 0 : clampVal(Math.min(e.vibrance, 8), 0, 12),
      saturation: isMono ? 0 : -8,
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : clampVal(Math.min(e.clarity, 3), 0, 4),
      dehaze: 0,
      splitShadowHue: 212,
      splitShadowSat: isMono ? 0 : 18,
      splitHighlightHue: 38,
      splitHighlightSat: isMono ? 0 : 16,
      splitBalance: 10,
      splitBlending: 55,
      vignette: -16,
    });
  } else {
    // "bw": High-acutance Leica-style obsidian monochrome (built on balanced, never filmic's lifted toe!)
    const bwMix =
      rgba && width >= 8 && height >= 8 ? computeAutoBwMix(rgba, width, height) : e.bwMix;
    shaped = clampEditSettings({
      ...e,
      bwEnabled: true,
      bwMix,
      temperature: 0,
      tint: 0,
      saturation: 0,
      vibrance: 0,
      contrast: veryNoisy
        ? clampVal(Math.max(e.contrast + 4, 8), 6, 14)
        : isDarkScene
          ? clampVal(Math.max(e.contrast + 8, 12), 8, 22)
          : clampVal(Math.max(e.contrast + 22, 24), 12, 52),
      whites: isHighKey
        ? clampVal(Math.min(e.whites, 0), -15, 0)
        : clampVal(Math.max(e.whites + 10, 10), -15, 42),
      blacks:
        isDarkScene || veryNoisy
          ? clampVal(Math.max(e.blacks, 0), 0, 8)
          : clampVal(Math.min(e.blacks - 10, -10), -42, 8),
      curveLights: isHighKey ? 0 : 14,
      curveDarks: isDarkScene || veryNoisy ? 0 : -14,
      curveShadows: isDarkScene || veryNoisy ? 0 : -4,
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : clampVal(Math.max(e.clarity + 12, 14), 0, 28),
      dehaze: isNight || isHighKey || noisy || isMono ? 0 : clampVal(Math.max(e.dehaze, 6), 0, 14),
      vignette: isDarkScene ? -6 : -14,
    });
  }

  if (rgba && width >= 8 && height >= 8) {
    return guardAutoLookEditsAgainstClipAndCrush(shaped, rgba, width, height, {
      isDarkOrSunset: isDarkScene || isSunset,
      isHighKey,
      isMono,
    });
  }
  return shaped;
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
  const exifIso = photo.exif?.iso ?? null;
  const result = computeDeepAutoEnhance(
    decoded.rgba,
    decoded.width,
    decoded.height,
    baseEdits,
    baseStyle,
    1.0,
    { exifIso }
  );
  return shapeInboxLookEdits(
    result,
    chosenLook,
    decoded.rgba,
    decoded.width,
    decoded.height,
    exifIso
  );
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
