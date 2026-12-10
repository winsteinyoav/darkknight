import React, { useEffect } from "react";
import { HelpCircle, ShieldCheck, Wifi, X } from "lucide-react";

export interface DriveSourceGuideModalProps {
  open: boolean;
  onClose: () => void;
  isAndroid: boolean;
  isDesktop: boolean;
}

export const DriveSourceGuideModal: React.FC<DriveSourceGuideModalProps> = ({
  open,
  onClose,
  isAndroid,
  isDesktop,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);

    // Chain Android hardware/gesture Back so pressing Back always dismisses this guide first
    const prevBack = window.__DK_ANDROID_ON_BACK__;
    const wrappedBack = (): "consumed" | "exit" => {
      onClose();
      return "consumed";
    };
    window.__DK_ANDROID_ON_BACK__ = wrappedBack;

    return () => {
      window.removeEventListener("keydown", onKey);
      if (window.__DK_ANDROID_ON_BACK__ === wrappedBack) {
        if (prevBack) {
          window.__DK_ANDROID_ON_BACK__ = prevBack;
        } else {
          delete window.__DK_ANDROID_ON_BACK__;
        }
      }
    };
  }, [open, onClose]);

  if (!open) return null;

  const isDesktopMount = isDesktop && !isAndroid;

  return (
    <div
      className="dk-guide-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="drive-source-guide-title"
      data-testid="drive-source-guide-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dk-guide-card">
        <div className="dk-guide-header">
          <div className="dk-guide-title-wrap">
            <HelpCircle size={17} className="dk-guide-icon" />
            <h3 id="drive-source-guide-title">About image.canon (Google Drive)</h3>
          </div>
          <button
            type="button"
            className="dk-guide-close"
            data-testid="btn-close-drive-guide"
            aria-label="Close guide"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <p className="dk-guide-intro">
          Connect your Canon camera&apos;s automatic cloud inbox so new full-detail 14-bit{" "}
          <code>.CR3</code> RAW photos flow straight into DarkKnight without cables or card readers.
        </p>

        <ol className="dk-guide-steps">
          <li>
            <strong>What is image.canon (Google Drive)?</strong>
            <span className="dk-guide-sub">
              When Canon&apos;s free <em>image.canon</em> auto-transfer is turned on in your camera,
              your camera automatically uploads full 14-bit <code>.CR3</code> RAWs into your Google
              Drive <code>image.canon</code> folder (organized by <code>YYYY-MM-DD</code> date
              subfolders).
            </span>
          </li>

          <li>
            <strong>When can you leave it OFF?</strong>
            <span className="dk-guide-sub">
              {isAndroid
                ? "If you only review photos already on your phone or SD card using Android Gallery & RAWs, you don't need Google Drive at all — leave this source off."
                : "If you only import photos from a local folder, SD card, or device library, you can leave this source off."}
            </span>
          </li>

          {isAndroid ? (
            <li>
              <strong>
                <Wifi size={12} className="dk-guide-inline-icon" aria-hidden="true" /> How it works
                on Android (Full-Detail Local + Wi-Fi Background)
              </strong>
              <span className="dk-guide-sub">
                DarkKnight automatically downloads <strong>full-detail original RAWs</strong> in the
                background while on unmetered Wi-Fi — so sharpness analysis, burst ranking, and
                14-bit editing never lose a pixel of detail. Once downloaded, you can review, edit,
                and save full-res exports to <code>Pictures/DarkKnight</code>{" "}
                <strong>100% offline</strong>. Any queued Google Photos uploads or Google Drive
                Trash cleanups automatically finish in the background the moment you reconnect to
                Wi-Fi.
              </span>
            </li>
          ) : isDesktopMount ? (
            <li>
              <strong>How it works on Desktop</strong>
              <span className="dk-guide-sub">
                Point <strong>Drive Vault Folder</strong> to your local Google Drive for Desktop
                mount (for example, <code>Google Drive/image.canon</code>). DarkKnight reads full
                14-bit <code>.CR3</code> files straight from disk with zero duplicate copies.
              </span>
            </li>
          ) : (
            <li>
              <strong>How it works on Web</strong>
              <span className="dk-guide-sub">
                Enter your Google Drive folder name (usually <code>image.canon</code>) and sign in
                with Google to pull your camera&apos;s RAW and JPEG shots directly into Review.
              </span>
            </li>
          )}

          <li>
            <strong>
              <ShieldCheck size={12} className="dk-guide-inline-icon" aria-hidden="true" /> Quick
              1-Time Setup &amp; Safety
            </strong>
            <span className="dk-guide-sub">
              {isAndroid
                ? "Tap Import client_secret.json to load your Google OAuth config in one tap (no manual copy-pasting) and sign in once — your refresh token stays permanently encrypted in Android Keystore. Originals are never modified or permanently deleted; rejected Drive shots go to 30-day recoverable Google Drive Trash."
                : "Originals are never edited or permanently deleted. Any rejected Google Drive shots you choose to clean up move to 30-day recoverable Google Drive Trash."}
            </span>
          </li>
        </ol>

        <div className="dk-guide-footer">
          <button
            type="button"
            className="dk-btn dk-btn-primary"
            data-testid="btn-got-it-drive-guide"
            onClick={onClose}
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
};
