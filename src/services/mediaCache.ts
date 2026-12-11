import { useCallback, useSyncExternalStore } from "react";
import { ImageDataResponse } from "../types/darkknight";
import { isMobileMemoryConstrained } from "../engine/deviceProfile";

export interface MediaCacheOptions {
  maxThumbnails?: number;
  maxPreviews?: number;
  maxConcurrentThumbnails?: number;
  maxConcurrentPreviews?: number;
}

export type PreviewRequestPriority = "high" | "low";

export interface PreviewRequestOptions {
  priority?: PreviewRequestPriority;
}

export interface MediaCacheStats {
  thumbnailCount: number;
  previewCount: number;
  activeThumbnailFetches: number;
  queuedThumbnailFetches: number;
  activePreviewFetches: number;
  queuedPreviewFetches: number;
  peakConcurrentThumbnails: number;
  peakConcurrentPreviews: number;
  maxThumbnails: number;
  maxPreviews: number;
  maxConcurrentThumbnails: number;
  maxConcurrentPreviews: number;
}

type Listener = () => void;

class BoundedLru<K, V> {
  private readonly map = new Map<K, V>();

  constructor(public readonly maxSize: number) {}

  get size(): number {
    return this.map.size;
  }

  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V): K[] {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);

    const evicted: K[] = [];
    while (this.map.size > this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
      evicted.push(oldestKey);
    }
    return evicted;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): K[] {
    const keys = Array.from(this.map.keys());
    this.map.clear();
    return keys;
  }

  entries(): IterableIterator<[K, V]> {
    return this.map.entries();
  }
}

interface QueuedThumbTask {
  photoId: string;
  fetcher: (photoId: string) => Promise<ImageDataResponse>;
  promise: Promise<ImageDataResponse | null>;
  resolve: (value: ImageDataResponse | null) => void;
  reject: (err: unknown) => void;
}

interface QueuedPreviewTask {
  photoId: string;
  fetcher: (photoId: string) => Promise<ImageDataResponse>;
  priority: PreviewRequestPriority;
  reqEpoch: number;
  reqEvictVer: number;
  promise: Promise<ImageDataResponse>;
  resolve: (value: ImageDataResponse) => void;
  reject: (err: unknown) => void;
}

export const DEFAULT_MAX_THUMBNAILS = 400;
export const DEFAULT_MAX_PREVIEWS = 16;
export const DEFAULT_MAX_CONCURRENT_THUMBNAILS = 6;
export const DEFAULT_MAX_CONCURRENT_PREVIEWS = 3;

export const MOBILE_MAX_THUMBNAILS = 96;
export const MOBILE_MAX_PREVIEWS = 8;
export const MOBILE_MAX_CONCURRENT_THUMBNAILS = 4;
export const MOBILE_MAX_CONCURRENT_PREVIEWS = 2;

export class MediaCache {
  private readonly thumbnails: BoundedLru<string, ImageDataResponse>;
  private readonly previews: BoundedLru<string, ImageDataResponse>;
  private readonly maxConcurrentThumbnails: number;
  private readonly maxConcurrentPreviews: number;

  private readonly thumbQueue: QueuedThumbTask[] = [];
  private readonly queuedThumbMap = new Map<string, QueuedThumbTask>();
  private readonly activeThumbPromises = new Map<
    string,
    Promise<ImageDataResponse | null>
  >();
  private activeThumbCount = 0;
  private peakConcurrentThumbnails = 0;

  private readonly highPreviewQueue: QueuedPreviewTask[] = [];
  private readonly lowPreviewQueue: QueuedPreviewTask[] = [];
  private readonly queuedPreviewMap = new Map<string, QueuedPreviewTask>();
  private readonly activePreviewPromises = new Map<
    string,
    Promise<ImageDataResponse>
  >();
  private activePreviewCount = 0;
  private peakConcurrentPreviews = 0;

  private readonly thumbKeyListeners = new Map<string, Set<Listener>>();
  private readonly previewKeyListeners = new Map<string, Set<Listener>>();
  private clearEpoch = 0;
  private readonly evictedVersion = new Map<string, number>();
  private readonly previewErrorKeyListeners = new Map<string, Set<Listener>>();
  private readonly previewErrors = new Map<string, string>();
  private readonly thumbGlobalListeners = new Set<Listener>();
  private readonly previewGlobalListeners = new Set<Listener>();

  private thumbRecordCache: Record<string, ImageDataResponse> = {};
  private thumbRecordDirty = false;
  private previewRecordCache: Record<string, ImageDataResponse> = {};
  private previewRecordDirty = false;

  constructor(options?: MediaCacheOptions) {
    const mobile = isMobileMemoryConstrained();
    this.thumbnails = new BoundedLru(
      Math.max(1, options?.maxThumbnails ?? (mobile ? MOBILE_MAX_THUMBNAILS : DEFAULT_MAX_THUMBNAILS))
    );
    this.previews = new BoundedLru(
      Math.max(1, options?.maxPreviews ?? (mobile ? MOBILE_MAX_PREVIEWS : DEFAULT_MAX_PREVIEWS))
    );
    this.maxConcurrentThumbnails = Math.max(
      1,
      options?.maxConcurrentThumbnails ??
        (mobile ? MOBILE_MAX_CONCURRENT_THUMBNAILS : DEFAULT_MAX_CONCURRENT_THUMBNAILS)
    );
    this.maxConcurrentPreviews = Math.max(
      1,
      options?.maxConcurrentPreviews ??
        (mobile ? MOBILE_MAX_CONCURRENT_PREVIEWS : DEFAULT_MAX_CONCURRENT_PREVIEWS)
    );
  }

  public getThumbnail(photoId: string): ImageDataResponse | undefined {
    return this.thumbnails.peek(photoId);
  }

  public getPreview(photoId: string): ImageDataResponse | undefined {
    return this.previews.peek(photoId);
  }

  public touchThumbnail(photoId: string): ImageDataResponse | undefined {
    return this.thumbnails.get(photoId);
  }

  public touchPreview(photoId: string): ImageDataResponse | undefined {
    return this.previews.get(photoId);
  }

  public setThumbnail(photoId: string, image: ImageDataResponse): void {
    const evicted = this.thumbnails.set(photoId, image);
    this.thumbRecordDirty = true;
    this.notifyThumbListeners(photoId, evicted);
  }

  public setPreview(photoId: string, image: ImageDataResponse): void {
    const evicted = this.previews.set(photoId, image);
    this.previewRecordDirty = true;
    this.clearPreviewError(photoId);
    this.notifyPreviewListeners(photoId, evicted);
  }

  public getPreviewError(photoId: string): string | null {
    return this.previewErrors.get(photoId) ?? null;
  }

  public setPreviewError(photoId: string, message: string): void {
    const clean = message.trim() || "Source File Offline / Missing";
    if (this.previewErrors.get(photoId) === clean) return;
    this.previewErrors.set(photoId, clean);
    this.emitKey(this.previewErrorKeyListeners, photoId);
  }

  public clearPreviewError(photoId: string): void {
    if (!this.previewErrors.delete(photoId)) return;
    this.emitKey(this.previewErrorKeyListeners, photoId);
  }

  public requestThumbnail(
    photoId: string,
    fetcher: (id: string) => Promise<ImageDataResponse>
  ): Promise<ImageDataResponse | null> {
    const cached = this.thumbnails.get(photoId);
    if (cached) {
      return Promise.resolve(cached);
    }

    const active = this.activeThumbPromises.get(photoId);
    if (active) {
      return active;
    }

    const queued = this.queuedThumbMap.get(photoId);
    if (queued) {
      // Promote to LIFO tail so visible/recently-requested cards load first
      const idx = this.thumbQueue.indexOf(queued);
      if (idx !== -1 && idx !== this.thumbQueue.length - 1) {
        this.thumbQueue.splice(idx, 1);
        this.thumbQueue.push(queued);
      }
      return queued.promise;
    }

    let resolveFn!: (value: ImageDataResponse | null) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<ImageDataResponse | null>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const task: QueuedThumbTask = {
      photoId,
      fetcher,
      promise,
      resolve: resolveFn,
      reject: rejectFn,
    };

    this.queuedThumbMap.set(photoId, task);
    this.thumbQueue.push(task);
    this.drainThumbnailQueue();
    return promise;
  }

  public cancelQueuedThumbnail(photoId: string): boolean {
    const queued = this.queuedThumbMap.get(photoId);
    if (!queued) return false;
    this.queuedThumbMap.delete(photoId);
    const idx = this.thumbQueue.indexOf(queued);
    if (idx !== -1) {
      this.thumbQueue.splice(idx, 1);
    }
    queued.resolve(null);
    return true;
  }

  private drainThumbnailQueue(): void {
    while (
      this.activeThumbCount < this.maxConcurrentThumbnails &&
      this.thumbQueue.length > 0
    ) {
      // LIFO pop: prioritize the most recently mounted / visible cards
      const task = this.thumbQueue.pop()!;
      this.queuedThumbMap.delete(task.photoId);

      // Re-check cache in case it arrived while queued
      const cached = this.thumbnails.get(task.photoId);
      if (cached) {
        task.resolve(cached);
        continue;
      }

      this.activeThumbCount += 1;
      if (this.activeThumbCount > this.peakConcurrentThumbnails) {
        this.peakConcurrentThumbnails = this.activeThumbCount;
      }
      this.activeThumbPromises.set(task.photoId, task.promise);

      Promise.resolve()
        .then(() => task.fetcher(task.photoId))
        .then(
          (img) => {
            this.setThumbnail(task.photoId, img);
            task.resolve(img);
          },
          (err) => {
            task.reject(err);
          }
        )
        .finally(() => {
          this.activeThumbPromises.delete(task.photoId);
          this.activeThumbCount = Math.max(0, this.activeThumbCount - 1);
          this.drainThumbnailQueue();
        });
    }
  }

  public requestPreview(
    photoId: string,
    fetcher: (id: string) => Promise<ImageDataResponse>,
    options?: PreviewRequestOptions
  ): Promise<ImageDataResponse> {
    const cached = this.previews.get(photoId);
    if (cached) {
      this.clearPreviewError(photoId);
      return Promise.resolve(cached);
    }

    const active = this.activePreviewPromises.get(photoId);
    if (active) {
      return active;
    }

    const priority: PreviewRequestPriority = options?.priority ?? "high";
    const queued = this.queuedPreviewMap.get(photoId);
    if (queued) {
      if (priority === "high" && queued.priority !== "high") {
        const idx = this.lowPreviewQueue.indexOf(queued);
        if (idx !== -1) this.lowPreviewQueue.splice(idx, 1);
        queued.priority = "high";
        this.highPreviewQueue.push(queued);
      }
      return queued.promise;
    }

    this.clearPreviewError(photoId);
    let resolveFn!: (value: ImageDataResponse) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<ImageDataResponse>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const task: QueuedPreviewTask = {
      photoId,
      fetcher,
      priority,
      reqEpoch: this.clearEpoch,
      reqEvictVer: this.evictedVersion.get(photoId) ?? 0,
      promise,
      resolve: resolveFn,
      reject: rejectFn,
    };

    this.queuedPreviewMap.set(photoId, task);
    if (priority === "high") {
      this.highPreviewQueue.push(task);
    } else {
      this.lowPreviewQueue.push(task);
    }
    this.drainPreviewQueue();
    return promise;
  }

  private removeQueuedPreview(photoId: string): void {
    const queued = this.queuedPreviewMap.get(photoId);
    if (!queued) return;
    this.queuedPreviewMap.delete(photoId);
    const q = queued.priority === "high" ? this.highPreviewQueue : this.lowPreviewQueue;
    const idx = q.indexOf(queued);
    if (idx !== -1) q.splice(idx, 1);
  }

  private drainPreviewQueue(): void {
    while (
      this.activePreviewCount < this.maxConcurrentPreviews &&
      (this.highPreviewQueue.length > 0 || this.lowPreviewQueue.length > 0)
    ) {
      const task =
        this.highPreviewQueue.length > 0
          ? this.highPreviewQueue.shift()!
          : this.lowPreviewQueue.shift()!;
      this.queuedPreviewMap.delete(task.photoId);

      // Re-check cache in case it arrived while queued
      const cached = this.previews.get(task.photoId);
      if (cached) {
        this.clearPreviewError(task.photoId);
        task.resolve(cached);
        continue;
      }

      this.activePreviewCount += 1;
      if (this.activePreviewCount > this.peakConcurrentPreviews) {
        this.peakConcurrentPreviews = this.activePreviewCount;
      }
      this.activePreviewPromises.set(task.photoId, task.promise);

      Promise.resolve()
        .then(() => task.fetcher(task.photoId))
        .then(
          (img) => {
            if (
              this.clearEpoch === task.reqEpoch &&
              (this.evictedVersion.get(task.photoId) ?? 0) === task.reqEvictVer
            ) {
              this.setPreview(task.photoId, img);
            }
            task.resolve(img);
          },
          (err) => {
            task.reject(err);
          }
        )
        .finally(() => {
          if (this.activePreviewPromises.get(task.photoId) === task.promise) {
            this.activePreviewPromises.delete(task.photoId);
          }
          this.activePreviewCount = Math.max(0, this.activePreviewCount - 1);
          this.drainPreviewQueue();
        });
    }
  }

  public evictThumbnail(photoId: string): void {
    this.cancelQueuedThumbnail(photoId);
    if (this.thumbnails.delete(photoId)) {
      this.thumbRecordDirty = true;
      this.notifyThumbListeners(photoId, []);
    }
  }

  public evictPreview(photoId: string): void {
    this.evictedVersion.set(photoId, (this.evictedVersion.get(photoId) ?? 0) + 1);
    this.removeQueuedPreview(photoId);
    this.activePreviewPromises.delete(photoId);
    this.clearPreviewError(photoId);
    if (this.previews.delete(photoId)) {
      this.previewRecordDirty = true;
      this.notifyPreviewListeners(photoId, []);
    }
  }

  public evict(photoId: string): void {
    this.evictThumbnail(photoId);
    this.evictPreview(photoId);
  }

  public clear(): void {
    this.clearEpoch += 1;
    this.evictedVersion.clear();
    this.highPreviewQueue.length = 0;
    this.lowPreviewQueue.length = 0;
    this.queuedPreviewMap.clear();
    this.activePreviewPromises.clear();
    while (this.thumbQueue.length > 0) {
      const task = this.thumbQueue.pop()!;
      this.queuedThumbMap.delete(task.photoId);
      task.resolve(null);
    }
    const clearedThumbs = this.thumbnails.clear();
    const clearedPreviews = this.previews.clear();
    const clearedErrors = Array.from(this.previewErrors.keys());
    this.previewErrors.clear();
    this.peakConcurrentThumbnails = 0;
    this.peakConcurrentPreviews = 0;

    if (clearedThumbs.length > 0) {
      this.thumbRecordDirty = true;
      for (const id of clearedThumbs) {
        this.emitKey(this.thumbKeyListeners, id);
      }
      this.emitSet(this.thumbGlobalListeners);
    }
    if (clearedPreviews.length > 0) {
      this.previewRecordDirty = true;
      for (const id of clearedPreviews) {
        this.emitKey(this.previewKeyListeners, id);
      }
      this.emitSet(this.previewGlobalListeners);
    }
    for (const id of clearedErrors) {
      this.emitKey(this.previewErrorKeyListeners, id);
    }
  }

  public getThumbnailRecord(): Record<string, ImageDataResponse> {
    if (this.thumbRecordDirty) {
      const next: Record<string, ImageDataResponse> = {};
      for (const [k, v] of this.thumbnails.entries()) {
        next[k] = v;
      }
      this.thumbRecordCache = next;
      this.thumbRecordDirty = false;
    }
    return this.thumbRecordCache;
  }

  public getPreviewRecord(): Record<string, ImageDataResponse> {
    if (this.previewRecordDirty) {
      const next: Record<string, ImageDataResponse> = {};
      for (const [k, v] of this.previews.entries()) {
        next[k] = v;
      }
      this.previewRecordCache = next;
      this.previewRecordDirty = false;
    }
    return this.previewRecordCache;
  }

  public subscribeThumbnail(photoId: string, listener: Listener): () => void {
    let set = this.thumbKeyListeners.get(photoId);
    if (!set) {
      set = new Set();
      this.thumbKeyListeners.set(photoId, set);
    }
    set.add(listener);
    return () => {
      const cur = this.thumbKeyListeners.get(photoId);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.thumbKeyListeners.delete(photoId);
      }
    };
  }

  public subscribePreview(photoId: string, listener: Listener): () => void {
    let set = this.previewKeyListeners.get(photoId);
    if (!set) {
      set = new Set();
      this.previewKeyListeners.set(photoId, set);
    }
    set.add(listener);
    return () => {
      const cur = this.previewKeyListeners.get(photoId);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.previewKeyListeners.delete(photoId);
      }
    };
  }

  public subscribePreviewError(photoId: string, listener: Listener): () => void {
    let set = this.previewErrorKeyListeners.get(photoId);
    if (!set) {
      set = new Set();
      this.previewErrorKeyListeners.set(photoId, set);
    }
    set.add(listener);
    return () => {
      const cur = this.previewErrorKeyListeners.get(photoId);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.previewErrorKeyListeners.delete(photoId);
      }
    };
  }

  public subscribeThumbnails(listener: Listener): () => void {
    this.thumbGlobalListeners.add(listener);
    return () => {
      this.thumbGlobalListeners.delete(listener);
    };
  }

  public subscribePreviews(listener: Listener): () => void {
    this.previewGlobalListeners.add(listener);
    return () => {
      this.previewGlobalListeners.delete(listener);
    };
  }

  public getStats(): MediaCacheStats {
    return {
      thumbnailCount: this.thumbnails.size,
      previewCount: this.previews.size,
      activeThumbnailFetches: this.activeThumbCount,
      queuedThumbnailFetches: this.thumbQueue.length,
      activePreviewFetches: this.activePreviewCount,
      queuedPreviewFetches: this.highPreviewQueue.length + this.lowPreviewQueue.length,
      peakConcurrentThumbnails: this.peakConcurrentThumbnails,
      peakConcurrentPreviews: this.peakConcurrentPreviews,
      maxThumbnails: this.thumbnails.maxSize,
      maxPreviews: this.previews.maxSize,
      maxConcurrentThumbnails: this.maxConcurrentThumbnails,
      maxConcurrentPreviews: this.maxConcurrentPreviews,
    };
  }

  public getMaxPreviews(): number {
    return this.previews.maxSize;
  }

  public getMaxConcurrentPreviews(): number {
    return this.maxConcurrentPreviews;
  }

  /** Sheds non-active previews & trims old thumbnails when iOS backgrounds the PWA. */
  public shedNonActive(
    keepPhotoId: string | null,
    maxRetainedThumbs = 16
  ): { evictedPreviews: number; evictedThumbs: number } {
    let evictedPreviews = 0;
    const evictedPreviewIds: string[] = [];
    for (const [key] of Array.from(this.previews.entries())) {
      if (key !== keepPhotoId) {
        this.previews.delete(key);
        evictedPreviewIds.push(key);
        evictedPreviews++;
      }
    }
    if (evictedPreviews > 0) {
      this.previewRecordDirty = true;
      for (const id of evictedPreviewIds) this.emitKey(this.previewKeyListeners, id);
      this.emitSet(this.previewGlobalListeners);
    }
    let evictedThumbs = 0;
    const thumbKeys = Array.from(this.thumbnails.entries()).map(([k]) => k);
    if (thumbKeys.length > maxRetainedThumbs) {
      const dropCount = thumbKeys.length - maxRetainedThumbs;
      const dropped: string[] = [];
      for (let i = 0; i < thumbKeys.length && dropped.length < dropCount; i++) {
        if (thumbKeys[i] === keepPhotoId) continue;
        this.thumbnails.delete(thumbKeys[i]);
        dropped.push(thumbKeys[i]);
        evictedThumbs++;
      }
      if (dropped.length > 0) {
        this.thumbRecordDirty = true;
        for (const id of dropped) this.emitKey(this.thumbKeyListeners, id);
        this.emitSet(this.thumbGlobalListeners);
      }
    }
    return { evictedPreviews, evictedThumbs };
  }

  private emitSet(set: Set<Listener>): void {
    for (const listener of set) {
      listener();
    }
  }

  private emitKey(map: Map<string, Set<Listener>>, key: string): void {
    const set = map.get(key);
    if (!set) return;
    this.emitSet(set);
  }

  private notifyThumbListeners(photoId: string, evicted: string[]): void {
    this.emitKey(this.thumbKeyListeners, photoId);
    for (const evId of evicted) {
      this.emitKey(this.thumbKeyListeners, evId);
    }
    this.emitSet(this.thumbGlobalListeners);
  }

  private notifyPreviewListeners(photoId: string, evicted: string[]): void {
    this.emitKey(this.previewKeyListeners, photoId);
    for (const evId of evicted) {
      this.emitKey(this.previewKeyListeners, evId);
    }
    this.emitSet(this.previewGlobalListeners);
  }
}

export function createMediaCache(options?: MediaCacheOptions): MediaCache {
  return new MediaCache(options);
}

export const mediaCache = createMediaCache();

export function usePhotoThumbnail(
  photoId: string | null | undefined,
  cache: MediaCache = mediaCache
): ImageDataResponse | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!photoId) return () => {};
      return cache.subscribeThumbnail(photoId, listener);
    },
    [cache, photoId]
  );

  const getSnapshot = useCallback(
    () => (photoId ? cache.getThumbnail(photoId) : undefined),
    [cache, photoId]
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePhotoPreview(
  photoId: string | null | undefined,
  cache: MediaCache = mediaCache
): ImageDataResponse | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!photoId) return () => {};
      return cache.subscribePreview(photoId, listener);
    },
    [cache, photoId]
  );

  const getSnapshot = useCallback(
    () => (photoId ? cache.getPreview(photoId) : undefined),
    [cache, photoId]
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePhotoPreviewError(
  photoId: string | null | undefined,
  cache: MediaCache = mediaCache
): string | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!photoId) return () => {};
      return cache.subscribePreviewError(photoId, listener);
    },
    [cache, photoId]
  );

  const getSnapshot = useCallback(
    () => (photoId ? cache.getPreviewError(photoId) : null),
    [cache, photoId]
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
