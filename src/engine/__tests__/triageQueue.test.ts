import { describe, expect, it } from "vitest";
import { createDefaultEditSettings, PhotoRecord } from "../../types/darkknight";
import type { CatalogScanReport } from "../../types/ipc";
import {
  buildChronologicalTriageQueue,
  computeTriageCounters,
  filterTriageItems,
  parsePhotoTimestampMs,
  pickFirstActionablePhotoId,
  pickNextBurstSiblingAfterDecision,
  pickNextBurstSiblingAfterDiscard,
  resolveStableActiveSelection,
  stepCyclicTriagePhoto,
} from "../triageQueue";
import type { Flag } from "../../types/darkknight";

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

describe("v0.78.8 Actionable Burst Selection & Forward-First Discard Helpers", () => {
  it("pickFirstActionablePhotoId skips rejected and kept siblings in pending mode and falls back only when none are pending", () => {
    const photos = [
      makePhoto({ id: "b1", fileName: "B1.JPG", capturedAt: "2026-05-10T10:00:00Z", flag: "reject" }),
      makePhoto({ id: "b2", fileName: "B2.JPG", capturedAt: "2026-05-10T10:00:01Z", flag: "pick" }),
      makePhoto({ id: "b3", fileName: "B3.JPG", capturedAt: "2026-05-10T10:00:02Z", flag: "none" }),
      makePhoto({ id: "b4", fileName: "B4.JPG", capturedAt: "2026-05-10T10:00:03Z", flag: "none" }),
    ];
    const { items } = buildChronologicalTriageQueue(photos, {
      scannedCount: 4,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 2,
      groups: [
        { id: "burst_b", kind: "burst", photoIds: ["b1", "b2", "b3", "b4"], bestPhotoId: "b1", maxHammingDistance: 4, similarityPct: 95 },
      ],
    });
    const flagsMap = new Map<string, Flag>(photos.map((p) => [p.id, p.flag]));
    const flagsFn = (id: string): Flag => flagsMap.get(id) ?? "none";

    // Pending mode skips both b1 (reject) and b2 (pick), landing on b3
    expect(pickFirstActionablePhotoId(items[0], flagsMap, false)).toBe("b3");
    expect(pickFirstActionablePhotoId(items[0], flagsFn, false)).toBe("b3");
    // includeReviewed returns photoIds[0]
    expect(pickFirstActionablePhotoId(items[0], flagsMap, true)).toBe("b1");

    // When NO photo is pending, falls back to photoIds[0]
    const allReviewed = new Map<string, Flag>([
      ["b1", "reject"],
      ["b2", "pick"],
      ["b3", "reject"],
      ["b4", "reject"],
    ]);
    expect(pickFirstActionablePhotoId(items[0], allReviewed, false)).toBe("b1");
  });

  it("pickNextBurstSiblingAfterDiscard searches strictly forward first, wraps only from the end, and never picks kept/rejected siblings in pending mode", () => {
    const photos = [
      makePhoto({ id: "a1", fileName: "A1.JPG", capturedAt: "2026-05-10T10:00:00Z" }),
      makePhoto({ id: "a2", fileName: "A2.JPG", capturedAt: "2026-05-10T10:00:01Z" }),
      makePhoto({ id: "a3", fileName: "A3.JPG", capturedAt: "2026-05-10T10:00:02Z" }),
      makePhoto({ id: "a4", fileName: "A4.JPG", capturedAt: "2026-05-10T10:00:03Z" }),
    ];
    const { items } = buildChronologicalTriageQueue(photos, {
      scannedCount: 4,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 2,
      groups: [
        { id: "burst_a", kind: "burst", photoIds: ["a1", "a2", "a3", "a4"], bestPhotoId: "a1", maxHammingDistance: 4, similarityPct: 95 },
      ],
    });
    const burst = items[0];
    const allPending = new Map<string, Flag>([
      ["a1", "none"],
      ["a2", "none"],
      ["a3", "none"],
      ["a4", "none"],
    ]);

    // Bug #1: discarding a3 (index 2) MUST pick a4 (index 3), NEVER a1!
    expect(pickNextBurstSiblingAfterDiscard(burst, 2, allPending, false)).toBe("a4");
    // Discarding a2 (index 1) picks a3 (index 2)
    expect(pickNextBurstSiblingAfterDiscard(burst, 1, allPending, false)).toBe("a3");
    // Discarding a4 (index 3, end of burst) wraps to a1 (index 0)
    expect(pickNextBurstSiblingAfterDiscard(burst, 3, allPending, false)).toBe("a1");

    // Bug #5: [a1=pick, a2=none, a3=reject, a4=reject] — deciding on last pending a2 returns null in pending mode (NEVER flashes to kept a1!)
    const keptAndLastPending = new Map<string, Flag>([
      ["a1", "pick"],
      ["a2", "none"],
      ["a3", "reject"],
      ["a4", "reject"],
    ]);
    expect(pickNextBurstSiblingAfterDecision(burst, 1, keptAndLastPending, false)).toBeNull();
    // Backward-compatible alias stays exported and identical
    expect(pickNextBurstSiblingAfterDiscard).toBe(pickNextBurstSiblingAfterDecision);
    // In includeReviewed mode, searches strictly forward for any sibling (a2 -> a3)
    expect(pickNextBurstSiblingAfterDecision(burst, 1, keptAndLastPending, true)).toBe("a3");
    // In includeReviewed mode, wrapping from end ONLY matches pending ("none") siblings — NEVER loops on already-reviewed [a1(pick), a2(pick)]!
    const allKeptTwoShot = {
      ...burst,
      photoIds: ["a1", "a2"],
    };
    const bothKept = new Map<string, Flag>([
      ["a1", "pick"],
      ["a2", "pick"],
    ]);
    expect(pickNextBurstSiblingAfterDecision(allKeptTwoShot, 0, bothKept, true)).toBe("a2");
    expect(pickNextBurstSiblingAfterDecision(allKeptTwoShot, 1, bothKept, true)).toBeNull();

    // In includeReviewed mode, if an earlier sibling IS pending ("none"), wrap from end DOES visit it
    const earlierPending = new Map<string, Flag>([
      ["a1", "none"],
      ["a2", "pick"],
    ]);
    expect(pickNextBurstSiblingAfterDecision(allKeptTwoShot, 1, earlierPending, true)).toBe("a1");

    // Solo item always returns null
    const soloQueue = buildChronologicalTriageQueue([photos[0]], null);
    expect(pickNextBurstSiblingAfterDecision(soloQueue.items[0], 0, allPending, false)).toBeNull();
  });

  it("buildChronologicalTriageQueue breaks identical timestamp + filename ties deterministically by item ID", () => {
    const pB = makePhoto({ id: "z-photo", fileName: "SAME.JPG", capturedAt: "2026-05-10T10:00:00Z" });
    const pA = makePhoto({ id: "a-photo", fileName: "SAME.JPG", capturedAt: "2026-05-10T10:00:00Z" });
    const q1 = buildChronologicalTriageQueue([pB, pA], null);
    const q2 = buildChronologicalTriageQueue([pA, pB], null);
    expect(q1.items.map((i) => i.id)).toEqual(["solo_a-photo", "solo_z-photo"]);
    expect(q2.items.map((i) => i.id)).toEqual(["solo_a-photo", "solo_z-photo"]);
  });

  it("resolveStableActiveSelection falls back to the first actionable sibling (skipping rejected/kept photoIds[0])", () => {
    const b1 = makePhoto({ id: "b1", fileName: "B1.JPG", capturedAt: "2026-05-10T10:01:00Z", flag: "reject" });
    const b2 = makePhoto({ id: "b2", fileName: "B2.JPG", capturedAt: "2026-05-10T10:01:01Z", flag: "none" });
    const b3 = makePhoto({ id: "b3", fileName: "B3.JPG", capturedAt: "2026-05-10T10:01:02Z", flag: "none" });

    const { items } = buildChronologicalTriageQueue([b1, b2, b3], {
      scannedCount: 3,
      duplicateGroupCount: 0,
      burstGroupCount: 1,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 2,
      groups: [
        { id: "burst_b", kind: "burst", photoIds: ["b1", "b2", "b3"], bestPhotoId: "b1", maxHammingDistance: 4, similarityPct: 94 },
      ],
    });
    const flags = new Map<string, Flag>([
      ["b1", "reject"],
      ["b2", "none"],
      ["b3", "none"],
    ]);

    // Bug #4: pinnedPhotoId not in visibleItems -> fallback picks b2 (photoIdx: 1), NOT rejected b1 (photoIdx: 0)!
    expect(
      resolveStableActiveSelection(items, "deleted-solo", 0, { photoFlags: flags, includeReviewed: false })
    ).toEqual({ itemIdx: 0, photoIdx: 1, photoId: "b2" });

    // When includeReviewed is true, fallback uses photoIds[0]
    expect(
      resolveStableActiveSelection(items, "deleted-solo", 0, { photoFlags: flags, includeReviewed: true })
    ).toEqual({ itemIdx: 0, photoIdx: 0, photoId: "b1" });

    // Explicitly pinned b1 stays pinned to b1
    expect(
      resolveStableActiveSelection(items, "b1", 0, { photoFlags: flags, includeReviewed: false })
    ).toEqual({ itemIdx: 0, photoIdx: 0, photoId: "b1" });
  });
});

describe("v0.79.3 Pending-Only Triage Counters (computeTriageCounters)", () => {
  function buildMixedDeck(flagOverrides: Record<string, Flag> = {}, burstKind: "burst" | "duplicate" = "burst") {
    const photos = [
      makePhoto({ id: "A1", fileName: "A1.JPG", capturedAt: "2026-06-01T10:00:00Z", flag: flagOverrides.A1 ?? "none" }),
      makePhoto({ id: "A2", fileName: "A2.JPG", capturedAt: "2026-06-01T10:00:01Z", flag: flagOverrides.A2 ?? "none" }),
      makePhoto({ id: "A3", fileName: "A3.JPG", capturedAt: "2026-06-01T10:00:02Z", flag: flagOverrides.A3 ?? "none" }),
      makePhoto({ id: "A4", fileName: "A4.JPG", capturedAt: "2026-06-01T10:00:03Z", flag: flagOverrides.A4 ?? "none" }),
      makePhoto({ id: "S1", fileName: "S1.JPG", capturedAt: "2026-06-01T10:05:00Z", flag: flagOverrides.S1 ?? "none" }),
      makePhoto({ id: "S2", fileName: "S2.JPG", capturedAt: "2026-06-01T10:10:00Z", flag: flagOverrides.S2 ?? "none" }),
    ];
    const report: CatalogScanReport = {
      scannedCount: photos.length,
      duplicateGroupCount: burstKind === "duplicate" ? 1 : 0,
      burstGroupCount: burstKind === "burst" ? 1 : 0,
      offlineCount: 0,
      offlinePhotoIds: [],
      durationMs: 2,
      groups: [
        {
          id: "grp_A",
          kind: burstKind,
          photoIds: ["A1", "A2", "A3", "A4"],
          bestPhotoId: "A1",
          maxHammingDistance: burstKind === "duplicate" ? 1 : 4,
          similarityPct: burstKind === "duplicate" ? 99 : 95,
        },
      ],
    };
    const { items, stats } = buildChronologicalTriageQueue(photos, report);
    const photoFlags = new Map<string, Flag>(photos.map((p) => [p.id, p.flag]));
    return { items, stats, photoFlags };
  }

  it("counts strictly pending photos and pending burst siblings in pending mode", () => {
    // All 6 pending, viewing A1
    const d0 = buildMixedDeck();
    const vis0 = filterTriageItems(d0.items, "pending");
    expect(
      computeTriageCounters({
        visibleItems: vis0,
        activeItem: vis0[0],
        activePhotoId: "A1",
        photoFlags: d0.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: d0.stats.totalPhotos,
        pendingCatalogPhotos: d0.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "1 / 6",
      burstBadgeText: "· 4 similar (1/4)",
      progressPct: 0,
      position: 1,
      total: 6,
      burstPosition: 1,
      burstTotal: 4,
    });

    // Keep A1 -> viewing A2 (5 pending, 3 pending in burst)
    const d1 = buildMixedDeck({ A1: "pick" });
    const vis1 = filterTriageItems(d1.items, "pending");
    expect(
      computeTriageCounters({
        visibleItems: vis1,
        activeItem: vis1[0],
        activePhotoId: "A2",
        photoFlags: d1.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: d1.stats.totalPhotos,
        pendingCatalogPhotos: d1.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "1 / 5",
      burstBadgeText: "· 3 similar (1/3)",
      progressPct: 17,
      position: 1,
      total: 5,
      burstPosition: 1,
      burstTotal: 3,
    });

    // Delete A2 -> viewing A4 (2nd of 2 remaining in burst: A3, A4)
    const d2 = buildMixedDeck({ A1: "pick", A2: "reject" });
    const vis2 = filterTriageItems(d2.items, "pending");
    expect(
      computeTriageCounters({
        visibleItems: vis2,
        activeItem: vis2[0],
        activePhotoId: "A4",
        photoFlags: d2.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: d2.stats.totalPhotos,
        pendingCatalogPhotos: d2.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "2 / 4",
      burstBadgeText: "· 2 similar (2/2)",
      progressPct: 33,
      position: 2,
      total: 4,
      burstPosition: 2,
      burstTotal: 2,
    });
  });

  it("uses 'duplicates' wording for duplicate clusters and hides burst badge when M <= 1", () => {
    const dup2 = buildMixedDeck({ A1: "pick", A2: "reject" }, "duplicate");
    const visDup2 = filterTriageItems(dup2.items, "pending");
    expect(
      computeTriageCounters({
        visibleItems: visDup2,
        activeItem: visDup2[0],
        activePhotoId: "A3",
        photoFlags: dup2.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: dup2.stats.totalPhotos,
        pendingCatalogPhotos: dup2.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "1 / 4",
      burstBadgeText: "· 2 duplicates (1/2)",
      progressPct: 33,
      position: 1,
      total: 4,
      burstPosition: 1,
      burstTotal: 2,
    });

    // M === 1 (only A4 left pending in duplicate group) -> hides badge completely!
    const dup1 = buildMixedDeck({ A1: "pick", A2: "reject", A3: "reject" }, "duplicate");
    const visDup1 = filterTriageItems(dup1.items, "pending");
    expect(
      computeTriageCounters({
        visibleItems: visDup1,
        activeItem: visDup1[0],
        activePhotoId: "A4",
        photoFlags: dup1.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: dup1.stats.totalPhotos,
        pendingCatalogPhotos: dup1.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "1 / 3",
      burstBadgeText: null,
      progressPct: 50,
      position: 1,
      total: 3,
      burstPosition: null,
      burstTotal: 1,
    });
  });

  it("shows 'Kept · Y left' / 'To Delete · Y left' when inspecting a reviewed burst sibling in pending mode", () => {
    // A1=pick, A2=reject; M=2 pending (A3, A4) + S1, S2 => 4 left
    const d = buildMixedDeck({ A1: "pick", A2: "reject" });
    const vis = filterTriageItems(d.items, "pending");

    expect(
      computeTriageCounters({
        visibleItems: vis,
        activeItem: vis[0],
        activePhotoId: "A1",
        photoFlags: d.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: d.stats.totalPhotos,
        pendingCatalogPhotos: d.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "Kept · 4 left",
      burstBadgeText: "· 2 similar",
      progressPct: 33,
      position: null,
      total: 4,
      burstPosition: null,
      burstTotal: 2,
    });

    expect(
      computeTriageCounters({
        visibleItems: vis,
        activeItem: vis[0],
        activePhotoId: "A2",
        photoFlags: d.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: d.stats.totalPhotos,
        pendingCatalogPhotos: d.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "To Delete · 4 left",
      burstBadgeText: "· 2 similar",
      progressPct: 33,
      position: null,
      total: 4,
      burstPosition: null,
      burstTotal: 2,
    });

    // When M=1 (only A4 pending in burst) and user inspects A1 (pick) or A2 (reject): badge hides!
    const d1 = buildMixedDeck({ A1: "pick", A2: "reject", A3: "pick" });
    const vis1 = filterTriageItems(d1.items, "pending");
    expect(
      computeTriageCounters({
        visibleItems: vis1,
        activeItem: vis1[0],
        activePhotoId: "A1",
        photoFlags: d1.photoFlags,
        showAllReviewed: false,
        totalCatalogPhotos: d1.stats.totalPhotos,
        pendingCatalogPhotos: d1.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "Kept · 3 left",
      burstBadgeText: null,
      progressPct: 50,
      position: null,
      total: 3,
      burstPosition: null,
      burstTotal: 1,
    });
  });

  it("counts all visible photos and all burst siblings in reviewed archive mode (showAllReviewed === true)", () => {
    const d = buildMixedDeck({ A1: "pick", A2: "reject", A3: "reject", S1: "pick" });
    const visAll = filterTriageItems(d.items, "all");

    expect(
      computeTriageCounters({
        visibleItems: visAll,
        activeItem: visAll[0],
        activePhotoId: "A3",
        photoFlags: d.photoFlags,
        showAllReviewed: true,
        totalCatalogPhotos: d.stats.totalPhotos,
        pendingCatalogPhotos: d.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "3 / 6",
      burstBadgeText: "· 4 similar (3/4)",
      progressPct: 67,
      position: 3,
      total: 6,
      burstPosition: 3,
      burstTotal: 4,
    });

    // Solo photo in reviewed mode has null burstBadgeText
    expect(
      computeTriageCounters({
        visibleItems: visAll,
        activeItem: visAll[2],
        activePhotoId: "S2",
        photoFlags: d.photoFlags,
        showAllReviewed: true,
        totalCatalogPhotos: d.stats.totalPhotos,
        pendingCatalogPhotos: d.stats.pendingPhotos,
      })
    ).toEqual({
      primaryText: "6 / 6",
      burstBadgeText: null,
      progressPct: 67,
      position: 6,
      total: 6,
      burstPosition: null,
      burstTotal: 0,
    });
  });

  it("clamps hairline progressPct safely between 0 and 100", () => {
    expect(
      computeTriageCounters({
        visibleItems: [],
        activeItem: null,
        activePhotoId: null,
        photoFlags: new Map(),
        showAllReviewed: false,
        totalCatalogPhotos: 0,
        pendingCatalogPhotos: 0,
      }).progressPct
    ).toBe(0);

    expect(
      computeTriageCounters({
        visibleItems: [],
        activeItem: null,
        activePhotoId: null,
        photoFlags: new Map(),
        showAllReviewed: false,
        totalCatalogPhotos: 5,
        pendingCatalogPhotos: 8,
      }).progressPct
    ).toBe(0);

    expect(
      computeTriageCounters({
        visibleItems: [],
        activeItem: null,
        activePhotoId: null,
        photoFlags: new Map(),
        showAllReviewed: false,
        totalCatalogPhotos: 5,
        pendingCatalogPhotos: -2,
      }).progressPct
    ).toBe(100);
  });
});
