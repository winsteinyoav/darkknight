import React, { Suspense, lazy, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  DarkKnightProvider,
  useCatalog,
  useDevelop,
  useMediaCache,
  useUi,
} from "./store/useDarkKnightStore";
import { CloudPublishProvider, useCloudPublish } from "./store/CloudPublishContext";
import { usePhotoPreview } from "./services/mediaCache";
import { useViewportMode } from "./hooks/useViewportMode";
import { TopBar } from "./components/TopBar";
import { FilterBar } from "./components/FilterBar";
import { LeftPanel } from "./components/LeftPanel";
import { LibraryGrid } from "./components/LibraryGrid";
import { LibraryLoupe } from "./components/LibraryLoupe";
import { InspectorPanel } from "./components/InspectorPanel";
import { DevelopView } from "./components/DevelopView";
import { DevelopPanel } from "./components/DevelopPanel";
import { Filmstrip } from "./components/Filmstrip";
import { MobileSlideDrawer } from "./components/MobileSlideDrawer";
import {
  MobileDevelopSheet,
  MobileDevelopTab,
  MobileSheetHeight,
} from "./components/MobileDevelopSheet";
import { MobileLibraryActionBar } from "./components/MobileLibraryActionBar";
import type { D14ExportColorSpace } from "./components/ExportPresetsBar";
import type { ExportBorderOptionsLocal } from "./components/ExportBorderSection";
import type { BatchExportOptions, ExportOptions } from "./types/darkknight";
import { Toast } from "./components/Toast";
import { CacheStatusIndicator } from "./components/CacheStatusIndicator";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useKeyboardShortcuts } from "./components/KeyboardShortcuts";
import { getBackend } from "./services/backend";

const LazyCompareView = lazy(() =>
  import("./components/CompareView").then((m) => ({ default: m.CompareView }))
);
const LazySurveyView = lazy(() =>
  import("./components/SurveyView").then((m) => ({ default: m.SurveyView }))
);
const LazyBatchExportModal = lazy(() =>
  import("./components/BatchExportModal").then((m) => ({
    default: m.BatchExportModal,
  }))
);
const LazySuperResolutionModal = lazy(() =>
  import("./components/SuperResolutionModal").then((m) => ({
    default: m.SuperResolutionModal,
  }))
);
const LazyRemoveConfirmModal = lazy(() =>
  import("./components/RemoveConfirmModal").then((m) => ({
    default: m.RemoveConfirmModal,
  }))
);
const LazyCopySettingsModal = lazy(() =>
  import("./components/CopySettingsModal").then((m) => ({
    default: m.CopySettingsModal,
  }))
);
const LazySmartCollectionModal = lazy(() =>
  import("./components/SmartCollectionModal").then((m) => ({
    default: m.SmartCollectionModal,
  }))
);
const LazyCatalogBackupModal = lazy(() =>
  import("./components/CatalogBackupModal").then((m) => ({
    default: m.CatalogBackupModal,
  }))
);
const LazyShortcutsModal = lazy(() =>
  import("./components/ShortcutsModal").then((m) => ({
    default: m.ShortcutsModal,
  }))
);
const LazyDuplicateReviewModal = lazy(() =>
  import("./components/DuplicateReviewModal").then((m) => ({
    default: m.DuplicateReviewModal,
  }))
);
const LazyContactSheetModal = lazy(() =>
  import("./components/ContactSheetModal").then((m) => ({
    default: m.ContactSheetModal,
  }))
);
const LazyDateTimeShiftModal = lazy(() =>
  import("./components/DateTimeShiftModal").then((m) => ({
    default: m.DateTimeShiftModal,
  }))
);
const LazyGooglePhotosPublishModal = lazy(() =>
  import("./components/GooglePhotosPublishModal").then((m) => ({
    default: m.GooglePhotosPublishModal,
  }))
);

const KeyboardShortcutsListener: React.FC = () => {
  useKeyboardShortcuts();
  return null;
};

const ExportModalConnected: React.FC = () => {
  const { isDesktop, exportModalOpen, closeExportModal } = useUi();
  const { photos, allPhotos, selectedPhoto, selectedPhotoIds } = useCatalog();
  const {
    exportSelectedPhoto,
    exportBatchPhotos,
    exportPresets,
    createExportPreset,
    deleteExportPreset,
  } = useDevelop();

  const exportTargets = useMemo(() => {
    if (selectedPhotoIds.length > 1) {
      const idSet = new Set(selectedPhotoIds);
      const fromVisible = photos.filter((p) => idSet.has(p.id));
      if (fromVisible.length > 1) return fromVisible;
      const fromAll = allPhotos.filter((p) => idSet.has(p.id));
      if (fromAll.length > 1) return fromAll;
    }
    return selectedPhoto ? [selectedPhoto] : [];
  }, [selectedPhotoIds, photos, allPhotos, selectedPhoto]);

  return (
    <Suspense fallback={null}>
      <LazyBatchExportModal
        isOpen={exportModalOpen}
        photos={exportTargets}
        isDesktop={isDesktop}
        onClose={closeExportModal}
        onBrowsePath={async (mode, defaultName, format) => {
          const backend = getBackend();
          if (mode === "batch") {
            return backend.pickExportDirectory();
          }
          return backend.pickExportPath(defaultName, format);
        }}
        onExportSingle={async (photoId, opts) => {
          const colorSpace: D14ExportColorSpace = opts.colorSpace ?? "srgb";
          if (opts.format === "webp" || opts.maxEdge !== null) {
            const batchPayload: BatchExportOptions & {
              colorSpace?: D14ExportColorSpace;
              border?: ExportBorderOptionsLocal | null;
            } = {
              photoIds: [photoId],
              outputDir: opts.outputPath,
              format: opts.format,
              quality: opts.quality,
              maxEdge: opts.maxEdge,
              namingTemplate: "{original}_edited",
              watermark: opts.watermark ?? null,
              includeExif: opts.includeExif ?? true,
              colorSpace,
              ...(opts.border ? { border: opts.border } : {}),
              ...(opts.outputSharpening
                ? { outputSharpening: opts.outputSharpening }
                : {}),
            };
            await exportBatchPhotos(batchPayload);
          } else {
            const singlePayload: ExportOptions & {
              colorSpace?: D14ExportColorSpace;
              border?: ExportBorderOptionsLocal | null;
            } = {
              format: opts.format,
              quality: opts.quality,
              outputPath: opts.outputPath,
              watermark: opts.watermark ?? null,
              includeExif: opts.includeExif ?? true,
              colorSpace,
              ...(opts.border ? { border: opts.border } : {}),
              ...(opts.outputSharpening
                ? { outputSharpening: opts.outputSharpening }
                : {}),
            };
            await exportSelectedPhoto(singlePayload);
          }
        }}
        onExportBatch={async (options) => {
          const batchPayload: BatchExportOptions & {
            colorSpace?: D14ExportColorSpace;
            border?: ExportBorderOptionsLocal | null;
          } = {
            ...options,
            colorSpace: options.colorSpace ?? "srgb",
          };
          const result = await exportBatchPhotos(batchPayload);
          return result ?? undefined;
        }}
        exportPresets={exportPresets}
        onSaveExportPreset={async (input) => {
          const created = await createExportPreset(input);
          return created ?? undefined;
        }}
        onDeleteExportPreset={deleteExportPreset}
      />
    </Suspense>
  );
};

const ExportModalHost: React.FC = () => {
  const { exportModalOpen, closeExportModal } = useUi();
  if (!exportModalOpen) return null;
  return (
    <ErrorBoundary
      panelName="Export Modal"
      resetKey={exportModalOpen ? "open" : "closed"}
      onReset={closeExportModal}
    >
      <ExportModalConnected />
    </ErrorBoundary>
  );
};

const SuperResolutionModalConnected: React.FC = () => {
  const { enhanceModalOpen, closeEnhanceModal } = useUi();
  const { selectedPhoto, enhancePhotoSuperRes } = useCatalog();
  const cache = useMediaCache();
  const preview = usePhotoPreview(selectedPhoto?.id, cache);

  return (
    <Suspense fallback={null}>
      <LazySuperResolutionModal
        isOpen={enhanceModalOpen}
        photo={selectedPhoto}
        previewUrl={preview?.dataUrl ?? null}
        onClose={closeEnhanceModal}
        onConfirm={async (options) => {
          if (!selectedPhoto) return;
          const result = await enhancePhotoSuperRes(options, selectedPhoto.id);
          if (result) {
            closeEnhanceModal();
          }
        }}
      />
    </Suspense>
  );
};

const SuperResolutionModalHost: React.FC = () => {
  const { enhanceModalOpen, closeEnhanceModal } = useUi();
  if (!enhanceModalOpen) return null;
  return (
    <ErrorBoundary
      panelName="Super Resolution Modal"
      resetKey={enhanceModalOpen ? "open" : "closed"}
      onReset={closeEnhanceModal}
    >
      <SuperResolutionModalConnected />
    </ErrorBoundary>
  );
};

const LazyDialogsHost: React.FC = () => {
  const {
    removeModalPhotoId,
    copySettingsModalOpen,
    smartCollectionModalOpen,
    catalogBackupModalOpen,
    duplicateModalOpen,
    closeDuplicateModal,
    contactSheetModalOpen,
    closeContactSheetModal,
    dateShiftModalOpen,
    closeDateShiftModal,
    shortcutsModalOpen,
  } = useUi();

  return (
    <>
      {removeModalPhotoId && (
        <Suspense fallback={null}>
          <LazyRemoveConfirmModal />
        </Suspense>
      )}
      {copySettingsModalOpen && (
        <Suspense fallback={null}>
          <LazyCopySettingsModal />
        </Suspense>
      )}
      {smartCollectionModalOpen && (
        <Suspense fallback={null}>
          <LazySmartCollectionModal />
        </Suspense>
      )}
      {catalogBackupModalOpen && (
        <Suspense fallback={null}>
          <LazyCatalogBackupModal />
        </Suspense>
      )}
      {duplicateModalOpen && (
        <ErrorBoundary
          panelName="Duplicate Review Modal"
          resetKey={duplicateModalOpen ? "open" : "closed"}
          onReset={closeDuplicateModal}
        >
          <Suspense fallback={null}>
            <LazyDuplicateReviewModal />
          </Suspense>
        </ErrorBoundary>
      )}
      {contactSheetModalOpen && (
        <ErrorBoundary
          panelName="Contact Sheet Modal"
          resetKey={contactSheetModalOpen ? "open" : "closed"}
          onReset={closeContactSheetModal}
        >
          <Suspense fallback={null}>
            <LazyContactSheetModal />
          </Suspense>
        </ErrorBoundary>
      )}
      {dateShiftModalOpen && (
        <ErrorBoundary
          panelName="Edit Capture Time Modal"
          resetKey={dateShiftModalOpen ? "open" : "closed"}
          onReset={closeDateShiftModal}
        >
          <Suspense fallback={null}>
            <LazyDateTimeShiftModal />
          </Suspense>
        </ErrorBoundary>
      )}
      {shortcutsModalOpen && (
        <Suspense fallback={null}>
          <LazyShortcutsModal />
        </Suspense>
      )}
      <GooglePhotosPublishModalHost />
    </>
  );
};

const GooglePhotosPublishModalHost: React.FC = () => {
  const { publishModalOpen, closePublishModal } = useCloudPublish();
  if (!publishModalOpen) return null;
  return (
    <ErrorBoundary
      panelName="Google Photos Publish Modal"
      resetKey={publishModalOpen ? "open" : "closed"}
      onReset={closePublishModal}
    >
      <Suspense fallback={null}>
        <LazyGooglePhotosPublishModal />
      </Suspense>
    </ErrorBoundary>
  );
};

const DarkKnightWorkspace: React.FC = () => {
  const {
    activeModule,
    libraryView,
    setActiveModule,
    setLibraryView,
    leftPanelCollapsed,
    rightPanelCollapsed,
    soloStageMode,
    lightsOutMode,
    toggleLeftPanel,
    toggleRightPanel,
  } = useUi();
  const { selectedPhotoId } = useCatalog();
  const { mode: viewportMode, isMobile, isTablet } = useViewportMode();
  const [mobileDrawer, setMobileDrawer] = useState<null | "catalog" | "inspector">(null);
  const [mobileSheetHeight, setMobileSheetHeight] = useState<MobileSheetHeight>("half");
  const [mobileDevelopTab, setMobileDevelopTab] = useState<MobileDevelopTab>("edit");

  const isLeftHidden = soloStageMode || leftPanelCollapsed || isMobile || isTablet;
  const isRightHidden = soloStageMode || rightPanelCollapsed || isMobile;
  const isFilmstripHidden = soloStageMode || isMobile;

  return (
    <div
      className="darkknight-shell"
      data-testid="app-shell"
      data-viewport-mode={viewportMode}
      data-left-collapsed={isLeftHidden ? "true" : "false"}
      data-right-collapsed={isRightHidden ? "true" : "false"}
      data-solo-stage={soloStageMode ? "true" : "false"}
      data-lights-out={lightsOutMode}
    >
      <KeyboardShortcutsListener />
      <TopBar />

      {activeModule === "library" && <FilterBar />}

      <div className="workspace-body">
        {!isLeftHidden && <LeftPanel />}

        <main className="center-stage">
          {isTablet && (
            <button
              type="button"
              data-testid="btn-tablet-open-catalog"
              className="tablet-drawer-toggle-btn"
              onClick={() => setMobileDrawer("catalog")}
              aria-label={
                activeModule === "develop"
                  ? "Open Presets and History drawer"
                  : "Open Catalog and Collections drawer"
              }
              title={
                activeModule === "develop"
                  ? "Open Presets & History"
                  : "Open Catalog & Collections"
              }
            >
              <ChevronRight size={14} />
            </button>
          )}

          <button
            type="button"
            data-testid="btn-toggle-left-panel"
            className={`panel-edge-toggle panel-edge-toggle-left ${
              isLeftHidden ? "is-collapsed" : ""
            }`}
            aria-expanded={!isLeftHidden}
            aria-label={
              isLeftHidden ? "Expand Left Panel (F7)" : "Collapse Left Panel (F7)"
            }
            title="Toggle Left Panel (F7)"
            onClick={toggleLeftPanel}
          >
            {isLeftHidden ? <ChevronRight size={11} /> : <ChevronLeft size={11} />}
          </button>

          {activeModule === "library" ? (
            libraryView === "grid" ? (
              <ErrorBoundary panelName="Library Grid" resetKey={libraryView}>
                <LibraryGrid />
              </ErrorBoundary>
            ) : libraryView === "compare" ? (
              <ErrorBoundary
                panelName="Compare View"
                resetKey={selectedPhotoId}
                onReturnToLibrary={() => setLibraryView("grid")}
              >
                <Suspense fallback={null}>
                  <LazyCompareView />
                </Suspense>
              </ErrorBoundary>
            ) : libraryView === "survey" ? (
              <ErrorBoundary
                panelName="Survey View"
                resetKey={libraryView}
                onReturnToLibrary={() => setLibraryView("grid")}
              >
                <Suspense fallback={null}>
                  <LazySurveyView />
                </Suspense>
              </ErrorBoundary>
            ) : (
              <ErrorBoundary
                panelName="Library Loupe"
                resetKey={selectedPhotoId}
                onReturnToLibrary={() => setLibraryView("grid")}
              >
                <LibraryLoupe />
              </ErrorBoundary>
            )
          ) : (
            <DevelopView />
          )}

          <button
            type="button"
            data-testid="btn-toggle-right-panel"
            className={`panel-edge-toggle panel-edge-toggle-right ${
              isRightHidden ? "is-collapsed" : ""
            }`}
            aria-expanded={!isRightHidden}
            aria-label={
              isRightHidden
                ? "Expand Right Panel (F8)"
                : "Collapse Right Panel (F8)"
            }
            title="Toggle Right Panel (F8)"
            onClick={toggleRightPanel}
          >
            {isRightHidden ? <ChevronLeft size={11} /> : <ChevronRight size={11} />}
          </button>
        </main>

        {!isRightHidden &&
          (activeModule === "library" ? (
            <InspectorPanel />
          ) : (
            <ErrorBoundary
              panelName="Develop Panel"
              resetKey={selectedPhotoId}
              onReturnToLibrary={() => setActiveModule("library")}
            >
              <DevelopPanel />
            </ErrorBoundary>
          ))}

        {isMobile && activeModule === "develop" && (
          <MobileDevelopSheet
            height={mobileSheetHeight}
            activeTab={mobileDevelopTab}
            onChangeHeight={setMobileSheetHeight}
            onChangeTab={setMobileDevelopTab}
            developPanel={
              <ErrorBoundary
                panelName="Develop Panel"
                resetKey={selectedPhotoId}
                onReturnToLibrary={() => setActiveModule("library")}
              >
                <DevelopPanel />
              </ErrorBoundary>
            }
            presetsPanel={<LeftPanel />}
          />
        )}
      </div>

      {isMobile && activeModule === "library" && (
        <MobileLibraryActionBar
          onOpenCatalog={() => setMobileDrawer("catalog")}
          onOpenInspector={() => setMobileDrawer("inspector")}
        />
      )}

      {(isMobile || isTablet) && (
        <>
          <MobileSlideDrawer
            open={mobileDrawer === "catalog"}
            side="left"
            title={
              activeModule === "develop"
                ? "Presets & History"
                : "Catalog & Collections"
            }
            testId="mobile-catalog-drawer"
            onClose={() => setMobileDrawer(null)}
          >
            <LeftPanel />
          </MobileSlideDrawer>
          <MobileSlideDrawer
            open={mobileDrawer === "inspector"}
            side="right"
            title="Photo Info & EXIF"
            testId="mobile-inspector-drawer"
            onClose={() => setMobileDrawer(null)}
          >
            <InspectorPanel />
          </MobileSlideDrawer>
        </>
      )}

      {!isFilmstripHidden && <Filmstrip />}
      <ExportModalHost />
      <SuperResolutionModalHost />
      <LazyDialogsHost />
      <CacheStatusIndicator />
      <Toast />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <DarkKnightProvider>
      <CloudPublishProvider>
        <DarkKnightWorkspace />
      </CloudPublishProvider>
    </DarkKnightProvider>
  );
};

export default App;
