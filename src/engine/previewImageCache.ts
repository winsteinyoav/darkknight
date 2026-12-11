import { HistogramData, computeHistogramFromRgba } from "./colorPipeline";
import { isMobileMemoryConstrained } from "./deviceProfile";

export const DECODED_IMAGE_CACHE_MAX_ENTRIES = 8;
export const DESKTOP_DECODED_IMAGE_CACHE_MAX_ENTRIES = 16;
export const MOBILE_DECODED_IMAGE_CACHE_MAX_ENTRIES = 8;

export interface CachedDecodedImage {
  img: HTMLImageElement;
  sourceHistogram: HistogramData | null;
}

export type CachedPreviewImage = CachedDecodedImage;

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

  /** Sheds all decoded bitmaps except `keepDataUrl` & zeroes shared scratch canvas (iPhone backgrounding). */
  public pruneKeeping(keepDataUrl: string | null): number {
    const keepKey = keepDataUrl ? computeDataUrlCacheKey(keepDataUrl) : null;
    let removed = 0;
    for (const key of Array.from(this.map.keys())) {
      if (key !== keepKey) {
        this.map.delete(key);
        removed++;
      }
    }
    if (sharedHistogramSampleCanvas) {
      sharedHistogramSampleCanvas.width = 0;
      sharedHistogramSampleCanvas.height = 0;
    }
    return removed;
  }
}

export const previewImageLruCache = new DecodedImageLruCache(
  isMobileMemoryConstrained()
    ? MOBILE_DECODED_IMAGE_CACHE_MAX_ENTRIES
    : DESKTOP_DECODED_IMAGE_CACHE_MAX_ENTRIES
);

/**
 * Synchronously peeks a decoded preview image from the bounded LRU cache
 * (touching recency order on hit) without creating a Promise or microtask hop.
 */
export function peekCachedPreviewImage(
  url: string,
  cache: DecodedImageLruCache = previewImageLruCache
): CachedPreviewImage | null {
  const cleanUrl = typeof url === "string" ? url.trim() : "";
  if (!cleanUrl) return null;
  return cache.get(cleanUrl) ?? null;
}

export interface LoadCachedPreviewImageOptions {
  /**
   * Whether to compute the 512px 2D-canvas source histogram synchronously upon decode.
   * Defaults to `true` for Develop backward compatibility; pass `false` for fast Swipe/Preview
   * decode when no histogram is needed.
   */
  computeHistogram?: boolean;
  /** Optional custom LRU cache instance (defaults to shared `previewImageLruCache`). */
  cache?: DecodedImageLruCache;
}

const inFlightLoads = new Map<string, Promise<CachedDecodedImage>>();
const inFlightLoadsByCache = new WeakMap<
  DecodedImageLruCache,
  Map<string, Promise<CachedDecodedImage>>
>();
inFlightLoadsByCache.set(previewImageLruCache, inFlightLoads);

function getInFlightLoadsMap(
  cache: DecodedImageLruCache
): Map<string, Promise<CachedDecodedImage>> {
  let map = inFlightLoadsByCache.get(cache);
  if (!map) {
    map = new Map<string, Promise<CachedDecodedImage>>();
    inFlightLoadsByCache.set(cache, map);
  }
  return map;
}

export function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  const cleanUrl = typeof dataUrl === "string" ? dataUrl.trim() : "";
  if (!cleanUrl) {
    return Promise.reject(new Error("Image URL is empty"));
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!isJsdomEnv() && (img.naturalWidth <= 0 || img.naturalHeight <= 0)) {
        reject(new Error("Decoded image has zero dimensions"));
        return;
      }
      if (!isJsdomEnv() && typeof img.decode === "function") {
        void img.decode().catch(() => {}).then(() => resolve(img));
        return;
      }
      resolve(img);
    };
    img.onerror = (err) => reject(err);
    img.src = cleanUrl;
  });
}

/**
 * Loads & caches decoded `HTMLImageElement` + optional precomputed `sourceHistogram`
 * inside a bounded LRU map (max 16 entries desktop / 8 mobile) with in-flight promise
 * deduplication so concurrent callers share a single decode and switching back to a
 * recently viewed photo skips decode & 512px source histogram recomputation.
 */
export async function loadCachedPreviewImage(
  dataUrl: string,
  optionsOrCache?: LoadCachedPreviewImageOptions | DecodedImageLruCache,
  cacheOverride?: DecodedImageLruCache
): Promise<CachedDecodedImage> {
  const isCacheArg = optionsOrCache instanceof DecodedImageLruCache;
  const cache = isCacheArg
    ? optionsOrCache
    : (optionsOrCache?.cache ?? cacheOverride ?? previewImageLruCache);
  const computeHistogram = isCacheArg
    ? true
    : (optionsOrCache?.computeHistogram ?? true);

  const cached = cache.get(dataUrl);
  if (cached) {
    if (computeHistogram && cached.sourceHistogram === null) {
      cached.sourceHistogram = computeSourceHistogramFromImage(cached.img);
    }
    return cached;
  }

  const key = computeDataUrlCacheKey(dataUrl);
  const inFlight = getInFlightLoadsMap(cache);
  const existing = inFlight.get(key);
  if (existing) {
    const entry = await existing;
    if (computeHistogram && entry.sourceHistogram === null) {
      entry.sourceHistogram = computeSourceHistogramFromImage(entry.img);
    }
    return entry;
  }

  const loadPromise = (async (): Promise<CachedDecodedImage> => {
    const img = await loadImageFromDataUrl(dataUrl);
    const sourceHistogram = computeHistogram
      ? computeSourceHistogramFromImage(img)
      : null;
    const entry: CachedDecodedImage = { img, sourceHistogram };
    cache.set(dataUrl, entry);
    return entry;
  })();

  inFlight.set(key, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (inFlight.get(key) === loadPromise) {
      inFlight.delete(key);
    }
  }
}

/**
 * Rasterizes an HTMLImageElement, HTMLCanvasElement, or ImageBitmap into RGBA ImageData.
 */
export function rasterizeImageToData(
  img: HTMLImageElement | HTMLCanvasElement | ImageBitmap,
  width: number,
  height: number
): ImageData | null {
  if (typeof document === "undefined" || isJsdomEnv() || width <= 0 || height <= 0) return null;
  try {
    const off = document.createElement("canvas");
    off.width = width;
    off.height = height;
    const ctx = off.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height);
  } catch {
    return null;
  }
}

/**
 * Mounts a sibling 2D fallback canvas overlaid on a WebGL2 canvas whose context was lost
 * (HTML5 Canvas forbids calling getContext("2d") on a canvas bound to "webgl2").
 */
export function mountSiblingFallbackCanvas2d(
  primaryCanvas: HTMLCanvasElement
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === "undefined" || isJsdomEnv() || !primaryCanvas.parentElement) return null;
  const fb = document.createElement("canvas");
  fb.setAttribute("data-testid", "develop-canvas-2d-fallback");
  fb.setAttribute("aria-hidden", "true");
  fb.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;";
  const ctx = fb.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  primaryCanvas.insertAdjacentElement("afterend", fb);
  return { canvas: fb, ctx };
}

/**
 * Clears the shared decoded preview LRU cache and releases the scratch
 * histogram sampling canvas.
 */
export function clearDecodedImageCache(): void {
  previewImageLruCache.clear();
  inFlightLoads.clear();
  if (sharedHistogramSampleCanvas) {
    sharedHistogramSampleCanvas.width = 0;
    sharedHistogramSampleCanvas.height = 0;
    sharedHistogramSampleCanvas = null;
    sharedHistogramSampleCtx = null;
  }
}
