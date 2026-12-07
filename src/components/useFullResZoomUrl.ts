import { useEffect, useState } from "react";
import type { BackendService } from "../services/backend";

export interface UseFullResZoomUrlOptions {
  photoId: string | null | undefined;
  isZoomed: boolean;
  backend?: BackendService | null;
  debounceMs?: number;
}

export interface FullResZoomState {
  fullResUrl: string | null;
  isLoadingFullRes: boolean;
}

/**
 * Loads the full-resolution image URL on demand whenever the user zooms into a photo
 * (e.g. full original JPEG/PNG/HEIC from IDB or full-res WASM/Drive-hydrated RAW).
 * Automatically cancels on zoom-out or photo switch so Fit browsing stays fast & low-RAM.
 */
export function useFullResZoomUrl(opts: UseFullResZoomUrlOptions): FullResZoomState {
  const { photoId, isZoomed, backend, debounceMs = 120 } = opts;
  const [state, setState] = useState<{
    photoId: string | null;
    url: string | null;
    loading: boolean;
  }>({ photoId: null, url: null, loading: false });

  useEffect(() => {
    if (!isZoomed || !photoId || !backend || typeof backend.getPhotoFullResPreview !== "function") {
      setState((prev) =>
        prev.loading || prev.url !== null
          ? { photoId: photoId ?? null, url: null, loading: false }
          : prev
      );
      return;
    }

    let cancelled = false;
    setState((prev) =>
      prev.photoId === photoId && prev.url
        ? prev
        : { photoId, url: null, loading: true }
    );

    const timer = window.setTimeout(() => {
      void backend
        .getPhotoFullResPreview!(photoId)
        .then((res) => {
          if (cancelled) return;
          const url = res?.dataUrl?.trim() || null;
          setState({ photoId, url, loading: false });
        })
        .catch(() => {
          if (cancelled) return;
          setState({ photoId, url: null, loading: false });
        });
    }, debounceMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [backend, debounceMs, isZoomed, photoId]);

  if (!isZoomed || !photoId || state.photoId !== photoId) {
    return { fullResUrl: null, isLoadingFullRes: false };
  }
  return {
    fullResUrl: state.url,
    isLoadingFullRes: state.loading,
  };
}
