import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActiveModule, LibraryView } from "../types/darkknight";
import { BackendService, getBackend } from "../services/backend";
import { MediaCache, mediaCache } from "../services/mediaCache";
import { isMobileMemoryConstrained } from "../engine/deviceProfile";
import { previewImageLruCache } from "../engine/previewImageCache";
import { terminateRawWasmWorker } from "../engine/rawWasmClient";
import { clearRawOriginalFallbackCache } from "../services/backend/browserIdbCache";
import {
  onStorageQuotaExceeded,
  safeReadJson,
  safeWriteJson,
} from "./storageGuard";
import {
  CopySettingsModalMode,
  DEFAULT_SPOT_TOOL_DEFAULTS,
  LightsOutMode,
  StoreBridge,
  ToastMessage,
  UiContextValue,
} from "./storeTypes";

const UI_PANELS_STORAGE_KEY = "dk_ui_panels_v1";
const LIGHTS_OUT_SEQUENCE: readonly LightsOutMode[] = ["normal", "dimmed", "black"];

interface PanelsLayoutState {
  leftPanelCollapsed: boolean;
  rightPanelCollapsed: boolean;
  soloStageMode: boolean;
}

interface PersistedPanelsState {
  leftPanelCollapsed: boolean;
  rightPanelCollapsed: boolean;
  soloStageMode?: boolean;
}

const DEFAULT_PANELS_STATE: PanelsLayoutState = {
  leftPanelCollapsed: false,
  rightPanelCollapsed: false,
  soloStageMode: false,
};

function getSafeLocalStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isValidPersistedPanelsState(v: unknown): v is PersistedPanelsState {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  if (typeof obj.leftPanelCollapsed !== "boolean") return false;
  if (typeof obj.rightPanelCollapsed !== "boolean") return false;
  if (
    obj.soloStageMode !== undefined &&
    typeof obj.soloStageMode !== "boolean"
  ) {
    return false;
  }
  return true;
}

function readInitialPanelsState(): PanelsLayoutState {
  const result = safeReadJson<PersistedPanelsState>(
    getSafeLocalStorage(),
    UI_PANELS_STORAGE_KEY,
    isValidPersistedPanelsState,
    DEFAULT_PANELS_STATE
  );
  return {
    leftPanelCollapsed: result.value.leftPanelCollapsed,
    rightPanelCollapsed: result.value.rightPanelCollapsed,
    soloStageMode: Boolean(result.value.soloStageMode),
  };
}

type ModalKey =
  | "export"
  | "copySettings"
  | "shortcuts"
  | "smartCollection"
  | "enhance"
  | "catalogBackup"
  | "duplicate"
  | "contactSheet"
  | "dateShift";

const INITIAL_MODALS: Record<ModalKey, boolean> = {
  export: false,
  copySettings: false,
  shortcuts: false,
  smartCollection: false,
  enhance: false,
  catalogBackup: false,
  duplicate: false,
  contactSheet: false,
  dateShift: false,
};

export interface StoreInternals {
  backend: BackendService;
  cache: MediaCache;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  setActiveModuleRaw: React.Dispatch<React.SetStateAction<ActiveModule>>;
  setLibraryViewRaw: React.Dispatch<React.SetStateAction<LibraryView>>;
  setExportModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setRemoveModalPhotoIdRaw: React.Dispatch<React.SetStateAction<string | null>>;
  setCopySettingsModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setSmartCollectionModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setEnhanceModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  removeModalPhotoIdRef: React.MutableRefObject<string | null>;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
  dismissToast: () => void;
}

const StoreInternalsContext = createContext<StoreInternals | null>(null);
const UiContext = createContext<UiContextValue | null>(null);

function createNoopBridge(): StoreBridge {
  return {
    resetViewportForNavigation: () => {},
    resetBeforeAfterMode: () => {},
    syncActiveMaskForPhoto: () => {},
    reconcileMaskSelection: () => {},
    clearMaskState: () => {},
    activateMask: () => {},
    exitCropModeIfActive: () => {},
    isCropModeActive: () => false,
    getActiveMaskId: () => null,
    syncActiveSpotForPhoto: () => {},
    reconcileSpotSelection: () => {},
    clearSpotState: () => {},
    activateSpot: () => {},
    exitSpotModeIfActive: () => {},
    getActiveSpotId: () => null,
    getSpotToolDefaults: () => ({ ...DEFAULT_SPOT_TOOL_DEFAULTS }),
    exitWbPickerModeIfActive: () => {},
    exitReferenceViewIfActive: () => {},
    findPhotoById: () => null,
    getSelectedPhotoId: () => null,
    getSelectedPhotoIds: () => [],
    getOrderedPhotoIds: () => [],
    patchLocalPhoto: () => {},
    refreshCatalog: async () => {},
    refreshKeywords: async () => {},
    refreshSmartCollections: async () => {},
    hasActiveFiltersNow: () => false,
    enterCompareView: () => {},
    enterSurveyView: () => {},
    flushPendingEdits: async () => {},
    commitPendingSliderHistory: () => {},
    clearPreviewEdits: () => {},
    prepareCropMode: () => false,
    finalizeCropMode: () => {},
    getSelectedPhotoMasks: () => null,
    getSelectedPhotoSpots: () => null,
    clearPendingEditsForPhoto: () => {},
    evictPhotoHistory: () => {},
    refreshPresets: async () => {},
    refreshExportPresets: async () => {},
  };
}

export interface UiProviderProps {
  children: React.ReactNode;
  backend?: BackendService;
  cache?: MediaCache;
}

export const UiProvider: React.FC<UiProviderProps> = ({
  children,
  backend: injectedBackend,
  cache: injectedCache,
}) => {
  const backend = useMemo(
    () => injectedBackend ?? getBackend(),
    [injectedBackend]
  );
  const cache = injectedCache ?? mediaCache;
  const isDesktop = backend.isDesktopRuntime();

  const [activeModule, setActiveModuleState] = useState<ActiveModule>("library");
  const [libraryView, setLibraryViewState] = useState<LibraryView>("grid");
  const [thumbSize, setThumbSize] = useState<number>(190);
  const [gridColumnCount, setGridColumnCount] = useState<number>(4);
  const [autoAdvance, setAutoAdvanceState] = useState<boolean>(false);
  const [lightsOutMode, setLightsOutMode] = useState<LightsOutMode>("normal");
  const [panelsState, setPanelsState] = useState<PanelsLayoutState>(
    readInitialPanelsState
  );
  const panelsStateRef = useRef<PanelsLayoutState>(panelsState);
  panelsStateRef.current = panelsState;

  const [modals, setModals] = useState<Record<ModalKey, boolean>>(INITIAL_MODALS);
  const [removeModalPhotoId, setRemoveModalPhotoId] = useState<string | null>(null);
  const [copySettingsModalMode, setCopySettingsModalMode] =
    useState<CopySettingsModalMode>("copy");
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const setModal = useCallback(
    (key: ModalKey, next: React.SetStateAction<boolean>) => {
      setModals((prev) => {
        const val = typeof next === "function" ? next(prev[key]) : next;
        return prev[key] === val ? prev : { ...prev, [key]: val };
      });
    },
    []
  );

  const bridgeRef = useRef<StoreBridge>(createNoopBridge());
  const removeModalPhotoIdRef = useRef<string | null>(removeModalPhotoId);
  removeModalPhotoIdRef.current = removeModalPhotoId;
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastQuotaToastAtRef = useRef<number>(0);

  const showToast = useCallback(
    (
      message: string,
      detail?: string,
      type: ToastMessage["type"] = "info",
      isExport = false
    ) => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      setToast({ id: Date.now(), message, detail, type, isExport });
      toastTimerRef.current = setTimeout(() => {
        setToast(null);
      }, 5000);
    },
    []
  );

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);

  // Surface localStorage QuotaExceededError as a clear non-blocking warning toast
  useEffect(() => {
    return onStorageQuotaExceeded(() => {
      const now = Date.now();
      if (now - lastQuotaToastAtRef.current < 3000) return;
      lastQuotaToastAtRef.current = now;
      showToast(
        "Storage quota exceeded",
        "Browser storage is full — recent changes could not be saved locally.",
        "error"
      );
    });
  }, [showToast]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Progressive WASM RAW preview hot-swap into MediaCache + iPhone background memory shedding
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onWasmPreviewReady = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          photoId: string;
          dataUrl: string;
          width: number;
          height: number;
          mimeType: string;
          upgradeThumbnail?: boolean;
        }>
      ).detail;
      if (!detail?.photoId || !detail.dataUrl) return;
      const imgResp = {
        photoId: detail.photoId,
        dataUrl: detail.dataUrl,
        width: detail.width,
        height: detail.height,
        mimeType: detail.mimeType,
      };
      cache.setPreview(detail.photoId, imgResp);
      if (detail.upgradeThumbnail) {
        cache.setThumbnail(detail.photoId, imgResp);
      }
    };
    window.addEventListener("dk-wasm-preview-ready", onWasmPreviewReady);

    const shedMemory = () => {
      if (!isMobileMemoryConstrained()) return;
      const activeId = bridgeRef.current.getSelectedPhotoId();
      const activeUrl = activeId ? cache.getPreview(activeId)?.dataUrl ?? null : null;
      cache.shedNonActive(activeId, 16);
      previewImageLruCache.pruneKeeping(activeUrl);
      clearRawOriginalFallbackCache();
      terminateRawWasmWorker();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") shedMemory();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", shedMemory);
    return () => {
      window.removeEventListener("dk-wasm-preview-ready", onWasmPreviewReady);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", shedMemory);
    };
  }, [cache]);

  const setActiveModule = useCallback((mod: ActiveModule) => {
    void bridgeRef.current.flushPendingEdits();
    bridgeRef.current.clearPreviewEdits();
    if (mod !== "develop") {
      bridgeRef.current.resetViewportForNavigation();
      bridgeRef.current.exitReferenceViewIfActive();
    }
    setActiveModuleState(mod);
  }, []);

  const setLibraryView = useCallback((view: LibraryView) => {
    if (view === "compare") {
      bridgeRef.current.exitReferenceViewIfActive();
      bridgeRef.current.enterCompareView();
      return;
    }
    if (view === "survey") {
      bridgeRef.current.exitReferenceViewIfActive();
      bridgeRef.current.enterSurveyView();
      return;
    }
    void bridgeRef.current.flushPendingEdits();
    bridgeRef.current.clearPreviewEdits();
    bridgeRef.current.resetViewportForNavigation();
    bridgeRef.current.exitReferenceViewIfActive();
    setActiveModuleState("library");
    setLibraryViewState(view);
  }, []);

  const updatePanelsState = useCallback(
    (updater: (prev: PanelsLayoutState) => PanelsLayoutState) => {
      const next = updater(panelsStateRef.current);
      panelsStateRef.current = next;
      setPanelsState(next);
      safeWriteJson(getSafeLocalStorage(), UI_PANELS_STORAGE_KEY, next);
    },
    []
  );

  const actions = useMemo(
    () => ({
      setThumbSize,
      setGridColumnCount,
      toggleAutoAdvance: () => setAutoAdvanceState((prev) => !prev),
      setAutoAdvance: (enabled: boolean) => setAutoAdvanceState(Boolean(enabled)),
      toggleLeftPanel: () =>
        updatePanelsState((prev) =>
          prev.soloStageMode
            ? { leftPanelCollapsed: false, rightPanelCollapsed: true, soloStageMode: false }
            : { ...prev, leftPanelCollapsed: !prev.leftPanelCollapsed }
        ),
      toggleRightPanel: () =>
        updatePanelsState((prev) =>
          prev.soloStageMode
            ? { leftPanelCollapsed: true, rightPanelCollapsed: false, soloStageMode: false }
            : { ...prev, rightPanelCollapsed: !prev.rightPanelCollapsed }
        ),
      toggleBothPanels: () =>
        updatePanelsState((prev) =>
          prev.soloStageMode || (prev.leftPanelCollapsed && prev.rightPanelCollapsed)
            ? { leftPanelCollapsed: false, rightPanelCollapsed: false, soloStageMode: false }
            : { leftPanelCollapsed: true, rightPanelCollapsed: true, soloStageMode: false }
        ),
      toggleSoloStage: () =>
        updatePanelsState((prev) =>
          prev.soloStageMode
            ? { leftPanelCollapsed: false, rightPanelCollapsed: false, soloStageMode: false }
            : { leftPanelCollapsed: true, rightPanelCollapsed: true, soloStageMode: true }
        ),
      cycleLightsOut: (direction: 1 | -1 = 1) =>
        setLightsOutMode((prev) => {
          const idx = LIGHTS_OUT_SEQUENCE.indexOf(prev);
          return LIGHTS_OUT_SEQUENCE[
            (idx + direction + LIGHTS_OUT_SEQUENCE.length) % LIGHTS_OUT_SEQUENCE.length
          ];
        }),
      resetLightsOut: () => setLightsOutMode("normal"),
      openExportModal: () => {
        const selectedId = bridgeRef.current.getSelectedPhotoId();
        if (!selectedId) return;
        void bridgeRef.current.flushPendingEdits(selectedId);
        setModal("export", true);
      },
      closeExportModal: () => setModal("export", false),
      requestRemovePhoto: (photoId: string) => setRemoveModalPhotoId(photoId),
      cancelRemovePhoto: () => setRemoveModalPhotoId(null),
      openCopySettingsModal: () => {
        if (!bridgeRef.current.getSelectedPhotoId()) return;
        bridgeRef.current.commitPendingSliderHistory();
        setCopySettingsModalMode("copy");
        setModal("copySettings", true);
      },
      openSyncSettingsModal: () => {
        const selectedId = bridgeRef.current.getSelectedPhotoId();
        if (!selectedId) return;
        const uniqueSelected = new Set(bridgeRef.current.getSelectedPhotoIds());
        uniqueSelected.add(selectedId);
        if (uniqueSelected.size < 2) {
          showToast(
            "Select 2 or more photos to Sync Settings",
            "Use Shift+Click or Ctrl/Cmd+Click in Grid or Filmstrip",
            "info"
          );
          return;
        }
        bridgeRef.current.commitPendingSliderHistory();
        setCopySettingsModalMode("sync");
        setModal("copySettings", true);
      },
      closeCopySettingsModal: () => setModal("copySettings", false),
      openShortcutsModal: () => setModal("shortcuts", true),
      closeShortcutsModal: () => setModal("shortcuts", false),
      toggleShortcutsModal: () => setModal("shortcuts", (prev) => !prev),
      openSmartCollectionModal: () => setModal("smartCollection", true),
      closeSmartCollectionModal: () => setModal("smartCollection", false),
      openEnhanceModal: () => {
        const selectedId = bridgeRef.current.getSelectedPhotoId();
        if (!selectedId) return;
        void bridgeRef.current.flushPendingEdits(selectedId);
        setModal("enhance", true);
      },
      closeEnhanceModal: () => setModal("enhance", false),
      setCatalogBackupModalOpen: (next: boolean) => setModal("catalogBackup", next),
      openDuplicateModal: () => setModal("duplicate", true),
      closeDuplicateModal: () => setModal("duplicate", false),
      openContactSheetModal: () => {
        void bridgeRef.current.flushPendingEdits();
        setModal("contactSheet", true);
      },
      closeContactSheetModal: () => setModal("contactSheet", false),
      openDateShiftModal: () => {
        if (!bridgeRef.current.getSelectedPhotoId()) return;
        setModal("dateShift", true);
      },
      closeDateShiftModal: () => setModal("dateShift", false),
    }),
    [setModal, showToast, updatePanelsState]
  );

  const internals = useMemo<StoreInternals>(
    () => ({
      backend,
      cache,
      bridgeRef,
      setActiveModuleRaw: setActiveModuleState,
      setLibraryViewRaw: setLibraryViewState,
      setExportModalOpenRaw: (next) => setModal("export", next),
      setRemoveModalPhotoIdRaw: setRemoveModalPhotoId,
      setCopySettingsModalOpenRaw: (next) => setModal("copySettings", next),
      setSmartCollectionModalOpenRaw: (next) => setModal("smartCollection", next),
      setEnhanceModalOpenRaw: (next) => setModal("enhance", next),
      removeModalPhotoIdRef,
      showToast,
      dismissToast,
    }),
    [backend, cache, setModal, showToast, dismissToast]
  );

  const value = useMemo<UiContextValue>(
    () => ({
      isDesktop,
      activeModule,
      libraryView,
      thumbSize,
      gridColumnCount,
      autoAdvance,
      leftPanelCollapsed: panelsState.leftPanelCollapsed,
      rightPanelCollapsed: panelsState.rightPanelCollapsed,
      soloStageMode: panelsState.soloStageMode,
      lightsOutMode,
      exportModalOpen: modals.export,
      removeModalPhotoId,
      copySettingsModalOpen: modals.copySettings,
      copySettingsModalMode,
      shortcutsModalOpen: modals.shortcuts,
      smartCollectionModalOpen: modals.smartCollection,
      enhanceModalOpen: modals.enhance,
      catalogBackupModalOpen: modals.catalogBackup,
      duplicateModalOpen: modals.duplicate,
      contactSheetModalOpen: modals.contactSheet,
      dateShiftModalOpen: modals.dateShift,
      toast,
      setActiveModule,
      setLibraryView,
      dismissToast,
      showToast,
      ...actions,
    }),
    [
      isDesktop, activeModule, libraryView, thumbSize, gridColumnCount, autoAdvance,
      panelsState.leftPanelCollapsed, panelsState.rightPanelCollapsed, panelsState.soloStageMode,
      lightsOutMode, modals, removeModalPhotoId, copySettingsModalMode, toast,
      setActiveModule, setLibraryView, dismissToast, showToast, actions,
    ]
  );

  return (
    <StoreInternalsContext.Provider value={internals}>
      <UiContext.Provider value={value}>{children}</UiContext.Provider>
    </StoreInternalsContext.Provider>
  );
};

export function useStoreInternals(): StoreInternals {
  const ctx = useContext(StoreInternalsContext);
  if (!ctx) {
    throw new Error("useStoreInternals must be used inside DarkKnightProvider");
  }
  return ctx;
}

export function useMediaCache(): MediaCache {
  return useStoreInternals().cache;
}

export function useOptionalMediaCache(): MediaCache {
  const ctx = useContext(StoreInternalsContext);
  return ctx?.cache ?? mediaCache;
}

export function useUi(): UiContextValue {
  const ctx = useContext(UiContext);
  if (!ctx) {
    throw new Error("useUi must be used inside DarkKnightProvider");
  }
  return ctx;
}

export const useUiStore = useUi;
