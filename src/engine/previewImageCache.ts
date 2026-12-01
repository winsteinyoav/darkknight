import { HistogramData, computeHistogramFromRgba } from "./colorPipeline";

export const DECODED_IMAGE_CACHE_MAX_ENTRIES = 8;

export interface CachedDecodedImage {
  img: HTMLImageElement;
  sourceHistogram: HistogramData | null;
}

export function isJsdomEnv(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
}

/**
 * Generates a fast, collision-resistant cache key for large base64 data URLs
 * (or short `asset://` URLs) without hashing megabytes of payload per lookup.
 */
export function computeDataUrlCacheKey(dataUrl: string): string {
  const len = dataUrl.length;
  if (len <= 128) return dataUrl;
  const mid = len >> 1;
  return `${len}:${dataUrl.slice(0, 48)}:${dataUrl.slice(mid, mid + 32)}:${dataUrl.slice(-48)}`;
}

let sharedHistogramSampleCanvas: HTMLCanvasElement | null = null;
let sharedHistogramSampleCtx: CanvasRenderingContext2D | null = null;

/**
 * Computes a fast <=512px source histogram from an image/canvas/bitmap for
 * Auto Tone and initial Develop stage seeding, reusing one scratch canvas.
 */
export function computeSourceHistogramFromImage(
  img: HTMLImageElement | HTMLCanvasElement | ImageBitmap
): HistogramData | null {
  try {
    if (typeof document === "undefined" || isJsdomEnv()) return null;
    const naturalW = "naturalWidth" in img ? img.naturalWidth : img.width;
    const naturalH = "naturalHeight" in img ? img.naturalHeight : img.height;
    if (naturalW <= 0 || naturalH <= 0) return null;

    const sampleScale = Math.min(1, 512 / Math.max(naturalW, naturalH));
    const sw = Math.max(1, Math.round(naturalW * sampleScale));
    const sh = Math.max(1, Math.round(naturalH * sampleScale));

    if (!sharedHistogramSampleCanvas) {
      sharedHistogramSampleCanvas = document.createElement("canvas");
      sharedHistogramSampleCtx = sharedHistogramSampleCanvas.getContext("2d", {
        willReadFrequently: true,
      });
    }
    if (!sharedHistogramSampleCtx) return null;

    if (
      sharedHistogramSampleCanvas.width !== sw ||
      sharedHistogramSampleCanvas.height !== sh
    ) {
      sharedHistogramSampleCanvas.width = sw;
      sharedHistogramSampleCanvas.height = sh;
    }

    sharedHistogramSampleCtx.drawImage(img, 0, 0, sw, sh);
    const sampleData = sharedHistogramSampleCtx.getImageData(0, 0, sw, sh);
    return computeHistogramFromRgba(sampleData.data, 1);
  } catch {
    return null;
  }
}

/**
 * Bounded LRU cache for decoded preview `HTMLImageElement`s and their
 * precomputed source histograms (ARCH-001 / ARCH-017).
 */
export class DecodedImageLruCache {
  private map = new Map<string, CachedDecodedImage>();
  public readonly maxEntries: number;
  public hits = 0;
  public misses = 0;
  public evictions = 0;

  constructor(maxEntries = DECODED_IMAGE_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public get size(): number {
    return this.map.size;
  }

  public get(dataUrl: string): CachedDecodedImage | undefined {
    const key = computeDataUrlCacheKey(dataUrl);
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return entry;
  }

  public set(dataUrl: string, value: CachedDecodedImage): void {
    const key = computeDataUrlCacheKey(dataUrl);
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
      this.evictions++;
    }
  }

  public clear(): void {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }
}

export const previewImageLruCache = new DecodedImageLruCache(
  DECODED_IMAGE_CACHE_MAX_ENTRIES
);

export function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = dataUrl;
  });
}

/**
 * Loads & caches decoded `HTMLImageElement` + precomputed `sourceHistogram`
 * inside a bounded LRU map (max 8 entries) so switching back to a recently
 * viewed photo skips decode & 512px source histogram recomputation.
 */
export async function loadCachedPreviewImage(
  dataUrl: string,
  cache: DecodedImageLruCache = previewImageLruCache
): Promise<CachedDecodedImage> {
  const cached = cache.get(dataUrl);
  if (cached) {
    return cached;
  }
  const img = await loadImageFromDataUrl(dataUrl);
  const sourceHistogram = computeSourceHistogramFromImage(img);
  const entry: CachedDecodedImage = { img, sourceHistogram };
  cache.set(dataUrl, entry);
  return entry;
}

/**
 * Clears the shared decoded preview LRU cache and releases the scratch
 * histogram sampling canvas.
 */
export function clearDecodedImageCache(): void {
  previewImageLruCache.clear();
  if (sharedHistogramSampleCanvas) {
    sharedHistogramSampleCanvas.width = 0;
    sharedHistogramSampleCanvas.height = 0;
    sharedHistogramSampleCanvas = null;
    sharedHistogramSampleCtx = null;
  }
}
