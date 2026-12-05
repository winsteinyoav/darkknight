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
    if (visibleItems.length === 0 || activeItemIdx < 0) return;
    const timer = window.setTimeout(() => {
      const ids: string[] = [];
      const cur = visibleItems[activeItemIdx];
      if (cur) {
        if (cur.photoIds[clampedPhotoIdx + 1]) ids.push(cur.photoIds[clampedPhotoIdx + 1]);
        if (cur.photoIds[clampedPhotoIdx - 1]) ids.push(cur.photoIds[clampedPhotoIdx - 1]);
      }
      for (const off of [1, 2, -1]) {
        const item = visibleItems[activeItemIdx + off];
        if (item?.photoIds[0]) ids.push(item.photoIds[0]);
      }
      for (const id of ids) ensurePreview(id);
    }, 65);
    return () => window.clearTimeout(timer);
  }, [activeItemIdx, clampedPhotoIdx, visibleItems, ensurePreview]);

  // Active-first, never-aborting background Auto-Polish (also re-triggers when WASM upgrades a RAW placeholder)
  useEffect(() => {
    if (!catalogIdsKey || !autoEnhanceOnIngest) return;
    const runPass = () => {
      if (!mountedRef.current) return;
      const priorityIds: string[] = [];
      if (activePhotoId) priorityIds.push(activePhotoId);
      const start = Math.max(0, activeItemIdx);
      for (let i = start; i < Math.min(visibleItems.length, start + 5); i += 1) {
        for (const pid of visibleItems[i].photoIds) priorityIds.push(pid);
      }
      enqueuePreFiltrationAutoEnhance({
        photos: allPhotosRef.current,
        priorityPhotoIds: priorityIds,
        backend,
        getCachedThumbUrl: (id) => cache.getThumbnail(id)?.dataUrl ?? null,
        getLatestPhoto: (id) => allPhotosRef.current.find((p) => p.id === id) ?? null,
        onPhotoEnhanced: (updated) => onEnhancedRef.current(updated),
        signal: abortRef.current?.signal,
      });
    };
    const timer = window.setTimeout(runPass, 100);
    const onWasmReady = () => runPass();
    window.addEventListener("dk-wasm-preview-ready", onWasmReady);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("dk-wasm-preview-ready", onWasmReady);
    };
  }, [catalogIdsKey, autoEnhanceOnIngest, activePhotoId, activeItemIdx, visibleItems, allPhotosRef, backend, cache]);
}
