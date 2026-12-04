import React, { useEffect, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { useCatalog } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import type { BackgroundCacheStatus } from "../types/ipc";

/**
 * Calm matte-obsidian bottom-right progress pill (`v0.62.0`) showing live X / Y
 * progress whenever:
 * 1. Post-import background SQLite pre-indexing (`dk-prehash`) or manual catalog scan is running, or
 * 2. Active thumbnail/preview buffering is running in the media cache (with anti-flicker hysteresis).
 * Positioned clear of both the Filmstrip and Fullscreen Footer, and fades cleanly away when idle.
 */
export const CacheStatusIndicator: React.FC = () => {
  const { allPhotos } = useCatalog();
  const { backend, cache } = useStoreInternals();

  const [bgStatus, setBgStatus] = useState<BackgroundCacheStatus | null>(null);
  const [recentDoneText, setRecentDoneText] = useState<string | null>(null);
  const [mediaBuf, setMediaBuf] = useState<{ done: number; total: number } | null>(null);
  const [pollEpoch, setPollEpoch] = useState(0);

  const wasActiveRef = useRef(false);
  const doneTimerRef = useRef<number | null>(null);

  // Wake polling whenever a duplicate scan or import event fires
  useEffect(() => {
    const onWake = () => setPollEpoch((n) => n + 1);
    window.addEventListener("dk-cache-poll", onWake);
    return () => window.removeEventListener("dk-cache-poll", onWake);
  }, []);

  // Poll backend cache/scan status cleanly (retries transient errors instead of freezing spinner)
  useEffect(() => {
    const getStatus = backend.getBackgroundCacheStatus;
    if (typeof getStatus !== "function") return;

    let cancelled = false;
    let timerId: number | null = null;
    let consecutiveErrors = 0;

    const poll = async () => {
      try {
        const status = await getStatus();
        if (cancelled) return;
        consecutiveErrors = 0;
        setBgStatus(status);
        if (status.active) {
          wasActiveRef.current = true;
          if (doneTimerRef.current !== null) {
            window.clearTimeout(doneTimerRef.current);
            doneTimerRef.current = null;
          }
          setRecentDoneText(null);
          timerId = window.setTimeout(() => void poll(), 350);
        } else if (wasActiveRef.current && status.total > 0) {
          wasActiveRef.current = false;
          const doneVerb = status.label === "Published" ? "Published" : "Cached";
          setRecentDoneText(`${doneVerb} ${status.completed} / ${status.total}`);
          if (doneTimerRef.current !== null) window.clearTimeout(doneTimerRef.current);
          doneTimerRef.current = window.setTimeout(() => {
            setRecentDoneText(null);
            doneTimerRef.current = null;
          }, 2200);
        }
      } catch {
        if (cancelled) return;
        consecutiveErrors += 1;
        if (consecutiveErrors <= 3 && wasActiveRef.current) {
          timerId = window.setTimeout(() => void poll(), 600 * consecutiveErrors);
        } else {
          wasActiveRef.current = false;
          setBgStatus(null);
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [backend, allPhotos.length, pollEpoch]);

  // Monitor MediaCache buffering with monotonic progress (never jumps backwards) + 200ms anti-flicker
  useEffect(() => {
    let prevPending = 0;
    let batchDone = 0;
    let batchTotal = 0;
    let activeSince = 0;

    const interval = window.setInterval(() => {
      const s = cache.getStats();
      const pending =
        s.activeThumbnailFetches + s.queuedThumbnailFetches + s.activePreviewFetches;
      if (pending > 0) {
        if (activeSince === 0) activeSince = performance.now();
        if (pending > prevPending) {
          batchTotal += pending - prevPending;
        } else if (pending < prevPending) {
          batchDone += prevPending - pending;
        }
        if (batchTotal < batchDone + pending) batchTotal = batchDone + pending;
        prevPending = pending;
        if (performance.now() - activeSince >= 200) {
          setMediaBuf((prev) =>
            prev && prev.done === batchDone && prev.total === batchTotal
              ? prev
              : { done: batchDone, total: batchTotal }
          );
        }
      } else {
        prevPending = 0;
        batchDone = 0;
        batchTotal = 0;
        activeSince = 0;
        setMediaBuf((prev) => (prev === null ? prev : null));
      }
    }, 200);

    return () => {
      window.clearInterval(interval);
      if (doneTimerRef.current !== null) window.clearTimeout(doneTimerRef.current);
    };
  }, [cache]);

  if (bgStatus?.active && bgStatus.total > 0) {
    const pct = Math.max(
      2,
      Math.min(100, Math.round((bgStatus.completed / bgStatus.total) * 100))
    );
    const shortLabel =
      bgStatus.label === "Analyzing bursts"
        ? "Analyzing"
        : bgStatus.label === "Publishing"
          ? "Publishing"
          : "Caching";
    return (
      <div
        className="dk-cache-status-pill"
        data-testid="cache-status-indicator"
        role="status"
        aria-live="polite"
      >
        <Loader2 size={12} className="dk-cache-spin" />
        <span className="tabular-nums">
          {shortLabel} {bgStatus.completed} / {bgStatus.total}
        </span>
        <span className="dk-cache-progress-track" aria-hidden="true">
          <span className="dk-cache-progress-fill" style={{ width: `${pct}%` }} />
        </span>
      </div>
    );
  }

  if (mediaBuf && mediaBuf.total >= 1) {
    const pct = Math.max(
      5,
      Math.min(100, Math.round((mediaBuf.done / mediaBuf.total) * 100))
    );
    return (
      <div
        className="dk-cache-status-pill"
        data-testid="cache-status-indicator"
        role="status"
        aria-live="polite"
      >
        <Loader2 size={12} className="dk-cache-spin" />
        <span className="tabular-nums">
          Buffering {mediaBuf.done} / {mediaBuf.total}
        </span>
        <span className="dk-cache-progress-track" aria-hidden="true">
          <span className="dk-cache-progress-fill" style={{ width: `${pct}%` }} />
        </span>
      </div>
    );
  }

  if (recentDoneText) {
    return (
      <div
        className="dk-cache-status-pill is-done"
        data-testid="cache-status-indicator"
        role="status"
        aria-live="polite"
      >
        <Check size={12} />
        <span className="tabular-nums">{recentDoneText}</span>
      </div>
    );
  }

  return null;
};
