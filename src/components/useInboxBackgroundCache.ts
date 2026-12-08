import { MutableRefObject, useEffect, useRef } from "react";
import type { Flag, ImageDataResponse, PhotoRecord } from "../types/darkknight";
import {
  pickFirstActionablePhotoId,
  type PhotoFlagLookup,
  type TriageItem,
} from "../engine/triageQueue";
import { isMobileMemoryConstrained } from "../engine/deviceProfile";
import type { BackendService } from "../services/backend/types";
import { enqueuePreFiltrationAutoEnhance } from "../services/triageAutoEnhance";

const INBOX_RESUME_PHOTO_KEY = "dk_inbox_resume_photo_id_v1";

/** Returns the exact Review photo ID the user last viewed (never cold-boot newest-first Catalog default). */
export function readInboxResumePhotoId(): string | null {
  try {
    const raw =
      typeof localStorage !== "undefined" ? localStorage.getItem(INBOX_RESUME_PHOTO_KEY) : null;
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveInboxResumePhotoId(photoId: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (photoId) localStorage.setItem(INBOX_RESUME_PHOTO_KEY, photoId);
    else localStorage.removeItem(INBOX_RESUME_PHOTO_KEY);
  } catch {
    // ignore storage errors
  }
}

/**
 * Computes bounded lookahead photo IDs for Swipe Review background preview prefetch.
 * Prioritizes:
 * 1. Next pending (`flag === "none"`) forward siblings inside the active burst,
 * 2. `pickFirstActionablePhotoId(item, photoFlags)` for upcoming items (`item + 1`, `item + 2`),
 * 3. Previous pending siblings/items, and on non-constrained desktop caches only, already-reviewed
 *    siblings/neighbors if slots remain.
 * Caps mobile / small-LRU prefetch count to `Math.max(1, Math.min(2, maxPreviews - 1))`
 * and never wastes 3-slot mobile LRU capacity prefetching already-kept/rejected photos.
 */
export function computeInboxPrefetchLookaheadIds(params: {
  visibleItems: readonly Pick<TriageItem, "photoIds">[];
  activeItemIdx: number;
  clampedPhotoIdx: number;
  activePhotoId: string | null;
  maxPreviews: number;
  isMobile?: boolean;
  photoFlags?: PhotoFlagLookup;
}): string[] {
  const { visibleItems, activeItemIdx, clampedPhotoIdx, activePhotoId, maxPreviews, photoFlags } =
    params;
  const mobile = params.isMobile ?? isMobileMemoryConstrained();
  if (visibleItems.length === 0 || activeItemIdx < 0 || activeItemIdx >= visibleItems.length) {
    return [];
  }

  const safeMax = Math.max(1, maxPreviews);
  const constrainedLru = mobile || safeMax <= 4;
  const cap = constrainedLru
    ? Math.max(1, Math.min(2, safeMax - 1))
    : Math.max(1, safeMax - 1);

  const isPending = (id: string): boolean => {
    if (!photoFlags) return true;
    const flag =
      typeof photoFlags === "function" ? photoFlags(id) : (photoFlags.get(id) ?? "none");
    return flag === "none";
  };

  const seen = new Set<string>();
  if (activePhotoId) seen.add(activePhotoId);
  const candidates: string[] = [];
  const pushId = (id: string | null | undefined, requirePending = false) => {
    if (!id || seen.has(id)) return;
    if (requirePending && !isPending(id)) return;
    seen.add(id);
    candidates.push(id);
  };

  const cur = visibleItems[activeItemIdx];
  const safePhotoIdx =
    cur && cur.photoIds.length > 0
      ? Math.max(0, Math.min(cur.photoIds.length - 1, Math.floor(clampedPhotoIdx)))
      : 0;

  // 1. Next pending forward siblings inside the active burst
  if (cur) {
    for (let i = safePhotoIdx + 1; i < cur.photoIds.length; i++) {
      pushId(cur.photoIds[i], true);
    }
  }

  // 2. First actionable (pending) photo of upcoming items (item + 1, item + 2)
  for (const off of [1, 2]) {
    const item = visibleItems[activeItemIdx + off];
    if (!item) continue;
    const actionableId = pickFirstActionablePhotoId(item as TriageItem, photoFlags, false);
    pushId(actionableId, true);
  }

  // 3. Fallback: earlier pending siblings in current burst & pending actionable photo in item - 1
  if (cur) {
    for (let i = safePhotoIdx - 1; i >= 0; i--) {
      pushId(cur.photoIds[i], true);
    }
  }
  const prevItem = visibleItems[activeItemIdx - 1];
  if (prevItem) {
    const prevActionable = pickFirstActionablePhotoId(prevItem as TriageItem, photoFlags, false);
    pushId(prevActionable, true);
  }

  // 4. Only on non-constrained desktop caches, fall back to already-reviewed siblings if slots remain
  if (!constrainedLru && candidates.length < cap) {
    if (cur) {
      pushId(cur.photoIds[safePhotoIdx + 1], false);
      pushId(cur.photoIds[safePhotoIdx - 1], false);
    }
    for (const off of [1, 2, -1]) {
      const item = visibleItems[activeItemIdx + off];
      if (!item) continue;
      pushId(pickFirstActionablePhotoId(item as TriageItem, photoFlags, true), false);
    }
  }

  return candidates.slice(0, cap);
}

/**
 * Keeps Swipe Review instant & hands-free in the background:
 * 1) Prefetches upcoming card & burst sibling previews for 0ms swipe transitions.
 * 2) Runs active-first, never-aborting Auto-Polish (survives streaming Drive sync).
 */
export function useInboxBackgroundCache(params: {
  catalogIdsKey: string;
  autoEnhanceOnIngest: boolean;
  activePhotoId: string | null;
  activeItemIdx: number;
  clampedPhotoIdx: number;
  visibleItems: readonly TriageItem[];
  allPhotosRef: MutableRefObject<PhotoRecord[]>;
  backend: BackendService;
  cache: {
    getThumbnail: (id: string) => { dataUrl: string } | null | undefined;
    getPreview?: (id: string) => ImageDataResponse | undefined;
    touchPreview?: (id: string) => unknown;
    getMaxPreviews?: () => number;
    getStats?: () => { maxPreviews: number };
    requestPreview?: (
      photoId: string,
      fetcher: (id: string) => Promise<ImageDataResponse>,
      options?: { priority?: "high" | "low" }
    ) => Promise<ImageDataResponse>;
  };
  ensurePreview: (photoId: string) => void;
  onPhotoEnhanced: (updated: PhotoRecord) => void;
}): void {
  const {
    catalogIdsKey,
    autoEnhanceOnIngest,
    activePhotoId,
    activeItemIdx,
    clampedPhotoIdx,
    visibleItems,
    allPhotosRef,
    backend,
    cache,
    ensurePreview,
    onPhotoEnhanced,
  } = params;

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const onEnhancedRef = useRef(onPhotoEnhanced);
  onEnhancedRef.current = onPhotoEnhanced;
  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;
  const activePhotoIdRef = useRef(activePhotoId);
  activePhotoIdRef.current = activePhotoId;

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return () => {
      mountedRef.current = false;
      ctrl.abort();
    };
  }, []);

  // Debounced lookahead preview prefetch: skips intermediate cards when holding down ArrowRight!
  useEffect(() => {
    const items = visibleItemsRef.current;
    if (items.length === 0 || activeItemIdx < 0) return;
    const timer = window.setTimeout(() => {
      // Promote live active photo to MRU BEFORE enqueueing background prefetches so it is never evicted
      const liveActivePhotoId = activePhotoIdRef.current;
      if (liveActivePhotoId) {
        cache.touchPreview?.(liveActivePhotoId);
      }
      const liveItems = visibleItemsRef.current;
      if (liveItems.length === 0) return;
      // Re-resolve activeItemIdx & clampedPhotoIdx LIVE against visibleItemsRef.current
      // so background imports/mutations during the 65ms debounce never pair stale indices with new items.
      let liveItemIdx = -1;
      let livePhotoIdx = 0;
      if (liveActivePhotoId) {
        for (let i = 0; i < liveItems.length; i++) {
          const pIdx = liveItems[i].photoIds.indexOf(liveActivePhotoId);
          if (pIdx >= 0) {
            liveItemIdx = i;
            livePhotoIdx = pIdx;
            break;
          }
        }
      }
      if (liveItemIdx < 0) return;
      const photoFlags = new Map<string, Flag>();
      for (const p of allPhotosRef.current) {
        photoFlags.set(p.id, p.flag);
      }
      const maxPreviews =
        typeof cache.getMaxPreviews === "function"
          ? cache.getMaxPreviews()
          : typeof cache.getStats === "function"
            ? cache.getStats().maxPreviews
            : 8;
      const ids = computeInboxPrefetchLookaheadIds({
        visibleItems: liveItems,
        activeItemIdx: liveItemIdx,
        clampedPhotoIdx: livePhotoIdx,
        activePhotoId: liveActivePhotoId,
        maxPreviews,
        photoFlags,
      });
      for (const id of ids) {
        if (typeof cache.requestPreview === "function") {
          if (cache.getPreview?.(id)) continue;
          void cache
            .requestPreview(id, (pid) => backend.getPhotoPreview(pid), {
              priority: "low",
            })
            .then(() => {
              if (activePhotoIdRef.current) {
                cache.touchPreview?.(activePhotoIdRef.current);
              }
            })
            .catch(() => {
              // Silent for background prefetch; active stage surfaces errors on demand
            });
        } else {
          ensurePreview(id);
        }
      }
    }, 65);
    return () => window.clearTimeout(timer);
  }, [
    activePhotoId,
    activeItemIdx,
    clampedPhotoIdx,
    catalogIdsKey,
    allPhotosRef,
    backend,
    cache,
    ensurePreview,
  ]);

  // Sliding-window active-first Auto-Polish: only processes the active card + next 12 upcoming
  // items instead of hammering CPU/IDB/localStorage across all 300+ photos at once!
  useEffect(() => {
    if (!catalogIdsKey || !autoEnhanceOnIngest) return;
    const runPass = () => {
      if (!mountedRef.current) return;
      const liveItems = visibleItemsRef.current;
      const windowIds = new Set<string>();
      const priorityIds: string[] = [];
      const addId = (pid: string | null | undefined) => {
        if (!pid || windowIds.has(pid)) return;
        windowIds.add(pid);
        priorityIds.push(pid);
      };
      addId(activePhotoId);
      const start = Math.max(0, activeItemIdx);
      const windowEnd = Math.min(liveItems.length, start + 13);
      for (let i = start; i < windowEnd; i += 1) {
        for (const pid of liveItems[i].photoIds) addId(pid);
      }
      const windowPhotos =
        windowIds.size > 0
          ? allPhotosRef.current.filter((p) => windowIds.has(p.id))
          : allPhotosRef.current.slice(0, 12);
      if (windowPhotos.length === 0) return;

      enqueuePreFiltrationAutoEnhance({
        photos: windowPhotos,
        priorityPhotoIds: priorityIds,
        backend,
        getCachedThumbUrl: (id) => cache.getThumbnail(id)?.dataUrl ?? null,
        getLatestPhoto: (id) => allPhotosRef.current.find((p) => p.id === id) ?? null,
        onPhotoEnhanced: (updated) => onEnhancedRef.current(updated),
        signal: abortRef.current?.signal,
      });
    };
    const timer = window.setTimeout(runPass, 140);
    const onWasmReady = () => runPass();
    window.addEventListener("dk-wasm-preview-ready", onWasmReady);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("dk-wasm-preview-ready", onWasmReady);
    };
  }, [catalogIdsKey, autoEnhanceOnIngest, activePhotoId, activeItemIdx, allPhotosRef, backend, cache]);
}
