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

export interface StoreInternals {
  backend: BackendService;
  cache: MediaCache;
  bridgeRef: React.MutableRefObject<StoreBridge>;
  setActiveModuleRaw: React.Dispatch<React.SetStateAction<ActiveModule>>;
  setLibraryViewRaw: React.Dispatch<React.SetStateAction<LibraryView>>;
  setExportModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setRemoveModalPhotoIdRaw: React.Dispatch<React.SetStateAction<string | null>>;
  setCopySettingsModalOpenRaw: React.Dispatch<React.SetStateAction<boolean>>;
  setCopySettingsModalModeRaw: React.Dispatch<
    React.SetStateAction<CopySettingsModalMode>
  >;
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

  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [removeModalPhotoId, setRemoveModalPhotoId] = useState<string | null>(
    null
  );
  const [copySettingsModalOpen, setCopySettingsModalOpen] = useState(false);
  const [copySettingsModalMode, setCopySettingsModalMode] =
    useState<CopySettingsModalMode>("copy");
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState(false);
  const [smartCollectionModalOpen, setSmartCollectionModalOpen] =
    useState(false);
  const [enhanceModalOpen, setEnhanceModalOpen] = useState(false);
  const [catalogBackupModalOpen, setCatalogBackupModalOpen] = useState(false);
  const [duplicateModalOpen, setDuplicateModalOpen] = useState(false);
  const [contactSheetModalOpen, setContactSheetModalOpen] = useState(false);
  const [dateShiftModalOpen, setDateShiftModalOpen] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);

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

  const toggleAutoAdvance = useCallback(() => {
    setAutoAdvanceState((prev) => !prev);
  }, []);

  const setAutoAdvance = useCallback((enabled: boolean) => {
    setAutoAdvanceState(Boolean(enabled));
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

  const toggleLeftPanel = useCallback(() => {
    updatePanelsState((prev) =>
      prev.soloStageMode
        ? {
            leftPanelCollapsed: false,
            rightPanelCollapsed: true,
            soloStageMode: false,
          }
        : {
            ...prev,
            leftPanelCollapsed: !prev.leftPanelCollapsed,
          }
    );
  }, [updatePanelsState]);

  const toggleRightPanel = useCallback(() => {
    updatePanelsState((prev) =>
      prev.soloStageMode
        ? {
            leftPanelCollapsed: true,
            rightPanelCollapsed: false,
            soloStageMode: false,
          }
        : {
            ...prev,
            rightPanelCollapsed: !prev.rightPanelCollapsed,
          }
    );
  }, [updatePanelsState]);

  const toggleBothPanels = useCallback(() => {
    updatePanelsState((prev) => {
      if (
        prev.soloStageMode ||
        (prev.leftPanelCollapsed && prev.rightPanelCollapsed)
      ) {
        return {
          leftPanelCollapsed: false,
          rightPanelCollapsed: false,
          soloStageMode: false,
        };
      }
      return {
        leftPanelCollapsed: true,
        rightPanelCollapsed: true,
        soloStageMode: false,
      };
    });
  }, [updatePanelsState]);

  const toggleSoloStage = useCallback(() => {
    updatePanelsState((prev) =>
      prev.soloStageMode
        ? {
            leftPanelCollapsed: false,
            rightPanelCollapsed: false,
            soloStageMode: false,
          }
        : {
            leftPanelCollapsed: true,
            rightPanelCollapsed: true,
            soloStageMode: true,
          }
    );
  }, [updatePanelsState]);

  const cycleLightsOut = useCallback((direction: 1 | -1 = 1) => {
    setLightsOutMode((prev) => {
      const idx = LIGHTS_OUT_SEQUENCE.indexOf(prev);
      const nextIdx = (idx + direction + LIGHTS_OUT_SEQUENCE.length) % LIGHTS_OUT_SEQUENCE.length;
      return LIGHTS_OUT_SEQUENCE[nextIdx];
    });
  }, []);

  const resetLightsOut = useCallback(() => {
    setLightsOutMode("normal");
  }, []);

  const openExportModal = useCallback(() => {
    const selectedId = bridgeRef.current.getSelectedPhotoId();
    if (!selectedId) return;
    void bridgeRef.current.flushPendingEdits(selectedId);
    setExportModalOpen(true);
  }, []);

  const closeExportModal = useCallback(() => {
    setExportModalOpen(false);
  }, []);

  const requestRemovePhoto = useCallback((photoId: string) => {
    setRemoveModalPhotoId(photoId);
  }, []);

  const cancelRemovePhoto = useCallback(() => {
    setRemoveModalPhotoId(null);
  }, []);

  const openCopySettingsModal = useCallback(() => {
    if (!bridgeRef.current.getSelectedPhotoId()) return;
    bridgeRef.current.commitPendingSliderHistory();
    setCopySettingsModalMode("copy");
    setCopySettingsModalOpen(true);
  }, []);

  const openSyncSettingsModal = useCallback(() => {
    const selectedId = bridgeRef.current.getSelectedPhotoId();
    if (!selectedId) return;
    const selectedIds = bridgeRef.current.getSelectedPhotoIds();
    const uniqueSelected = new Set(selectedIds);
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
    setCopySettingsModalOpen(true);
  }, [showToast]);

  const closeCopySettingsModal = useCallback(() => {
    setCopySettingsModalOpen(false);
  }, []);

  const openShortcutsModal = useCallback(() => setShortcutsModalOpen(true), []);
  const closeShortcutsModal = useCallback(() => setShortcutsModalOpen(false), []);
  const toggleShortcutsModal = useCallback(
    () => setShortcutsModalOpen((prev) => !prev),
    []
  );

  const openSmartCollectionModal = useCallback(
    () => setSmartCollectionModalOpen(true),
    []
  );
  const closeSmartCollectionModal = useCallback(
    () => setSmartCollectionModalOpen(false),
    []
  );

  const openEnhanceModal = useCallback(() => {
    const selectedId = bridgeRef.current.getSelectedPhotoId();
    if (!selectedId) return;
    void bridgeRef.current.flushPendingEdits(selectedId);
    setEnhanceModalOpen(true);
  }, []);

  const closeEnhanceModal = useCallback(() => {
    setEnhanceModalOpen(false);
  }, []);

  const openDuplicateModal = useCallback(() => setDuplicateModalOpen(true), []);
  const closeDuplicateModal = useCallback(() => setDuplicateModalOpen(false), []);
  const openContactSheetModal = useCallback(() => {
    void bridgeRef.current.flushPendingEdits();
    setContactSheetModalOpen(true);
  }, []);
  const closeContactSheetModal = useCallback(() => setContactSheetModalOpen(false), []);
  const openDateShiftModal = useCallback(() => {
    if (!bridgeRef.current.getSelectedPhotoId()) return;
    setDateShiftModalOpen(true);
  }, []);
  const closeDateShiftModal = useCallback(() => setDateShiftModalOpen(false), []);

  const internals = useMemo<StoreInternals>(
    () => ({
      backend,
      cache,
      bridgeRef,
      setActiveModuleRaw: setActiveModuleState,
      setLibraryViewRaw: setLibraryViewState,
      setExportModalOpenRaw: setExportModalOpen,
      setRemoveModalPhotoIdRaw: setRemoveModalPhotoId,
      setCopySettingsModalOpenRaw: setCopySettingsModalOpen,
      setCopySettingsModalModeRaw: setCopySettingsModalMode,
      setSmartCollectionModalOpenRaw: setSmartCollectionModalOpen,
      setEnhanceModalOpenRaw: setEnhanceModalOpen,
      removeModalPhotoIdRef,
      showToast,
      dismissToast,
    }),
    [backend, cache, showToast, dismissToast]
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
      exportModalOpen,
      removeModalPhotoId,
      copySettingsModalOpen,
      copySettingsModalMode,
      shortcutsModalOpen,
      smartCollectionModalOpen,
      enhanceModalOpen,
      catalogBackupModalOpen,
      duplicateModalOpen,
      contactSheetModalOpen,
      dateShiftModalOpen,
      toast,
      setActiveModule,
      setLibraryView,
      setThumbSize,
      setGridColumnCount,
      toggleAutoAdvance,
      setAutoAdvance,
      toggleLeftPanel,
      toggleRightPanel,
      toggleBothPanels,
      toggleSoloStage,
      cycleLightsOut,
      resetLightsOut,
      openExportModal,
      closeExportModal,
      requestRemovePhoto,
      cancelRemovePhoto,
      openCopySettingsModal,
      openSyncSettingsModal,
      closeCopySettingsModal,
      openShortcutsModal,
      closeShortcutsModal,
      toggleShortcutsModal,
      openSmartCollectionModal,
      closeSmartCollectionModal,
      openEnhanceModal,
      closeEnhanceModal,
      setCatalogBackupModalOpen,
      openDuplicateModal,
      closeDuplicateModal,
      openContactSheetModal,
      closeContactSheetModal,
      openDateShiftModal,
      closeDateShiftModal,
      dismissToast,
      showToast,
    }),
    [
      isDesktop, activeModule, libraryView, thumbSize, gridColumnCount, autoAdvance,
      panelsState.leftPanelCollapsed, panelsState.rightPanelCollapsed, panelsState.soloStageMode,
      lightsOutMode, exportModalOpen, removeModalPhotoId, copySettingsModalOpen,
      copySettingsModalMode, shortcutsModalOpen, smartCollectionModalOpen, enhanceModalOpen,
      catalogBackupModalOpen, duplicateModalOpen, contactSheetModalOpen, dateShiftModalOpen,
      toast, setActiveModule, setLibraryView, toggleAutoAdvance, setAutoAdvance,
      toggleLeftPanel, toggleRightPanel, toggleBothPanels, toggleSoloStage,
      cycleLightsOut, resetLightsOut, openExportModal, closeExportModal,
      requestRemovePhoto, cancelRemovePhoto, openCopySettingsModal, openSyncSettingsModal,
      closeCopySettingsModal, openShortcutsModal, closeShortcutsModal, toggleShortcutsModal,
      openSmartCollectionModal, closeSmartCollectionModal, openEnhanceModal, closeEnhanceModal,
      openDuplicateModal, closeDuplicateModal, openContactSheetModal, closeContactSheetModal,
      openDateShiftModal, closeDateShiftModal, dismissToast, showToast,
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
