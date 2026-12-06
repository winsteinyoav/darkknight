import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultPipelineConfig,
  enterSampleSandbox,
  exitSampleSandbox,
  getRejectedSourceAction,
  isPipelineReady,
  isSampleSandboxActive,
  loadPipelineConfig,
  resetPipelineConfigForTests,
  savePipelineConfig,
} from "../pipelineConfig";
import {
  clearCleanupTrashQueue,
  getCleanupTrashIds,
  isStagedForCleanupTrash,
  resetCleanupTrashForTests,
  stageForCleanupTrash,
  unstageFromCleanupTrash,
} from "../cleanupTrashStore";
import {
  extractGoogleDriveFileId,
  trashGoogleDriveFile,
} from "../googleDriveWebImport";
import {
  GOOGLE_DRIVE_WRITE_SCOPE,
  GOOGLE_PIPELINE_SCOPES,
  hasGoogleDriveTrashScope,
  resetGoogleWebAuthForTests,
  setGoogleAccessTokenInRam,
} from "../googleWebAuth";
import { createBrowserBackend } from "../backend";

afterEach(() => {
  resetPipelineConfigForTests();
  resetCleanupTrashForTests();
  resetGoogleWebAuthForTests();
  vi.restoreAllMocks();
});

describe("v0.75.0 Photographer Left-Swipe Source Deletion & Trash Safety", () => {
  it("defaults photographer pipeline to Delete Source and supports switching to Skip Only", () => {
    const def = createDefaultPipelineConfig(false);
    expect(getRejectedSourceAction(def)).toBe("delete");
    expect(isPipelineReady(def)).toBe(false);

    const skipPipeline = savePipelineConfig({
      ...def,
      setupCompleted: true,
      rejectedSourceAction: "skip",
      sources: [
        {
          id: "src-local",
          kind: "local_folder",
          enabled: true,
          label: "Local Folder",
          preferCr3: true,
          localPath: "/Photos",
        },
      ],
    });
    expect(getRejectedSourceAction(skipPipeline)).toBe("skip");
    expect(isPipelineReady(skipPipeline)).toBe(true);
    expect(getRejectedSourceAction(loadPipelineConfig(true))).toBe("skip");

    enterSampleSandbox();
    expect(isSampleSandboxActive()).toBe(true);
    exitSampleSandbox();
    expect(isSampleSandboxActive()).toBe(false);
  });

  it("tracks staged source deletions cleanly without duplicates", () => {
    expect(getCleanupTrashIds()).toEqual([]);
    stageForCleanupTrash(["p1", "p2", "p1"]);
    expect(getCleanupTrashIds()).toEqual(["p1", "p2"]);
    expect(isStagedForCleanupTrash("p1")).toBe(true);
    expect(isStagedForCleanupTrash("p3")).toBe(false);

    unstageFromCleanupTrash(["p1"]);
    expect(getCleanupTrashIds()).toEqual(["p2"]);

    clearCleanupTrashQueue();
    expect(getCleanupTrashIds()).toEqual([]);
  });

  it("extracts validated Google Drive IDs and only sends PATCH { trashed: true } (never DELETE)", async () => {
    expect(extractGoogleDriveFileId({ sourceUid: "gdrive:1AbCdefGhIjKlMnOpQrSt" })).toBe(
      "1AbCdefGhIjKlMnOpQrSt"
    );
    expect(extractGoogleDriveFileId({ sourceUid: "gdrive:../bad" })).toBeNull();
    expect(extractGoogleDriveFileId({ sourceUid: null })).toBeNull();

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    await trashGoogleDriveFile(
      "1AbCdefGhIjKlMnOpQrSt",
      "tok-123",
      fetchMock as unknown as typeof fetch
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/drive/v3/files/1AbCdefGhIjKlMnOpQrSt?supportsAllDrives=true");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ trashed: true });

    setGoogleAccessTokenInRam("tok-ro", 3600, GOOGLE_PIPELINE_SCOPES);
    expect(hasGoogleDriveTrashScope()).toBe(false);
    setGoogleAccessTokenInRam("tok-rw", 3600, [
      ...GOOGLE_PIPELINE_SCOPES,
      GOOGLE_DRIVE_WRITE_SCOPE,
    ]);
    expect(hasGoogleDriveTrashScope()).toBe(true);
  });

  it("browser backend safely trashes demo photos and refuses browser-local files", async () => {
    const backend = createBrowserBackend({ autoSeed: false });
    const demo = await backend.loadDemoGallery();
    expect(demo.photos.length).toBeGreaterThan(0);

    const target = demo.photos[0];
    const res = await backend.trashPhotos!([target.id]);
    expect(res.trashedIds).toEqual([target.id]);
    expect(res.failed).toEqual([]);
    expect(res.freedBytes).toBeGreaterThanOrEqual(0);

    const zombie = await backend.restorePhotoToCatalog?.(target.id);
    expect(zombie).toBeNull();

    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "phone_shot.jpg", {
      type: "image/jpeg",
    });
    const imp = await backend.importBrowserFiles([file]);
    expect(imp.photos.length).toBe(1);
    const localRes = await backend.trashPhotos!([imp.photos[0].id]);
    expect(localRes.trashedIds).toEqual([]);
    expect(localRes.failed.length).toBe(1);
    expect(localRes.failed[0].error).toMatch(/browsers cannot delete local device files/i);
  });
});
