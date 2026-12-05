import React from "react";
import { CheckCircle2, PlusSquare, Share } from "lucide-react";
import { BrandLogo } from "./BrandLogo";
import { ModalShell } from "./ModalShell";

export interface PwaInstallGuideModalProps {
  open: boolean;
  onClose: () => void;
}

export const PwaInstallGuideModal: React.FC<PwaInstallGuideModalProps> = ({
  open,
  onClose,
}) => (
  <ModalShell
    open={open}
    onClose={onClose}
    captureEscape
    cardClassName="modal-card modal-card-sm"
    cardTestId="pwa-ios-guide-modal"
    titleId="pwa-ios-guide-title"
    title={
      <>
        <BrandLogo size={20} framed />
        <span>Install DarkKnight on iPhone / iPad</span>
      </>
    }
    closeTestId="btn-close-pwa-guide"
    closeAriaLabel="Close install guide"
  >
    <div className="modal-body pwa-guide-body">
      <div className="pwa-guide-preview">
        <BrandLogo size={52} framed />
        <div className="pwa-guide-preview-meta">
          <strong>DarkKnight</strong>
          <span>On-the-Fly Photo Pipeline</span>
        </div>
      </div>
      <p className="confirm-copy">
        Install DarkKnight to your Home Screen for a borderless darkroom,
        offline RAW editing, and durable local catalog storage.
      </p>
      <ol className="pwa-guide-steps">
        <li className="pwa-guide-step">
          <span className="pwa-guide-step-icon">
            <Share size={15} />
          </span>
          <span>
            Tap the <strong>Share</strong> button in Safari&apos;s bottom
            toolbar (or the address bar in iOS Chrome).
          </span>
        </li>
        <li className="pwa-guide-step">
          <span className="pwa-guide-step-icon">
            <PlusSquare size={15} />
          </span>
          <span>
            Scroll down and tap <strong>Add to Home Screen</strong>.
          </span>
        </li>
        <li className="pwa-guide-step">
          <span className="pwa-guide-step-icon">
            <CheckCircle2 size={15} />
          </span>
          <span>
            Tap <strong>Add</strong> — DarkKnight opens full-screen without
            browser chrome.
          </span>
        </li>
      </ol>
    </div>
    <div className="modal-footer">
      <button
        type="button"
        className="dk-btn dk-btn-primary"
        onClick={onClose}
      >
        Got it
      </button>
    </div>
  </ModalShell>
);
