import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  CopyCheck,
  Maximize2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import type {
  CatalogScanReport,
  DuplicateGroup,
  DuplicatePhotoAssessment,
} from "../types/ipc";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { useStoreInternals } from "../store/UiContext";
import {
  type CullAutoStagePreset,
  type CullDecision,
  DEFAULT_RELATIVE_DELTA,
  assessPhotoQualityTs,
  buildFallbackScanReport,
  computeDefaultCullDecision,
  resolveCullDecision,
  sortAndAnnotateDuplicateGroupTs,
} from "../engine/photoQualityScore";
import { DuplicateGroupCard } from "./DuplicateGroupCard";
import { DuplicateFullscreenReview } from "./DuplicateFullscreenReview";

export type DuplicateGroupKindLocal = "duplicate" | "burst";
export type DuplicateGroupLocal = DuplicateGroup;
export type CatalogScanReportLocal = CatalogScanReport;

type BackendWithDuplicateScan = {
  scanCatalogDuplicatesAndIntegrity?: (
    maxHammingDistance?: number | null
  ) => Promise<CatalogScanReport>;
};

const GROUPING_LABELS: Record<number, string> = {
  4: "Strict (Duplicates)",
  10: "Balanced (Bursts)",
  14: "Loose (Sequences)",
};

export const DuplicateReviewModal: React.FC = () => {
  const { duplicateModalOpen, closeDuplicateModal, showToast } = useUi();
  const { allPhotos, setFlag, ensureThumbnail, ensurePreview } = useCatalog();
  const { backend, cache } = useStoreInternals();

  const [maxHamming, setMaxHamming] = useState<number>(10);
  const [stagePreset, setStagePreset] = useState<CullAutoStagePreset>("acceptable");
  const [relativeDelta, setRelativeDelta] = useState<number>(DEFAULT_RELATIVE_DELTA);
  const [manualDecisions, setManualDecisions] = useState<Record<string, CullDecision>>({});
  const [hasUnappliedOverrides, setHasUnappliedOverrides] = useState(false);
  const [confirmExitOpen, setConfirmExitOpen] = useState(false);
  const [appliedGroups, setAppliedGroups] = useState<
    Record<string, { kept: number; thrown: number }>
  >({});
  const [fullscreenTarget, setFullscreenTarget] = useState<{
    groupIdx: number;
    photoIdx: number;
  } | null>(null);

  const [isScanning, setIsScanning] = useState(false);
  const [busyScope, setBusyScope] = useState<string | null>(null);
  const [report, setReport] = useState<CatalogScanReport | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const backdropMouseDownRef = useRef(false);
  const fullscreenClosedAtRef = useRef(0);

  const photoById = useMemo(() => new Map(allPhotos.map((p) => [p.id, p])), [allPhotos]);

  const assessmentById = useMemo(() => {
    const map = new Map<string, DuplicatePhotoAssessment>();
    if (!report) return map;
    for (const group of report.groups) {
      if (group.assessments && group.assessments.length > 0) {
        for (const a of group.assessments) map.set(a.photoId, a);
      }
      for (const pid of group.photoIds) {
        if (!map.has(pid)) {
          const photo = photoById.get(pid);
          if (photo) map.set(pid, assessPhotoQualityTs(photo, null));
        }
      }
    }
    return map;
  }, [report, photoById]);

  const getDecision = useCallback(
    (group: DuplicateGroup, photoId: string, rank: number): CullDecision => {
      const topId = group.photoIds[0];
      const topScore = assessmentById.get(topId)?.qualityScore ?? 100;
      const ass = assessmentById.get(photoId);
      const score = ass?.qualityScore ?? 0;
      const hasDangerDefect = Boolean(ass?.tags.some((t) => t.severity === "danger"));
      const existingFlag = photoById.get(photoId)?.flag;
      const def = computeDefaultCullDecision({
        rank,
        qualityScore: score,
        groupBestScore: topScore,
        existingFlag,
        hasDangerDefect,
        preset: stagePreset,
        threshold: relativeDelta,
      });
      return resolveCullDecision(photoId, def, manualDecisions);
    },
    [assessmentById, photoById, stagePreset, relativeDelta, manualDecisions]
  );

  const setPhotoDecision = useCallback((photoId: string, decision: CullDecision) => {
    setManualDecisions((prev) => ({ ...prev, [photoId]: decision }));
    setHasUnappliedOverrides(true);
    setConfirmExitOpen(false);
  }, []);

  const setBatchDecisions = useCallback((updates: Readonly<Record<string, CullDecision>>) => {
    setManualDecisions((prev) => ({ ...prev, ...updates }));
    setHasUnappliedOverrides(true);
    setConfirmExitOpen(false);
  }, []);

  const cyclePhotoDecision = useCallback(
    (group: DuplicateGroup, photoId: string, rank: number) => {
      const cur = getDecision(group, photoId, rank);
      const next: CullDecision =
        cur === "keep" ? "throw" : cur === "throw" ? "undecided" : "keep";
      setPhotoDecision(photoId, next);
    },
    [getDecision, setPhotoDecision]
  );

  const requestClose = useCallback(() => {
    if (isScanning || busyScope) return;
    if (hasUnappliedOverrides && Object.keys(manualDecisions).length > 0 && report && report.groups.length > 0) {
      setConfirmExitOpen(true);
      return;
    }
    setConfirmExitOpen(false);
    closeDuplicateModal();
  }, [isScanning, busyScope, hasUnappliedOverrides, manualDecisions, report, closeDuplicateModal]);

  useEffect(() => {
    if (!duplicateModalOpen || fullscreenTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.repeat && !isScanning && !busyScope) {
        if (performance.now() - fullscreenClosedAtRef.current < 260) return;
        e.preventDefault();
        if (confirmExitOpen) {
          setConfirmExitOpen(false);
          return;
        }
        requestClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [duplicateModalOpen, fullscreenTarget, isScanning, busyScope, confirmExitOpen, requestClose]);

  const handleRunScan = useCallback(async () => {
    if (isScanning) return;
    setIsScanning(true);
    setErrorText(null);
    setAppliedGroups({});
    setManualDecisions({});
    setHasUnappliedOverrides(false);
    setConfirmExitOpen(false);
    setFullscreenTarget(null);
    window.dispatchEvent(new Event("dk-cache-poll"));
    try {
      const scanFn = (backend as unknown as BackendWithDuplicateScan)
        .scanCatalogDuplicatesAndIntegrity;
      const raw =
        typeof scanFn === "function"
          ? await scanFn(maxHamming)
          : buildFallbackScanReport(allPhotos);
      const normalizedGroups = raw.groups.map((g) => {
        if (g.assessments && g.assessments.length === g.photoIds.length) return g;
        const localMap = new Map<string, DuplicatePhotoAssessment>();
        for (const a of g.assessments ?? []) localMap.set(a.photoId, a);
        for (const pid of g.photoIds) {
          if (!localMap.has(pid)) {
            const p = photoById.get(pid);
            if (p) localMap.set(pid, assessPhotoQualityTs(p, null));
          }
        }
        return sortAndAnnotateDuplicateGroupTs(g, photoById, localMap);
      });
      setReport({ ...raw, groups: normalizedGroups });
      for (const group of normalizedGroups) {
        for (const pid of group.photoIds) ensureThumbnail(pid);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorText(msg);
      showToast("Duplicate scan failed", msg, "error");
    } finally {
      setIsScanning(false);
    }
  }, [isScanning, backend, maxHamming, allPhotos, photoById, ensureThumbnail, showToast]);

  const applyGroupsDecisions = useCallback(
    async (targetGroups: readonly DuplicateGroup[], scopeKey: string, closeAfter = false) => {
      if (busyScope || targetGroups.length === 0) return;
      setBusyScope(scopeKey);
      try {
        let totalKept = 0;
        let totalThrown = 0;
        const nextApplied: Record<string, { kept: number; thrown: number }> = {};
        for (const group of targetGroups) {
          let kept = 0;
          let thrown = 0;
          for (let i = 0; i < group.photoIds.length; i++) {
            const pid = group.photoIds[i];
            const dec = getDecision(group, pid, i);
            const targetFlag =
              dec === "keep" ? "pick" : dec === "throw" ? "reject" : "none";
            await setFlag(targetFlag, pid);
            if (dec === "keep") kept++;
            else if (dec === "throw") thrown++;
          }
          totalKept += kept;
          totalThrown += thrown;
          nextApplied[group.id] = { kept, thrown };
        }
        setAppliedGroups((prev) => ({ ...prev, ...nextApplied }));
        if (scopeKey === "__all__") {
          setManualDecisions({});
          setHasUnappliedOverrides(false);
          setConfirmExitOpen(false);
        } else {
          const appliedIds = new Set(targetGroups.flatMap((g) => g.photoIds));
          setManualDecisions((prev) => {
            const next: Record<string, CullDecision> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (!appliedIds.has(k)) next[k] = v;
            }
            if (Object.keys(next).length === 0) setHasUnappliedOverrides(false);
            return next;
          });
        }
        showToast(
          "Culling decisions applied",
          `Kept ${totalKept} photo${totalKept === 1 ? "" : "s"} (Pick) · Threw away ${totalThrown} (Reject). Original files stay untouched on disk.`,
          "success"
        );
        if (closeAfter) closeDuplicateModal();
      } catch (err) {
        showToast(
          "Could not apply culling decisions",
          err instanceof Error ? err.message : String(err),
          "error"
        );
      } finally {
        setBusyScope(null);
      }
    },
    [busyScope, getDecision, setFlag, showToast, closeDuplicateModal]
  );

  const stagedTotals = useMemo(() => {
    let keep = 0;
    let throwCnt = 0;
    let undecided = 0;
    if (!report) return { keep, throwCnt, undecided };
    for (const g of report.groups) {
      for (let i = 0; i < g.photoIds.length; i++) {
        const d = getDecision(g, g.photoIds[i], i);
        if (d === "keep") keep++;
        else if (d === "throw") throwCnt++;
        else undecided++;
      }
    }
    return { keep, throwCnt, undecided };
  }, [report, getDecision]);

  const openFullscreen = useCallback((groupIdx: number, photoIdx: number) => {
    setFullscreenTarget({ groupIdx, photoIdx });
  }, []);

  if (!duplicateModalOpen) return null;
  const isBusy = isScanning || busyScope !== null;
  const offlineCount = report?.offlineCount ?? 0;
  const manualOverrideCount = Object.keys(manualDecisions).length;
  const hasGroups = Boolean(report && report.groups.length > 0);

  return (
    <>
      <div
        className="modal-backdrop"
        onMouseDown={(e) => {
          backdropMouseDownRef.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          const startedOnBackdrop = backdropMouseDownRef.current;
          backdropMouseDownRef.current = false;
          if (startedOnBackdrop && e.target === e.currentTarget && !isBusy && !fullscreenTarget) {
            requestClose();
          }
        }}
      >
        <div
          className="modal-card modal-card-dup dup-cull-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="duplicate-review-modal-title"
          data-testid="duplicate-review-modal"
        >
          <div className="modal-header">
            <h2 id="duplicate-review-modal-title" className="modal-title">
              <CopyCheck size={16} />
              <span>Assisted Quality Culling &amp; Duplicates</span>
            </h2>
            <button
              type="button"
              data-testid="btn-close-duplicate-review"
              className="modal-close-btn"
              onClick={requestClose}
              disabled={isBusy}
              aria-label="Close duplicate review modal"
            >
              <X size={16} />
            </button>
          </div>

          <div className="modal-body">
            <div className="dup-controls-bar">
              <label className="dup-sensitivity-field">
                <span className="form-label">Grouping</span>
                <select
                  className="dup-select"
                  value={maxHamming}
                  disabled={isBusy}
                  onChange={(e) => setMaxHamming(Number(e.target.value))}
                  aria-label="Duplicate and burst grouping sensitivity"
                >
                  <option value={4}>Strict (Duplicates)</option>
                  <option value={10}>Balanced (Bursts)</option>
                  <option value={14}>Loose (Sequences)</option>
                </select>
              </label>
              <button
                type="button"
                data-testid="btn-run-duplicate-scan"
                className="dk-btn dk-btn-primary dup-scan-btn"
                disabled={isBusy}
                onClick={() => void handleRunScan()}
              >
                <RefreshCw size={13} className={isScanning ? "dup-spin" : undefined} />
                <span>{isScanning ? "Scanning & Scoring..." : "Scan Catalog"}</span>
              </button>
            </div>

            {hasGroups && (
              <div className="dup-threshold-bar" data-testid="dup-threshold-bar">
                <span className="dup-preset-label">Auto-Stage</span>
                <div className="dup-threshold-mode-group" role="group" aria-label="Auto-stage culling preset">
                  <button
                    type="button"
                    data-testid="dup-preset-best1"
                    className={`dup-mode-pill ${stagePreset === "best1" ? "is-active" : ""}`}
                    onClick={() => setStagePreset("best1")}
                  >
                    Best 1
                  </button>
                  <button
                    type="button"
                    data-testid="dup-preset-acceptable"
                    className={`dup-mode-pill ${stagePreset === "acceptable" ? "is-active" : ""}`}
                    onClick={() => setStagePreset("acceptable")}
                  >
                    Acceptable (Within {relativeDelta}%)
                  </button>
                  <button
                    type="button"
                    data-testid="dup-preset-defects"
                    className={`dup-mode-pill ${stagePreset === "defects" ? "is-active" : ""}`}
                    onClick={() => setStagePreset("defects")}
                  >
                    Clear Defects
                  </button>
                  <button
                    type="button"
                    data-testid="dup-preset-manual"
                    className={`dup-mode-pill ${stagePreset === "manual" ? "is-active" : ""}`}
                    onClick={() => setStagePreset("manual")}
                  >
                    Manual
                  </button>
                </div>

                {stagePreset === "acceptable" && (
                  <label className="dup-threshold-slider-wrap">
                    <span className="dup-threshold-label">Max drop</span>
                    <input
                      type="range"
                      data-testid="dup-quality-threshold-slider"
                      className="dk-range dup-threshold-slider"
                      min={2}
                      max={20}
                      step={1}
                      value={relativeDelta}
                      onChange={(e) => setRelativeDelta(Number(e.target.value))}
                    />
                    <span className="dup-threshold-val tabular-nums">-{relativeDelta}%</span>
                  </label>
                )}

                {manualOverrideCount > 0 && (
                  <button
                    type="button"
                    data-testid="btn-reset-cull-overrides"
                    className="dk-btn dk-btn-ghost dup-reset-overrides-btn"
                    onClick={() => {
                      setManualDecisions({});
                      setHasUnappliedOverrides(false);
                      setConfirmExitOpen(false);
                    }}
                    title="Reset manual Keep/Throw overrides back to preset defaults"
                  >
                    <RotateCcw size={11} />
                    <span>Reset ({manualOverrideCount})</span>
                  </button>
                )}
              </div>
            )}

            <div className="dup-metrics-strip">
              <div
                data-testid="duplicate-scan-summary"
                className="dup-summary-text tabular-nums"
                role="status"
              >
                {report
                  ? `Scanned ${report.scannedCount} photos in ${report.durationMs} ms · ${report.duplicateGroupCount} duplicate group${report.duplicateGroupCount === 1 ? "" : "s"}, ${report.burstGroupCount} burst group${report.burstGroupCount === 1 ? "" : "s"}`
                  : `Ready to scan ${allPhotos.length} catalog photo${allPhotos.length === 1 ? "" : "s"}, rank within each burst, and surface verified defects.`}
              </div>
              <span
                data-testid="offline-integrity-count"
                data-offline-count={String(offlineCount)}
                className={`dup-integrity-pill tabular-nums ${
                  offlineCount > 0 ? "has-offline" : "is-clean"
                }`}
              >
                {offlineCount > 0 ? <ShieldAlert size={12} /> : <CheckCircle2 size={12} />}
                <span>
                  {offlineCount} offline {offlineCount === 1 ? "file" : "files"}
                </span>
              </span>
            </div>

            {errorText && (
              <div className="dup-error-banner" role="alert">
                <ShieldAlert size={14} />
                <span>{errorText}</span>
              </div>
            )}

            {report && report.groups.length === 0 && (
              <div className="dup-empty-state">
                <Sparkles size={16} />
                <span>
                  No duplicate or burst clusters found in{" "}
                  {GROUPING_LABELS[maxHamming] ?? "current grouping"}.
                </span>
              </div>
            )}

            {hasGroups && report && (
              <div className="dup-groups-list">
                {report.groups.map((group, gIdx) => (
                  <DuplicateGroupCard
                    key={group.id}
                    group={group}
                    groupIdx={gIdx}
                    photoById={photoById}
                    assessmentById={assessmentById}
                    applied={appliedGroups[group.id]}
                    isBusy={isBusy}
                    isGroupBusy={busyScope === group.id}
                    cache={cache}
                    ensureThumbnail={ensureThumbnail}
                    getDecision={getDecision}
                    onSetDecision={setPhotoDecision}
                    onCycleDecision={cyclePhotoDecision}
                    onOpenFullscreen={openFullscreen}
                    onApplyGroup={(grp) => void applyGroupsDecisions([grp], grp.id)}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="modal-footer dup-cull-footer">
            {confirmExitOpen && report ? (
              <div className="dup-exit-guard" data-testid="dup-exit-guard" role="alert">
                <span>
                  You have {manualOverrideCount} unapplied culling decision
                  {manualOverrideCount === 1 ? "" : "s"}. Apply before closing?
                </span>
                <div className="dup-exit-guard-actions">
                  <button
                    type="button"
                    data-testid="dup-exit-apply"
                    className="dk-btn dk-btn-primary"
                    disabled={isBusy}
                    onClick={() => void applyGroupsDecisions(report.groups, "__all__", true)}
                  >
                    Apply All &amp; Close
                  </button>
                  <button
                    type="button"
                    data-testid="dup-exit-discard"
                    className="dk-btn dk-btn-secondary"
                    onClick={() => {
                      setConfirmExitOpen(false);
                      setHasUnappliedOverrides(false);
                      closeDuplicateModal();
                    }}
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    className="dk-btn dk-btn-ghost"
                    onClick={() => setConfirmExitOpen(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
                <span className="dup-footer-note tabular-nums" data-testid="dup-staged-summary">
                  {hasGroups
                    ? `Staged: ${stagedTotals.keep} Keep · ${stagedTotals.throwCnt} Throw${stagedTotals.undecided > 0 ? ` · ${stagedTotals.undecided} Skip` : ""} — original files stay untouched.`
                    : "Non-destructive: Throw sets the Reject flag only — original files are never deleted."}
                </span>
                <div className="dup-footer-actions">
                  {hasGroups && report && (
                    <>
                      <button
                        type="button"
                        data-testid="btn-review-all-fullscreen"
                        className="dk-btn dk-btn-secondary"
                        disabled={isBusy}
                        onClick={() => openFullscreen(0, 0)}
                      >
                        <Maximize2 size={13} />
                        <span>Review All Fullscreen</span>
                      </button>
                      <button
                        type="button"
                        data-testid="btn-apply-all-decisions"
                        className="dk-btn dk-btn-primary"
                        disabled={isBusy}
                        onClick={() => void applyGroupsDecisions(report.groups, "__all__")}
                      >
                        <CheckCircle2 size={13} />
                        <span>
                          {busyScope === "__all__"
                            ? "Applying..."
                            : `Apply All (${stagedTotals.keep + stagedTotals.throwCnt})`}
                        </span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="dk-btn dk-btn-ghost"
                    onClick={requestClose}
                    disabled={isBusy}
                  >
                    Done
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {fullscreenTarget && report && report.groups.length > 0 && (
        <DuplicateFullscreenReview
          groups={report.groups}
          initialGroupIdx={fullscreenTarget.groupIdx}
          initialPhotoIdx={fullscreenTarget.photoIdx}
          photoById={photoById}
          assessmentById={assessmentById}
          getDecision={getDecision}
          onSetDecision={setPhotoDecision}
          onBatchDecisions={setBatchDecisions}
          onApplyGroup={(grp) => applyGroupsDecisions([grp], grp.id)}
          isBusy={isBusy}
          cache={cache}
          ensureThumbnail={ensureThumbnail}
          ensurePreview={ensurePreview}
          onClose={() => {
            fullscreenClosedAtRef.current = performance.now();
            setFullscreenTarget(null);
          }}
        />
      )}
    </>
  );
};
