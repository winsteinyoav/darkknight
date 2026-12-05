import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  CalendarClock,
  CloudUpload,
  CopyCheck,
  Download,
  FolderPlus,
  HelpCircle,
  LayoutGrid,
  Lightbulb,
  Search,
  SlidersHorizontal,
  Images,
} from "lucide-react";
import { BrandLogo } from "./BrandLogo";
import type { LightsOutMode } from "../store/storeTypes";

export interface CommandPaletteAction {
  id: string;
  testId: string;
  label: string;
  subtitle: string;
  shortcut?: string;
  disabled?: boolean;
  keywords: string;
  icon: React.ReactNode;
  run: () => void;
}

export interface CommandPaletteModalProps {
  isOpen: boolean;
  isDesktop: boolean;
  hasSelection: boolean;
  lightsOutMode: LightsOutMode;
  onClose: () => void;
  onImport: () => void;
  onExport: () => void;
  onOpenGooglePhotos?: () => void;
  canInstallApp?: boolean;
  installMode?: "hidden" | "native" | "ios";
  onInstallApp?: () => void;
  onOpenDuplicates: () => void;
  onOpenDateShift: () => void;
  onOpenContactSheet: () => void;
  onOpenBackup: () => void;
  onCycleLightsOut: () => void;
  onOpenShortcuts: () => void;
  onGoLibrary: () => void;
  onGoDevelop: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  isDesktop,
  hasSelection,
  lightsOutMode,
  onClose,
  onImport,
  onExport,
  onOpenGooglePhotos,
  canInstallApp = false,
  installMode = "hidden",
  onInstallApp,
  onOpenDuplicates,
  onOpenDateShift,
  onOpenContactSheet,
  onOpenBackup,
  onCycleLightsOut,
  onOpenShortcuts,
  onGoLibrary,
  onGoDevelop,
}) => {
  const [query, setQuery] = useState("");
  const [focusedIdx, setFocusedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setFocusedIdx(0);
      const isCoarseOrNarrow =
        (typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth <= 768) ||
        Boolean(window.matchMedia?.("(pointer: coarse)").matches);
      if (!isCoarseOrNarrow) {
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    }
  }, [isOpen]);

  const actions = useMemo<CommandPaletteAction[]>(
    () => [
      ...(!isDesktop && canInstallApp && onInstallApp
        ? [
            {
              id: "install-pwa",
              testId: "cmd-install-pwa",
              label: "Install DarkKnight App",
              subtitle:
                installMode === "ios"
                  ? "Add to iPhone / iPad Home Screen for full-screen offline darkroom"
                  : "Install standalone app with offline RAW catalog & caching",
              keywords:
                "install app pwa home screen offline standalone iphone ipad android mobile",
              icon: <BrandLogo size={16} framed />,
              run: onInstallApp,
            },
          ]
        : []),
      ...(onOpenGooglePhotos
        ? [
            {
              id: "google-photos-publish",
              testId: "btn-open-google-photos-publish",
              label: "Publish to Google Photos & Drive Vault",
              subtitle:
                "Publish Ultra HDR keepers to Google Photos, sync Drive Vault, or Smart Relink",
              keywords:
                "google photos drive vault image.canon publish upload ultrahdr cloud relink xmp",
              icon: <CloudUpload size={14} />,
              run: onOpenGooglePhotos,
            },
          ]
        : []),
      {
        id: "duplicates",
        testId: "btn-open-duplicate-review",
        label: "Duplicates & Catalog Integrity",
        subtitle: "Scan for exact duplicates, bursts, and offline files",
        keywords: "duplicates burst integrity scan dhash offline",
        icon: <CopyCheck size={14} />,
        run: onOpenDuplicates,
      },
      {
        id: "date-shift",
        testId: "btn-open-date-shift",
        label: "Edit Capture Time...",
        subtitle: "Batch shift EXIF capture timestamps",
        disabled: !hasSelection,
        keywords: "time date shift exif timestamp clock",
        icon: <CalendarClock size={14} />,
        run: onOpenDateShift,
      },
      {
        id: "contact-sheet",
        testId: "btn-open-contact-sheet",
        label: "Proof / Contact Sheet",
        subtitle: "Export a grid proof sheet for client review or print",
        keywords: "proof contact sheet print grid pdf jpeg",
        icon: <LayoutGrid size={14} />,
        run: onOpenContactSheet,
      },
      {
        id: "backup",
        testId: "btn-open-catalog-backup",
        label: "Catalog Backup & XMP Sidecars",
        subtitle: "Back up SQLite catalog, restore, or sync XMP sidecars",
        keywords: "backup restore xmp sidecar sqlite catalog",
        icon: <Archive size={14} />,
        run: onOpenBackup,
      },
      {
        id: "lights-out",
        testId: "btn-lights-out",
        label:
          lightsOutMode === "normal"
            ? "Lights Out (Dimmed / Blackout)"
            : `Lights Out: ${lightsOutMode === "dimmed" ? "Dimmed" : "Blackout"}`,
        subtitle: "Dim or hide UI chrome around the active photograph",
        shortcut: "L",
        keywords: "lights out dim blackout focus zen",
        icon: <Lightbulb size={14} />,
        run: onCycleLightsOut,
      },
      {
        id: "shortcuts",
        testId: "btn-shortcuts-help",
        label: "Keyboard Shortcuts",
        subtitle: "View all Library, Develop, Masking, and Retouch hotkeys",
        shortcut: "?",
        keywords: "shortcuts keys hotkeys help cheat sheet",
        icon: <HelpCircle size={14} />,
        run: onOpenShortcuts,
      },
      {
        id: "import",
        testId: "cmd-import-photos",
        label: isDesktop ? "Import Folder..." : "Import Photos...",
        subtitle: "Add RAW (.CR3/.DNG/.ARW/.NEF), HEIC, or JPEG photos",
        keywords: "import folder add raw cr3 heic jpeg",
        icon: <FolderPlus size={14} />,
        run: onImport,
      },
      {
        id: "export",
        testId: "cmd-export-photos",
        label: "Export Selected...",
        subtitle: "JPEG, PNG, WebP, AVIF, TIFF 16/32f, Ultra HDR, PQ AVIF",
        shortcut: "Ctrl+Shift+E",
        disabled: !hasSelection,
        keywords: "export save jpeg avif hdr tiff ultrahdr",
        icon: <Download size={14} />,
        run: onExport,
      },
      {
        id: "library",
        testId: "cmd-go-library",
        label: "Switch to Library",
        subtitle: "Grid, Loupe, Compare, and Survey culling views",
        shortcut: "G",
        keywords: "library grid cull browse",
        icon: <Images size={14} />,
        run: onGoLibrary,
      },
      {
        id: "develop",
        testId: "cmd-go-develop",
        label: "Switch to Develop",
        subtitle: "Non-destructive RAW darkroom editor",
        shortcut: "D",
        keywords: "develop edit raw darkroom",
        icon: <SlidersHorizontal size={14} />,
        run: onGoDevelop,
      },
    ],
    [
      hasSelection,
      isDesktop,
      canInstallApp,
      installMode,
      onInstallApp,
      lightsOutMode,
      onCycleLightsOut,
      onExport,
      onGoDevelop,
      onGoLibrary,
      onImport,
      onOpenBackup,
      onOpenContactSheet,
      onOpenDateShift,
      onOpenDuplicates,
      onOpenGooglePhotos,
      onOpenShortcuts,
    ]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q) ||
        a.keywords.includes(q)
    );
  }, [actions, query]);

  useEffect(() => {
    if (!isOpen) return;
    const onWinKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onWinKeyDown, true);
    return () => window.removeEventListener("keydown", onWinKeyDown, true);
  }, [isOpen, onClose]);

  useEffect(() => {
    setFocusedIdx(0);
  }, [query]);

  if (!isOpen) return null;

  const triggerAction = (action: CommandPaletteAction | undefined) => {
    if (!action || action.disabled) return;
    onClose();
    action.run();
  };

  return (
    <div
      className="cmd-palette-backdrop"
      data-testid="command-palette-modal"
      role="dialog"
      aria-modal="true"
      aria-label="DarkKnight Tools & Command Palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          setFocusedIdx((prev) =>
            filtered.length === 0 ? 0 : (prev + 1) % filtered.length
          );
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          setFocusedIdx((prev) =>
            filtered.length === 0
              ? 0
              : (prev - 1 + filtered.length) % filtered.length
          );
        } else if (e.key === "Enter") {
          e.preventDefault();
          triggerAction(filtered[focusedIdx]);
        }
      }}
    >
      <div className="cmd-palette-card">
        <div className="cmd-palette-search-row">
          <Search size={15} className="cmd-palette-search-icon" />
          <input
            ref={inputRef}
            type="text"
            data-testid="command-palette-input"
            className="cmd-palette-input"
            placeholder="Search tools & actions... (Duplicates, Backup, Proof Sheet, Time)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd className="cmd-palette-shortcut">Esc</kbd>
          <button
            type="button"
            className="cmd-palette-mobile-close"
            data-testid="btn-close-command-palette"
            onClick={onClose}
            aria-label="Close tools menu"
          >
            ✕
          </button>
        </div>

        <div className="cmd-palette-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="cmd-palette-empty">No matching actions</div>
          ) : (
            filtered.map((action, idx) => (
              <button
                key={action.id}
                type="button"
                role="option"
                aria-selected={idx === focusedIdx}
                data-testid={action.testId}
                className={`cmd-palette-item ${
                  idx === focusedIdx ? "is-focused" : ""
                }`}
                disabled={action.disabled}
                onMouseEnter={() => setFocusedIdx(idx)}
                onClick={() => triggerAction(action)}
              >
                <div className="cmd-palette-item-left">
                  <span className="cmd-palette-item-icon">{action.icon}</span>
                  <div>
                    <div className="cmd-palette-item-label">{action.label}</div>
                    <div className="cmd-palette-item-sub">{action.subtitle}</div>
                  </div>
                </div>
                {action.shortcut && (
                  <kbd className="cmd-palette-shortcut">{action.shortcut}</kbd>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
