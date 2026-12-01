import React, { useCallback, useMemo, useSyncExternalStore } from "react";
import { BackendService } from "../services/backend";
import { MediaCache } from "../services/mediaCache";
import {
  MultiSelectionState,
  SelectionModifiers,
  computeNextSelection,
  pickInitialCompareCandidate,
  stepCompareCandidate,
} from "./selectionHelpers";
import {
  CatalogContextValue,
  DarkKnightActions,
  DarkKnightContextValue,
  DarkKnightState,
  DevelopContextValue,
  ToastMessage,
  UiContextValue,
  ViewportContextValue,
} from "./storeTypes";
import {
  UiProvider,
  useMediaCache,
  useOptionalMediaCache,
  useUi,
  useUiStore,
} from "./UiContext";
import {
  ViewportProvider,
  useViewport,
  useViewportStore,
} from "./ViewportContext";
import {
  CatalogProvider,
  useCatalog,
  useCatalogStore,
} from "./CatalogContext";
import {
  DevelopProvider,
  useDevelop,
  useDevelopStore,
} from "./DevelopContext";

export type {
  CatalogContextValue,
  DarkKnightActions,
  DarkKnightContextValue,
  DarkKnightState,
  DevelopContextValue,
  MultiSelectionState,
  SelectionModifiers,
  ToastMessage,
  UiContextValue,
  ViewportContextValue,
};

export {
  CatalogProvider,
  DevelopProvider,
  UiProvider,
  ViewportProvider,
  computeNextSelection,
  pickInitialCompareCandidate,
  stepCompareCandidate,
  useCatalog,
  useCatalogStore,
  useDevelop,
  useDevelopStore,
  useMediaCache,
  useOptionalMediaCache,
  useUi,
  useUiStore,
  useViewport,
  useViewportStore,
};

export interface DarkKnightProviderProps {
  children: React.ReactNode;
  backend?: BackendService;
  cache?: MediaCache;
}

/**
 * Thin root composition provider nesting the 4 isolated domain contexts:
 * Ui -> Viewport -> Catalog -> Develop.
 *
 * Thumbnail & preview caches live exclusively in off-React `MediaCache`
 * (zero root store state mirrors).
 */
export const DarkKnightProvider: React.FC<DarkKnightProviderProps> = ({
  children,
  backend,
  cache,
}) => {
  return (
    <UiProvider backend={backend} cache={cache}>
      <ViewportProvider>
        <CatalogProvider>
          <DevelopProvider>{children}</DevelopProvider>
        </CatalogProvider>
      </ViewportProvider>
    </UiProvider>
  );
};

/**
 * @deprecated Use granular hooks (`useCatalog`, `useDevelop`, `useViewport`, `useUi`, `useMediaCache`).
 * Backward-compatible unified facade over all 4 domain contexts, preserved
 * only for legacy/test consumers.
 */
export function useDarkKnight(): DarkKnightContextValue {
  const ui = useUi();
  const viewport = useViewport();
  const catalog = useCatalog();
  const develop = useDevelop();
  const cache = useMediaCache();

  const subscribePreviews = useCallback(
    (listener: () => void) => cache.subscribePreviews(listener),
    [cache]
  );
  const getPreviewsSnapshot = useCallback(
    () => cache.getPreviewRecord(),
    [cache]
  );
  const previewCache = useSyncExternalStore(
    subscribePreviews,
    getPreviewsSnapshot,
    getPreviewsSnapshot
  );
  const thumbnailCache = cache.getThumbnailRecord();

  return useMemo<DarkKnightContextValue>(
    () => ({
      ...ui,
      ...viewport,
      ...catalog,
      ...develop,
      selectedPhoto: develop.selectedPhoto,
      thumbnailCache,
      previewCache,
    }),
    [ui, viewport, catalog, develop, thumbnailCache, previewCache]
  );
}
