import React, { useRef, useState } from "react";
import { AlertCircle, CheckCircle2, CloudUpload, Loader2, WifiOff, X } from "lucide-react";
import { signInWithGoogleWeb, useGoogleWebAuth } from "../services/googleWebAuth";
import { flushAllOutboxItems, pumpOutboxWorker, useOutbox } from "../services/outboxStore";
import { usePipelineConfig } from "../services/pipelineConfig";
import { dismissSyncBanner, useSyncStatus } from "../services/syncStatusStore";
import { useUi } from "../store/useDarkKnightStore";

/**
 * Slim global live pipeline activity strip right under TopBar:
 * - Shows live background Drive/Folder import progress.
 * - Shows silent background Outbox publishing progress ("Publishing to Google Photos...").
 * - Surfaces a calm 1-tap Reconnect button if Google's web session expired while uploads/sync wait.
 */
export const PipelineSyncBanner: React.FC = () => {
  const { isDesktop, showToast } = useUi();
  const { config, isReady, isSandbox } = usePipelineConfig(isDesktop);
  const webAuth = useGoogleWebAuth();
  const outbox = useOutbox();
  const st = useSyncStatus();
  const [reconnecting, setReconnecting] = useState(false);
  const reconnectingRef = useRef(false);

  const handleQuickReconnect = async () => {
    if (reconnectingRef.current) return;
    reconnectingRef.current = true;
    setReconnecting(true);
    try {
      await signInWithGoogleWeb();
      dismissSyncBanner();
      flushAllOutboxItems();
      void pumpOutboxWorker();
      showToast("Google reconnected", "Background sync & uploads resumed", "success");
    } catch (err) {
      showToast("Reconnect failed", err instanceof Error ? err.message : String(err), "error");
    } finally {
      reconnectingRef.current = false;
      setReconnecting(false);
    }
  };

  // Priority 1: Active or recently finished source sync
  if ((st.syncing || st.phase === "done" || st.phase === "error") && st.message) {
    const pct =
      st.syncing && st.total > 0
        ? Math.max(6, Math.min(100, Math.round((st.completed / st.total) * 100)))
        : st.phase === "done"
          ? 100
          : 0;
    return (
      <div
        className={`pipeline-sync-banner is-${st.phase}`}
        data-testid="pipeline-sync-banner"
        role="status"
        aria-live="polite"
      >
        <div className="pipeline-sync-banner-row">
          {st.syncing ? (
            <Loader2 size={13} className="spin sync-banner-icon" />
          ) : st.phase === "error" ? (
            <AlertCircle size={13} className="sync-banner-icon is-err" />
          ) : (
            <CheckCircle2 size={13} className="sync-banner-icon is-ok" />
          )}
          <span className="pipeline-sync-banner-text">{st.message}</span>
          {st.syncing && st.total > 0 && (
            <span className="pipeline-sync-banner-pct tabular-nums">
              {st.completed}/{st.total}
            </span>
          )}
          {st.phase === "error" && !isDesktop && Boolean(webAuth.clientId) && /401|expired|sign-in|reconnect|unauthorized/i.test(st.message) && (
            <button
              type="button"
              className="sync-banner-action-btn"
              disabled={reconnecting}
              onClick={() => void handleQuickReconnect()}
            >
              {reconnecting ? "Signing in…" : "Reconnect"}
            </button>
          )}
          {st.phase === "error" && (
            <button
              type="button"
              className="sync-banner-action-btn"
              aria-label="Dismiss sync error"
              onClick={dismissSyncBanner}
            >
              <X size={12} />
            </button>
          )}
        </div>
        {st.syncing && (
          <div className="pipeline-sync-banner-track" aria-hidden="true">
            <div
              className={`pipeline-sync-banner-fill ${st.total === 0 ? "is-indeterminate" : ""}`}
              style={st.total > 0 ? { width: `${pct}%` } : undefined}
            />
          </div>
        )}
      </div>
    );
  }

  // Priority 2: Background Outbox publishing in progress
  const activeDeliveries = outbox.renderingCount + outbox.uploadingCount;
  if (activeDeliveries > 0) {
    const remaining = activeDeliveries + outbox.queuedCount;
    const destName =
      config.destination?.kind === "google_photos"
        ? "Google Photos"
        : config.destination?.kind === "local_folder"
          ? "Local Folder"
          : "Output";
    return (
      <div
        className="pipeline-sync-banner is-downloading is-outbox-float"
        data-testid="pipeline-sync-banner"
        role="status"
        aria-live="polite"
      >
        <div className="pipeline-sync-banner-row">
          <CloudUpload size={13} className="sync-banner-icon" />
          <span className="pipeline-sync-banner-text">
            {outbox.uploadingCount > 0 ? `Publishing to ${destName}…` : `Preparing ${destName} export…`}
          </span>
          <span className="pipeline-sync-banner-pct tabular-nums">{remaining} left</span>
        </div>
        <div className="pipeline-sync-banner-track" aria-hidden="true">
          <div className="pipeline-sync-banner-fill is-indeterminate" />
        </div>
      </div>
    );
  }

  // Priority 3: Google session expired on web while cloud uploads are waiting
  const needsGoogleAuth =
    !isDesktop &&
    isReady &&
    !isSandbox &&
    !webAuth.connected &&
    Boolean(webAuth.clientId) &&
    outbox.waitingAuthCount > 0;
  if (needsGoogleAuth) {
    return (
      <div
        className="pipeline-sync-banner is-warn"
        data-testid="pipeline-sync-banner"
        role="status"
        aria-live="polite"
      >
        <div className="pipeline-sync-banner-row">
          <AlertCircle size={13} className="sync-banner-icon is-warn" />
          <span className="pipeline-sync-banner-text">
            Google session paused · {outbox.waitingAuthCount} keeper{outbox.waitingAuthCount === 1 ? "" : "s"} waiting to publish
          </span>
          <button
            type="button"
            className="sync-banner-action-btn"
            disabled={reconnecting}
            onClick={() => void handleQuickReconnect()}
          >
            {reconnecting ? "Signing in…" : "Reconnect"}
          </button>
        </div>
      </div>
    );
  }

  // Priority 4: Calm offline / Wi-Fi hold indicator when keepers are safely queued
  if (outbox.waitingWifiCount > 0) {
    return (
      <div
        className="pipeline-sync-banner is-waiting"
        data-testid="pipeline-sync-banner"
        role="status"
        aria-live="polite"
      >
        <div className="pipeline-sync-banner-row">
          <WifiOff size={12} className="sync-banner-icon is-warn" />
          <span className="pipeline-sync-banner-text">
            {outbox.waitingWifiCount} approved keeper{outbox.waitingWifiCount === 1 ? "" : "s"} saved offline — will auto-publish on Wi-Fi
          </span>
        </div>
      </div>
    );
  }

  return null;
};
