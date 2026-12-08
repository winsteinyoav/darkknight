import { useEffect, useMemo, useState } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicatePhotoAssessment } from "../types/ipc";
import type { BackendService } from "../services/backend/types";
import { assessPhotoQualityTs } from "../engine/photoQualityScore";
import type {
  PhotoQualityWorkerRequest,
  PhotoQualityWorkerResponse,
} from "../engine/photoQuality.worker";
import { isJsdomEnv, peekCachedPreviewImage } from "../engine/previewImageCache";
import { decodeDataUrlToSmallRgba } from "../services/backend/browserExport";

export const QUALITY_ANALYSIS_MAX_EDGE = 512;
export const QUALITY_RUNTIME_MAX_EDGE = 256;
export const ACTIVE_ASSESS_DEBOUNCE_MS = 300;
export const NEXT_PHOTO_IDLE_PREFETCH_MS = 1200;

const MAX_CACHED_ASSESSMENTS = 400;
const pixelAssessmentCache = new Map<string, DuplicatePhotoAssessment>();
const inflightAssessments = new Map<string, Promise<DuplicatePhotoAssessment | null>>();
const assessedPhotoIds = new Set<string>();
const previewRevisionByPhotoId = new Map<string, number>();
const wasmPreviewUrlByPhotoId = new Map<string, string>();

let sharedQualityCanvas: HTMLCanvasElement | null = null;
let sharedQualityCtx: CanvasRenderingContext2D | null = null;

let qualityWorker: Worker | null = null;
let qualityWorkerDisabled = false;
let nextWorkerJobId = 1;
const pendingWorkerJobs = new Map<
  number,
  { resolve: (value: DuplicatePhotoAssessment | null) => void }
>();

type QualityAssessmentMediaCache = {
  getThumbnail: (id: string) => { dataUrl: string } | null | undefined;
  getPreview?: (id: string) => { dataUrl: string } | null | undefined;
  subscribePreview?: (id: string, listener: () => void) => () => void;
};

function isUsableImageUrl(url?: string | null): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  // Ignore temporary grey SVG placeholders emitted while WASM RAW decode is still running
  if (/^data:image\/svg\+xml/i.test(trimmed)) return false;
  return true;
}

function getPreviewRevision(photoId: string): number {
  return previewRevisionByPhotoId.get(photoId) ?? 0;
}

function bumpPreviewRevision(photoId: string): number {
  const next = getPreviewRevision(photoId) + 1;
  previewRevisionByPhotoId.set(photoId, next);
  return next;
}

export function isPhotoQualityWorkerAvailable(): boolean {
  return !qualityWorkerDisabled && typeof Worker !== "undefined" && !isJsdomEnv();
}

function getOrCreateQualityWorker(): Worker | null {
  if (!isPhotoQualityWorkerAvailable()) return null;
  if (qualityWorker) return qualityWorker;
  try {
    const worker = new Worker(
      new URL("../engine/photoQuality.worker.ts", import.meta.url),
      { type: "module" }
    );
    worker.onmessage = (event: MessageEvent<PhotoQualityWorkerResponse>) => {
      const msg = event?.data;
      if (!msg || typeof msg.id !== "number") return;
      const pending = pendingWorkerJobs.get(msg.id);
      if (!pending) return;
      pendingWorkerJobs.delete(msg.id);
      pending.resolve(msg.assessment ?? null);
    };
    worker.onerror = () => {
      qualityWorkerDisabled = true;
      try {
        worker.terminate();
      } catch {
        // Ignore worker termination errors
      }
      if (qualityWorker === worker) qualityWorker = null;
      for (const [, pending] of pendingWorkerJobs) {
        pending.resolve(null);
      }
      pendingWorkerJobs.clear();
    };
    qualityWorker = worker;
    return worker;
  } catch {
    qualityWorkerDisabled = true;
    return null;
  }
}

/**
 * Offloads pixel quality scoring to `photoQuality.worker.ts` using zero-copy ArrayBuffer
 * transfer, with transparent synchronous fallback when Web Workers are unavailable (e.g. jsdom).
 */
export async function assessPhotoQualityInWorker(
  photo: PhotoRecord,
  decoded: { rgba: Uint8ClampedArray; width: number; height: number }
): Promise<DuplicatePhotoAssessment | null> {
  const worker = getOrCreateQualityWorker();
  if (!worker) {
    return assessPhotoQualityTs(photo, decoded);
  }

  const id = nextWorkerJobId++;
  const data =
    decoded.rgba.byteOffset === 0 &&
    decoded.rgba.byteLength === decoded.rgba.buffer.byteLength &&
    decoded.rgba.buffer instanceof ArrayBuffer
      ? decoded.rgba
      : new Uint8ClampedArray(decoded.rgba);

  return new Promise<DuplicatePhotoAssessment | null>((resolve) => {
    pendingWorkerJobs.set(id, { resolve });
    try {
      const req: PhotoQualityWorkerRequest = {
        id,
        photo,
        width: decoded.width,
        height: decoded.height,
        data,
      };
      worker.postMessage(req, [data.buffer]);
    } catch {
      pendingWorkerJobs.delete(id);
      qualityWorkerDisabled = true;
      resolve(assessPhotoQualityTs(photo, decoded));
    }
  });
}

function rasterizeImageToQualityRgba(
  img: HTMLImageElement,
  maxEdge: number
): { rgba: Uint8ClampedArray; width: number; height: number } | null {
  if (typeof document === "undefined" || isJsdomEnv()) return null;
  try {
    const nw = img.naturalWidth || img.width || 0;
    const nh = img.naturalHeight || img.height || 0;
    if (nw <= 0 || nh <= 0) return null;
    const scale = Math.min(1, maxEdge / Math.max(nw, nh));
    const w = Math.max(4, Math.round(nw * scale));
    const h = Math.max(4, Math.round(nh * scale));

    if (!sharedQualityCanvas || !sharedQualityCtx) {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      sharedQualityCanvas = canvas;
      sharedQualityCtx = ctx;
    }
    if (sharedQualityCanvas.width !== w || sharedQualityCanvas.height !== h) {
      sharedQualityCanvas.width = w;
      sharedQualityCanvas.height = h;
    } else {
      sharedQualityCtx.clearRect(0, 0, w, h);
    }
    sharedQualityCtx.imageSmoothingEnabled = true;
    sharedQualityCtx.imageSmoothingQuality = "high";
    sharedQualityCtx.drawImage(img, 0, 0, w, h);
    return {
      rgba: sharedQualityCtx.getImageData(0, 0, w, h).data,
      width: w,
      height: h,
    };
  } catch {
    return null;
  }
}

function resolveCachedSource(
  photoId: string,
  cache: QualityAssessmentMediaCache
): { url: string; alreadyDecodedImg: HTMLImageElement | null } {
  // Explicit WASM RAW decode upgrade always takes priority
  const wasmUrl = wasmPreviewUrlByPhotoId.get(photoId);
  if (isUsableImageUrl(wasmUrl)) {
    const decodedWasm = !isJsdomEnv() ? peekCachedPreviewImage(wasmUrl)?.img ?? null : null;
    return { url: wasmUrl, alreadyDecodedImg: decodedWasm };
  }

  const cachedThumb = cache.getThumbnail(photoId)?.dataUrl;
  const cachedPreview = cache.getPreview?.(photoId)?.dataUrl;

  if (!isJsdomEnv()) {
    // 1. Reuse already-decoded HTMLImageElement from RAM (0ms decode, avoids re-decoding 2048px base64 JPEGs)
    if (isUsableImageUrl(cachedThumb)) {
      const decodedThumb = peekCachedPreviewImage(cachedThumb)?.img ?? null;
      if (decodedThumb) return { url: cachedThumb, alreadyDecodedImg: decodedThumb };
    }
    if (isUsableImageUrl(cachedPreview)) {
      const decodedPreview = peekCachedPreviewImage(cachedPreview)?.img ?? null;
      if (decodedPreview) return { url: cachedPreview, alreadyDecodedImg: decodedPreview };
    }
    // 2. When neither is already decoded in RAM, prefer the small thumbnail (<=400px) over a huge 2048px preview
    if (isUsableImageUrl(cachedThumb)) {
      return { url: cachedThumb, alreadyDecodedImg: null };
    }
    if (isUsableImageUrl(cachedPreview)) {
      return { url: cachedPreview, alreadyDecodedImg: null };
    }
    return { url: "", alreadyDecodedImg: null };
  }

  // Test/jsdom path: preserve preview-over-thumb lookup order
  if (isUsableImageUrl(cachedPreview)) {
    return { url: cachedPreview, alreadyDecodedImg: null };
  }
  if (isUsableImageUrl(cachedThumb)) {
    return { url: cachedThumb, alreadyDecodedImg: null };
  }
  return { url: "", alreadyDecodedImg: null };
}

function buildCacheKey(photo: PhotoRecord, previewRevision: number): string {
  return `${photo.id}|${photo.filePath ?? ""}|${photo.exif?.iso ?? ""}|${photo.exif?.shutterSpeed ?? ""}|rev:${previewRevision}`;
}

function storeCachedAssessment(
  key: string,
  photoId: string,
  value: DuplicatePhotoAssessment
): void {
  if (pixelAssessmentCache.has(key)) pixelAssessmentCache.delete(key);
  pixelAssessmentCache.set(key, value);
  assessedPhotoIds.add(photoId);
  if (pixelAssessmentCache.size > MAX_CACHED_ASSESSMENTS) {
    const oldestKey = pixelAssessmentCache.keys().next().value;
    if (oldestKey) pixelAssessmentCache.delete(oldestKey);
  }
}

export function clearPhotoQualityAssessmentCache(): void {
  pixelAssessmentCache.clear();
  inflightAssessments.clear();
  assessedPhotoIds.clear();
  previewRevisionByPhotoId.clear();
  wasmPreviewUrlByPhotoId.clear();
  if (sharedQualityCanvas) {
    sharedQualityCanvas.width = 0;
    sharedQualityCanvas.height = 0;
    sharedQualityCanvas = null;
    sharedQualityCtx = null;
  }
}

async function computePixelAssessment(
  photo: PhotoRecord,
  backend: BackendService,
  cache: QualityAssessmentMediaCache,
  previewRevision: number,
  allowBackendFetch: boolean
): Promise<DuplicatePhotoAssessment | null> {
  const key = buildCacheKey(photo, previewRevision);
  const existing = pixelAssessmentCache.get(key);
  if (existing) return existing;

  const pending = inflightAssessments.get(key);
  if (pending) return pending;

  const job = (async () => {
    try {
      const resolved = resolveCachedSource(photo.id, cache);
      let decoded: { rgba: Uint8ClampedArray; width: number; height: number } | null = null;

      if (resolved.alreadyDecodedImg) {
        decoded = rasterizeImageToQualityRgba(
          resolved.alreadyDecodedImg,
          QUALITY_RUNTIME_MAX_EDGE
        );
      }

      if (!decoded) {
        const sourceUrl =
          resolved.url ||
          (allowBackendFetch
            ? (await backend.getPhotoThumbnail(photo.id))?.dataUrl || ""
            : "");
        if (!isUsableImageUrl(sourceUrl)) return null;

        if (!isJsdomEnv()) {
          const cachedImg = peekCachedPreviewImage(sourceUrl)?.img ?? null;
          if (cachedImg) {
            decoded = rasterizeImageToQualityRgba(cachedImg, QUALITY_RUNTIME_MAX_EDGE);
          }
        }

        if (!decoded) {
          const maxEdge = isJsdomEnv()
            ? QUALITY_ANALYSIS_MAX_EDGE
            : QUALITY_RUNTIME_MAX_EDGE;
          decoded = await decodeDataUrlToSmallRgba(sourceUrl, maxEdge);
        }
      }

      if (!decoded) return null;
      const assessed = await assessPhotoQualityInWorker(photo, decoded);
      if (!assessed) return null;
      storeCachedAssessment(key, photo.id, assessed);
      return assessed;
    } catch {
      return null;
    } finally {
      inflightAssessments.delete(key);
    }
  })();

  inflightAssessments.set(key, job);
  return job;
}

/**
 * Ensures solo photos (not part of a multi-frame burst group) receive real pixel-level
 * quality tags (`Blurry`, `Motion Blur`, `Blown Highlights`, `Crushed Shadows`, `Noisy`,
 * `Heavy Noise`, `High ISO`, `Slow Shutter`) off the main thread via `photoQuality.worker.ts`,
 * debounced during active browsing with automatic invalidation on explicit WASM RAW decode.
 */
export function useActivePhotoQualityAssessment(options: {
  activePhoto: PhotoRecord | null;
  baseAssessment: DuplicatePhotoAssessment | null;
  hasPixelScanAssessment: boolean;
  nextPhoto?: PhotoRecord | null;
  backend: BackendService;
  cache: QualityAssessmentMediaCache;
}): DuplicatePhotoAssessment | null {
  const { activePhoto, baseAssessment, hasPixelScanAssessment, nextPhoto, backend, cache } = options;
  const [previewTick, setPreviewTick] = useState(0);
  const [resolved, setResolved] = useState<{
    key: string;
    photoId: string;
    value: DuplicatePhotoAssessment;
  } | null>(null);

  const activePhotoId = activePhoto?.id ?? null;

  // Only react to preview updates if this photo hasn't already been assessed from a valid
  // non-SVG photographic thumbnail, OR when an explicit WASM RAW decode completes.
  useEffect(() => {
    if (!activePhotoId) return;

    const unsubPreview = cache.subscribePreview?.(activePhotoId, () => {
      // Never re-run on thumb -> preview upgrade once a valid photographic thumbnail
      // already produced a pixel assessment (or is already available for the pending debounce).
      if (assessedPhotoIds.has(activePhotoId)) return;
      if (
        isUsableImageUrl(cache.getThumbnail(activePhotoId)?.dataUrl) ||
        isUsableImageUrl(wasmPreviewUrlByPhotoId.get(activePhotoId))
      ) {
        return;
      }
      const nextUrl = cache.getPreview?.(activePhotoId)?.dataUrl;
      if (isUsableImageUrl(nextUrl)) {
        setPreviewTick((t) => t + 1);
      }
    });

    const onWasmReady = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ photoId?: string; dataUrl?: string } | undefined>
      ).detail;
      if (detail?.photoId && detail.photoId !== activePhotoId) return;
      if (isUsableImageUrl(detail?.dataUrl)) {
        wasmPreviewUrlByPhotoId.set(activePhotoId, detail.dataUrl);
      }
      assessedPhotoIds.delete(activePhotoId);
      bumpPreviewRevision(activePhotoId);
      setPreviewTick((t) => t + 1);
    };

    window.addEventListener("dk-wasm-preview-ready", onWasmReady);
    return () => {
      unsubPreview?.();
      window.removeEventListener("dk-wasm-preview-ready", onWasmReady);
    };
  }, [activePhotoId, cache]);

  const activePreviewRev = activePhoto ? getPreviewRevision(activePhoto.id) : 0;
  const activeKey = activePhoto ? buildCacheKey(activePhoto, activePreviewRev) : "";

  const cachedSync = useMemo(() => {
    if (!activePhoto || hasPixelScanAssessment) return null;
    return pixelAssessmentCache.get(activeKey) ?? null;
  }, [activeKey, activePhoto, hasPixelScanAssessment, previewTick]);

  useEffect(() => {
    if (!activePhoto || hasPixelScanAssessment) return;
    if (pixelAssessmentCache.has(activeKey)) return;

    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      void computePixelAssessment(
        activePhoto,
        backend,
        cache,
        activePreviewRev,
        true
      ).then((res) => {
        if (!cancelled && res) {
          setResolved({ key: activeKey, photoId: activePhoto.id, value: res });
        }
      });
    };

    // Debounce initial assessment during rapid browsing; run immediately on explicit WASM RAW upgrade.
    const delayMs = activePreviewRev > 0 ? 0 : ACTIVE_ASSESS_DEBOUNCE_MS;
    if (delayMs <= 0) {
      run();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(run, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeKey,
    activePhoto,
    activePreviewRev,
    backend,
    cache,
    hasPixelScanAssessment,
    previewTick,
  ]);

  // Worker-only idle prefetch for nextPhoto gated behind 1200ms idle so it never competes with browsing.
  useEffect(() => {
    if (!nextPhoto || !isPhotoQualityWorkerAvailable()) return;
    const nextRev = getPreviewRevision(nextPhoto.id);
    const nextKey = buildCacheKey(nextPhoto, nextRev);
    if (pixelAssessmentCache.has(nextKey) || assessedPhotoIds.has(nextPhoto.id)) return;

    let cancelled = false;
    let idleHandle: number | null = null;
    const ric = (
      window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (handle: number) => void;
      }
    );

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const startPrefetch = () => {
        if (cancelled) return;
        const resolvedNext = resolveCachedSource(nextPhoto.id, cache);
        if (!resolvedNext.url) return;
        void computePixelAssessment(nextPhoto, backend, cache, nextRev, false);
      };
      if (typeof ric.requestIdleCallback === "function") {
        idleHandle = ric.requestIdleCallback(startPrefetch, { timeout: 1000 });
      } else {
        startPrefetch();
      }
    }, NEXT_PHOTO_IDLE_PREFETCH_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (idleHandle !== null && typeof ric.cancelIdleCallback === "function") {
        ric.cancelIdleCallback(idleHandle);
      }
    };
  }, [activePhotoId, backend, cache, nextPhoto]);

  if (hasPixelScanAssessment && baseAssessment) return baseAssessment;
  if (cachedSync) return cachedSync;
  if (resolved && resolved.key === activeKey) return resolved.value;
  if (resolved && activePhoto && resolved.photoId === activePhoto.id) return resolved.value;
  return baseAssessment;
}
