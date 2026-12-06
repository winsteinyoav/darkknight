import React from "react";
import { Keyboard } from "lucide-react";
import { useUi } from "../store/useDarkKnightStore";
import { ModalShell } from "./ModalShell";

interface ShortcutItem {
  keys: string;
  desc: string;
}

const SHORTCUT_SECTIONS: ReadonlyArray<{
  title: string;
  items: readonly ShortcutItem[];
}> = [
  {
    title: "Swipe Review & Burst Elimination",
    items: [
      { keys: "Space / P / Y", desc: "Keep photo (stages similar burst shots for Delete)" },
      { keys: "X / Delete", desc: "Stage photo for Delete (Recycle Bin / Drive Trash)" },
      { keys: "← / →", desc: "Browse burst siblings & adjacent cards" },
      { keys: "C", desc: "Toggle 2-Up Burst Compare" },
      { keys: "A", desc: "Toggle Auto-Polish On / Off" },
      { keys: "H", desc: "Auto-Level Horizon" },
      { keys: "\\", desc: "Hold for Before / After Original" },
      { keys: "Z", desc: "Undo last Keep / Delete" },
    ],
  },
  {
    title: "Navigation & Quick Edit",
    items: [
      { keys: "I", desc: "Swipe Review" },
      { keys: "G", desc: "Output & Delivery Status" },
      { keys: "E / D", desc: "Open active photo in Edit" },
      { keys: "R", desc: "Crop & Straighten (in Edit)" },
      { keys: "V", desc: "Toggle Black & White (in Edit)" },
      { keys: "Ctrl/Cmd + Z", desc: "Undo edit step" },
      { keys: "Ctrl/Cmd + Shift + Z", desc: "Redo edit step" },
      { keys: "Ctrl/Cmd + Shift + E", desc: "Export local copy (in Edit)" },
      { keys: "L / Shift + L", desc: "Cycle Lights Out Mode (in Edit)" },
      { keys: "?", desc: "Toggle Keyboard Shortcuts" },
      { keys: "Escape", desc: "Close overlay / modal" },
    ],
  },
];

export const ShortcutsModal: React.FC = () => {
  const { shortcutsModalOpen, closeShortcutsModal } = useUi();
  if (!shortcutsModalOpen) return null;

  return (
    <ModalShell
      open={shortcutsModalOpen}
      onClose={closeShortcutsModal}
      cardClassName="modal-card modal-card-wide"
      cardTestId="shortcuts-modal"
      titleId="shortcuts-modal-title"
      title={
        <>
          <Keyboard size={16} />
          <span>Keyboard Shortcuts</span>
        </>
      }
      closeTestId="btn-close-shortcuts"
      closeAriaLabel="Close keyboard shortcuts"
    >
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
    </ModalShell>
  );
};
