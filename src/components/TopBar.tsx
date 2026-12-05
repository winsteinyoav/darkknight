import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Aperture,
  CloudUpload,
  Download,
  FolderPlus,
  MoreHorizontal,
  Smartphone,
} from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useCloudPublish } from "../store/CloudPublishContext";
import {
  triggerPwaInstall,
  usePwaInstall,
} from "../services/pwaInstall";
import { CommandPaletteModal } from "./CommandPaletteModal";
import { ImportSourcesHubModal } from "./ImportSourcesHubModal";
import { PwaInstallGuideModal } from "./PwaInstallGuideModal";
import pkg from "../../package.json";

const APP_SHORT_VERSION = `v${pkg.version.split(".").slice(0, 2).join(".")}`;

export const TopBar: React.FC = () => {
  const {
    isDesktop,
    activeModule,
    lightsOutMode,
    duplicateModalOpen,
    exportModalOpen,
    enhanceModalOpen,
    setActiveModule,
    cycleLightsOut,
    openExportModal,
    openDuplicateModal,
    openContactSheetModal,
    openDateShiftModal,
    setCatalogBackupModalOpen,
    toggleShortcutsModal,
  } = useUi();
  const { allPhotos, selectedPhotoId, importBrowserFiles } =
    useCatalog();
  const pendingInboxCount = allPhotos.filter((p) => p.flag === "none").length;
  const { publishModalOpen, openPublishModal } = useCloudPublish();
  const { installMode } = usePwaInstall();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [importHubOpen, setImportHubOpen] = useState(false);
  const [iosInstallOpen, setIosInstallOpen] = useState(false);
  const canInstallApp = !isDesktop && installMode !== "hidden";

  const handleInstallApp = async () => {
    const outcome = await triggerPwaInstall();
    if (outcome === "show-ios-guide") {
      setIosInstallOpen(true);
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        duplicateModalOpen ||
        exportModalOpen ||
        enhanceModalOpen ||
        publishModalOpen ||
        importHubOpen ||
        iosInstallOpen
      ) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    const onOpenImportHub = () => setImportHubOpen(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("dk-open-import-hub", onOpenImportHub);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("dk-open-import-hub", onOpenImportHub);
    };
  }, [
    duplicateModalOpen,
    exportModalOpen,
    enhanceModalOpen,
    publishModalOpen,
    importHubOpen,
    iosInstallOpen,
  ]);

  const handleImportClick = useCallback(() => {
    setImportHubOpen(true);
  }, []);
  const handleCloseImportHub = useCallback(() => {
    setImportHubOpen(false);
  }, []);
  const handleTriggerBrowserFiles = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  return (
    <>
      <header className="top-bar">
        <div className="top-bar-brand">
          <Aperture size={18} className="brand-icon" />
          <span className="brand-name">DarkKnight</span>
          <span className="brand-badge">{APP_SHORT_VERSION}</span>
        </div>

        <nav className="module-tabs" aria-label="Primary Modules">
          <button
            type="button"
            data-testid="nav-inbox"
            className={`module-tab ${activeModule === "inbox" ? "is-active" : ""}`}
            onClick={() => setActiveModule("inbox")}
            title="Review & Filter New Photos (I)"
          >
            <span>Inbox</span>
            {pendingInboxCount > 0 && (
              <span className="nav-pending-badge tabular-nums">
                {pendingInboxCount}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="nav-library"
            className={`module-tab ${activeModule === "library" ? "is-active" : ""}`}
            onClick={() => setActiveModule("library")}
            title="Picks & Catalog Grid (G / E)"
          >
            Picks
          </button>
          <button
            type="button"
            data-testid="nav-develop"
            className={`module-tab ${activeModule === "develop" ? "is-active" : ""}`}
            onClick={() => setActiveModule("develop")}
            title="Full Develop Editor (D)"
          >
            Edit
          </button>
        </nav>

        <div className="top-bar-actions">
          <input
            ref={fileInputRef}
            type="file"
            data-testid="browser-file-input"
            className="sr-only-file-input"
            accept=".cr3,.CR3,.dng,.DNG,.cr2,.CR2,.nef,.NEF,.arw,.ARW,.raf,.RAF,.orf,.ORF,.rw2,.RW2,.heic,.HEIC,.heif,.HEIF,.hif,.HIF,.jpg,.jpeg,.JPG,.JPEG,.png,.PNG,.webp,.WEBP,image/*"
            multiple
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = "";
              if (files.length > 0) {
                void importBrowserFiles(files);
              }
            }}
          />
          <button
            type="button"
            data-testid="btn-import-folder"
            className="dk-btn dk-btn-secondary"
            onClick={handleImportClick}
            aria-label={isDesktop ? "Import Folder" : "Import Photos"}
            title={
              isDesktop
                ? "Import local folder of photos"
                : "Import Canon .CR3, RAW, HEIC, or JPEG/PNG photos"
            }
          >
            <FolderPlus size={14} />
            <span className="top-bar-btn-label">
              {isDesktop ? "Import Folder" : "Import Photos"}
            </span>
          </button>
          <button
            type="button"
            data-testid="btn-open-publish"
            className="dk-btn dk-btn-secondary"
            onClick={() => openPublishModal("publish")}
            aria-label="Publish to Google Photos"
            title="Publish to Google Photos & Google Drive Vault"
          >
            <CloudUpload size={14} />
            <span className="top-bar-btn-label">Publish</span>
          </button>
          <button
            type="button"
            data-testid="btn-open-export"
            className="dk-btn dk-btn-primary"
            disabled={!selectedPhotoId}
            onClick={openExportModal}
            aria-label="Export selected photo"
            title="Export selected photo (Ctrl/Cmd+Shift+E)"
          >
            <Download size={14} />
            <span className="top-bar-btn-label">Export...</span>
          </button>
          {canInstallApp && (
            <button
              type="button"
              data-testid="btn-install-app"
              className="dk-btn dk-btn-subtle top-bar-install-btn"
              onClick={() => void handleInstallApp()}
              aria-label="Install DarkKnight App"
              title="Install DarkKnight as a standalone app"
            >
              <Smartphone size={14} />
              <span className="top-bar-btn-label">Install</span>
            </button>
          )}
          <button
            type="button"
            data-testid="btn-open-command-palette"
            className="top-bar-more-btn"
            onClick={() => setPaletteOpen((prev) => !prev)}
            title="Tools & Command Palette (Ctrl/Cmd+K)"
            aria-label="Tools and Command Palette"
            aria-expanded={paletteOpen}
          >
            <MoreHorizontal size={16} />
            <kbd className="top-bar-kbd">Ctrl+K</kbd>
          </button>
        </div>
      </header>

      <CommandPaletteModal
        isOpen={paletteOpen}
        isDesktop={isDesktop}
        hasSelection={Boolean(selectedPhotoId)}
        lightsOutMode={lightsOutMode}
        onClose={() => setPaletteOpen(false)}
        onImport={handleImportClick}
        onExport={openExportModal}
        onOpenGooglePhotos={() => openPublishModal("publish")}
        canInstallApp={canInstallApp}
        installMode={installMode}
        onInstallApp={() => void handleInstallApp()}
        onOpenDuplicates={openDuplicateModal}
        onOpenDateShift={openDateShiftModal}
        onOpenContactSheet={openContactSheetModal}
        onOpenBackup={() => setCatalogBackupModalOpen(true)}
        onCycleLightsOut={() => cycleLightsOut(1)}
        onOpenShortcuts={toggleShortcutsModal}
        onGoLibrary={() => setActiveModule("library")}
        onGoDevelop={() => setActiveModule("develop")}
      />

      <ImportSourcesHubModal
        isOpen={importHubOpen}
        onClose={handleCloseImportHub}
        onTriggerBrowserFiles={handleTriggerBrowserFiles}
      />

      <PwaInstallGuideModal
        open={iosInstallOpen}
        onClose={() => setIosInstallOpen(false)}
      />
    </>
  );
};
