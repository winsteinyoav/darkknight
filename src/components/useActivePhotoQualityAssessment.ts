import { useEffect, useMemo, useState } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicatePhotoAssessment } from "../types/ipc";
import type { BackendService } from "../services/backend/types";
import { assessPhotoQualityTs } from "../engine/photoQualityScore";
import { decodeDataUrlToSmallRgba } from "../services/backend/browserExport";

export const QUALITY_ANALYSIS_MAX_EDGE = 512;

const MAX_CACHED_ASSESSMENTS = 400;
const pixelAssessmentCache = new Map<string, DuplicatePhotoAssessment>();
const inflightAssessments = new Map<string, Promise<DuplicatePhotoAssessment | null>>();
const previewRevisionByPhotoId = new Map<string, number>();
const wasmPreviewUrlByPhotoId = new Map<string, string>();

type QualityAssessmentMediaCache = {
  getThumbnail: (id: string) => { dataUrl: string } | null | undefined;
  getPreview?: (id: string) => { dataUrl: string } | null | undefined;
  subscribePreview?: (id: string, listener: () => void) => () => void;
};

type SourceTier = "preview" | "thumb";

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

function resolveCachedSource(
  photoId: string,
  cache: QualityAssessmentMediaCache
): { url: string; tier: SourceTier } {
  const cachedPreview = cache.getPreview?.(photoId)?.dataUrl;
  if (isUsableImageUrl(cachedPreview)) {
    return { url: cachedPreview, tier: "preview" };
  }
  const wasmUrl = wasmPreviewUrlByPhotoId.get(photoId);
  if (isUsableImageUrl(wasmUrl)) {
    return { url: wasmUrl, tier: "preview" };
  }
  const cachedThumb = cache.getThumbnail(photoId)?.dataUrl;
  if (isUsableImageUrl(cachedThumb)) {
    return { url: cachedThumb, tier: "thumb" };
  }
  return { url: "", tier: "thumb" };
}

function buildCacheKey(
  photo: PhotoRecord,
  sourceTier: SourceTier,
  previewRevision: number
): string {
  return `${photo.id}|${photo.filePath ?? ""}|${photo.exif?.iso ?? ""}|${photo.exif?.shutterSpeed ?? ""}|${sourceTier}|rev:${previewRevision}`;
}

function storeCachedAssessment(key: string, value: DuplicatePhotoAssessment): void {
  if (pixelAssessmentCache.has(key)) pixelAssessmentCache.delete(key);
  pixelAssessmentCache.set(key, value);
  if (pixelAssessmentCache.size > MAX_CACHED_ASSESSMENTS) {
    const oldestKey = pixelAssessmentCache.keys().next().value;
    if (oldestKey) pixelAssessmentCache.delete(oldestKey);
  }
}

export function clearPhotoQualityAssessmentCache(): void {
  pixelAssessmentCache.clear();
  inflightAssessments.clear();
  previewRevisionByPhotoId.clear();
  wasmPreviewUrlByPhotoId.clear();
}

async function computePixelAssessment(
  photo: PhotoRecord,
  backend: BackendService,
  cache: QualityAssessmentMediaCache,
  sourceTier: SourceTier,
  previewRevision: number
): Promise<DuplicatePhotoAssessment | null> {
  const key = buildCacheKey(photo, sourceTier, previewRevision);
  const existing = pixelAssessmentCache.get(key);
  if (existing) return existing;

  const pending = inflightAssessments.get(key);
  if (pending) return pending;

  const job = (async () => {
    try {
      const resolved = resolveCachedSource(photo.id, cache);
      const sourceUrl =
        resolved.url || (await backend.getPhotoThumbnail(photo.id))?.dataUrl || "";
      if (!isUsableImageUrl(sourceUrl)) return null;
      const decoded = await decodeDataUrlToSmallRgba(sourceUrl, QUALITY_ANALYSIS_MAX_EDGE);
      if (!decoded) return null;
      const assessed = assessPhotoQualityTs(photo, decoded);
      storeCachedAssessment(key, assessed);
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
 * `Heavy Noise`, `High ISO`, `Slow Shutter`) on-demand at up to 512px with automatic
 * invalidation when a full WASM RAW preview replaces the initial thumbnail.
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

  // Invalidate & re-assess whenever a cached preview loads/updates or WASM RAW decode completes.
  useEffect(() => {
    if (!activePhotoId) return;

    const unsubPreview = cache.subscribePreview?.(activePhotoId, () => {
      const nextUrl = cache.getPreview?.(activePhotoId)?.dataUrl;
      if (isUsableImageUrl(nextUrl)) {
        bumpPreviewRevision(activePhotoId);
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
      bumpPreviewRevision(activePhotoId);
      setPreviewTick((t) => t + 1);
    };

    window.addEventListener("dk-wasm-preview-ready", onWasmReady);
    return () => {
      unsubPreview?.();
      window.removeEventListener("dk-wasm-preview-ready", onWasmReady);
    };
  }, [activePhotoId, cache]);

  const activeSource = activePhoto
    ? resolveCachedSource(activePhoto.id, cache)
    : { url: "", tier: "thumb" as SourceTier };
  const activePreviewRev = activePhoto ? getPreviewRevision(activePhoto.id) : 0;
  const activeKey = activePhoto
    ? buildCacheKey(activePhoto, activeSource.tier, activePreviewRev)
    : "";

  const cachedSync = useMemo(() => {
    if (!activePhoto || hasPixelScanAssessment) return null;
    return pixelAssessmentCache.get(activeKey) ?? null;
  }, [activeKey, activePhoto, hasPixelScanAssessment, previewTick]);

  useEffect(() => {
    if (!activePhoto || hasPixelScanAssessment) return;
    if (pixelAssessmentCache.has(activeKey)) return;

    let cancelled = false;
    void computePixelAssessment(
      activePhoto,
      backend,
      cache,
      activeSource.tier,
      activePreviewRev
    ).then((res) => {
      if (!cancelled && res) {
        setResolved({ key: activeKey, photoId: activePhoto.id, value: res });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    activeKey,
    activePhoto,
    activePreviewRev,
    activeSource.tier,
    backend,
    cache,
    hasPixelScanAssessment,
    previewTick,
  ]);

  // Silently warm the next card's pixel tags in idle time so swiping forward has zero lag.
  useEffect(() => {
    if (!nextPhoto) return;
    const nextSource = resolveCachedSource(nextPhoto.id, cache);
    const nextRev = getPreviewRevision(nextPhoto.id);
    const nextKey = buildCacheKey(nextPhoto, nextSource.tier, nextRev);
    if (pixelAssessmentCache.has(nextKey)) return;
    const timer = window.setTimeout(() => {
      void computePixelAssessment(nextPhoto, backend, cache, nextSource.tier, nextRev);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [backend, cache, nextPhoto]);

  if (hasPixelScanAssessment && baseAssessment) return baseAssessment;
  if (cachedSync) return cachedSync;
  if (resolved && resolved.key === activeKey) return resolved.value;
  if (resolved && activePhoto && resolved.photoId === activePhoto.id) return resolved.value;
  return baseAssessment;
}
