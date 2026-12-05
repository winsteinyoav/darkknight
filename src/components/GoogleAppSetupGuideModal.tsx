import React, { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, HelpCircle, X } from "lucide-react";

export interface GoogleAppSetupGuideModalProps {
  open: boolean;
  onClose: () => void;
}

export const GoogleAppSetupGuideModal: React.FC<GoogleAppSetupGuideModalProps> = ({
  open,
  onClose,
}) => {
  const [copied, setCopied] = useState(false);

  const currentOrigin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://your-darkknight-url";
  const isHttpsOrigin =
    currentOrigin.startsWith("https://") || currentOrigin.startsWith("http://localhost");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleCopyOrigin = async () => {
    try {
      await navigator.clipboard.writeText(currentOrigin);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback: user can still highlight the code block
    }
  };

  return (
    <div
      className="dk-guide-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="google-setup-guide-title"
      data-testid="google-setup-guide-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dk-guide-card">
        <div className="dk-guide-header">
          <div className="dk-guide-title-wrap">
            <HelpCircle size={17} className="dk-guide-icon" />
            <h3 id="google-setup-guide-title">How to Get Your Google App ID</h3>
          </div>
          <button
            type="button"
            className="dk-guide-close"
            data-testid="btn-close-google-guide"
            aria-label="Close guide"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <p className="dk-guide-intro">
          Google requires a free, one-time App ID so it knows DarkKnight is allowed to open
          the Sign-In popup for your Drive &amp; Google Photos. Takes ~2 minutes:
        </p>

        <ol className="dk-guide-steps">
          <li>
            <strong>Open Google Cloud Console</strong> and create (or pick) a free project.
            <div className="dk-guide-link-row">
              <a
                href="https://console.cloud.google.com/apis/credentials"
                target="_blank"
                rel="noopener noreferrer"
                className="dk-guide-ext-link"
              >
                <span>Open Google Cloud Credentials</span>
                <ExternalLink size={12} />
              </a>
            </div>
          </li>

          <li>
            <strong>Enable the APIs</strong> under <em>APIs &amp; Services → Library</em>:
            <span className="dk-guide-chips">
              <code>Google Drive API</code>
              <code>Photos Library API</code>
              <code>Google Photos Picker API</code>
            </span>
          </li>

          <li>
            <strong>Add yourself as a Test User</strong> under <em>OAuth consent screen → Audience / Test users</em>.
            <span className="dk-guide-sub">
              Pick <strong>External</strong> and add your Gmail — works immediately for free with no app review.
            </span>
          </li>

          <li>
            <strong>Create Credentials → OAuth client ID → Web application</strong>, then add your current address under <em>Authorized JavaScript origins</em>:
            <div className="dk-guide-copy-box">
              <code>{currentOrigin}</code>
              <button
                type="button"
                className="dk-btn dk-btn-secondary dk-guide-copy-btn"
                data-testid="btn-copy-google-origin"
                onClick={() => void handleCopyOrigin()}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
            {!isHttpsOrigin && (
              <span className="dk-guide-warn">
                Note: Google requires an <code>https://</code> address (not a raw LAN IP) for the Sign-In popup.
              </span>
            )}
          </li>

          <li>
            <strong>Paste the generated Client ID</strong> (ends in <code>.apps.googleusercontent.com</code>) into the <strong>Google App ID</strong> box, then tap <strong>Sign in</strong>!
          </li>
        </ol>

        <div className="dk-guide-footer">
          <button
            type="button"
            className="dk-btn dk-btn-primary"
            onClick={onClose}
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
};
