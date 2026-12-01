import React, { useRef } from "react";
import {
  Aperture,
  Archive,
  CalendarClock,
  CopyCheck,
  FolderPlus,
  HelpCircle,
  LayoutGrid,
  Lightbulb,
  Sparkles,
  Download,
} from "lucide-react";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import pkg from "../../package.json";

const APP_SHORT_VERSION = `v${pkg.version.split(".").slice(0, 2).join(".")}`;

export const TopBar: React.FC = () => {
  const {
    isDesktop,
    activeModule,
    lightsOutMode,
    setActiveModule,
    cycleLightsOut,
    openExportModal,
    openDuplicateModal,
    openContactSheetModal,
    openDateShiftModal,
    setCatalogBackupModalOpen,
    toggleShortcutsModal,
  } = useUi();
  const {
    selectedPhotoId,
    importFolderFlow,
    importBrowserFiles,
    loadDemoGallery,
  } = useCatalog();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleImportClick = () => {
    if (isDesktop) {
      void importFolderFlow();
    } else {
      fileInputRef.current?.click();
    }
  };

  return (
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
          accept=".cr3,.CR3,.dng,.cr2,.nef,.arw,.raf,.orf,.rw2,.jpg,.jpeg,.png,.webp,image/*"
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
              : "Import Canon .CR3, RAW, or JPEG/PNG photos"
          }
        >
          <FolderPlus size={14} />
          <span className="top-bar-btn-label">
            {isDesktop ? "Import Folder" : "Import Photos"}
          </span>
        </button>
        <button
          type="button"
          data-testid="btn-load-demo"
          className="dk-btn dk-btn-ghost"
          onClick={() => void loadDemoGallery()}
          title="Load built-in Demo Sample Gallery"
        >
          <Sparkles size={14} />
          <span className="top-bar-btn-label">Load Demo</span>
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
          data-testid="btn-open-date-shift"
          className="dk-btn dk-btn-ghost top-bar-compact-btn"
          disabled={!selectedPhotoId}
          onClick={openDateShiftModal}
          title="Edit Capture Time... (Batch shift EXIF timestamps)"
          aria-label="Edit Capture Time"
        >
          <CalendarClock size={14} />
          <span className="top-bar-btn-label top-bar-compact-label">Time</span>
        </button>
        <button
          type="button"
          data-testid="btn-open-duplicate-review"
          className="dk-btn dk-btn-ghost top-bar-compact-btn"
          onClick={openDuplicateModal}
          title="Scan for Duplicates, Bursts & Offline Files (64-bit dHash)"
          aria-label="Duplicate and Burst Detector"
        >
          <CopyCheck size={14} />
          <span className="top-bar-btn-label top-bar-compact-label">Duplicates</span>
        </button>
        <button
          type="button"
          data-testid="btn-open-contact-sheet"
          className="dk-btn dk-btn-ghost top-bar-compact-btn"
          onClick={openContactSheetModal}
          title="Export Print Contact Sheet / Client Proof Sheet"
          aria-label="Print Contact Sheet"
        >
          <LayoutGrid size={14} />
          <span className="top-bar-btn-label top-bar-compact-label">Proof Sheet</span>
        </button>
        <button
          type="button"
          data-testid="btn-open-catalog-backup"
          className="dk-btn dk-btn-ghost top-bar-backup-btn"
          onClick={() => setCatalogBackupModalOpen(true)}
          title="Catalog Backup, Restore & Batch XMP Sidecars"
          aria-label="Catalog Backup and Batch XMP"
        >
          <Archive size={14} />
          <span className="top-bar-btn-label top-bar-backup-label">Backup</span>
        </button>
        <button
          type="button"
          data-testid="btn-lights-out"
          className={`dk-btn dk-btn-ghost dk-btn-icon lights-out-btn ${
            lightsOutMode !== "normal" ? `is-${lightsOutMode}` : ""
          }`}
          aria-pressed={lightsOutMode !== "normal"}
          onClick={() => cycleLightsOut(1)}
          title={
            lightsOutMode === "normal"
              ? "Lights Out (L)"
              : lightsOutMode === "dimmed"
                ? "Lights Out: Dimmed (L to Blackout, Esc to Exit)"
                : "Lights Out: Blackout (L or Esc to Exit)"
          }
          aria-label="Lights Out (L)"
        >
          <Lightbulb size={15} />
        </button>
        <button
          type="button"
          data-testid="btn-shortcuts-help"
          className="dk-btn dk-btn-ghost dk-btn-icon"
          onClick={toggleShortcutsModal}
          title="Keyboard Shortcuts (?)"
          aria-label="Keyboard Shortcuts"
        >
          <HelpCircle size={15} />
        </button>
      </div>
    </header>
  );
};
