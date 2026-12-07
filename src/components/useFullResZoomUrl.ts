import { useCallback, useEffect, useState } from "react";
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
  needsGoogleAuth: boolean;
  retryFullRes: () => void;
}

/**
 * Loads the full-resolution image URL on demand whenever the user zooms into a photo
 * (e.g. full original JPEG/PNG/HEIC from IDB or full-res WASM/Drive-hydrated RAW).
 * Reports `needsGoogleAuth` when a Google Drive photo needs a fresh sign-in to hydrate.
 */
export function useFullResZoomUrl(opts: UseFullResZoomUrlOptions): FullResZoomState {
  const { photoId, isZoomed, backend, debounceMs = 100 } = opts;
  const [retryTick, setRetryTick] = useState(0);
  const [state, setState] = useState<{
    photoId: string | null;
    url: string | null;
    loading: boolean;
    needsGoogleAuth: boolean;
  }>({ photoId: null, url: null, loading: false, needsGoogleAuth: false });

  const retryFullRes = useCallback(() => {
    setRetryTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!isZoomed || !photoId || !backend || typeof backend.getPhotoFullResPreview !== "function") {
      setState((prev) =>
        prev.loading || prev.url !== null || prev.needsGoogleAuth
          ? { photoId: photoId ?? null, url: null, loading: false, needsGoogleAuth: false }
          : prev
      );
      return;
    }

    let cancelled = false;
    setState((prev) =>
      prev.photoId === photoId && prev.url
        ? prev
        : { photoId, url: null, loading: true, needsGoogleAuth: false }
    );

    const timer = window.setTimeout(() => {
      void backend
        .getPhotoFullResPreview!(photoId)
        .then((res) => {
          if (cancelled) return;
          if (res?.fullResStatus === "needs_google_auth") {
            setState({ photoId, url: null, loading: false, needsGoogleAuth: true });
            return;
          }
          const url = res?.dataUrl?.trim() || null;
          setState({ photoId, url, loading: false, needsGoogleAuth: false });
        })
        .catch(() => {
          if (cancelled) return;
          setState({ photoId, url: null, loading: false, needsGoogleAuth: false });
        });
    }, debounceMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [backend, debounceMs, isZoomed, photoId, retryTick]);

  if (!isZoomed || !photoId || state.photoId !== photoId) {
    return {
      fullResUrl: null,
      isLoadingFullRes: false,
      needsGoogleAuth: false,
      retryFullRes,
    };
  }
  return {
    fullResUrl: state.url,
    isLoadingFullRes: state.loading,
    needsGoogleAuth: state.needsGoogleAuth,
    retryFullRes,
  };
}
