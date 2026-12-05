import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderSync,
  HardDrive,
  KeyRound,
  Link2,
  LogOut,
  ShieldCheck,
} from "lucide-react";
import {
  checkCloudflareProxyHealth,
  getCloudflareProxyUrl,
  setCloudflareProxyUrl,
} from "../services/cloudflareBridge";
import type {
  CloudVaultSettings,
  GooglePhotosAuthStatus,
  SmartRelinkResult,
} from "../types/ipc";

export interface GooglePhotosSetupTabProps {
  isDesktop: boolean;
  settings: CloudVaultSettings;
  authStatus: GooglePhotosAuthStatus | null;
  busy: boolean;
  onUpdateSettings: (next: CloudVaultSettings) => Promise<void>;
  onBrowseVaultFolder: () => Promise<void>;
  onSyncVaultNow: () => Promise<void>;
  onConnectGoogle: (clientId: string, clientSecret: string) => Promise<boolean>;
  onDisconnectGoogle: () => Promise<void>;
  onRelinkFile: (filePath?: string) => Promise<SmartRelinkResult | null>;
  onOpenRelinkedMaster: (photoId: string) => void;
}

export const GooglePhotosSetupTab: React.FC<GooglePhotosSetupTabProps> = ({
  isDesktop,
  settings,
  authStatus,
  busy,
  onUpdateSettings,
  onBrowseVaultFolder,
  onSyncVaultNow,
  onConnectGoogle,
  onDisconnectGoogle,
  onRelinkFile,
  onOpenRelinkedMaster,
}) => {
  const [vaultFolderDraft, setVaultFolderDraft] = useState(settings.vaultFolder ?? "");
  const [clientId, setClientId] = useState(
    authStatus?.clientId ?? settings.googleClientId ?? ""
  );
  const [clientSecret, setClientSecret] = useState("");
  const [guideOpen, setGuideOpen] = useState(!authStatus?.connected);
  const [relinkPath, setRelinkPath] = useState("");
  const [relinkResult, setRelinkResult] = useState<SmartRelinkResult | null>(null);
  const [cfProxyDraft, setCfProxyDraft] = useState(() => getCloudflareProxyUrl());
  const [cfProxyStatus, setCfProxyStatus] = useState<string | null>(null);
  const [cfProxyTesting, setCfProxyTesting] = useState(false);

  const clientIdDirtyRef = useRef(false);
  const vaultSaveTimerRef = useRef<number | null>(null);
  const connected = Boolean(authStatus?.connected);

  // Sync draft when Browse... or async initial load updates settings.vaultFolder
  useEffect(() => {
    setVaultFolderDraft(settings.vaultFolder ?? "");
  }, [settings.vaultFolder]);

  // Sync clientId when async cloudSettings/authStatus arrives (unless user already typed)
  useEffect(() => {
    const incoming = authStatus?.clientId ?? settings.googleClientId ?? "";
    if (!clientIdDirtyRef.current && incoming.length > 0) {
      setClientId(incoming);
    }
  }, [authStatus?.clientId, settings.googleClientId]);

  // Collapse setup guide automatically once connected
  useEffect(() => {
    if (connected) setGuideOpen(false);
  }, [connected]);

  useEffect(() => {
    return () => {
      if (vaultSaveTimerRef.current !== null) {
        window.clearTimeout(vaultSaveTimerRef.current);
      }
    };
  }, []);

  const commitVaultFolder = async (raw: string) => {
    if (vaultSaveTimerRef.current !== null) {
      window.clearTimeout(vaultSaveTimerRef.current);
      vaultSaveTimerRef.current = null;
    }
    const normalized = raw.trim() || null;
    if (normalized === (settings.vaultFolder ?? null)) return;
    await onUpdateSettings({
      ...settings,
      vaultFolder: normalized,
    });
  };

  const handleVaultChange = (val: string) => {
    setVaultFolderDraft(val);
    if (vaultSaveTimerRef.current !== null) {
      window.clearTimeout(vaultSaveTimerRef.current);
    }
    vaultSaveTimerRef.current = window.setTimeout(() => {
      vaultSaveTimerRef.current = null;
      void commitVaultFolder(val);
    }, 400);
  };

  const handleSyncClick = async () => {
    await commitVaultFolder(vaultFolderDraft);
    await onSyncVaultNow();
  };

  const handleConnect = async () => {
    const ok = await onConnectGoogle(clientId.trim(), clientSecret.trim());
    if (ok) {
      setClientSecret("");
    }
  };

  const handleRelink = async () => {
    const res = await onRelinkFile(isDesktop ? undefined : relinkPath.trim());
    if (res) setRelinkResult(res);
  };

  const handleSaveCloudflareProxy = async (runHealthCheck: boolean) => {
    setCfProxyStatus(null);
    try {
      const saved = setCloudflareProxyUrl(cfProxyDraft);
      setCfProxyDraft(saved);
      if (!saved) {
        setCfProxyStatus("Cloudflare proxy URL cleared.");
        return;
      }
      if (!runHealthCheck) {
        setCfProxyStatus("Saved Cloudflare Worker URL.");
        return;
      }
      setCfProxyTesting(true);
      const res = await checkCloudflareProxyHealth(saved);
      setCfProxyStatus(
        res.ok
          ? `Connected to stateless Cloudflare proxy (${res.version ?? "ok"}).`
          : `Saved URL, health check failed: ${res.error ?? "unreachable"}`
      );
    } catch (err) {
      setCfProxyStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setCfProxyTesting(false);
    }
  };

  return (
    <div className="dk-gp-setup-stack" data-testid="gp-setup-tab">
      <section className="dk-gp-card">
        <div className="dk-gp-card-header">
          <HardDrive size={15} />
          <div>
            <h4>Google Drive Negative Vault (image.canon Auto-Sync)</h4>
            <p className="dk-gp-muted">
              Point DarkKnight at your locally synced Google Drive folder (e.g.{" "}
              <code>G:\My Drive\image.canon</code>). Untouched 14-bit RAWs and{" "}
              <code>.xmp</code> edit sidecars stay lossless in Drive.
            </p>
          </div>
        </div>

        <div className="dk-gp-vault-row">
          <input
            type="text"
            className="dk-gp-input"
            data-testid="gp-vault-folder-input"
            value={vaultFolderDraft}
            placeholder="G:\My Drive\image.canon"
            onChange={(e) => handleVaultChange(e.target.value)}
            onBlur={() => void commitVaultFolder(vaultFolderDraft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void commitVaultFolder(vaultFolderDraft);
              }
            }}
          />
          {isDesktop && (
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="gp-btn-browse-vault"
              disabled={busy}
              onClick={() => void onBrowseVaultFolder()}
            >
              Browse...
            </button>
          )}
          <button
            type="button"
            className="dk-btn dk-btn-primary"
            data-testid="gp-btn-sync-vault"
            disabled={busy || vaultFolderDraft.trim().length === 0}
            onClick={() => void handleSyncClick()}
          >
            <FolderSync size={14} />
            Sync Vault Now
          </button>
        </div>

        <div className="dk-gp-check-row">
          <label className="dk-gp-checkbox">
            <input
              type="checkbox"
              checked={settings.autoSyncVaultOnStartup}
              onChange={(e) =>
                void onUpdateSettings({
                  ...settings,
                  autoSyncVaultOnStartup: e.target.checked,
                })
              }
            />
            <span>Auto-sync new RAWs from Drive Vault on startup</span>
          </label>
          <label className="dk-gp-checkbox">
            <input
              type="checkbox"
              checked={settings.autoWriteXmpOnPublish}
              onChange={(e) =>
                void onUpdateSettings({
                  ...settings,
                  autoWriteXmpOnPublish: e.target.checked,
                })
              }
            />
            <span>Write .xmp edit sidecars beside RAWs when publishing</span>
          </label>
        </div>
      </section>

      <section className="dk-gp-card">
        <div className="dk-gp-card-header dk-gp-card-header-between">
          <div className="dk-gp-card-title-group">
            <KeyRound size={15} />
            <div>
              <h4>Google Photos Connection ($0 Free Permanent OAuth)</h4>
              <p className="dk-gp-muted">
                Tokens stay in your OS Keychain ({authStatus?.tokenStorage ?? "OS Keychain"}) and
                never touch the catalog database.
              </p>
            </div>
          </div>
          <span
            className={`dk-gp-status-pill ${connected ? "is-connected" : ""}`}
            data-testid="gp-auth-status-pill"
          >
            {connected ? <CheckCircle2 size={12} /> : <ShieldCheck size={12} />}
            {connected ? "Connected" : "Not Connected"}
          </span>
        </div>

        <button
          type="button"
          className="dk-gp-guide-toggle"
          onClick={() => setGuideOpen((v) => !v)}
        >
          {guideOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>How to connect free forever (0 billing, no 7-day relogs)</span>
        </button>

        {guideOpen && (
          <ol className="dk-gp-guide-steps">
            <li>
              Open Google Cloud Console and create a free personal project (no credit card or
              billing needed).
            </li>
            <li>
              Enable <strong>Photos Library API</strong>, then create an{" "}
              <strong>OAuth Client ID → Desktop app</strong>.
            </li>
            <li>
              In <strong>OAuth consent screen → Audience</strong>, click{" "}
              <strong>Publish App (“In Production”)</strong>. Skip verification — for personal
              use this permanently prevents 7-day token expiry!
            </li>
            <li>
              Paste Client ID &amp; Client Secret below, click <strong>Connect</strong>, and
              click <em>Advanced → Continue</em> once.
            </li>
          </ol>
        )}

        <div className="dk-gp-cred-grid">
          <label className="dk-gp-field">
            <span>OAuth Client ID</span>
            <input
              type="text"
              className="dk-gp-input"
              data-testid="gp-client-id-input"
              value={clientId}
              placeholder="1234567890-xxxx.apps.googleusercontent.com"
              onChange={(e) => {
                clientIdDirtyRef.current = true;
                setClientId(e.target.value);
              }}
            />
          </label>
          <label className="dk-gp-field">
            <span>OAuth Client Secret (stored in OS Keychain only)</span>
            <input
              type="password"
              className="dk-gp-input"
              data-testid="gp-client-secret-input"
              value={clientSecret}
              placeholder={
                authStatus?.hasClientConfig
                  ? "Saved securely in OS Keychain (leave blank to keep)"
                  : "GOCSPX-..."
              }
              onChange={(e) => setClientSecret(e.target.value)}
            />
          </label>
        </div>

        <div className="dk-gp-actions-row">
          <button
            type="button"
            className="dk-btn dk-btn-primary"
            data-testid="gp-btn-connect"
            disabled={busy || clientId.trim().length === 0}
            onClick={() => void handleConnect()}
          >
            {connected ? "Reconnect Google Photos" : "Connect Google Photos"}
          </button>
          {connected && (
            <button
              type="button"
              className="dk-btn dk-btn-secondary"
              data-testid="gp-btn-disconnect"
              disabled={busy}
              onClick={() => void onDisconnectGoogle()}
            >
              <LogOut size={14} />
              Disconnect
            </button>
          )}
        </div>
      </section>

      <section className="dk-gp-card">
        <div className="dk-gp-card-header">
          <Link2 size={15} />
          <div>
            <h4>Find 14-Bit RAW Master (3-Tier Smart Relink)</h4>
            <p className="dk-gp-muted">
              Pick any JPEG downloaded from Google Photos to jump straight back to its lossless
              master in your catalog (Provenance UID → EXIF → Perceptual dHash).
            </p>
          </div>
        </div>

        <div className="dk-gp-vault-row">
          {!isDesktop && (
            <input
              type="text"
              className="dk-gp-input"
              data-testid="gp-relink-path-input"
              value={relinkPath}
              placeholder="IMG_4200_uhdr.jpg"
              onChange={(e) => setRelinkPath(e.target.value)}
            />
          )}
          <button
            type="button"
            className="dk-btn dk-btn-secondary"
            data-testid="gp-btn-smart-relink"
            disabled={busy || (!isDesktop && relinkPath.trim().length === 0)}
            onClick={() => void handleRelink()}
          >
            <Link2 size={14} />
            {busy
              ? "Searching..."
              : isDesktop
                ? "Pick Exported JPEG to Relink..."
                : "Find RAW Master"}
          </button>
        </div>

        {relinkResult && (
          <div
            className={`dk-gp-relink-result ${relinkResult.matched ? "is-ok" : "is-miss"}`}
            data-testid="gp-relink-result"
          >
            <div>
              <strong>
                {relinkResult.matched
                  ? `${relinkResult.matchedFileName}${relinkResult.matchedIsRaw ? " (14-bit RAW)" : ""}`
                  : "No Match Found"}
              </strong>
              <p className="dk-gp-muted">{relinkResult.detail}</p>
            </div>
            {relinkResult.matched && relinkResult.matchedPhotoId && (
              <button
                type="button"
                className="dk-btn dk-btn-primary"
                data-testid="gp-btn-open-relinked"
                onClick={() => onOpenRelinkedMaster(relinkResult.matchedPhotoId!)}
              >
                Open in Develop
              </button>
            )}
          </div>
        )}
      </section>

      <section className="dk-gp-card" data-testid="gp-cloudflare-card">
        <div className="dk-gp-card-header">
          <Cloud size={15} />
          <div>
            <h4>Cloudflare Worker Proxy ($0 Free Tier — iPhone PWA &amp; Web)</h4>
            <p className="dk-gp-muted">
              Optional stateless CORS bridge (<code>cloudflare/worker/</code>) enabling direct
              Google Photos Picker import &amp; Publish on iPhone Safari without storing any
              tokens or photos.
            </p>
          </div>
        </div>
        <div className="dk-gp-vault-row">
          <input
            type="url"
            className="dk-gp-input"
            data-testid="gp-cloudflare-proxy-input"
            value={cfProxyDraft}
            placeholder="https://darkknight-cloud-proxy.yourname.workers.dev"
            onChange={(e) => setCfProxyDraft(e.target.value)}
          />
          <button
            type="button"
            className="dk-btn dk-btn-secondary"
            data-testid="gp-btn-save-cloudflare"
            disabled={cfProxyTesting}
            onClick={() => void handleSaveCloudflareProxy(false)}
          >
            Save URL
          </button>
          <button
            type="button"
            className="dk-btn dk-btn-primary"
            data-testid="gp-btn-test-cloudflare"
            disabled={cfProxyTesting || cfProxyDraft.trim().length === 0}
            onClick={() => void handleSaveCloudflareProxy(true)}
          >
            {cfProxyTesting ? "Testing..." : "Test & Save"}
          </button>
        </div>
        {cfProxyStatus && (
          <p className="dk-gp-muted" data-testid="gp-cloudflare-status">
            {cfProxyStatus}
          </p>
        )}
      </section>
    </div>
  );
};
