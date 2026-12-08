/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DEFAULT_EDIT_SETTINGS,
  type EditSettings,
  type Flag,
  type ImageDataResponse,
  type PhotoMetadataPatch,
  type PhotoRecord,
  createDefaultEditSettings,
} from "../../types/darkknight";
import { BackendService, createBrowserBackend } from "../../services/backend";
import { MediaCache, mediaCache } from "../../services/mediaCache";
import {
  getCleanupTrashIds,
  isStagedForCleanupTrash,
  resetCleanupTrashForTests,
  stageForCleanupTrash,
} from "../../services/cleanupTrashStore";
import {
  forgetDiscardedPhoto,
  isPhotoRememberedDiscarded,
  rememberDiscardedPhoto,
  resetDiscardMemoryForTests,
} from "../../services/discardMemory";
import {
  lookupProcessedPhoto,
  recordProcessedPhoto,
  resetProcessedLedgerForTests,
} from "../../services/processedLedger";
import {
  computeOutboxEditHash,
  configureOutboxWorkerContext,
  enqueueApprovedPhoto,
  getOutboxSnapshot,
  pumpOutboxWorker,
  resetOutboxForTests,
} from "../../services/outboxStore";
import {
  resetPipelineConfigForTests,
  savePipelineConfig,
} from "../../services/pipelineConfig";
import {
  clearGlobalUndo,
  getGlobalUndoSnapshot,
} from "../../engine/globalUndoStack";
import * as webglRenderer from "../../engine/webglRenderer";
import { InboxStageCanvas } from "../../components/InboxStageCanvas";
import {
  useSwipeCardPhysics,
  type SwipeCommitOptions,
  type SwipeCommitResult,
  type SwipePhysicsController,
} from "../../components/useSwipeCardPhysics";
import type { StageZoomLevel } from "../../components/useZoomPanViewport";
import { OutboxView } from "../../components/OutboxView";
import { DarkKnightProvider, useCatalog } from "../useDarkKnightStore";
import { useStoreInternals } from "../UiContext";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

function makePhoto(id: string, overrides?: Partial<PhotoRecord>): PhotoRecord {
  return {
    id,
    filePath: `/photos/${id}.CR3`,
    fileName: `${id}.CR3`,
    folderPath: "/photos",
    width: 6000,
    height: 4000,
    fileSize: 28_000_000,
    format: "cr3",
    capturedAt: "2026-10-01T10:00:00.000Z",
    importedAt: "2026-10-01T10:05:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    exif: {
      cameraMake: "Canon",
      cameraModel: "EOS R6",
      lens: "RF 50mm",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 2.8,
      focalLength: 50,
    },
    edits: createDefaultEditSettings(),
    ...overrides,
  };
}

function createFastBackend(photos: PhotoRecord[]): BackendService {
  const storage = new MemoryStorage();
  storage.setItem("darkknight_catalog_v1", JSON.stringify(photos));
  storage.setItem("darkknight_seeded_v1", "true");
  const base = createBrowserBackend({ storage, autoSeed: false });
  return {
    ...base,
    async getPhotoThumbnail(photoId: string): Promise<ImageDataResponse> {
      return {
        photoId,
        dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
        mimeType: "image/gif",
        width: 320,
        height: 213,
      };
    },
    async getPhotoPreview(photoId: string): Promise<ImageDataResponse> {
      return {
        photoId,
        dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
        mimeType: "image/gif",
        width: 1200,
        height: 800,
      };
    },
  };
}

function dispatchPointer(
  el: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  pointerType: "mouse" | "touch",
  pointerId: number,
  clientX: number,
  clientY: number
) {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0,
  });
  Object.defineProperty(ev, "pointerType", { value: pointerType });
  Object.defineProperty(ev, "pointerId", { value: pointerId });
  Object.defineProperty(ev, "isPrimary", { value: true });
  fireEvent(el, ev);
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mediaCache.clear();
  clearGlobalUndo();
  resetCleanupTrashForTests();
  resetDiscardMemoryForTests();
  resetProcessedLedgerForTests();
  resetOutboxForTests();
  resetPipelineConfigForTests();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  mediaCache.clear();
  clearGlobalUndo();
  resetCleanupTrashForTests();
  resetDiscardMemoryForTests();
  resetProcessedLedgerForTests();
  resetOutboxForTests();
  resetPipelineConfigForTests();
});

describe("v0.79.0 Sprint A — Swipe Physics Safety (P0-1, P0-2, P1-10, BUG-05)", () => {
  interface PhysicsHarnessProps {
    activePhotoId: string;
    zoom?: StageZoomLevel;
    nextKeepPhoto?: PhotoRecord | null;
    nextDiscardPhoto?: PhotoRecord | null;
    controllerRef: React.MutableRefObject<SwipePhysicsController | null>;
    onSwipeKeep: (targetPhotoId: string, options?: SwipeCommitOptions) => SwipeCommitResult | void;
    onSwipeDiscard: (targetPhotoId: string, options?: SwipeCommitOptions) => SwipeCommitResult | void;
  }

  const PhysicsHarness: React.FC<PhysicsHarnessProps> = ({
    activePhotoId,
    zoom = "fit",
    nextKeepPhoto = null,
    nextDiscardPhoto = null,
    controllerRef,
    onSwipeKeep,
    onSwipeDiscard,
  }) => {
    const vpRef = React.useRef<HTMLDivElement | null>(null);
    const cache = React.useMemo(() => new MediaCache(), []);
    const swipe = useSwipeCardPhysics({
      activePhotoId,
      zoom,
      nextKeepPhoto,
      nextDiscardPhoto,
      cache,
      viewportRef: vpRef,
      swipeControllerRef: controllerRef,
      onSwipeKeep,
      onSwipeDiscard,
      onResetPhotoView: () => {},
    });

    return React.createElement(
      "div",
      {
        ref: vpRef,
        "data-testid": "swipe-vp",
        "data-swipe-state": swipe.swipeState,
        onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
          swipe.flushPendingExitCommit({ fromPointerDown: true });
          swipe.onMousePointerDown(e);
        },
        onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
          swipe.onMousePointerMove(e);
        },
        onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
          swipe.onMousePointerUp(e);
        },
      },
      React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "trigger-left",
          onClick: () => swipe.triggerSwipeExit("left"),
        },
        "Left"
      ),
      React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "trigger-right",
          onClick: () => swipe.triggerSwipeExit("right"),
        },
        "Right"
      )
    );
  };

  it("P0-1: resets flushedTargetPhotoIdRef on { accepted: false } so a subsequent swipe NEVER deletes the wrong photo", () => {
    vi.useFakeTimers();
    const controllerRef: React.MutableRefObject<SwipePhysicsController | null> = { current: null };
    const p1 = makePhoto("p1");
    const p2 = makePhoto("p2");

    // First discard flush returns { accepted: false, nextPhotoId: null } (e.g., blocked by in-flight lock)
    const onSwipeDiscard = vi
      .fn<(id: string, opts?: SwipeCommitOptions) => SwipeCommitResult>()
      .mockReturnValueOnce({ accepted: false, nextPhotoId: null })
      .mockReturnValue({ accepted: true, nextPhotoId: "p2" });
    const onSwipeKeep = vi.fn();

    render(
      React.createElement(PhysicsHarness, {
        activePhotoId: p1.id,
        nextKeepPhoto: p2,
        nextDiscardPhoto: p2,
        controllerRef,
        onSwipeKeep,
        onSwipeDiscard,
      })
    );

    const vp = screen.getByTestId("swipe-vp");
    // Start exiting p1 left (pendingExit.nextPhotoId === "p2")
    fireEvent.click(screen.getByTestId("trigger-left"));
    expect(vp.getAttribute("data-swipe-state")).toBe("exiting-left");

    // Pointerdown flushes p1 -> onSwipeDiscard rejects with { accepted: false, nextPhotoId: null }.
    // Same-tick mouse swipe left MUST target active p1, NOT wrongly delete p2!
    act(() => {
      dispatchPointer(vp, "pointerdown", "mouse", 1, 260, 200);
      dispatchPointer(vp, "pointermove", "mouse", 1, 130, 200);
      dispatchPointer(vp, "pointerup", "mouse", 1, 130, 200);
    });

    expect(onSwipeDiscard).toHaveBeenCalledTimes(1);
    expect(onSwipeDiscard).toHaveBeenNthCalledWith(1, "p1", { fromPointerDown: true });
    // Second pending exit MUST be locked on "p1", NEVER "p2"!
    expect(controllerRef.current?.getPendingExit()?.photoId).toBe("p1");

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(onSwipeDiscard).toHaveBeenCalledTimes(2);
    expect(onSwipeDiscard).toHaveBeenNthCalledWith(2, "p1", undefined);
    expect(onSwipeDiscard.mock.calls.some(([id]) => id === "p2")).toBe(false);
  });

  it("P0-2 / BUG-05: commits pending swipe exit with { suppressPin: true } on unmount within 235ms", () => {
    vi.useFakeTimers();
    const controllerRef: React.MutableRefObject<SwipePhysicsController | null> = { current: null };
    const p1 = makePhoto("p1");
    const p2 = makePhoto("p2");
    const onSwipeKeep = vi.fn(() => ({ accepted: true, nextPhotoId: "p2" }));
    const onSwipeDiscard = vi.fn();

    const { unmount } = render(
      React.createElement(PhysicsHarness, {
        activePhotoId: p1.id,
        nextKeepPhoto: p2,
        nextDiscardPhoto: p2,
        controllerRef,
        onSwipeKeep,
        onSwipeDiscard,
      })
    );

    fireEvent.click(screen.getByTestId("trigger-right"));
    expect(onSwipeKeep).not.toHaveBeenCalled();

    // User switches tab (unmounts Review) at 80ms before 235ms timer fires
    act(() => {
      vi.advanceTimersByTime(80);
    });
    unmount();

    // Pending swipe MUST have been committed synchronously on unmount with suppressPin: true
    expect(onSwipeKeep).toHaveBeenCalledTimes(1);
    expect(onSwipeKeep).toHaveBeenCalledWith("p1", { suppressPin: true });

    // Advancing past 235ms must NOT double-commit!
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onSwipeKeep).toHaveBeenCalledTimes(1);
  });

  it("cancelPendingExit() aborts mid-exit without committing and returns true only when an exit was pending", () => {
    vi.useFakeTimers();
    const controllerRef: React.MutableRefObject<SwipePhysicsController | null> = { current: null };
    const p1 = makePhoto("p1");
    const p2 = makePhoto("p2");
    const onSwipeKeep = vi.fn();
    const onSwipeDiscard = vi.fn();

    render(
      React.createElement(PhysicsHarness, {
        activePhotoId: p1.id,
        nextKeepPhoto: p2,
        nextDiscardPhoto: p2,
        controllerRef,
        onSwipeKeep,
        onSwipeDiscard,
      })
    );

    const vp = screen.getByTestId("swipe-vp");
    // Idle -> cancelPendingExit returns false
    expect(controllerRef.current?.cancelPendingExit()).toBe(false);

    // Trigger exit left
    fireEvent.click(screen.getByTestId("trigger-left"));
    expect(vp.getAttribute("data-swipe-state")).toBe("exiting-left");
    expect(controllerRef.current?.hasPendingExitFor("p1")).toBe(true);

    // Mid-exit Undo calls cancelPendingExit -> returns true & resets card to idle
    let cancelled = false;
    act(() => {
      vi.advanceTimersByTime(90);
      cancelled = controllerRef.current?.cancelPendingExit() ?? false;
    });
    expect(cancelled).toBe(true);
    expect(vp.getAttribute("data-swipe-state")).toBe("idle");
    expect(controllerRef.current?.getPendingExit()).toBeNull();
    expect(controllerRef.current?.cancelPendingExit()).toBe(false);

    // Advancing well past 235ms + safety timer MUST NOT commit discard!
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(onSwipeDiscard).not.toHaveBeenCalled();
    expect(onSwipeKeep).not.toHaveBeenCalled();
  });

  it("P1-10.3: clears mouseSwipeRef when zoom changes away from 'fit' so wheel-zooming mid-drag never fires a swipe on mouse-up", () => {
    vi.useFakeTimers();
    const controllerRef: React.MutableRefObject<SwipePhysicsController | null> = { current: null };
    const p1 = makePhoto("p1");
    const p2 = makePhoto("p2");
    const onSwipeKeep = vi.fn();
    const onSwipeDiscard = vi.fn();

    const { rerender } = render(
      React.createElement(PhysicsHarness, {
        activePhotoId: p1.id,
        zoom: "fit",
        nextKeepPhoto: p2,
        nextDiscardPhoto: p2,
        controllerRef,
        onSwipeKeep,
        onSwipeDiscard,
      })
    );

    const vp = screen.getByTestId("swipe-vp");
    // Start dragging mouse right in fit mode
    act(() => {
      dispatchPointer(vp, "pointerdown", "mouse", 7, 100, 200);
      dispatchPointer(vp, "pointermove", "mouse", 7, 220, 200);
    });
    expect(vp.getAttribute("data-swipe-state")).toBe("dragging");

    // User wheel-zooms mid-drag (zoom !== "fit") -> mouseSwipeRef & drag cleared immediately
    rerender(
      React.createElement(PhysicsHarness, {
        activePhotoId: p1.id,
        zoom: 2,
        nextKeepPhoto: p2,
        nextDiscardPhoto: p2,
        controllerRef,
        onSwipeKeep,
        onSwipeDiscard,
      })
    );
    expect(vp.getAttribute("data-swipe-state")).toBe("idle");

    // Mouse-up far right MUST NOT trigger swipe exit!
    act(() => {
      dispatchPointer(vp, "pointerup", "mouse", 7, 300, 200);
      vi.advanceTimersByTime(400);
    });
    expect(onSwipeKeep).not.toHaveBeenCalled();
    expect(onSwipeDiscard).not.toHaveBeenCalled();
  });
});

describe("v0.79.0 Sprint A — Atomic Flag Side-Effects, Outbox Guard, Ledger Safety & Error Rethrow", () => {
  it("pick -> reject removes undelivered Outbox item and aborts delivery; reject -> none unstages cleanupTrashIds", async () => {
    const p1 = makePhoto("p-atom-1", { flag: "pick" });
    const p2 = makePhoto("p-atom-2", { flag: "reject" });
    const backend = createFastBackend([p1, p2]);
    const publishSpy = vi.fn().mockResolvedValue({
      items: [{ photoId: p1.id, ok: true, mediaItemId: "gp-1", productUrl: "https://photos.google.com/1" }],
    });
    backend.publishPhotosToGooglePhotos = publishSpy;

    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      autoEnhanceOnIngest: false,
      sources: [],
      destination: {
        kind: "google_photos",
        albumTitle: "Trip",
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: false,
      },
    });

    // Enqueue p1 in Outbox (queued / undelivered) & stage p2 in Cleanup Trash
    enqueueApprovedPhoto(p1, undefined, { skipGrace: true });
    stageForCleanupTrash([p2.id]);
    expect(getOutboxSnapshot().byPhotoId.get(p1.id)).toBeTruthy();
    expect(isStagedForCleanupTrash(p2.id)).toBe(true);

    let setFlagFn: ((flag: Flag, photoId?: string, opts?: { skipGlobalUndo?: boolean }) => Promise<void>) | null = null;
    let latestPhotos: PhotoRecord[] = [];

    const Probe: React.FC = () => {
      const cat = useCatalog();
      setFlagFn = cat.setFlag;
      latestPhotos = cat.allPhotos;
      return React.createElement("div", {
        "data-testid": "cat-ready",
        "data-loading": String(cat.isLoading),
      });
    };

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        children: React.createElement(Probe),
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId("cat-ready").getAttribute("data-loading")).toBe("false");
    });

    // 1. Transition p1: pick -> reject -> MUST remove undelivered Outbox item!
    await act(async () => {
      await setFlagFn!("reject", p1.id, { skipGlobalUndo: true });
    });
    expect(latestPhotos.find((p) => p.id === p1.id)?.flag).toBe("reject");
    expect(getOutboxSnapshot().byPhotoId.get(p1.id)).toBeUndefined();
    // skipGlobalUndo: true kept globalUndoStack untouched!
    expect(getGlobalUndoSnapshot().canUndo).toBe(false);

    // 2. Even if a stale Outbox item somehow gets queued for rejected p1, worker aborts delivery & purges it!
    const rejectedP1 = latestPhotos.find((p) => p.id === p1.id)!;
    configureOutboxWorkerContext({
      backend,
      isDesktop: true,
      isCatalogReady: () => true,
      getPhoto: (id) => latestPhotos.find((p) => p.id === id) ?? null,
    });
    enqueueApprovedPhoto(rejectedP1, undefined, { skipGrace: true });
    await pumpOutboxWorker({ force: true });
    expect(publishSpy).not.toHaveBeenCalled();
    expect(getOutboxSnapshot().byPhotoId.get(p1.id)).toBeUndefined();

    // 3. Transition p2: reject -> none -> MUST unstage from cleanupTrashIds!
    await act(async () => {
      await setFlagFn!("none", p2.id);
    });
    expect(latestPhotos.find((p) => p.id === p2.id)?.flag).toBe("none");
    expect(isStagedForCleanupTrash(p2.id)).toBe(false);
    expect(getCleanupTrashIds()).not.toContain(p2.id);
  });

  it("P1-11: forgetDiscardedPhoto preserves permanent 'delivered' entries in processedLedger while forgetting 'skipped' entries", () => {
    const delivered = makePhoto("p-deliv", {
      fileName: "IMG_7777.CR3",
      sourceUid: "gdrive:file-7777",
      flag: "pick",
    });
    const skipped = makePhoto("p-skip", {
      fileName: "IMG_8888.CR3",
      sourceUid: "gdrive:file-8888",
      flag: "reject",
    });

    recordProcessedPhoto(delivered, "delivered", {
      destinationKind: "google_photos",
      sourceUid: delivered.sourceUid,
    });
    rememberDiscardedPhoto(skipped);

    expect(lookupProcessedPhoto(delivered, delivered.sourceUid)?.disposition).toBe("delivered");
    expect(lookupProcessedPhoto(skipped, skipped.sourceUid)?.disposition).toBe("skipped");
    expect(isPhotoRememberedDiscarded(skipped)).toBe(true);

    // Forgetting discarded status on a delivered photo MUST preserve its permanent delivered receipt!
    forgetDiscardedPhoto(delivered);
    expect(lookupProcessedPhoto(delivered, delivered.sourceUid)?.disposition).toBe("delivered");

    // Forgetting discarded status on a skipped photo cleanly removes both discard memory & skipped ledger entry!
    forgetDiscardedPhoto(skipped);
    expect(isPhotoRememberedDiscarded(skipped)).toBe(false);
    expect(lookupProcessedPhoto(skipped, skipped.sourceUid)).toBeNull();
  });

  it("P0-3: setFlag & updateMetadata rethrow backend errors without mutating local flag or secondary stores", async () => {
    const p1 = makePhoto("p-err", { flag: "reject" });
    const backend = createFastBackend([p1]);
    stageForCleanupTrash([p1.id]);
    rememberDiscardedPhoto(p1);

    const dbErr = new Error("SQLite disk busy");
    vi.spyOn(backend, "updatePhotoMetadata").mockRejectedValue(dbErr);
    vi.spyOn(console, "error").mockImplementation(() => {});

    let setFlagFn: ((flag: Flag, photoId?: string) => Promise<void>) | null = null;
    let latestPhotos: PhotoRecord[] = [];

    const Probe: React.FC = () => {
      const cat = useCatalog();
      setFlagFn = cat.setFlag;
      latestPhotos = cat.allPhotos;
      return React.createElement("div", {
        "data-testid": "err-ready",
        "data-loading": String(cat.isLoading),
      });
    };

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        children: React.createElement(Probe),
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId("err-ready").getAttribute("data-loading")).toBe("false");
    });

    await expect(
      act(async () => {
        await setFlagFn!("none", p1.id);
      })
    ).rejects.toThrow("SQLite disk busy");

    // Secondary stores & catalog flag remained untouched after DB failure!
    expect(latestPhotos.find((p) => p.id === p1.id)?.flag).toBe("reject");
    expect(isStagedForCleanupTrash(p1.id)).toBe(true);
    expect(isPhotoRememberedDiscarded(p1)).toBe(true);
  });

  it("OutboxView filters Ready strictly to flag==='pick' and supports 'Back to Review' on To Delete cards", async () => {
    const pPick = makePhoto("p-ready", { flag: "pick" });
    const pRejected = makePhoto("p-del", { flag: "reject" });
    const backend = createFastBackend([pPick, pRejected]);

    // Stale outbox entry for a rejected photo must NEVER show in Ready!
    enqueueApprovedPhoto(pRejected, undefined, { skipGrace: true });
    stageForCleanupTrash([pRejected.id]);
    rememberDiscardedPhoto(pRejected);

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        children: React.createElement(OutboxView),
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId("outbox-card-p-ready")).toBeTruthy();
    });
    // Rejected photo with stale outbox item is strictly excluded from Ready!
    expect(screen.queryByTestId("outbox-card-p-del")).toBeNull();

    // Switch to To Delete tab -> "Back to Review" button appears and restores cleanly to pending Review!
    fireEvent.click(screen.getByTestId("outbox-tab-skipped"));
    expect(screen.getByTestId("outbox-card-p-del")).toBeTruthy();
    const returnBtn = screen.getByTestId("btn-outbox-return-review");
    expect(returnBtn.textContent).toContain("Back to Review");

    await act(async () => {
      fireEvent.click(returnBtn);
    });

    await waitFor(() => {
      expect(screen.queryByTestId("outbox-card-p-del")).toBeNull();
    });
    expect(isStagedForCleanupTrash(pRejected.id)).toBe(false);
    expect(isPhotoRememberedDiscarded(pRejected)).toBe(false);
  });
});

describe("v0.79.0 Sprint A — CatalogContext Field-Scoped Merge & Central Outbox Reconcile (P0-6, P1-9, P2-4)", () => {
  it("concurrent updatePhotoEdits resolving with stale flag:'none' does NOT overwrite newer flag:'pick' or 'reject' and reconciles Outbox edits", async () => {
    const p1 = makePhoto("p-race-1", { flag: "none" });
    const p2 = makePhoto("p-race-2", { flag: "none" });
    const backend = createFastBackend([p1, p2]);

    savePipelineConfig({
      schemaVersion: 1,
      setupCompleted: true,
      autoEnhanceOnIngest: false,
      sources: [],
      destination: {
        kind: "mobile_share",
        albumTitle: null,
        outputDir: null,
        format: "jpeg",
        quality: 92,
        writeXmpSidecar: false,
        autoDeliverOnApprove: false,
      },
    });

    let setFlagFn: ((flag: Flag, photoId?: string) => Promise<void>) | null = null;
    let patchLocalPhotoFn: ((updated: PhotoRecord) => void) | null = null;
    let patchLocalPhotoEditsFn: ((photoId: string, edits: EditSettings) => void) | null = null;
    let patchLocalPhotoMetadataFn: ((photoId: string, patch: PhotoMetadataPatch) => void) | null = null;
    let latestPhotos: PhotoRecord[] = [];

    const Probe: React.FC = () => {
      const cat = useCatalog();
      const { bridgeRef } = useStoreInternals();
      setFlagFn = cat.setFlag;
      patchLocalPhotoFn = bridgeRef.current.patchLocalPhoto;
      patchLocalPhotoEditsFn = cat.patchLocalPhotoEdits;
      patchLocalPhotoMetadataFn = cat.patchLocalPhotoMetadata;
      latestPhotos = cat.allPhotos;
      return React.createElement("div", {
        "data-testid": "merge-ready",
        "data-loading": String(cat.isLoading),
      });
    };

    render(
      React.createElement(DarkKnightProvider, {
        backend,
        children: React.createElement(Probe),
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId("merge-ready").getAttribute("data-loading")).toBe("false");
    });

    // User swipes Right on p1 (flag -> "pick") and enqueues p1 in Outbox, and swipes Left on p2 (flag -> "reject")
    await act(async () => {
      await setFlagFn!("pick", p1.id);
      await setFlagFn!("reject", p2.id);
    });
    enqueueApprovedPhoto(latestPhotos.find((p) => p.id === p1.id)!, undefined, { skipGrace: true });
    const initialOutboxHash = getOutboxSnapshot().byPhotoId.get(p1.id)?.editHash;
    expect(initialOutboxHash).toBe(computeOutboxEditHash(DEFAULT_EDIT_SETTINGS));

    // Concurrent background Auto-Polish resolves with STALE flag: "none" and new exposure edits!
    const staleEditResultP1: PhotoRecord = {
      ...p1,
      flag: "none",
      edits: { ...DEFAULT_EDIT_SETTINGS, exposure: 0.75, contrast: 14 },
    };
    const staleEditResultP2: PhotoRecord = {
      ...p2,
      flag: "none",
      edits: { ...DEFAULT_EDIT_SETTINGS, exposure: 0.4 },
    };

    act(() => {
      patchLocalPhotoFn!(staleEditResultP1);
      patchLocalPhotoFn!(staleEditResultP2);
    });

    // Zero photo resurrection! Flags stayed "pick" and "reject", while new edits WERE applied!
    const afterP1 = latestPhotos.find((p) => p.id === p1.id)!;
    const afterP2 = latestPhotos.find((p) => p.id === p2.id)!;
    expect(afterP1.flag).toBe("pick");
    expect(afterP1.edits.exposure).toBe(0.75);
    expect(afterP1.edits.contrast).toBe(14);
    expect(afterP2.flag).toBe("reject");
    expect(afterP2.edits.exposure).toBe(0.4);

    // Central Outbox reconcile updated editHash automatically for kept photo p1!
    expect(getOutboxSnapshot().byPhotoId.get(p1.id)?.editHash).toBe(
      computeOutboxEditHash(afterP1.edits)
    );

    // Explicit patchLocalPhotoEdits also updates edits, preserves flag, and reconciles Outbox!
    const leveledEdits: EditSettings = { ...afterP1.edits, straighten: 2.3 };
    act(() => {
      patchLocalPhotoEditsFn!(p1.id, leveledEdits);
    });
    expect(latestPhotos.find((p) => p.id === p1.id)?.flag).toBe("pick");
    expect(latestPhotos.find((p) => p.id === p1.id)?.edits.straighten).toBe(2.3);
    expect(getOutboxSnapshot().byPhotoId.get(p1.id)?.editHash).toBe(
      computeOutboxEditHash(leveledEdits)
    );

    // Explicit patchLocalPhotoMetadata updates metadata without clobbering edits!
    act(() => {
      patchLocalPhotoMetadataFn!(p1.id, { rating: 4 });
    });
    const ratedP1 = latestPhotos.find((p) => p.id === p1.id)!;
    expect(ratedP1.rating).toBe(4);
    expect(ratedP1.flag).toBe("pick");
    expect(ratedP1.edits.straighten).toBe(2.3);
  });

  it("P0-7: LivePhotoCanvas hides stale previous-photo pixels immediately on photo switch and on decode error", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(webglRenderer.DevelopRenderer.prototype, "setImage").mockImplementation(() => {});
    vi.spyOn(webglRenderer.DevelopRenderer.prototype, "render").mockImplementation(() => {});

    const p1 = makePhoto("p-stage-1");
    const p2 = makePhoto("p-stage-2");
    const p3 = makePhoto("p-stage-3");
    const backend = createFastBackend([p1, p2, p3]);
    const cache = new MediaCache();
    for (const p of [p1, p2, p3]) {
      cache.setPreview(p.id, {
        photoId: p.id,
        dataUrl: `data:image/jpeg;base64,${p.id}`,
        mimeType: "image/jpeg",
        width: 1200,
        height: 800,
      });
    }

    const fakeImg = { naturalWidth: 1200, naturalHeight: 800, width: 1200, height: 800 } as HTMLImageElement;
    let resolveP2!: (v: { img: HTMLImageElement; sourceHistogram: null }) => void;
    const loadSpy = vi
      .spyOn(webglRenderer, "loadCachedPreviewImage")
      .mockResolvedValueOnce({ img: fakeImg, sourceHistogram: null })
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveP2 = res;
          })
      )
      .mockRejectedValueOnce(new Error("Corrupt JPEG decode"));

    const renderStage = (activePhoto: PhotoRecord) =>
      React.createElement(DarkKnightProvider, {
        backend,
        cache,
        children: React.createElement(InboxStageCanvas, {
          activePhoto,
          showBeforeExternal: false,
          activeAssessment: null,
          hasPrev: true,
          hasNext: true,
          ensurePreview: () => {},
          onNavigate: () => {},
          onSwipeKeep: () => {},
          onSwipeDiscard: () => {},
        }),
      });

    const { rerender } = render(renderStage(p1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const canvas = screen.getByTestId("inbox-canvas") as HTMLCanvasElement;
    expect(canvas.getAttribute("data-photo-id")).toBe("p-stage-1");
    expect(canvas.style.opacity).toBe("1");

    // Switch to p2 while p2 is still decoding -> stale p1 pixels MUST hide immediately (opacity === "0")!
    rerender(renderStage(p2));
    expect(canvas.getAttribute("data-photo-id")).toBe("p-stage-2");
    expect(canvas.style.opacity).toBe("0");

    // Once p2 finishes decoding & rendering -> opacity restores cleanly to "1"
    await act(async () => {
      resolveP2({ img: fakeImg, sourceHistogram: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(canvas.style.opacity).toBe("1");

    // Switch to p3 whose decode FAILS -> stale p2 pixels MUST NOT freeze on screen!
    rerender(renderStage(p3));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(canvas.getAttribute("data-photo-id")).toBe("p-stage-3");
    expect(canvas.style.opacity).toBe("0");
    // v0.79.5: hides stale pixels via opacity === "0" without destroying WebGL backbuffer (no 1x1 resize)
    expect(canvas.width).toBeGreaterThan(1);
    expect(canvas.height).toBeGreaterThan(1);
    expect(loadSpy).toHaveBeenCalledTimes(3);
  });
});
