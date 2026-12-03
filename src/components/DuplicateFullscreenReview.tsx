import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PhotoRecord } from "../types/darkknight";
import type { DuplicateGroup, DuplicatePhotoAssessment } from "../types/ipc";
import type { MediaCache } from "../services/mediaCache";
import type { CullDecision } from "../engine/photoQualityScore";
import {
  computeZoomTransformStyle,
  useZoomPanViewport,
} from "./useZoomPanViewport";
import { DuplicateFullscreenTopbar } from "./DuplicateFullscreenTopbar";
import {
  DuplicateFullscreenFooter,
  DuplicateFullscreenStage,
} from "./DuplicateFullscreenStage";

export interface DuplicateFullscreenReviewProps {
  groups: readonly DuplicateGroup[];
  initialGroupIdx: number;
  initialPhotoIdx: number;
  photoById: ReadonlyMap<string, PhotoRecord>;
  assessmentById: ReadonlyMap<string, DuplicatePhotoAssessment>;
  getDecision: (group: DuplicateGroup, photoId: string, rank: number) => CullDecision;
  onSetDecision: (photoId: string, decision: CullDecision) => void;
  onBatchDecisions?: (updates: Readonly<Record<string, CullDecision>>) => void;
  onApplyGroup: (group: DuplicateGroup) => Promise<void>;
  isBusy: boolean;
  cache: MediaCache;
  ensureThumbnail: (photoId: string) => void;
  ensurePreview: (photoId: string) => void;
  onClose: () => void;
}

export const DuplicateFullscreenReview: React.FC<DuplicateFullscreenReviewProps> = ({
  groups,
  initialGroupIdx,
  initialPhotoIdx,
  photoById,
  assessmentById,
  getDecision,
  onSetDecision,
  onBatchDecisions,
  onApplyGroup,
  isBusy,
  cache,
  ensureThumbnail,
  ensurePreview,
  onClose,
}) => {
  const safeGroupCount = groups.length;
  const [groupIdx, setGroupIdx] = useState(() =>
    Math.max(0, Math.min(initialGroupIdx, Math.max(0, safeGroupCount - 1)))
  );
  const [photoIdx, setPhotoIdx] = useState(() => Math.max(0, initialPhotoIdx));
  const [showInspector, setShowInspector] = useState(false);
  const [compareMode, setCompareMode] = useState(false);
  const [leaderPhotoIdx, setLeaderPhotoIdx] = useState(0);
  const [autoAdvance, setAutoAdvance] = useState(false);
  const [groupBanner, setGroupBanner] = useState<string | null>(null);
  const bannerTimerRef = useRef<number | null>(null);

  const viewport = useZoomPanViewport("fit");
  const { zoom, pan, isDragging, setZoom, toggleFit100, resetView, createHandlers } = viewport;
  const stageHandlers = useMemo(() => createHandlers(), [createHandlers]);

  const group = groups[groupIdx] ?? null;
  const clampedPhotoIdx = group
    ? Math.max(0, Math.min(photoIdx, Math.max(0, group.photoIds.length - 1)))
    : 0;
  const clampedLeaderIdx = group
    ? Math.max(0, Math.min(leaderPhotoIdx, Math.max(0, group.photoIds.length - 1)))
    : 0;

  const effectiveChallengerIdx =
    compareMode && group && group.photoIds.length >= 2 && clampedPhotoIdx === clampedLeaderIdx
      ? (clampedLeaderIdx + 1) % group.photoIds.length
      : clampedPhotoIdx;

  const activePhotoId = group?.photoIds[effectiveChallengerIdx] ?? "";
  const leaderPhotoId = group?.photoIds[clampedLeaderIdx] ?? "";
  const activePhoto = activePhotoId ? photoById.get(activePhotoId) ?? null : null;
  const leaderPhoto = leaderPhotoId ? photoById.get(leaderPhotoId) ?? null : null;
  const activeAssessment = activePhotoId
    ? assessmentById.get(activePhotoId) ??
      group?.assessments?.find((a) => a.photoId === activePhotoId) ??
      null
    : null;
  const leaderAssessment = leaderPhotoId
    ? assessmentById.get(leaderPhotoId) ??
      group?.assessments?.find((a) => a.photoId === leaderPhotoId) ??
      null
    : null;

  const flashGroupBanner = (nextGIdx: number) => {
    const nextG = groups[nextGIdx];
    if (!nextG) return;
    const kindLabel = nextG.kind === "duplicate" ? "Duplicate" : "Burst";
    setGroupBanner(
      `Group ${nextGIdx + 1} of ${safeGroupCount} · ${kindLabel} · ${nextG.photoIds.length} frames`
    );
    if (bannerTimerRef.current !== null) window.clearTimeout(bannerTimerRef.current);
    bannerTimerRef.current = window.setTimeout(() => {
      setGroupBanner(null);
      bannerTimerRef.current = null;
    }, 950);
  };

  useEffect(() => {
    // Blur any previously focused button behind fullscreen so Space/Enter never fires it
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    return () => {
      if (bannerTimerRef.current !== null) window.clearTimeout(bannerTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!group) return;
    const ids = group.photoIds;
    const targets: string[] = [];
    if (leaderPhotoId) targets.push(leaderPhotoId);
    for (const offset of [0, 1, 2, -1]) {
      const idx = effectiveChallengerIdx + offset;
      if (idx >= 0 && idx < ids.length) {
        targets.push(ids[idx]);
      } else if (safeGroupCount > 1) {
        if (idx >= ids.length) {
          const nextG = groups[(groupIdx + 1) % safeGroupCount];
          if (nextG?.photoIds[0]) targets.push(nextG.photoIds[0]);
        } else if (idx < 0) {
          const prevG = groups[(groupIdx - 1 + safeGroupCount) % safeGroupCount];
          const lastId = prevG?.photoIds[prevG.photoIds.length - 1];
          if (lastId) targets.push(lastId);
        }
      }
    }
    for (const pid of new Set(targets)) {
      ensureThumbnail(pid);
      ensurePreview(pid);
    }
  }, [
    group,
    groups,
    groupIdx,
    safeGroupCount,
    effectiveChallengerIdx,
    leaderPhotoId,
    ensureThumbnail,
    ensurePreview,
  ]);

  const activeDecision: CullDecision =
    group && activePhotoId
      ? getDecision(group, activePhotoId, effectiveChallengerIdx)
      : "undecided";

  const goGroup = (nextIdx: number) => {
    if (safeGroupCount === 0) return;
    const wrapped = (nextIdx + safeGroupCount) % safeGroupCount;
    setGroupIdx(wrapped);
    setPhotoIdx(compareMode && (groups[wrapped]?.photoIds.length ?? 0) >= 2 ? 1 : 0);
    setLeaderPhotoIdx(0);
    resetView();
    if (wrapped !== groupIdx) flashGroupBanner(wrapped);
  };

  const goFrame = (delta: number) => {
    if (!group || group.photoIds.length === 0) return;
    const len = group.photoIds.length;
    if (compareMode && len >= 2) {
      let nextIdx = effectiveChallengerIdx + delta;
      if (nextIdx === clampedLeaderIdx) nextIdx += delta;
      if (nextIdx >= 0 && nextIdx < len) {
        setPhotoIdx(nextIdx);
        return;
      }
      if (safeGroupCount <= 1) {
        let wrapped = (nextIdx + len) % len;
        if (wrapped === clampedLeaderIdx) wrapped = (wrapped + (delta >= 0 ? 1 : len - 1)) % len;
        setPhotoIdx(wrapped);
        return;
      }
      if (nextIdx >= len) {
        goGroup(groupIdx + 1);
      } else {
        const prevGroupIdx = (groupIdx - 1 + safeGroupCount) % safeGroupCount;
        const prevGroupLen = groups[prevGroupIdx]?.photoIds.length ?? 1;
        setGroupIdx(prevGroupIdx);
        setPhotoIdx(Math.max(0, prevGroupLen - 1));
        setLeaderPhotoIdx(0);
        resetView();
        flashGroupBanner(prevGroupIdx);
      }
      return;
    }

    const nextIdx = clampedPhotoIdx + delta;
    if (nextIdx >= 0 && nextIdx < len) {
      setPhotoIdx(nextIdx);
      return;
    }
    if (safeGroupCount <= 1) {
      setPhotoIdx((nextIdx + len) % len);
      return;
    }
    if (nextIdx >= len) {
      goGroup(groupIdx + 1);
    } else {
      const prevGroupIdx = (groupIdx - 1 + safeGroupCount) % safeGroupCount;
      const prevGroupLen = groups[prevGroupIdx]?.photoIds.length ?? 1;
      setGroupIdx(prevGroupIdx);
      setPhotoIdx(Math.max(0, prevGroupLen - 1));
      setLeaderPhotoIdx(0);
      resetView();
      flashGroupBanner(prevGroupIdx);
    }
  };

  const toggleCompare = () => {
    setCompareMode((prev) => {
      const next = !prev;
      if (next && group && group.photoIds.length >= 2 && clampedPhotoIdx === clampedLeaderIdx) {
        setPhotoIdx((clampedLeaderIdx + 1) % group.photoIds.length);
      }
      return next;
    });
  };

  const swapLeader = () => {
    const prevLeader = clampedLeaderIdx;
    setLeaderPhotoIdx(effectiveChallengerIdx);
    setPhotoIdx(prevLeader);
  };

  const selectStripFrame = (idx: number) => {
    if (compareMode && group && group.photoIds.length >= 2 && idx === clampedLeaderIdx) {
      swapLeader();
      return;
    }
    setPhotoIdx(idx);
  };

  const pickWinnerAndNextGroup = () => {
    if (!group || !activePhotoId) return;
    const winnerId =
      compareMode && group.photoIds.length >= 2 && leaderPhotoId
        ? leaderPhotoId
        : activePhotoId;
    const updates: Record<string, CullDecision> = {};
    for (const pid of group.photoIds) {
      updates[pid] = pid === winnerId ? "keep" : "throw";
    }
    if (onBatchDecisions) onBatchDecisions(updates);
    else for (const [pid, dec] of Object.entries(updates)) onSetDecision(pid, dec);
    if (safeGroupCount > 1) goGroup(groupIdx + 1);
  };

  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    const key = e.key;
    const lower = key.toLowerCase();

    if (key === "Escape") {
      if (e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onClose();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      goFrame(1);
      return;
    }
    if (key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      goFrame(-1);
      return;
    }
    if (key === "ArrowDown" || (key === "Tab" && !e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      goGroup(groupIdx + 1);
      return;
    }
    if (key === "ArrowUp" || (key === "Tab" && e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      goGroup(groupIdx - 1);
      return;
    }
    if (key === "Enter") {
      if (e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      pickWinnerAndNextGroup();
      return;
    }
    if (!activePhotoId) return;

    if (lower === "k" || lower === "p") {
      e.preventDefault();
      e.stopPropagation();
      onSetDecision(activePhotoId, "keep");
      if (e.shiftKey || autoAdvance) goFrame(1);
    } else if (lower === "x") {
      e.preventDefault();
      e.stopPropagation();
      onSetDecision(activePhotoId, "throw");
      if (e.shiftKey || autoAdvance) goFrame(1);
    } else if (lower === "u") {
      e.preventDefault();
      e.stopPropagation();
      onSetDecision(activePhotoId, "undecided");
    } else if (key === " ") {
      e.preventDefault();
      e.stopPropagation();
      onSetDecision(activePhotoId, activeDecision === "keep" ? "throw" : "keep");
    } else if (lower === "c") {
      e.preventDefault();
      e.stopPropagation();
      toggleCompare();
    } else if (lower === "s" && compareMode) {
      e.preventDefault();
      e.stopPropagation();
      swapLeader();
    } else if (lower === "a") {
      e.preventDefault();
      e.stopPropagation();
      setAutoAdvance((v) => !v);
    } else if (key === "1") {
      e.preventDefault();
      e.stopPropagation();
      toggleFit100();
    } else if (key === "2") {
      e.preventDefault();
      e.stopPropagation();
      setZoom(zoom === 2 ? "fit" : 2);
    } else if (key === "0" || lower === "f") {
      e.preventDefault();
      e.stopPropagation();
      resetView();
    } else if (lower === "i") {
      e.preventDefault();
      e.stopPropagation();
      setShowInspector((v) => !v);
    }
  };

  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);

  if (!group) return null;

  const canCompare = group.photoIds.length >= 2;
  const sharedZoomStyle = computeZoomTransformStyle(zoom, pan, isDragging);

  return (
    <div
      className="dup-fs-overlay"
      data-testid="dup-fullscreen-review"
      role="dialog"
      aria-modal="true"
      aria-label="Fullscreen Duplicate Quality Review"
    >
      <DuplicateFullscreenTopbar
        group={group}
        groupIdx={groupIdx}
        safeGroupCount={safeGroupCount}
        effectiveChallengerIdx={effectiveChallengerIdx}
        activePhotoId={activePhotoId}
        activePhoto={activePhoto}
        activeAssessment={activeAssessment}
        activeDecision={activeDecision}
        compareMode={compareMode}
        canCompare={canCompare}
        autoAdvance={autoAdvance}
        zoom={zoom}
        showInspector={showInspector}
        onGoGroup={goGroup}
        onSetDecision={onSetDecision}
        onGoFrame={goFrame}
        onToggleCompare={toggleCompare}
        onSwapLeader={swapLeader}
        onToggleAutoAdvance={() => setAutoAdvance((v) => !v)}
        onResetView={resetView}
        onSetZoom={setZoom}
        onToggleInspector={() => setShowInspector((v) => !v)}
        onClose={onClose}
      />

      <DuplicateFullscreenStage
        group={group}
        safeGroupCount={safeGroupCount}
        compareMode={compareMode}
        canCompare={canCompare}
        zoom={zoom}
        sharedZoomStyle={sharedZoomStyle}
        stageHandlers={stageHandlers}
        activePhotoId={activePhotoId}
        activePhoto={activePhoto}
        activeAssessment={activeAssessment}
        leaderPhotoId={leaderPhotoId}
        leaderPhoto={leaderPhoto}
        leaderAssessment={leaderAssessment}
        showInspector={showInspector}
        groupBanner={groupBanner}
        cache={cache}
        onGoFrame={goFrame}
      />

      <DuplicateFullscreenFooter
        group={group}
        effectiveChallengerIdx={effectiveChallengerIdx}
        clampedLeaderIdx={clampedLeaderIdx}
        compareMode={compareMode}
        photoById={photoById}
        assessmentById={assessmentById}
        getDecision={getDecision}
        isBusy={isBusy}
        cache={cache}
        ensureThumbnail={ensureThumbnail}
        onSelectFrame={selectStripFrame}
        onApplyGroup={onApplyGroup}
      />
    </div>
  );
};
