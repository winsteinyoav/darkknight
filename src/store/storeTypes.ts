import {
  ActiveModule,
  EditSettings,
  ImageDataResponse,
  LibraryView,
  ListPhotosFilter,
  MaskLayer,
  PhotoRecord,
  SpotRemoval,
} from "../types/darkknight";
import type { CatalogActions, CatalogState } from "./catalogStoreTypes";
import type {
  DevelopActions,
  DevelopState,
  SpotToolDefaults,
  ViewportActions,
  ViewportState,
} from "./developStoreTypes";

export * from "./catalogStoreTypes";
export * from "./developStoreTypes";

export interface ToastMessage {
  id: number;
  message: string;
  detail?: string;
  type: "success" | "info" | "error";
  isExport?: boolean;
}

export type LightsOutMode = "normal" | "dimmed" | "black";
export type CopySettingsModalMode = "copy" | "sync";

// --- Slice 1: UI State & Actions ---

export interface UiState {
  isDesktop: boolean;
  activeModule: ActiveModule;
  libraryView: LibraryView;
  thumbSize: number;
  exportModalOpen: boolean;
  removeModalPhotoId: string | null;
  copySettingsModalOpen: boolean;
  copySettingsModalMode: CopySettingsModalMode;
  shortcutsModalOpen: boolean;
  smartCollectionModalOpen: boolean;
  enhanceModalOpen: boolean;
  catalogBackupModalOpen: boolean;
  duplicateModalOpen: boolean;
  contactSheetModalOpen: boolean;
  dateShiftModalOpen: boolean;
  toast: ToastMessage | null;
  gridColumnCount: number;
  autoAdvance: boolean;
  leftPanelCollapsed: boolean;
  rightPanelCollapsed: boolean;
  soloStageMode: boolean;
  lightsOutMode: LightsOutMode;
}

export interface UiActions {
  setActiveModule: (module: ActiveModule) => void;
  setLibraryView: (view: LibraryView) => void;
  setThumbSize: (size: number) => void;
  setGridColumnCount: (cols: number) => void;
  toggleAutoAdvance: () => void;
  setAutoAdvance: (enabled: boolean) => void;
  toggleLeftPanel: () => void;
  toggleRightPanel: () => void;
  toggleBothPanels: () => void;
  toggleSoloStage: () => void;
  cycleLightsOut: (direction?: 1 | -1) => void;
  resetLightsOut: () => void;
  openExportModal: () => void;
  closeExportModal: () => void;
  requestRemovePhoto: (photoId: string) => void;
  cancelRemovePhoto: () => void;
  openCopySettingsModal: () => void;
  openSyncSettingsModal: () => void;
  closeCopySettingsModal: () => void;
  openShortcutsModal: () => void;
  closeShortcutsModal: () => void;
  toggleShortcutsModal: () => void;
  openSmartCollectionModal: () => void;
  closeSmartCollectionModal: () => void;
  openEnhanceModal: () => void;
  closeEnhanceModal: () => void;
  setCatalogBackupModalOpen: (open: boolean) => void;
  openDuplicateModal: () => void;
  closeDuplicateModal: () => void;
  openContactSheetModal: () => void;
  closeContactSheetModal: () => void;
  openDateShiftModal: () => void;
  closeDateShiftModal: () => void;
  dismissToast: () => void;
  showToast: (
    message: string,
    detail?: string,
    type?: ToastMessage["type"],
    isExport?: boolean
  ) => void;
}

export type UiContextValue = UiState & UiActions;

// --- Backward-Compatible Unified Facade Types ---

export interface DarkKnightState
  extends UiState,
    ViewportState,
    CatalogState,
    Omit<DevelopState, "activeEdits" | "selectedPhoto"> {
  thumbnailCache: Record<string, ImageDataResponse>;
  previewCache: Record<string, ImageDataResponse>;
}

export interface DarkKnightActions
  extends UiActions,
    ViewportActions,
    CatalogActions,
    DevelopActions {}

export type DarkKnightContextValue = DarkKnightState & DarkKnightActions;

// --- Internal Cross-Slice Bridge (zero-rerender ref coordination) ---

export interface StoreBridge {
  // Viewport hooks
  resetViewportForNavigation: () => void;
  resetBeforeAfterMode: () => void;
  syncActiveMaskForPhoto: (photo: PhotoRecord | null) => void;
  reconcileMaskSelection: (edits: EditSettings) => void;
  clearMaskState: () => void;
  activateMask: (maskId: string, enterMode?: boolean) => void;
  exitCropModeIfActive: () => void;
  isCropModeActive: () => boolean;
  getActiveMaskId: () => string | null;
  syncActiveSpotForPhoto: (photo: PhotoRecord | null) => void;
  reconcileSpotSelection: (edits: EditSettings) => void;
  clearSpotState: () => void;
  activateSpot: (spotId: string, enterMode?: boolean) => void;
  exitSpotModeIfActive: () => void;
  getActiveSpotId: () => string | null;
  getSpotToolDefaults: () => SpotToolDefaults;
  exitWbPickerModeIfActive: () => void;
  exitReferenceViewIfActive: () => void;
  // Catalog hooks
  findPhotoById: (photoId: string | null) => PhotoRecord | null;
  getSelectedPhotoId: () => string | null;
  getSelectedPhotoIds: () => string[];
  getOrderedPhotoIds: () => string[];
  patchLocalPhoto: (updated: PhotoRecord) => void;
  refreshCatalog: (
    nextFilters?: ListPhotosFilter,
    preferSelectedId?: string | null
  ) => Promise<void>;
  refreshKeywords: () => Promise<void>;
  refreshSmartCollections: () => Promise<void>;
  hasActiveFiltersNow: () => boolean;
  enterCompareView: () => void;
  enterSurveyView: () => void;
  // Develop hooks
  flushPendingEdits: (photoId?: string) => Promise<void>;
  commitPendingSliderHistory: () => void;
  clearPreviewEdits: () => void;
  prepareCropMode: () => boolean;
  finalizeCropMode: () => void;
  getSelectedPhotoMasks: () => MaskLayer[] | null;
  getSelectedPhotoSpots: () => SpotRemoval[] | null;
  clearPendingEditsForPhoto: (photoId: string) => void;
  evictPhotoHistory: (photoId: string) => void;
  refreshPresets: () => Promise<void>;
  refreshExportPresets: () => Promise<void>;
}
