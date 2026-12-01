import React from "react";
import { Keyboard, X } from "lucide-react";
import { useUi } from "../store/useDarkKnightStore";

interface ShortcutItem {
  keys: string;
  desc: string;
}

const SHORTCUT_SECTIONS: ReadonlyArray<{
  title: string;
  items: readonly ShortcutItem[];
}> = [
  {
    title: "Modules & Views",
    items: [
      { keys: "G", desc: "Library Grid View" },
      { keys: "E", desc: "Library Loupe View" },
      { keys: "C", desc: "Library Compare View (Select vs Candidate)" },
      { keys: "N", desc: "Library Survey View (Narrow Down Finalists)" },
      { keys: "D", desc: "Develop Module" },
      { keys: "F7", desc: "Toggle Left Panel" },
      { keys: "F8", desc: "Toggle Right Panel" },
      { keys: "Tab", desc: "Toggle Both Side Panels" },
      { keys: "Shift + Tab", desc: "Solo Stage (Hide Sidebars & Filmstrip)" },
      { keys: "L", desc: "Cycle Lights Out Mode (Normal → Dimmed → Black)" },
      { keys: "Shift + L", desc: "Cycle Lights Out Mode Backward" },
      { keys: "← / →", desc: "Previous / Next Photo (or Candidate in Compare)" },
      { keys: "↑ / ↓", desc: "Navigate Grid Rows" },
    ],
  },
  {
    title: "Culling & Organization",
    items: [
      { keys: "P", desc: "Flag as Pick" },
      { keys: "X", desc: "Flag as Reject" },
      { keys: "U", desc: "Remove Flag" },
      { keys: "0 – 5", desc: "Set Star Rating" },
      { keys: "6 – 9", desc: "Toggle Red / Yellow / Green / Blue Label" },
      { keys: "CapsLock", desc: "Toggle Auto-Advance Culling Mode" },
      { keys: "Ctrl/Cmd + '", desc: "Create Virtual Copy" },
      { keys: "Ctrl/Cmd + G", desc: "Stack / Unstack Selected Photos" },
      { keys: "Ctrl/Cmd + A", desc: "Select All Visible Photos in Grid" },
    ],
  },
  {
    title: "Develop & Comparison",
    items: [
      { keys: "R", desc: "Crop & Straighten Overlay" },
      { keys: "Shift + R", desc: "Toggle Reference View (Reference vs Active)" },
      { keys: "W", desc: "Toggle White Balance Eyedropper" },
      { keys: "Q", desc: "Toggle Spot Removal (Heal / Clone)" },
      { keys: "Del / Backspace", desc: "Delete Active Spot Pin (Spot Mode)" },
      { keys: "M", desc: "Toggle Masking Mode" },
      { keys: "Shift + M", desc: "Quick-Add Radial Gradient Mask" },
      { keys: "K", desc: "Add Freehand Brush Mask" },
      { keys: "Alt + Drag (Brush)", desc: "Temporarily Erase Brush Mask Strokes" },
      { keys: "O", desc: "Toggle Ruby-Red Mask Overlay" },
      { keys: "Drag Histogram", desc: "Direct 5-Zone Tonal Scrubbing" },
      { keys: "HSL / Tone Curve TAT", desc: "Targeted Adjustment Tool — Drag on Photo (Shift = 0.25×, Esc Cancel)" },
      { keys: "[ / ]", desc: "Rotate 90° CCW / CW (or Resize Brush in Brush Mode)" },
      { keys: "Z", desc: "Toggle Zoom Fit / 100%" },
      { keys: "J", desc: "Toggle Highlight / Shadow Clipping" },
      { keys: "Shift + S", desc: "Toggle Soft-Proofing Print-CMYK Gamut Warning" },
      { keys: "Alt + Drag", desc: "Clipping Threshold Preview (Exposure / Whites / Blacks)" },
      { keys: "Shift + A", desc: "1-Click Auto Enhance (Auto WB + Tone + Presence)" },
      { keys: "V", desc: "Toggle Black & White (8-Channel B&W Mixer)" },
      { keys: "Enter / Esc", desc: "Confirm & Exit Crop Mode" },
      { keys: "\\", desc: "Before / After Full-Frame Toggle" },
      { keys: "Y", desc: "Split-Screen Before / After Wipe (Double-Click Divider to Recenter)" },
      { keys: "Shift + Drag / Shift + Arrow", desc: "Fine Precision Slider (0.2× Step)" },
      { keys: "Click Slider Value", desc: "Type Exact Value (Enter to Commit)" },
      { keys: "Double-Click", desc: "Reset Single Slider" },
    ],
  },
  {
    title: "History, Clipboard & Export",
    items: [
      { keys: "Ctrl/Cmd + Z", desc: "Undo Last Edit Step" },
      { keys: "Ctrl/Cmd + Shift + Z", desc: "Redo Edit Step (or Ctrl + Y)" },
      { keys: "Ctrl/Cmd + Shift + C", desc: "Copy Develop Settings..." },
      { keys: "Ctrl/Cmd + Shift + V", desc: "Paste Develop Settings" },
      { keys: "Ctrl/Cmd + Shift + S", desc: "Sync Settings to Selected Photos" },
      { keys: "Ctrl/Cmd + Shift + I", desc: "Enhance & Super Resolution (2× / 4×)..." },
      { keys: "Ctrl/Cmd + Shift + E", desc: "Export Photo..." },
      { keys: "?", desc: "Toggle Shortcuts Cheat Sheet" },
      { keys: "Escape", desc: "Close Modal / Exit Lights Out / Blur Input" },
    ],
  },
];

export const ShortcutsModal: React.FC = () => {
  const { shortcutsModalOpen, closeShortcutsModal } = useUi();
  if (!shortcutsModalOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shortcuts-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeShortcutsModal();
      }}
    >
      <div
        className="modal-card modal-card-wide"
        data-testid="shortcuts-modal"
      >
        <div className="modal-header">
          <h2 id="shortcuts-modal-title" className="modal-title">
            <Keyboard size={16} />
            <span>Keyboard Shortcuts</span>
          </h2>
          <button
            type="button"
            data-testid="btn-close-shortcuts"
            className="modal-close-btn"
            onClick={closeShortcutsModal}
            aria-label="Close keyboard shortcuts"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="shortcuts-grid">
            {SHORTCUT_SECTIONS.map((section) => (
              <div key={section.title} className="shortcuts-section">
                <div className="shortcuts-section-title">{section.title}</div>
                <div className="shortcuts-section-list">
                  {section.items.map((item) => (
                    <div key={item.keys} className="shortcuts-modal-row">
                      <span className="shortcuts-desc">{item.desc}</span>
                      <kbd className="shortcuts-kbd">{item.keys}</kbd>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
