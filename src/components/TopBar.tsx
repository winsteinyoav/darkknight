import React, { useEffect, useRef, useState } from "react";
import { Aperture, CloudUpload, Download, FolderPlus, MoreHorizontal } from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useCloudPublish } from "../store/CloudPublishContext";
import { CommandPaletteModal } from "./CommandPaletteModal";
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
  const { selectedPhotoId, importFolderFlow, importBrowserFiles } =
    useCatalog();
  const { publishModalOpen, openPublishModal } = useCloudPublish();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (duplicateModalOpen || exportModalOpen || enhanceModalOpen || publishModalOpen) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [duplicateModalOpen, exportModalOpen, enhanceModalOpen, publishModalOpen]);

  const handleImportClick = () => {
    if (isDesktop) {
      void importFolderFlow();
    } else {
      fileInputRef.current?.click();
    }
  };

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
            data-testid="nav-library"
            className={`module-tab ${activeModule === "library" ? "is-active" : ""}`}
            onClick={() => setActiveModule("library")}
            title="Library Module (G / E)"
          >
            Library
          </button>
          <button
            type="button"
            data-testid="nav-develop"
            className={`module-tab ${activeModule === "develop" ? "is-active" : ""}`}
            onClick={() => setActiveModule("develop")}
            title="Develop Module (D)"
          >
            Develop
          </button>
        </nav>

        <div className="top-bar-actions">
          <input
            ref={fileInputRef}
            type="file"
            data-testid="browser-file-input"
            className="sr-only-file-input"
            accept=".cr3,.CR3,.dng,.cr2,.nef,.arw,.raf,.orf,.rw2,.heic,.heif,.hif,.jpg,.jpeg,.png,.webp,image/*"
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
            onClick={openPublishModal}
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
            title="Export selected photo (Ctrl/Cmd+Shift+E)"
          >
            <Download size={14} />
            <span className="top-bar-btn-label">Export...</span>
          </button>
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
        onOpenGooglePhotos={openPublishModal}
        onOpenDuplicates={openDuplicateModal}
        onOpenDateShift={openDateShiftModal}
        onOpenContactSheet={openContactSheetModal}
        onOpenBackup={() => setCatalogBackupModalOpen(true)}
        onCycleLightsOut={() => cycleLightsOut(1)}
        onOpenShortcuts={toggleShortcutsModal}
        onGoLibrary={() => setActiveModule("library")}
        onGoDevelop={() => setActiveModule("develop")}
      />
    </>
  );
};
