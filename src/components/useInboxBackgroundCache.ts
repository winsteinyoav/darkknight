import { MutableRefObject, useEffect, useRef } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type { TriageItem } from "../engine/triageQueue";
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
  cache: { getThumbnail: (id: string) => { dataUrl: string } | null | undefined };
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
      const liveItems = visibleItemsRef.current;
      const ids: string[] = [];
      const cur = liveItems[activeItemIdx];
      if (cur) {
        if (cur.photoIds[clampedPhotoIdx + 1]) ids.push(cur.photoIds[clampedPhotoIdx + 1]);
        if (cur.photoIds[clampedPhotoIdx - 1]) ids.push(cur.photoIds[clampedPhotoIdx - 1]);
      }
      for (const off of [1, 2, -1]) {
        const item = liveItems[activeItemIdx + off];
        if (item?.photoIds[0]) ids.push(item.photoIds[0]);
      }
      for (const id of ids) ensurePreview(id);
    }, 65);
    return () => window.clearTimeout(timer);
  }, [activePhotoId, activeItemIdx, clampedPhotoIdx, catalogIdsKey, ensurePreview]);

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
