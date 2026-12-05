import { beforeEach, describe, expect, it, vi } from "vitest";
import { detectEffectiveExtensionFromBytes } from "../backend/browserMediaResize";
import {
  buildDiscardFingerprint,
  flushDiscardMemoryNow,
  forgetDiscardedPhoto,
  getRememberedDiscardCount,
  isPhotoRememberedDiscarded,
  rememberDiscardedPhoto,
  resetDiscardMemoryForTests,
} from "../discardMemory";
import {
  INBOX_AUTO_LOOKS,
  getPreferredAutoLook,
  hasToneOrColorEdits,
  setPreferredAutoLook,
  toggleInboxAutoLevel,
  togglePhotoAutoEnhance,
} from "../triageAutoEnhance";
import { createDefaultEditSettings, PhotoRecord } from "../../types/darkknight";
import type { BackendService } from "../backend/types";

function makePhoto(overrides: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    id: overrides.id ?? "p-1",
    filePath: overrides.filePath ?? "browser://p-1/IMG_1234.CR3",
    fileName: overrides.fileName ?? "IMG_1234.CR3",
    folderPath: overrides.folderPath ?? "Local Browser Import",
    width: 6000,
    height: 4000,
    fileSize: overrides.fileSize ?? 28_500_120,
    format: "CR3",
    capturedAt:
      "capturedAt" in overrides
        ? (overrides.capturedAt ?? null)
        : "2026-10-12T17:45:00Z",
    importedAt: "2026-10-12T18:00:00Z",
    rating: 0,
    flag: overrides.flag ?? "none",
    colorLabel: "none",
    exif: {
      cameraMake: null,
      cameraModel: null,
      lens: null,
      iso: null,
      shutterSpeed: null,
      aperture: null,
      focalLength: null,
    },
    edits: overrides.edits ?? createDefaultEditSettings(),
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
  };
}

describe("v0.67.0 Persistent Discard Memory & Minimal Auto-Polish", () => {
  beforeEach(() => {
    resetDiscardMemoryForTests();
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("dk_preferred_auto_look_v1");
    }
  });

  it("remembers discarded photos by case-insensitive fingerprint across re-imports", () => {
    const original = makePhoto({
      id: "session-1-id",
      fileName: "IMG_9042.CR3",
      capturedAt: "2026-11-01T10:15:30Z",
      fileSize: 24_120_800,
    });
    expect(isPhotoRememberedDiscarded(original)).toBe(false);

    rememberDiscardedPhoto(original);
    flushDiscardMemoryNow();
    expect(getRememberedDiscardCount()).toBe(1);

    // Re-imported in a brand new session with a new UUID and lowercase filename
    const reimported = {
      id: "session-2-new-uuid",
      fileName: "img_9042.cr3",
      capturedAt: "2026-11-01T10:15:30Z",
      fileSize: 24_120_800,
    };
    expect(buildDiscardFingerprint(original)).toBe(
      buildDiscardFingerprint(reimported)
    );
    expect(isPhotoRememberedDiscarded(reimported)).toBe(true);
  });

  it("forgets discarded status immediately when user promotes photo back to Keep", () => {
    const p = makePhoto({ id: "p-recover", fileName: "IMG_0010.JPG" });
    rememberDiscardedPhoto(p);
    flushDiscardMemoryNow();
    expect(isPhotoRememberedDiscarded(p)).toBe(true);

    forgetDiscardedPhoto(p);
    flushDiscardMemoryNow();
    expect(isPhotoRememberedDiscarded(p)).toBe(false);
    expect(
      isPhotoRememberedDiscarded({
        fileName: "IMG_0010.JPG",
        capturedAt: p.capturedAt,
        fileSize: p.fileSize,
      })
    ).toBe(false);
  });

  it("persists preferred Inbox Auto Look cleanly and defaults to balanced", () => {
    expect(getPreferredAutoLook()).toBe("balanced");
    expect(INBOX_AUTO_LOOKS.map((l) => l.key)).toEqual([
      "balanced",
      "natural",
      "vivid",
      "filmic",
      "bw",
    ]);
    setPreferredAutoLook("filmic");
    expect(getPreferredAutoLook()).toBe("filmic");
    setPreferredAutoLook("bw");
    expect(getPreferredAutoLook()).toBe("bw");
  });

  it("does not false-positive across different shoot dates and purges timestamp variants on forget", () => {
    const shoot1 = makePhoto({
      id: "shoot-1",
      fileName: "IMG_0001.JPG",
      capturedAt: "2026-08-01T12:00:00Z",
      fileSize: 5_120_000,
    });
    rememberDiscardedPhoto(shoot1);
    flushDiscardMemoryNow();

    // Distinct shoot day with same name+size must NOT false-positive!
    const distinctDay = makePhoto({
      id: "shoot-2",
      fileName: "IMG_0001.JPG",
      capturedAt: "2026-10-15T12:00:00Z",
      fileSize: 5_120_000,
    });
    expect(isPhotoRememberedDiscarded(distinctDay)).toBe(false);

    // Same file re-imported with a fresh browser mtime (no date conflict) matches, and forgetting purges both!
    const browserReimport = makePhoto({
      id: "browser-reimport",
      fileName: "IMG_0001.JPG",
      capturedAt: null,
      fileSize: 5_120_000,
    });
    expect(isPhotoRememberedDiscarded(browserReimport)).toBe(true);
    forgetDiscardedPhoto(browserReimport);
    flushDiscardMemoryNow();
    expect(
      isPhotoRememberedDiscarded({
        id: "desktop-reimport-new-id",
        fileName: shoot1.fileName,
        capturedAt: shoot1.capturedAt,
        fileSize: shoot1.fileSize,
      })
    ).toBe(false);
  });

  it("preserves straighten/crop geometry when toggling Auto-Enhance off", async () => {
    const photo = makePhoto({
      id: "p-geom",
      edits: {
        ...createDefaultEditSettings(),
        exposure: 0.45,
        straighten: 2.2,
        cropW: 0.85,
      },
    });
    expect(hasToneOrColorEdits({ ...createDefaultEditSettings(), straighten: 2.2 })).toBe(
      false
    );
    expect(hasToneOrColorEdits(photo.edits)).toBe(true);

    const updatePhotoEdits = vi.fn(async (_id, edits) => ({ ...photo, edits }));
    const backend = { updatePhotoEdits } as unknown as BackendService;
    const onUpdated = vi.fn();

    const outcome = await togglePhotoAutoEnhance({
      photo,
      backend,
      onUpdated,
    });
    expect(outcome).toBe("reset");
    expect(onUpdated).toHaveBeenCalledWith(
      expect.objectContaining({
        edits: expect.objectContaining({
          exposure: 0,
          straighten: 2.2,
          cropW: 0.85,
        }),
      })
    );
  });

  it("detects Canon CR3 and TIFF RAW containers disguised as .jpeg by iOS Photos", () => {
    // Exact magic header from iPhone Safari PHPicker handing Canon .CR3 as IMG_4007.jpeg:
    // 00 00 00 18 66 74 79 70 63 72 78 20 ("ftypcrx ")
    const cr3Header = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x63, 0x72, 0x78, 0x20,
    ]);
    expect(detectEffectiveExtensionFromBytes(cr3Header, "jpeg")).toBe("cr3");

    const heicHeader = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
    ]);
    expect(detectEffectiveExtensionFromBytes(heicHeader, "jpeg")).toBe("heic");

    const dngHeader = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    expect(detectEffectiveExtensionFromBytes(dngHeader, "jpeg")).toBe("dng");

    const realJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]);
    expect(detectEffectiveExtensionFromBytes(realJpeg, "jpeg")).toBe("jpeg");
  });

  it("toggles straighten back to 0° when photo is already leveled", async () => {
    const leveled = makePhoto({
      id: "p-tilted",
      edits: { ...createDefaultEditSettings(), straighten: 2.4 },
    });
    const updatePhotoEdits = vi.fn(async (_id, edits) => ({
      ...leveled,
      edits,
    }));
    const backend = { updatePhotoEdits } as unknown as BackendService;
    const onUpdated = vi.fn();

    const res = await toggleInboxAutoLevel({
      photo: leveled,
      backend,
      onUpdated,
    });
    expect(res).toEqual({ state: "reset", angleDeg: 0 });
    expect(updatePhotoEdits).toHaveBeenCalledTimes(1);
    expect(onUpdated).toHaveBeenCalledWith(
      expect.objectContaining({
        edits: expect.objectContaining({ straighten: 0 }),
      })
    );
  });
});
