import { describe, expect, it } from "vitest";
import { createDefaultEditSettings, PhotoRecord } from "../../types/darkknight";
import type { CatalogScanReport } from "../../types/ipc";
import {
  buildChronologicalTriageQueue,
  filterTriageItems,
  parsePhotoTimestampMs,
  resolveStableActiveSelection,
  stepCyclicTriagePhoto,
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

  it("keeps the viewer locked on the exact active photo across sync insertions, group ID renumbering, solo->burst merges, and burst re-ranking", () => {
    const p1 = makePhoto({ id: "p1", fileName: "IMG_001.CR3", capturedAt: "2026-05-10T10:00:00Z" });
    const p2 = makePhoto({ id: "p2", fileName: "IMG_002.CR3", capturedAt: "2026-05-10T10:00:01Z" });
    const p3 = makePhoto({ id: "p3", fileName: "IMG_003.CR3", capturedAt: "2026-05-10T10:05:00Z" });
    const p4 = makePhoto({ id: "p4", fileName: "IMG_004.CR3", capturedAt: "2026-05-10T10:05:01Z" });
    const p5 = makePhoto({ id: "p5", fileName: "IMG_005.CR3", capturedAt: "2026-05-10T10:05:02Z" });

    // 1. Before reclustering: user is viewing p4 inside burst_1 = [p3, p4]
    const before = buildChronologicalTriageQueue([p1, p3, p4], {
      scannedCount: 3,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 5,
      groups: [
        { id: "burst_1", kind: "burst", photoIds: ["p3", "p4"], bestPhotoId: "p3", maxHammingDistance: 4, similarityPct: 95 },
      ],
    });
    const selBefore = resolveStableActiveSelection(before.items, "p4", 0);
    expect(selBefore).toEqual({ itemIdx: 1, photoIdx: 1, photoId: "p4" });

    // 2. Live sync imports p2 (forms earlier burst_1 = [p1, p2], renumbering old burst_1 -> burst_2!)
    //    AND imports p5 (joins burst_2 and ranks sharper, re-sorting members to [p5, p3, p4]!)
    const after = buildChronologicalTriageQueue([p1, p2, p3, p4, p5], {
      scannedCount: 5,
      duplicateGroupCount: 0,
      burstGroupCount: 2,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 7,
      groups: [
        { id: "burst_1", kind: "burst", photoIds: ["p1", "p2"], bestPhotoId: "p1", maxHammingDistance: 3, similarityPct: 96 },
        { id: "burst_2", kind: "burst", photoIds: ["p5", "p3", "p4"], bestPhotoId: "p5", maxHammingDistance: 4, similarityPct: 94 },
      ],
    });
    const selAfter = resolveStableActiveSelection(after.items, "p4", selBefore.itemIdx);
    // MUST stay glued to p4 (now itemIdx 1, photoIdx 2) — NEVER jump to p1/p2 (wrong burst_1) or p3 (old photoIdx 1)!
    expect(selAfter).toEqual({ itemIdx: 1, photoIdx: 2, photoId: "p4" });
  });

  it("cycles smoothly from last -> first on Right (+1) and first -> last on Left (-1) across solo & burst items", () => {
    const p1 = makePhoto({ id: "p1", fileName: "IMG_001.CR3", capturedAt: "2026-05-10T10:00:00Z" });
    const p2 = makePhoto({ id: "p2", fileName: "IMG_002.CR3", capturedAt: "2026-05-10T10:01:00Z" });
    const p3 = makePhoto({ id: "p3", fileName: "IMG_003.CR3", capturedAt: "2026-05-10T10:01:01Z" });
    const p4 = makePhoto({ id: "p4", fileName: "IMG_004.CR3", capturedAt: "2026-05-10T10:02:00Z" });

    const { items } = buildChronologicalTriageQueue([p1, p2, p3, p4], {
      scannedCount: 4,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 3,
      groups: [
        { id: "burst_1", kind: "burst", photoIds: ["p2", "p3"], bestPhotoId: "p2", maxHammingDistance: 3, similarityPct: 96 },
      ],
    });

    // Wrap backward from first photo (p1) -> latest photo (p4)
    expect(stepCyclicTriagePhoto(items, "p1", -1)).toEqual({ photoId: "p4", itemId: "solo_p4" });
    // Wrap forward from latest photo (p4) -> first photo (p1)
    expect(stepCyclicTriagePhoto(items, "p4", 1)).toEqual({ photoId: "p1", itemId: "solo_p1" });
    // Step through burst siblings cleanly
    expect(stepCyclicTriagePhoto(items, "p1", 1)).toEqual({ photoId: "p2", itemId: "burst_1" });
    expect(stepCyclicTriagePhoto(items, "p2", 1)).toEqual({ photoId: "p3", itemId: "burst_1" });
    expect(stepCyclicTriagePhoto(items, "p3", 1)).toEqual({ photoId: "p4", itemId: "solo_p4" });
    expect(stepCyclicTriagePhoto(items, "p4", -1)).toEqual({ photoId: "p3", itemId: "burst_1" });
    // Single photo deck -> null (no-op)
    expect(stepCyclicTriagePhoto([items[0]], "p1", 1)).toBeNull();
    // Skipping a rejected burst sibling (p2) steps directly p1 -> p3 -> p4 and back p3 -> p1
    const skipped = new Set(["p2"]);
    expect(stepCyclicTriagePhoto(items, "p1", 1, skipped)).toEqual({ photoId: "p3", itemId: "burst_1" });
    expect(stepCyclicTriagePhoto(items, "p3", -1, skipped)).toEqual({ photoId: "p1", itemId: "solo_p1" });
    expect(stepCyclicTriagePhoto(items, "p4", 1, skipped)).toEqual({ photoId: "p1", itemId: "solo_p1" });
  });
});
