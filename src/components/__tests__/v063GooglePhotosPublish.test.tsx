import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DarkKnightProvider } from "../../store/useDarkKnightStore";
import { CloudPublishProvider, useCloudPublish } from "../../store/CloudPublishContext";
import { createBrowserBackend } from "../../services/backend";
import { GooglePhotosPublishModal } from "../GooglePhotosPublishModal";
import { CacheStatusIndicator } from "../CacheStatusIndicator";
import { PhotoGridCard } from "../PhotoGridCard";
import { normalizeEditSettings, type PhotoRecord } from "../../types/darkknight";

const OpenPublishTrigger: React.FC = () => {
  const { openPublishModal, publishStatesById } = useCloudPublish();
  const count = Object.keys(publishStatesById).length;
  return (
    <div>
      <button
        type="button"
        data-testid="trigger-open"
        onClick={() => openPublishModal()}
      >
        Open Publish
      </button>
      <span data-testid="published-count">{count}</span>
    </div>
  );
};

describe("v0.63.0 Google Drive Negative Vault & Google Photos Publish", () => {
  it("connects free personal OAuth, publishes Ultra HDR keepers, tracks previous version link, and runs Smart Relink", async () => {
    const backend = createBrowserBackend({ autoSeed: true, storage: null });
    const openUrlSpy = vi.fn(async () => {});
    backend.openGoogleUrl = openUrlSpy;

    render(
      <DarkKnightProvider backend={backend}>
        <CloudPublishProvider>
          <OpenPublishTrigger />
          <GooglePhotosPublishModal />
        </CloudPublishProvider>
      </DarkKnightProvider>
    );

    // Wait for initial seeded photo to load, then open modal
    fireEvent.click(screen.getByTestId("trigger-open"));
    expect(await screen.findByTestId("google-photos-publish-modal")).toBeTruthy();

    // Not connected yet -> shows $0 Free callout
    expect(screen.getByTestId("gp-not-connected-callout")).toBeTruthy();
    expect(screen.getByTestId("gp-btn-publish-now")).toHaveProperty("disabled", true);

    // Switch to Setup tab via callout button
    fireEvent.click(screen.getByTestId("gp-btn-go-setup"));
    expect(screen.getByTestId("gp-setup-tab")).toBeTruthy();

    // Configure Google Drive Vault folder containing spaces (must not strip trailing space while typing!)
    fireEvent.change(screen.getByTestId("gp-vault-folder-input"), {
      target: { value: "G:\\My Drive\\ " },
    });
    expect((screen.getByTestId("gp-vault-folder-input") as HTMLInputElement).value).toBe(
      "G:\\My Drive\\ "
    );
    fireEvent.change(screen.getByTestId("gp-vault-folder-input"), {
      target: { value: "G:\\My Drive\\image.canon" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("gp-btn-sync-vault")).toHaveProperty("disabled", false);
    });
    fireEvent.click(screen.getByTestId("gp-btn-sync-vault"));
    await waitFor(() => {
      expect(screen.getByTestId("gp-btn-sync-vault")).toHaveProperty("disabled", false);
    });

    // Connect Google Photos with personal OAuth credentials
    fireEvent.change(screen.getByTestId("gp-client-id-input"), {
      target: { value: "123456-test.apps.googleusercontent.com" },
    });
    fireEvent.change(screen.getByTestId("gp-client-secret-input"), {
      target: { value: "GOCSPX-test-secret" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("gp-btn-connect")).toHaveProperty("disabled", false);
    });
    fireEvent.click(screen.getByTestId("gp-btn-connect"));

    await waitFor(() => {
      expect(screen.getByTestId("gp-auth-status-pill").textContent?.trim()).toBe("Connected");
      expect((screen.getByTestId("gp-client-secret-input") as HTMLInputElement).value).toBe("");
    });

    // Switch back to Publish Keepers tab -> Ultra HDR JPEG is default!
    fireEvent.click(screen.getByTestId("gp-tab-publish"));
    expect((screen.getByTestId("gp-format-select") as HTMLSelectElement).value).toBe(
      "ultraHdrJpeg"
    );

    // Publish 1 selected photo
    await waitFor(() => {
      expect(screen.getByTestId("gp-btn-publish-now")).toHaveProperty("disabled", false);
    });
    fireEvent.click(screen.getByTestId("gp-btn-publish-now"));

    expect(await screen.findByTestId("gp-publish-results")).toBeTruthy();
    expect(screen.getByTestId("gp-publish-results").textContent).toContain("Published 1");
    expect(screen.getByTestId("published-count").textContent).toBe("1");

    // Click Open Album -> invokes validated openGoogleUrl
    fireEvent.click(screen.getByTestId("gp-btn-open-album"));
    expect(openUrlSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/photos\.google\.com\//)
    );

    // Uncheck Skip Unchanged & re-publish -> shows subtle "Open previous version" button!
    fireEvent.click(screen.getByTestId("gp-skip-unchanged"));
    fireEvent.click(screen.getByTestId("gp-btn-publish-now"));

    const prevBtn = await screen.findByText(/Open previous version/i);
    expect(prevBtn).toBeTruthy();
    fireEvent.click(prevBtn);
    expect(openUrlSpy).toHaveBeenCalledTimes(2);

    // Smart Relink in Setup tab resolves filename stem to catalog master
    fireEvent.click(screen.getByTestId("gp-tab-setup"));
    const photos = await backend.listPhotos();
    const stem = photos[0].fileName.replace(/\.[^.]+$/, "");
    fireEvent.change(screen.getByTestId("gp-relink-path-input"), {
      target: { value: `${stem}_uhdr.jpg` },
    });
    fireEvent.click(screen.getByTestId("gp-btn-smart-relink"));

    const relinkBox = await screen.findByTestId("gp-relink-result");
    expect(relinkBox.textContent).toContain(photos[0].fileName);
    expect(screen.getByTestId("gp-btn-open-relinked")).toBeTruthy();
  });

  it("renders quiet Published and Modified cloud badges on PhotoGridCard and Publishing X / Y on CacheStatusIndicator", async () => {
    const backend = createBrowserBackend({ autoSeed: false, storage: null });
    backend.getBackgroundCacheStatus = vi.fn(async () => ({
      active: true,
      completed: 2,
      total: 5,
      label: "Publishing",
    }));

    const samplePhoto: PhotoRecord = {
      id: "p-r50-1",
      filePath: "G:\\My Drive\\image.canon\\IMG_4200.CR3",
      fileName: "IMG_4200.CR3",
      folderPath: "G:\\My Drive\\image.canon",
      width: 6000,
      height: 4000,
      fileSize: 28_000_000,
      format: "cr3",
      capturedAt: "2026-12-01T12:00:00Z",
      importedAt: "2026-12-05T00:00:00Z",
      rating: 5,
      flag: "pick",
      colorLabel: "none",
      exif: {
        cameraMake: "Canon",
        cameraModel: "Canon EOS R50",
        lens: "RF-S 18-45mm",
        iso: 400,
        aperture: 4.5,
        shutterSpeed: "1/250",
        focalLength: 28,
      },
      edits: normalizeEditSettings({}),
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      keywords: [],
    };

    render(
      <DarkKnightProvider backend={backend}>
        <PhotoGridCard
          photo={samplePhoto}
          isSelected={false}
          isPrimarySelected={false}
          ensureThumbnail={() => {}}
          selectPhoto={() => {}}
          setLibraryView={() => {}}
          setRating={async () => {}}
          publishStatus="modified"
        />
        <CacheStatusIndicator />
      </DarkKnightProvider>
    );

    const badge = screen.getByTestId("publish-badge-p-r50-1");
    expect(badge.getAttribute("data-publish-state")).toBe("modified");

    const pill = await screen.findByTestId("cache-status-indicator");
    expect(pill.textContent).toContain("Publishing 2 / 5");
  });
});
