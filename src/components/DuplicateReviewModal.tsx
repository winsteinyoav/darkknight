import React, { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, CopyCheck, RefreshCw, ShieldAlert, Sparkles, X } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import { type MediaCache, usePhotoThumbnail } from "../services/mediaCache";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import { SafeImage } from "./SafeImage";

export type DuplicateGroupKindLocal = "duplicate" | "burst";

export interface DuplicateGroupLocal {
  id: string;
  kind: DuplicateGroupKindLocal;
  photoIds: string[];
  bestPhotoId: string;
  similarityPct: number;
  maxHammingDistance?: number;
}

export interface CatalogScanReportLocal {
  scannedCount: number;
  duplicateGroupCount: number;
  burstGroupCount: number;
  offlineCount: number;
  offlinePhotoIds: string[];
  groups: DuplicateGroupLocal[];
  durationMs: number;
}

type BackendWithDuplicateScan = {
  scanCatalogDuplicatesAndIntegrity?: (maxHammingDistance?: number | null) => Promise<CatalogScanReportLocal>;
};

function pickBestPhotoId(items: PhotoRecord[]): string {
  const flagScore = (f: PhotoRecord["flag"]) => (f === "pick" ? 2 : f === "none" ? 1 : 0);
  return items.slice().sort((a, b) =>
    (b.rating - a.rating) ||
    (flagScore(b.flag) - flagScore(a.flag)) ||
    (Number(a.isVirtualCopy) - Number(b.isVirtualCopy)) ||
    (b.width * b.height - a.width * a.height)
  )[0].id;
}

function buildFallbackScanReport(allPhotos: PhotoRecord[]): CatalogScanReportLocal {
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  const buckets = new Map<string, PhotoRecord[]>();
  const offlinePhotoIds: string[] = [];

  for (const photo of allPhotos) {
    if (photo.filePath.startsWith("missing://")) offlinePhotoIds.push(photo.id);
    const key = photo.parentPhotoId ?? photo.filePath;
    const list = buckets.get(key);
    if (list) list.push(photo);
    else buckets.set(key, [photo]);
  }

  const groups: DuplicateGroupLocal[] = [];
  let idx = 1;
  for (const members of buckets.values()) {
    if (members.length < 2) continue;
    groups.push({
      id: `grp-${idx++}`,
      kind: "duplicate",
      photoIds: members.map((m) => m.id),
      bestPhotoId: pickBestPhotoId(members),
      similarityPct: 100,
      maxHammingDistance: 0,
    });
  }

  const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - started;
  return {
    scannedCount: allPhotos.length,
    duplicateGroupCount: groups.length,
    burstGroupCount: 0,
    offlineCount: offlinePhotoIds.length,
    offlinePhotoIds,
    groups,
    durationMs: Math.max(1, Math.round(elapsed)),
  };
}

interface DuplicateTileThumbProps {
  photoId: string;
  alt: string;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
}

const DuplicateTileThumb: React.FC<DuplicateTileThumbProps> = React.memo(
  ({ photoId, alt, cache, ensureThumbnail }) => {
    const thumb = usePhotoThumbnail(photoId, cache);

    useEffect(() => {
      ensureThumbnail(photoId);
    }, [ensureThumbnail, photoId]);

    return (
      <SafeImage
        src={thumb?.dataUrl}
        alt={alt}
        className="dup-tile-img"
        draggable={false}
        renderFallback={() => <div className="dup-tile-placeholder" />}
      />
    );
  }
);
DuplicateTileThumb.displayName = "DuplicateTileThumb";

export const DuplicateReviewModal: React.FC = () => {
  const { duplicateModalOpen, closeDuplicateModal, showToast } = useUi();
  const { allPhotos, setFlag, ensureThumbnail } = useCatalog();
  const { backend, cache } = useStoreInternals();

  const [maxHamming, setMaxHamming] = useState<number>(10);
  const [isScanning, setIsScanning] = useState(false);
  const [busyGroupId, setBusyGroupId] = useState<string | null>(null);
  const [resolvedGroups, setResolvedGroups] = useState<Record<string, number>>({});
  const [report, setReport] = useState<CatalogScanReportLocal | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const photoById = useMemo(() => new Map(allPhotos.map((p) => [p.id, p])), [allPhotos]);

  useEffect(() => {
    if (!duplicateModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isScanning && !busyGroupId) { e.preventDefault(); closeDuplicateModal(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [duplicateModalOpen, isScanning, busyGroupId, closeDuplicateModal]);

  const handleRunScan = useCallback(async () => {
    if (isScanning) return;
    setIsScanning(true);
    setErrorText(null);
    setResolvedGroups({});
    try {
      const scanFn = (backend as unknown as BackendWithDuplicateScan).scanCatalogDuplicatesAndIntegrity;
      const result = typeof scanFn === "function" ? await scanFn(maxHamming) : buildFallbackScanReport(allPhotos);
      setReport(result);
      for (const group of result.groups) for (const pid of group.photoIds) ensureThumbnail(pid);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorText(msg);
      showToast("Duplicate scan failed", msg, "error");
    } finally {
      setIsScanning(false);
    }
  }, [isScanning, backend, maxHamming, allPhotos, ensureThumbnail, showToast]);

  const handleKeepBest = useCallback(async (group: DuplicateGroupLocal) => {
    if (busyGroupId) return;
    const toReject = group.photoIds.filter((pid) => pid !== group.bestPhotoId);
    if (toReject.length === 0) return;
    setBusyGroupId(group.id);
    try {
      for (const pid of toReject) await setFlag("reject", pid);
      setResolvedGroups((prev) => ({ ...prev, [group.id]: toReject.length }));
      const bestName = photoById.get(group.bestPhotoId)?.fileName ?? group.bestPhotoId;
      showToast(
        "Kept best frame — duplicates flagged Rejected",
        `Kept ${bestName}; non-destructively rejected ${toReject.length} photo${toReject.length === 1 ? "" : "s"} (disk files untouched).`,
        "success"
      );
    } catch (err) {
      showToast("Could not update duplicate flags", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyGroupId(null);
    }
  }, [busyGroupId, setFlag, photoById, showToast]);

  if (!duplicateModalOpen) return null;
  const isBusy = isScanning || busyGroupId !== null;
  const offlineCount = report?.offlineCount ?? 0;

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !isBusy) closeDuplicateModal(); }}>
      <div className="modal-card modal-card-dup" role="dialog" aria-modal="true" aria-labelledby="duplicate-review-modal-title" data-testid="duplicate-review-modal">
        <div className="modal-header">
          <h2 id="duplicate-review-modal-title" className="modal-title">
            <CopyCheck size={16} />
            <span>Duplicate &amp; Burst Detector (64-bit dHash)</span>
          </h2>
          <button type="button" data-testid="btn-close-duplicate-review" className="modal-close-btn" onClick={closeDuplicateModal} disabled={isBusy} aria-label="Close duplicate review modal">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="dup-controls-bar">
            <label className="dup-sensitivity-field">
              <span className="form-label">Match Threshold</span>
              <select className="dup-select" value={maxHamming} disabled={isBusy} onChange={(e) => setMaxHamming(Number(e.target.value))} aria-label="Perceptual hash Hamming distance threshold">
                <option value={4}>Exact / Near Duplicates (Hamming ≤ 4)</option>
                <option value={10}>Duplicates + Bursts (Hamming ≤ 10)</option>
                <option value={14}>Loose Burst Sequence (Hamming ≤ 14)</option>
              </select>
            </label>
            <button type="button" data-testid="btn-run-duplicate-scan" className="dk-btn dk-btn-primary dup-scan-btn" disabled={isBusy} onClick={() => void handleRunScan()}>
              <RefreshCw size={13} className={isScanning ? "dup-spin" : undefined} />
              <span>{isScanning ? "Scanning..." : "Scan Catalog"}</span>
            </button>
          </div>

          <div className="dup-metrics-strip">
            <div data-testid="duplicate-scan-summary" className="dup-summary-text tabular-nums" role="status">
              {report
                ? `Scanned ${report.scannedCount} photos in ${report.durationMs} ms · ${report.duplicateGroupCount} duplicate group${report.duplicateGroupCount === 1 ? "" : "s"}, ${report.burstGroupCount} burst group${report.burstGroupCount === 1 ? "" : "s"}`
                : `Ready to scan ${allPhotos.length} catalog photo${allPhotos.length === 1 ? "" : "s"} using 64-bit Rec.709 dHash.`}
            </div>
            <span data-testid="offline-integrity-count" data-offline-count={String(offlineCount)} className={`dup-integrity-pill tabular-nums ${offlineCount > 0 ? "has-offline" : "is-clean"}`}>
              {offlineCount > 0 ? <ShieldAlert size={12} /> : <CheckCircle2 size={12} />}
              <span>{offlineCount} offline {offlineCount === 1 ? "file" : "files"}</span>
            </span>
          </div>

          {errorText && (
            <div className="dup-error-banner" role="alert"><ShieldAlert size={14} /><span>{errorText}</span></div>
          )}

          {report && report.groups.length === 0 && (
            <div className="dup-empty-state"><Sparkles size={16} /><span>No duplicate or burst clusters found at Hamming ≤ {maxHamming}.</span></div>
          )}

          {report && report.groups.length > 0 && (
            <div className="dup-groups-list">
              {report.groups.map((group) => {
                const rejectedCount = resolvedGroups[group.id] ?? 0;
                const isGroupBusy = busyGroupId === group.id;
                return (
                  <section key={group.id} data-testid={`duplicate-group-${group.id}`} className={`dup-group-card ${rejectedCount > 0 ? "is-resolved" : ""}`}>
                    <div className="dup-group-header">
                      <div className="dup-group-meta">
                        <span className={`dup-kind-pill is-${group.kind}`}>{group.kind === "duplicate" ? "Duplicate" : "Burst"}</span>
                        <span className="dup-sim-badge tabular-nums">{group.similarityPct}% match</span>
                        <span className="dup-frame-count tabular-nums">{group.photoIds.length} frames</span>
                      </div>
                      <button type="button" data-testid={`btn-keep-best-group-${group.id}`} className="dk-btn dk-btn-secondary dup-keep-best-btn" disabled={isBusy || rejectedCount > 0} onClick={() => void handleKeepBest(group)}>
                        <CheckCircle2 size={12} />
                        <span>{isGroupBusy ? "Updating..." : rejectedCount > 0 ? `Kept Best (${rejectedCount} Rejected)` : "Keep Best / Reject Rest"}</span>
                      </button>
                    </div>
                    <div className="dup-thumb-strip">
                      {group.photoIds.map((pid) => {
                        const photo = photoById.get(pid);
                        const isBest = pid === group.bestPhotoId;
                        const isRejected = photo?.flag === "reject";
                        return (
                          <div key={pid} className={`dup-photo-tile ${isBest ? "is-best" : ""} ${isRejected ? "is-rejected" : ""}`}>
                            <div className="dup-tile-thumb-wrap">
                              <DuplicateTileThumb
                                photoId={pid}
                                alt={photo?.fileName ?? pid}
                                cache={cache}
                                ensureThumbnail={ensureThumbnail}
                              />
                              {isBest && <span className="dup-badge-best">Best</span>}
                              {isRejected && <span className="dup-badge-reject">Rejected</span>}
                            </div>
                            <div className="dup-tile-name truncate" title={photo?.fileName ?? pid}>{photo?.fileName ?? pid}</div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <span className="dup-footer-note">Non-destructive: Keep Best only sets Reject flags — original files are never deleted.</span>
          <button type="button" className="dk-btn dk-btn-ghost" onClick={closeDuplicateModal} disabled={isBusy}>Done</button>
        </div>
      </div>
    </div>
  );
};
