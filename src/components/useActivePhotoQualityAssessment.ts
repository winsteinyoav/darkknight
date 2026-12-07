import { useEffect, useMemo, useState } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicatePhotoAssessment } from "../types/ipc";
import type { BackendService } from "../services/backend/types";
import { assessPhotoQualityTs } from "../engine/photoQualityScore";
import { decodeDataUrlToSmallRgba } from "../services/backend/browserExport";

const MAX_CACHED_ASSESSMENTS = 400;
const pixelAssessmentCache = new Map<string, DuplicatePhotoAssessment>();
const inflightAssessments = new Map<string, Promise<DuplicatePhotoAssessment | null>>();

function buildCacheKey(photo: PhotoRecord): string {
  return `${photo.id}|${photo.filePath ?? ""}|${photo.exif?.iso ?? ""}|${photo.exif?.shutterSpeed ?? ""}`;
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
}

async function computePixelAssessment(
  photo: PhotoRecord,
  backend: BackendService,
  cache: { getThumbnail: (id: string) => { dataUrl: string } | null | undefined }
): Promise<DuplicatePhotoAssessment | null> {
  const key = buildCacheKey(photo);
  const existing = pixelAssessmentCache.get(key);
  if (existing) return existing;

  const pending = inflightAssessments.get(key);
  if (pending) return pending;

  const job = (async () => {
    try {
      const cachedUrl = cache.getThumbnail(photo.id)?.dataUrl;
      const thumbUrl = cachedUrl || (await backend.getPhotoThumbnail(photo.id))?.dataUrl || "";
      if (!thumbUrl) return null;
      const decoded = await decodeDataUrlToSmallRgba(thumbUrl, 160);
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
 * `Heavy Noise`, `High ISO`, `Slow Shutter`) on-demand with zero catalog-wide overhead.
 */
export function useActivePhotoQualityAssessment(options: {
  activePhoto: PhotoRecord | null;
  baseAssessment: DuplicatePhotoAssessment | null;
  hasPixelScanAssessment: boolean;
  nextPhoto?: PhotoRecord | null;
  backend: BackendService;
  cache: { getThumbnail: (id: string) => { dataUrl: string } | null | undefined };
}): DuplicatePhotoAssessment | null {
  const { activePhoto, baseAssessment, hasPixelScanAssessment, nextPhoto, backend, cache } = options;
  const activeKey = activePhoto ? buildCacheKey(activePhoto) : "";
  const [resolved, setResolved] = useState<{ key: string; value: DuplicatePhotoAssessment } | null>(null);

  const cachedSync = useMemo(() => {
    if (!activePhoto || hasPixelScanAssessment) return null;
    return pixelAssessmentCache.get(activeKey) ?? null;
  }, [activeKey, activePhoto, hasPixelScanAssessment]);

  useEffect(() => {
    if (!activePhoto || hasPixelScanAssessment) return;
    if (pixelAssessmentCache.has(activeKey)) return;

    let cancelled = false;
    void computePixelAssessment(activePhoto, backend, cache).then((res) => {
      if (!cancelled && res) {
        setResolved({ key: activeKey, value: res });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeKey, activePhoto, backend, cache, hasPixelScanAssessment]);

  // Silently warm the next card's pixel tags in idle time so swiping forward has zero lag.
  useEffect(() => {
    if (!nextPhoto) return;
    const nextKey = buildCacheKey(nextPhoto);
    if (pixelAssessmentCache.has(nextKey)) return;
    const timer = window.setTimeout(() => {
      void computePixelAssessment(nextPhoto, backend, cache);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [backend, cache, nextPhoto]);

  if (hasPixelScanAssessment && baseAssessment) return baseAssessment;
  if (cachedSync) return cachedSync;
  if (resolved && resolved.key === activeKey) return resolved.value;
  return baseAssessment;
}
