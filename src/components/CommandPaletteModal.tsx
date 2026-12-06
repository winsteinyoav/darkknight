import React, { useEffect, useMemo, useRef, useState } from "react";
import { Camera, FolderPlus, HelpCircle, Search, Trash2 } from "lucide-react";
import { BrandLogo } from "./BrandLogo";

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
  isCleanupMode?: boolean;
  onClose: () => void;
  onImport: () => void;
  onSwitchWorkflowMode?: () => void;
  canInstallApp?: boolean;
  installMode?: "hidden" | "native" | "ios";
  onInstallApp?: () => void;
  onOpenShortcuts: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  isDesktop,
  isCleanupMode = false,
  onClose,
  onImport,
  onSwitchWorkflowMode,
  canInstallApp = false,
  installMode = "hidden",
  onInstallApp,
  onOpenShortcuts,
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
                  ? "Add to iPhone / iPad Home Screen for full-screen offline sorting"
                  : "Install standalone app with offline caching & background sync",
              keywords:
                "install app pwa home screen offline standalone iphone ipad android mobile",
              icon: <BrandLogo size={16} framed />,
              run: onInstallApp,
            },
          ]
        : []),
      {
        id: "import",
        testId: "cmd-import-photos",
        label: isDesktop ? "Add Folder / Photos…" : "Add Photos from Device…",
        subtitle: "Drop RAW (.CR3/.DNG/.ARW/.NEF), HEIC, or JPEG shots straight into Review",
        keywords: "import folder add photos raw cr3 heic jpeg device",
        icon: <FolderPlus size={14} />,
        run: onImport,
      },
      ...(onSwitchWorkflowMode
        ? [
            {
              id: "switch-workflow-mode",
              testId: "cmd-switch-workflow-mode",
              label: isCleanupMode ? "Switch to Photo Pipeline Mode" : "Switch to Gallery Cleanup Mode",
              subtitle: isCleanupMode
                ? "Photographer workflow · Auto-Polish, RAW, & Output delivery"
                : "Everyday mode · Swipe left to trash clutter & free storage",
              keywords: "mode switch cleanup trash delete gallery photographer pipeline",
              icon: isCleanupMode ? <Camera size={14} /> : <Trash2 size={14} />,
              run: onSwitchWorkflowMode,
            },
          ]
        : []),
      {
        id: "shortcuts",
        testId: "btn-shortcuts-help",
        label: "Keyboard Shortcuts",
        subtitle: "Swipe Review, Burst Compare, Output & Quick Edit hotkeys",
        shortcut: "?",
        keywords: "shortcuts keys hotkeys help cheat sheet",
        icon: <HelpCircle size={14} />,
        run: onOpenShortcuts,
      },
    ],
    [isDesktop, isCleanupMode, canInstallApp, installMode, onInstallApp, onImport, onSwitchWorkflowMode, onOpenShortcuts]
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
      aria-label="DarkKnight Actions"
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
            placeholder="Search actions… (Add Photos, Shortcuts, Install)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd className="cmd-palette-shortcut">Esc</kbd>
          <button
            type="button"
            className="cmd-palette-mobile-close"
            data-testid="btn-close-command-palette"
            onClick={onClose}
            aria-label="Close actions menu"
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
