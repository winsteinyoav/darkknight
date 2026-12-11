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
import { isMobileMemoryConstrained } from "../engine/deviceProfile";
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

const GUARD_SAMPLE_TARGET_PX = 1024;
const GUARD_MAX_ITERS = 14;

function buildGuardSample(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): { buf: Uint8ClampedArray; w: number; h: number } {
  const total = width * height;
  if (total <= GUARD_SAMPLE_TARGET_PX) {
    return { buf: rgba, w: width, h: height };
  }
  const scale = Math.sqrt(GUARD_SAMPLE_TARGET_PX / total);
  const sw = Math.max(8, Math.round(width * scale));
  const sh = Math.max(8, Math.round(height * scale));
  const buf = new Uint8ClampedArray(sw * sh * 4);
  for (let sy = 0; sy < sh; sy++) {
    const srcY = Math.min(height - 1, Math.floor(((sy + 0.5) * height) / sh));
    const srcRow = srcY * width;
    const dstRow = sy * sw;
    for (let sx = 0; sx < sw; sx++) {
      const srcX = Math.min(width - 1, Math.floor(((sx + 0.5) * width) / sw));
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
    if (lum <= 1.5) bLum++;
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
  const blackBudget = opts.isDarkOrSunset ? 0.014 : 0.025;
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
  // Evaluate clip/crush on a lightweight copy with spatial-only micro-contrast (clarity & texture)
  // zeroed out: clarity is midtone-weighted (0 at black/white) and texture is edge-stopped, so
  // skipping their 35-tap bilateral filters cuts per-iter JS cost ~5x while keeping dehaze guarded!
  const evalWork: EditSettings = {
    ...work,
    clarity: 0,
    texture: 0,
  };

  for (let iter = 0; iter < GUARD_MAX_ITERS; iter++) {
    evalWork.exposure = work.exposure;
    evalWork.contrast = work.contrast;
    evalWork.highlights = work.highlights;
    evalWork.shadows = work.shadows;
    evalWork.whites = work.whites;
    evalWork.blacks = work.blacks;
    evalWork.curveHighlights = work.curveHighlights;
    evalWork.curveLights = work.curveLights;
    evalWork.curveDarks = work.curveDarks;
    evalWork.curveShadows = work.curveShadows;
    evalWork.dehaze = work.dehaze;
    evalWork.vignette = work.vignette;
    evalWork.vibrance = work.vibrance;
    evalWork.saturation = work.saturation;
    evalWork.temperature = work.temperature;
    evalWork.tint = work.tint;

    applyFullPipelineToRgba(sample.buf, sample.w, sample.h, dst, sample.w, sample.h, evalWork);
    const out = measureClipCrush(dst, pxCount);

    const newBlackChan = out.blackChan - base.blackChan;
    const newBlackAny = out.blackAny - base.blackAny;
    const newBlackLuma = out.blackLuma - base.blackLuma;
    // Gate black crush primarily on luminance so vivid color stays punchy,
    // while strictly capping any-channel crush on already-vivid sunsets & starry nights
    const strictAnyBlack = opts.isDarkOrSunset && work.vibrance === 0 && work.saturation === 0;
    const blackExceeded =
      newBlackLuma > blackBudget ||
      newBlackChan > blackBudget * 2.5 ||
      (strictAnyBlack && newBlackAny > 0.018);

    const newWhiteChan = out.whiteChan - base.whiteChan;
    const newWhiteAny = out.whiteAny - base.whiteAny;
    const newWhiteLuma = out.whiteLuma - base.whiteLuma;
    const newWhite = Math.max(newWhiteChan, newWhiteAny, newWhiteLuma);
    const whiteExceeded = newWhite > whiteBudget;

    if (!blackExceeded && !whiteExceeded) break;

    let changed = false;

    if (blackExceeded) {
      const chromaBlackCrush =
        (newBlackChan > blackBudget * 2.5 || (strictAnyBlack && newBlackAny > 0.018)) &&
        newBlackLuma <= blackBudget;
      if (chromaBlackCrush && work.dehaze > 0) {
        work.dehaze = Math.max(0, work.dehaze - 8);
        changed = true;
      } else if (chromaBlackCrush && work.saturation > 1) {
        work.saturation = Math.max(1, work.saturation - 4);
        changed = true;
      } else if (chromaBlackCrush && work.vibrance > 10) {
        work.vibrance = Math.max(10, work.vibrance - 6);
        changed = true;
      } else if (work.curveShadows < 0) {
        work.curveShadows = Math.min(0, work.curveShadows + 4);
        changed = true;
      } else if (work.blacks < 0) {
        work.blacks = Math.min(0, work.blacks + 8);
        changed = true;
      } else if (work.curveDarks < 0) {
        work.curveDarks = Math.min(0, work.curveDarks + 6);
        changed = true;
      } else if (work.dehaze > 0) {
        work.dehaze = Math.max(0, work.dehaze - 8);
        changed = true;
      } else if (work.vignette < 0) {
        work.vignette = Math.min(0, work.vignette + 8);
        changed = true;
      } else if (work.saturation > 0) {
        work.saturation = Math.max(0, work.saturation - 4);
        changed = true;
      } else if (work.contrast > 0) {
        work.contrast = Math.max(0, work.contrast - 6);
        changed = true;
      } else if (work.vibrance > 0 && newBlackLuma > blackBudget) {
        work.vibrance = Math.max(0, work.vibrance - 8);
        changed = true;
      } else if (work.exposure < 0) {
        work.exposure = roundExposureStep(Math.min(0, work.exposure + 0.1));
        changed = true;
      } else if (work.shadows < 0) {
        work.shadows = Math.min(0, work.shadows + 8);
        changed = true;
      } else if (!opts.isMono && (Math.abs(work.temperature) > 3 || Math.abs(work.tint) > 3)) {
        work.temperature = Math.trunc(work.temperature * 0.65);
        work.tint = Math.trunc(work.tint * 0.65);
        changed = true;
      }
    }

    if (whiteExceeded) {
      const chromaWhiteClip = newWhiteAny > newWhiteLuma + 0.003;
      if (chromaWhiteClip && !opts.isHighKey && work.highlights > -45) {
        // Recover bright sky/specular highlights BEFORE cannibalizing Vivid color punch
        work.highlights = Math.max(-45, work.highlights - 10);
        changed = true;
      } else if (chromaWhiteClip && work.whites > 6) {
        work.whites = Math.max(6, work.whites - 8);
        changed = true;
      } else if (chromaWhiteClip && work.dehaze > 0) {
        work.dehaze = Math.max(0, work.dehaze - 8);
        changed = true;
      } else if (chromaWhiteClip && work.saturation > 1) {
        work.saturation = Math.max(1, work.saturation - 4);
        changed = true;
      } else if (chromaWhiteClip && work.vibrance > 0) {
        work.vibrance = Math.max(0, work.vibrance - 8);
        changed = true;
      } else if (work.curveLights > 0) {
        work.curveLights = Math.max(0, work.curveLights - 6);
        changed = true;
      } else if (work.whites > 0) {
        work.whites = Math.max(0, work.whites - 8);
        changed = true;
      } else if (work.saturation > 0) {
        work.saturation = Math.max(0, work.saturation - 3);
        changed = true;
      } else if (work.highlights > -85) {
        work.highlights = Math.max(-85, work.highlights - 10);
        changed = true;
      } else if (work.curveHighlights > -25) {
        work.curveHighlights = Math.max(-25, work.curveHighlights - 6);
        changed = true;
      } else if (work.contrast > 4) {
        work.contrast = Math.max(4, work.contrast - 6);
        changed = true;
      } else if (work.whites > -15) {
        work.whites = Math.max(-15, work.whites - 8);
        changed = true;
      } else if (work.exposure > -1.5) {
        work.exposure = roundExposureStep(work.exposure - 0.1);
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
  const isWellExposed = result.scene === "well-exposed";
  const isHeavyHaze =
    result.scene === "flat" && m.p05 >= 0.25 && m.p95 - m.p05 <= 0.55 && m.meanSat < 0.14;
  const isHazyFlat = result.scene === "flat" || (m.p01 >= 0.18 && m.p95 - m.p05 < 0.58);
  const isHighKey = !isHazyFlat && m.p50 > 0.65 && m.p05 < 0.36 && m.clipHighRatio < 0.14;
  const isDarkScene = isNight || m.p50 < 0.22;
  const isNeonCityNight = isNight && m.p95 > 0.48 && m.p50 >= 0.13 && effectiveNoise < 0.025;
  const isStarryOrLowKeyNight = isNight && !isNeonCityNight;
  const isDarkSunsetRocks = isSunset && m.p05 < 0.06;
  const hasSkin = !isSunset && !isNight && m.skinFraction > 0.12;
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
        ? clampVal(e.contrast, 2, 6)
        : isDarkScene
          ? clampVal(Math.max(e.contrast, isNight ? 4 : 6), 2, 12)
          : clampVal(Math.max(e.contrast, 6), 2, hasSkin ? 16 : 24),
      blacks:
        isStarryOrLowKeyNight || veryNoisy
          ? 0
          : isDarkScene
            ? clampVal(e.blacks, -6, 0)
            : hasSkin
              ? clampVal(e.blacks, -12, 0)
              : clampVal(e.blacks, -18, 0),
      whites: isHighKey ? clampVal(Math.min(e.whites, 0), -15, 0) : clampVal(e.whites, 0, 24),
      curveLights: isHighKey ? 0 : clampVal(Math.max(e.curveLights, hasSkin ? 4 : 6), 0, 8),
      curveDarks:
        isDarkScene || veryNoisy ? 0 : clampVal(Math.min(e.curveDarks, hasSkin ? -3 : -5), -8, 0),
      vibrance:
        isMono || m.meanSat >= 0.48
          ? 0
          : clampVal(Math.max(e.vibrance, hasSkin ? 8 : 10), 0, hasSkin ? 16 : 22),
      saturation: 0,
      texture: veryNoisy || (isNight && noisy) ? 0 : clampVal(e.texture, 0, hasSkin ? 4 : 8),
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
        ? clampVal(e.contrast, 2, 6)
        : isStarryOrLowKeyNight
          ? clampVal(e.contrast, 4, 14)
          : isNeonCityNight
            ? clampVal(Math.max(e.contrast, 14), 10, 18)
            : isDarkScene
              ? clampVal(Math.max(e.contrast, 10), 4, 16)
              : noisy
                ? clampVal(Math.min(e.contrast + 2, 12), 4, 12)
                : isMono
                  ? clampVal(Math.max(e.contrast + 4, 10), 4, 18)
                  : isHeavyHaze
                    ? clampVal(Math.max(e.contrast, 30), 28, 34)
                    : hasSkin
                      ? clampVal(Math.max(e.contrast, isHighKey ? 6 : 10), 4, 20)
                      : clampVal(Math.max(e.contrast + 2, isHighKey ? 6 : 12), 4, 32),
      highlights: clampVal(
        Math.min(e.highlights, m.p95 > 0.78 && !isHighKey ? -14 : e.highlights),
        -75,
        20
      ),
      shadows: clampVal(
        Math.max(e.shadows, !isNight && !noisy && !isDarkScene && m.p05 < 0.18 ? 14 : e.shadows),
        -15,
        veryNoisy ? 8 : 52
      ),
      whites: isHighKey
        ? clampVal(Math.min(e.whites, 0), -15, 0)
        : clampVal(Math.max(e.whites, m.p99 < 0.95 ? 8 : 2), 0, 28),
      blacks:
        isStarryOrLowKeyNight || veryNoisy
          ? 0
          : isDarkScene
            ? clampVal(e.blacks, -6, 0)
            : noisy
              ? clampVal(e.blacks, -8, 0)
              : isHeavyHaze
                ? clampVal(e.blacks, -34, 0)
                : hasSkin
                  ? clampVal(e.blacks, -12, 0)
                  : clampVal(e.blacks, -24, 0),
      curveLights: isHighKey ? 0 : clampVal(Math.max(e.curveLights, isMono ? 6 : 8), 0, 12),
      curveDarks:
        veryNoisy || isStarryOrLowKeyNight
          ? 0
          : isNeonCityNight
            ? clampVal(e.curveDarks, -6, 0)
            : isDarkSunsetRocks
              ? clampVal(e.curveDarks, -5, 0)
              : isHeavyHaze
                ? clampVal(e.curveDarks, -20, 0)
                : isDarkScene
                  ? clampVal(e.curveDarks, -8, 0)
                  : noisy
                    ? -3
                    : hasSkin
                      ? clampVal(e.curveDarks, -8, 0)
                      : clampVal(Math.min(e.curveDarks, -8), -16, 0),
      vibrance:
        isMono || m.meanSat >= 0.48
          ? 0
          : isHeavyHaze
            ? clampVal(Math.max(e.vibrance, 30), 0, 36)
            : hasSkin
              ? clampVal(Math.max(e.vibrance, 14), 0, 20)
              : veryNoisy
                ? clampVal(Math.min(e.vibrance, 12), 0, 12)
                : clampVal(Math.max(e.vibrance, 14), 0, 30),
      saturation:
        isMono || hasSkin || veryNoisy
          ? 0
          : isHeavyHaze
            ? clampVal(e.saturation, 0, 9)
            : clampVal(e.saturation, 0, 5),
      texture:
        veryNoisy || (isNight && !isNeonCityNight)
          ? 0
          : hasSkin
            ? clampVal(Math.max(e.texture, 5), 0, 8)
            : isNeonCityNight
              ? clampVal(Math.max(e.texture, 10), 0, 12)
              : isHeavyHaze
                ? clampVal(Math.max(e.texture, 18), 0, 22)
                : clampVal(Math.max(e.texture, 10), 0, 20),
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : hasSkin
              ? clampVal(Math.min(e.clarity, 2), 0, 2)
              : isWellExposed
                ? clampVal(Math.min(e.clarity, 3), 0, 3)
                : isHeavyHaze
                  ? clampVal(Math.max(e.clarity, 16), 0, 20)
                  : clampVal(Math.max(e.clarity, 6), 0, 16),
      dehaze:
        isNight || isHighKey || noisy || hasSkin || isMono
          ? 0
          : isHeavyHaze
            ? clampVal(e.dehaze, 0, 40)
            : clampVal(e.dehaze, 0, 28),
    });
  } else if (look === "vivid") {
    const satBoost =
      isMono || m.meanSat >= 0.50
        ? 0
        : hasSkin
          ? 2
          : veryNoisy
            ? 4
            : isHeavyHaze
              ? clampVal(Math.max(e.saturation + 4, 14), 12, 16)
              : clampVal(Math.max(e.saturation + 4, 10), 9, 14);
    const vibFloor =
      isMono || m.meanSat >= 0.50
        ? 0
        : isHeavyHaze
          ? 40
          : hasSkin
            ? 24
            : veryNoisy
              ? 10
              : 30;
    shaped = clampEditSettings({
      ...e,
      bwEnabled: false,
      temperature: isMono ? 0 : e.temperature,
      tint: isMono ? 0 : e.tint,
      contrast: veryNoisy
        ? clampVal(Math.min(e.contrast + 4, 10), 4, 10)
        : isStarryOrLowKeyNight
          ? clampVal(Math.max(e.contrast + 4, 12), 8, 18)
          : isNeonCityNight
            ? clampVal(Math.max(e.contrast + 4, 24), 16, 28)
            : isDarkScene
              ? clampVal(Math.max(e.contrast + 6, 20), 12, 26)
              : noisy
                ? clampVal(Math.min(e.contrast + 6, 18), 6, 18)
                : isMono
                  ? clampVal(Math.max(e.contrast + 6, 18), 8, 26)
                  : isHeavyHaze
                    ? clampVal(Math.max(e.contrast + 6, 40), 36, 44)
                    : hasSkin
                      ? clampVal(Math.max(e.contrast + 4, 18), 14, 24)
                      : clampVal(Math.max(e.contrast + 8, 26), 16, 40),
      highlights: isHighKey
        ? clampVal(Math.min(e.highlights, -4), -22, 0)
        : clampVal(Math.min(e.highlights - 6, -16), -80, 10),
      shadows: clampVal(
        e.shadows + (isNight || noisy || isDarkScene ? 0 : hasSkin ? 10 : 8),
        -15,
        veryNoisy ? 8 : 54
      ),
      whites: isHighKey
        ? clampVal(Math.min(e.whites, 0), -15, 0)
        : hasSkin
          ? clampVal(Math.max(e.whites + 2, 6), 0, 12)
          : clampVal(Math.max(e.whites + 6, 12), 0, 36),
      blacks:
        isStarryOrLowKeyNight || veryNoisy
          ? 0
          : isDarkScene
            ? clampVal(e.blacks, -6, 0)
            : noisy
              ? clampVal(e.blacks, -8, 0)
              : isHeavyHaze
                ? clampVal(Math.min(e.blacks - 4, -34), -40, 0)
                : hasSkin
                  ? clampVal(Math.min(e.blacks - 3, -6), -16, 0)
                  : clampVal(Math.min(e.blacks - 6, -10), -32, 0),
      curveHighlights: hasSkin ? 0 : -4,
      curveLights: isHighKey
        ? 0
        : isMono
          ? 10
          : hasSkin
            ? clampVal(Math.min(e.curveLights, 10), 6, 10)
            : clampVal(Math.max(e.curveLights + 2, 14), 14, 18),
      curveDarks:
        veryNoisy || isStarryOrLowKeyNight
          ? 0
          : isNeonCityNight
            ? -8
            : isDarkSunsetRocks
              ? -7
              : isHeavyHaze
                ? -22
                : isMono
                  ? -10
                  : noisy
                    ? -5
                    : hasSkin
                      ? -9
                      : clampVal(Math.min(e.curveDarks - 4, -14), -18, -12),
      curveShadows: 0,
      vibrance:
        isMono || m.meanSat >= 0.50
          ? 0
          : isHeavyHaze
            ? clampVal(Math.max(e.vibrance + 6, vibFloor), 0, 46)
            : hasSkin
              ? clampVal(Math.max(e.vibrance + 2, vibFloor), 0, 26)
              : veryNoisy
                ? clampVal(Math.min(Math.max(e.vibrance, vibFloor), 16), 0, 16)
                : clampVal(Math.max(e.vibrance + 6, vibFloor), 0, 42),
      saturation: satBoost,
      texture:
        veryNoisy || (isNight && !isNeonCityNight)
          ? 0
          : hasSkin
            ? clampVal(Math.max(e.texture + 2, 8), 0, 10)
            : isNeonCityNight
              ? clampVal(Math.max(e.texture + 2, 12), 0, 14)
              : isHeavyHaze
                ? clampVal(Math.max(e.texture + 4, 22), 0, 26)
                : clampVal(Math.max(e.texture + 4, 16), 0, 24),
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : hasSkin
              ? clampVal(Math.min(e.clarity, 3), 0, 3)
              : isHeavyHaze
                ? clampVal(Math.max(e.clarity + 6, 22), 0, 26)
                : clampVal(Math.max(e.clarity + 6, 14), 0, 24),
      dehaze:
        isNight || isHighKey || noisy || hasSkin || isMono
          ? 0
          : isHeavyHaze
            ? clampVal(Math.max(e.dehaze + 6, 40), 0, 48)
            : clampVal(Math.max(e.dehaze + 6, 12), 0, 34),
    });
  } else if (look === "filmic") {
    shaped = clampEditSettings({
      ...e,
      bwEnabled: false,
      temperature: isMono ? 0 : clampVal(Math.min(isHighKey ? 8 : 45, e.temperature + 8), -40, 45),
      tint: isMono ? 0 : clampVal(e.tint + 2, -30, 30),
      contrast: veryNoisy
        ? clampVal(e.contrast, 2, 8)
        : isDarkScene
          ? clampVal(Math.max(e.contrast + 2, 8), 4, 16)
          : clampVal(Math.max(e.contrast + 4, 10), 4, hasSkin ? 20 : 28),
      highlights: clampVal(Math.min(e.highlights - 12, -16), -85, 0),
      // Zero milky linear blacks fog; delicate matte cinema toe via curveShadows only
      blacks: clampVal(Math.max(e.blacks, -2), -2, 0),
      curveHighlights: -14,
      curveLights: isHighKey ? 0 : 10,
      curveDarks: isDarkScene || veryNoisy ? -4 : -10,
      curveShadows: 10,
      vibrance: isMono ? 0 : clampVal(Math.max(Math.min(e.vibrance, 14), 10), 0, 14),
      saturation: isMono ? 0 : -3,
      texture: veryNoisy || (isNight && noisy) ? 0 : clampVal(Math.min(e.texture, 6), 0, 6),
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : clampVal(Math.min(e.clarity, 3), 0, 4),
      dehaze: 0,
      splitShadowHue: 212,
      splitShadowSat: isMono ? 0 : 16,
      splitHighlightHue: 38,
      splitHighlightSat: isMono ? 0 : 14,
      splitBalance: 10,
      splitBlending: 55,
      vignette: -14,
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
          : clampVal(Math.max(e.contrast + 18, 24), 12, 48),
      whites: isHighKey
        ? clampVal(Math.min(e.whites, 0), -15, 0)
        : clampVal(Math.max(e.whites + 8, 10), 0, 38),
      blacks:
        isDarkScene || veryNoisy
          ? clampVal(e.blacks, -6, 0)
          : clampVal(Math.min(e.blacks - 8, -8), -32, 0),
      curveLights: isHighKey ? 0 : 14,
      curveDarks: isDarkScene || veryNoisy ? -4 : -14,
      curveShadows: isDarkScene || veryNoisy ? 0 : -4,
      texture: veryNoisy || (isNight && noisy) ? 0 : 12,
      clarity:
        isNight || noisy
          ? 0
          : isMono
            ? clampVal(Math.min(e.clarity, 4), 0, 4)
            : clampVal(Math.max(e.clarity + 10, 14), 0, 26),
      dehaze: isNight || isHighKey || noisy || isMono ? 0 : clampVal(Math.max(e.dehaze, 6), 0, 16),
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
 * from a 320px thumbnail RGBA buffer (~300 KB RAM — crisp 2D scene/noise/WB fidelity & mobile-safe!).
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
  const decodeMaxDim = isMobileMemoryConstrained() ? 240 : 320;
  let decoded = await decodeDataUrlToSmallRgba(dataUrl, decodeMaxDim);
  if (!decoded || decoded.width < 8 || decoded.height < 8) {
    // Fallback to preview URL if thumbnail failed transiently
    try {
      const prev = await backend.getPhotoPreview(photo.id);
      if (prev?.dataUrl && prev.dataUrl !== dataUrl) {
        decoded = await decodeDataUrlToSmallRgba(prev.dataUrl, decodeMaxDim);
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
        // Yield back to the browser event loop between background photos so touch/swipe stays 60fps
        await new Promise<void>((r) => setTimeout(r, 0));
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
