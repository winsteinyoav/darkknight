// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  SuperResWorkerRequest,
  SuperResWorkerResponse,
} from "../../engine/workers/superRes.worker";
import { SuperResolutionModal } from "../SuperResolutionModal";
import { createDefaultEditSettings, PhotoRecord } from "../../types/darkknight";

function makeMockPhoto(): PhotoRecord {
  return {
    id: "photo-worker-test-1",
    filePath: "demo://demo-05-atrium-geometry",
    fileName: "DK_005_Atrium_R50.CR3",
    folderPath: "Demo Sample Gallery",
    width: 1000,
    height: 1000,
    fileSize: 24_000_000,
    format: "cr3",
    capturedAt: "2026-10-05T16:30:00.000Z",
    importedAt: "2026-10-05T16:30:00.000Z",
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R50",
      lens: "RF-S18-45mm F4.5-6.3 IS STM",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 5.6,
      focalLength: 35,
    },
    edits: createDefaultEditSettings(),
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ARCH-025 — SuperResolutionModal Progress & Cancel UI", () => {
  it("SuperResolutionModal exposes live progress bar/label and enabled Cancel button that aborts without calling onConfirm", async () => {
    let terminated = false;
    const originalWorker = (globalThis as { Worker?: typeof Worker }).Worker;

    // Install a controlled mock Worker so modal stays in-flight while we inspect progress UI and click Cancel
    const pendingCallbacks: Array<() => void> = [];
    class ControlledMockWorker {
      onmessage: ((ev: MessageEvent<SuperResWorkerResponse>) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      postMessage(req: SuperResWorkerRequest) {
        pendingCallbacks.push(() => {
          this.onmessage?.({
            data: {
              type: "progress",
              id: req.id,
              percent: 50,
              completedTiles: 2,
              totalTiles: 4,
            },
          } as MessageEvent<SuperResWorkerResponse>);
        });
      }
      terminate() {
        terminated = true;
      }
    }

    Object.defineProperty(globalThis, "Worker", {
      value: ControlledMockWorker,
      configurable: true,
      writable: true,
    });

    try {
      const onClose = vi.fn();
      const onConfirm = vi.fn();

      render(
        React.createElement(SuperResolutionModal, {
          isOpen: true,
          photo: makeMockPhoto(),
          onClose,
          onConfirm,
        })
      );

      expect(screen.getByTestId("super-res-engine-badge").textContent).toContain(
        "Structure-Tensor IBP (Tiled)"
      );

      // Start upscale
      fireEvent.click(screen.getByTestId("btn-confirm-super-res"));

      const progressBar = await screen.findByTestId("super-res-progress-bar");
      const progressLabel = screen.getByTestId("super-res-progress-label");
      const cancelBtn = screen.getByTestId("btn-cancel-super-res") as HTMLButtonElement;

      expect(progressBar).toBeTruthy();
      expect(cancelBtn.disabled).toBe(false);

      // Deliver 50% tile progress inside act()
      await act(async () => {
        const cb = pendingCallbacks[pendingCallbacks.length - 1];
        cb?.();
      });

      await waitFor(() => {
        expect(progressBar.getAttribute("aria-valuenow")).toBe("50");
        expect(progressLabel.textContent).toContain("50%");
      });

      const t0 = performance.now();
      await act(async () => {
        fireEvent.click(cancelBtn);
        await Promise.resolve();
      });
      const cancelElapsed = performance.now() - t0;

      expect(cancelElapsed).toBeLessThan(50);
      expect(terminated).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, "Worker", {
        value: originalWorker,
        configurable: true,
        writable: true,
      });
    }
  });
});
