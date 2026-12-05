import { describe, expect, it } from "vitest";
import { createDefaultEditSettings, PhotoRecord } from "../../types/darkknight";
import type { CatalogScanReport } from "../../types/ipc";
import {
  buildChronologicalTriageQueue,
  filterTriageItems,
  parsePhotoTimestampMs,
} from "../triageQueue";

function makePhoto(overrides: Partial<PhotoRecord> & { id: string; fileName: string }): PhotoRecord {
  return {
    id: overrides.id,
    filePath: `browser://${overrides.id}`,
    folderPath: "browser://inbox",
    fileName: overrides.fileName,
    format: "jpg",
    width: 4000,
    height: 3000,
    fileSize: 2_500_000,
    capturedAt: overrides.capturedAt ?? null,
    importedAt: overrides.importedAt ?? "2026-03-01T10:00:00Z",
    exif: {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R50",
      lens: "RF-S 18-45mm",
      focalLength: 24,
      aperture: 4.5,
      shutterSpeed: "1/500s",
      iso: 200,
    },
    rating: overrides.rating ?? 0,
    flag: overrides.flag ?? "none",
    colorLabel: overrides.colorLabel ?? "none",
    edits: overrides.edits ?? createDefaultEditSettings(),
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
    iptc: { title: null, caption: null, creator: null, copyright: null },
  };
}

describe("v0.66.0 Chronological Triage Queue Engine", () => {
  it("parses both ISO-8601 and EXIF timestamps accurately", () => {
    const iso = makePhoto({ id: "1", fileName: "a.jpg", capturedAt: "2026-05-10T14:30:00Z" });
    const exif = makePhoto({ id: "2", fileName: "b.jpg", capturedAt: "2026:05:10 14:30:00" });
    expect(parsePhotoTimestampMs(iso)).toBeGreaterThan(0);
    expect(parsePhotoTimestampMs(exif)).toBeGreaterThan(0);
  });

  it("interleaves multi-frame bursts and solo shots in strict chronological capture order", () => {
    const pLate = makePhoto({
      id: "p-late",
      fileName: "IMG_300.CR3",
      capturedAt: "2026-05-10T18:00:00Z",
      flag: "pick",
    });
    const pBurst1 = makePhoto({
      id: "p-b1",
      fileName: "IMG_200.CR3",
      capturedAt: "2026-05-10T12:00:01Z",
    });
    const pBurst2 = makePhoto({
      id: "p-b2",
      fileName: "IMG_201.CR3",
      capturedAt: "2026-05-10T12:00:02Z",
    });
    const pEarly = makePhoto({
      id: "p-early",
      fileName: "IMG_100.CR3",
      capturedAt: "2026-05-10T09:00:00Z",
      flag: "reject",
    });

    const scanReport: CatalogScanReport = {
      scannedCount: 4,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 12,
      groups: [
        {
          id: "burst_1",
          kind: "burst",
          photoIds: ["p-b2", "p-b1"], // p-b2 ranked best
          bestPhotoId: "p-b2",
          maxHammingDistance: 4,
          similarityPct: 94,
        },
      ],
    };

    const { items, stats } = buildChronologicalTriageQueue(
      [pLate, pBurst1, pBurst2, pEarly],
      scanReport
    );

    // Strictly chronological: 09:00 solo -> 12:00 burst -> 18:00 solo
    expect(items.map((i) => i.id)).toEqual([
      "solo_p-early",
      "burst_1",
      "solo_p-late",
    ]);
    expect(items[1].bestPhotoId).toBe("p-b2");
    expect(items[1].photoIds).toEqual(["p-b2", "p-b1"]);
    expect(items[0].status).toBe("discarded");
    expect(items[1].status).toBe("pending");
    expect(items[2].status).toBe("kept");

    expect(stats.totalItems).toBe(3);
    expect(stats.reviewedItems).toBe(2);
    expect(stats.pendingItems).toBe(1);
    expect(stats.burstGroupCount).toBe(1);
    expect(stats.keptPhotos).toBe(1);
    expect(stats.discardedPhotos).toBe(1);

    // Filter modes preserve chronological order
    expect(filterTriageItems(items, "pending").map((i) => i.id)).toEqual(["burst_1"]);
    expect(filterTriageItems(items, "bursts").map((i) => i.id)).toEqual(["burst_1"]);
    expect(filterTriageItems(items, "kept").map((i) => i.id)).toEqual(["solo_p-late"]);
    expect(filterTriageItems(items, "discarded").map((i) => i.id)).toEqual([
      "solo_p-early",
    ]);
  });
});
