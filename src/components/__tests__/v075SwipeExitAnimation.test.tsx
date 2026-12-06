/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InboxStageCanvas } from "../InboxStageCanvas";
import { DEFAULT_EDIT_SETTINGS } from "../../types/darkknight";
import type { PhotoRecord } from "../../types/darkknight";

vi.mock("../../engine/webglRenderer", () => ({
  DevelopRenderer: class {
    setImage() {}
    render() {}
    dispose() {}
  },
  loadCachedPreviewImage: vi.fn().mockResolvedValue({ img: {}, sourceHistogram: undefined }),
}));

vi.mock("../../store/useDarkKnightStore", () => ({
  useMediaCache: () => ({
    getPreview: () => null,
    getThumbnail: () => null,
    subscribe: () => () => {},
  }),
}));

vi.mock("../../services/mediaCache", () => ({
  usePhotoPreview: () => null,
}));

function makePhoto(id: string): PhotoRecord {
  return {
    id,
    filePath: `/photos/${id}.jpg`,
    fileName: `${id}.jpg`,
    folderPath: "/photos",
    width: 1200,
    height: 800,
    fileSize: 120_000,
    format: "jpeg",
    capturedAt: "2026-06-01T10:00:00Z",
    importedAt: "2026-06-01T10:00:00Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: null,
      cameraModel: null,
      lens: null,
      focalLength: null,
      aperture: null,
      shutterSpeed: null,
      iso: null,
    },
    edits: { ...DEFAULT_EDIT_SETTINGS },
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
  };
}

function dispatchPointer(
  el: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  pointerType: "touch" | "mouse",
  pointerId: number,
  clientX: number,
  clientY: number
) {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 });
  Object.defineProperty(ev, "pointerType", { value: pointerType });
  Object.defineProperty(ev, "pointerId", { value: pointerId });
  Object.defineProperty(ev, "isPrimary", { value: true });
  fireEvent(el, ev);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("InboxStageCanvas swipe fly-out & spring-back animation", () => {
  it("animates the card flying right off-screen on swipe-right drop before committing keep", () => {
    vi.useFakeTimers();
    const onSwipeKeep = vi.fn();
    const onSwipeDiscard = vi.fn();
    const p1 = makePhoto("p1");
    const p2 = makePhoto("p2");

    const { rerender } = render(
      <InboxStageCanvas
        activePhoto={p1}
        nextKeepPhoto={p2}
        nextDiscardPhoto={p2}
        comparePartnerPhoto={null}
        compareMode={false}
        showBeforeExternal={false}
        activeAssessment={null}
        partnerAssessment={null}
        isBestPick={false}
        partnerIsBestPick={false}
        hasPrev={false}
        hasNext={true}
        ensurePreview={() => {}}
        onNavigate={() => {}}
        onSwipeKeep={onSwipeKeep}
        onSwipeDiscard={onSwipeDiscard}
      />
    );

    const vp = screen.getByTestId("inbox-stage-viewport");
    const pane = screen.getByTestId("inbox-single-pane");
    expect(pane.getAttribute("data-swipe-state")).toBe("idle");

    dispatchPointer(vp, "pointerdown", "touch", 1, 120, 220);
    dispatchPointer(vp, "pointermove", "touch", 1, 230, 235);
    expect(pane.getAttribute("data-swipe-state")).toBe("dragging");
    expect(screen.getByTestId("inbox-swipe-stamp-keep")).toBeTruthy();

    // Drop past threshold -> card must fly out to the right instead of disappearing immediately!
    dispatchPointer(vp, "pointerup", "touch", 1, 230, 235);
    expect(pane.getAttribute("data-swipe-state")).toBe("exiting-right");
    expect(pane.style.transform).toMatch(/translate3d\(\d+px,/);
    expect(pane.style.transition).toContain("transform 235ms");
    expect(screen.getByTestId("inbox-swipe-stamp-keep")).toBeTruthy();
    expect(onSwipeKeep).not.toHaveBeenCalled();

    // After fly-out completes, commit fires cleanly
    act(() => {
      vi.advanceTimersByTime(240);
    });
    expect(onSwipeKeep).toHaveBeenCalledTimes(1);
    expect(onSwipeDiscard).not.toHaveBeenCalled();

    // When next photo renders, card resets to idle with enter animation (no backward slide!)
    rerender(
      <InboxStageCanvas
        activePhoto={p2}
        nextKeepPhoto={null}
        nextDiscardPhoto={null}
        comparePartnerPhoto={null}
        compareMode={false}
        showBeforeExternal={false}
        activeAssessment={null}
        partnerAssessment={null}
        isBestPick={false}
        partnerIsBestPick={false}
        hasPrev={true}
        hasNext={false}
        ensurePreview={() => {}}
        onNavigate={() => {}}
        onSwipeKeep={onSwipeKeep}
        onSwipeDiscard={onSwipeDiscard}
      />
    );
    expect(screen.getByTestId("inbox-single-pane").getAttribute("data-swipe-state")).toBe("idle");
    expect(screen.getByTestId("inbox-single-pane").className).toContain("is-card-entering");
  });

  it("animates the card flying left on swipe-left drop and springs back smoothly on short drags", () => {
    vi.useFakeTimers();
    const onSwipeKeep = vi.fn();
    const onSwipeDiscard = vi.fn();
    const p1 = makePhoto("p1");

    render(
      <InboxStageCanvas
        activePhoto={p1}
        comparePartnerPhoto={null}
        compareMode={false}
        showBeforeExternal={false}
        activeAssessment={null}
        partnerAssessment={null}
        isBestPick={false}
        partnerIsBestPick={false}
        hasPrev={false}
        hasNext={true}
        ensurePreview={() => {}}
        onNavigate={() => {}}
        onSwipeKeep={onSwipeKeep}
        onSwipeDiscard={onSwipeDiscard}
      />
    );

    const vp = screen.getByTestId("inbox-stage-viewport");
    const pane = screen.getByTestId("inbox-single-pane");

    // Short drag below threshold -> smooth spring-back, no commit
    dispatchPointer(vp, "pointerdown", "touch", 2, 200, 200);
    dispatchPointer(vp, "pointermove", "touch", 2, 170, 204);
    dispatchPointer(vp, "pointerup", "touch", 2, 170, 204);
    expect(pane.getAttribute("data-swipe-state")).toBe("spring-back");
    expect(pane.style.transition).toContain("transform 220ms");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(pane.getAttribute("data-swipe-state")).toBe("idle");
    expect(onSwipeDiscard).not.toHaveBeenCalled();

    // Full swipe-left drop -> flies left off-screen before committing discard
    dispatchPointer(vp, "pointerdown", "touch", 3, 260, 200);
    dispatchPointer(vp, "pointermove", "touch", 3, 140, 210);
    dispatchPointer(vp, "pointerup", "touch", 3, 140, 210);
    expect(pane.getAttribute("data-swipe-state")).toBe("exiting-left");
    expect(pane.style.transform).toMatch(/translate3d\(-\d+px,/);
    expect(screen.getByTestId("inbox-swipe-stamp-discard")).toBeTruthy();
    expect(onSwipeDiscard).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(240);
    });
    expect(onSwipeDiscard).toHaveBeenCalledTimes(1);
  });
});
