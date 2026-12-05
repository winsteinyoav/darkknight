import React, { useEffect, useRef, useState } from "react";
import { useCatalog, useUi, useViewport } from "../store/useDarkKnightStore";
import { setMobileMultiSelect } from "../services/mobileLibraryState";
import { DevelopPanel } from "./DevelopPanel";
import { ErrorBoundary } from "./ErrorBoundary";
import { InspectorPanel } from "./InspectorPanel";
import { LeftPanel } from "./LeftPanel";
import { MobileDevelopHud } from "./MobileDevelopHud";
import {
  MobileDevelopSheet,
  MobileDevelopTab,
  MobileSheetHeight,
} from "./MobileDevelopSheet";
import { MobileDevelopToolsTab } from "./MobileDevelopToolsTab";
import { MobileLibraryActionBar } from "./MobileLibraryActionBar";
import { MobileSlideDrawer } from "./MobileSlideDrawer";

export type MobileDrawerKind = null | "catalog" | "inspector";

export interface MobileWorkspaceDevelopSheetProps {
  isMobile: boolean;
}

export const MobileWorkspaceDevelopSheet: React.FC<MobileWorkspaceDevelopSheetProps> = ({
  isMobile,
}) => {
  const { activeModule, setActiveModule } = useUi();
  const { selectedPhotoId } = useCatalog();
  const { cropMode } = useViewport();
  const [sheetHeight, setSheetHeight] = useState<MobileSheetHeight>("half");
  const [developTab, setDevelopTab] = useState<MobileDevelopTab>("edit");
  const prevHeightBeforeCropRef = useRef<MobileSheetHeight | null>(null);

  // Auto-peek bottom sheet while Crop Mode is active so the crop frame gets max vertical space
  useEffect(() => {
    if (!isMobile) return;
    if (cropMode) {
      if (prevHeightBeforeCropRef.current === null) {
        prevHeightBeforeCropRef.current = sheetHeight;
      }
      if (sheetHeight !== "peek") {
        setSheetHeight("peek");
      }
    } else if (prevHeightBeforeCropRef.current !== null) {
      const restore = prevHeightBeforeCropRef.current;
      prevHeightBeforeCropRef.current = null;
      setSheetHeight(restore);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cropMode, isMobile]);

  if (!isMobile || activeModule !== "develop") return null;

  return (
    <MobileDevelopSheet
      height={sheetHeight}
      activeTab={developTab}
      onChangeHeight={setSheetHeight}
      onChangeTab={setDevelopTab}
      hud={<MobileDevelopHud />}
      developPanel={
        <ErrorBoundary
          panelName="Develop Panel"
          resetKey={selectedPhotoId}
          onReturnToLibrary={() => setActiveModule("library")}
        >
          <DevelopPanel />
        </ErrorBoundary>
      }
      toolsPanel={<MobileDevelopToolsTab />}
      presetsPanel={<LeftPanel />}
    />
  );
};

export interface MobileWorkspaceOverlaysProps {
  isMobile: boolean;
  isTablet: boolean;
  mobileDrawer: MobileDrawerKind;
  setMobileDrawer: (next: MobileDrawerKind) => void;
}

export const MobileWorkspaceOverlays: React.FC<MobileWorkspaceOverlaysProps> = ({
  isMobile,
  isTablet,
  mobileDrawer,
  setMobileDrawer,
}) => {
  const { activeModule, libraryView } = useUi();

  // Auto-exit mobile multi-select when leaving Library Grid (e.g. entering Develop or Loupe)
  useEffect(() => {
    if (activeModule !== "library" || libraryView !== "grid") {
      setMobileMultiSelect(false);
    }
  }, [activeModule, libraryView]);

  return (
    <>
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
    </>
  );
};
