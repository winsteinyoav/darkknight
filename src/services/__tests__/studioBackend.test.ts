import { describe, expect, it } from "vitest";
import {
  createBrowserBackend,
  formatBatchExportFilename,
} from "../backend";
import {
  createDefaultEditSettings,
  hasColorGradingEdits,
  hasDetailGrainEdits,
  hasEdits,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  computeNextSelection,
  pickInitialCompareCandidate,
  stepCompareCandidate,
} from "../../store/useDarkKnightStore";
import {
  applyEditSettingsToRgb,
  applyFullPipelineToRgba,
  applyGrainToRgb,
  applySplitToningToRgb,
} from "../../engine/colorPipeline";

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

describe("Sprint 4 — Virtual Copies & Collections Backend", () => {
  it("creates independent Virtual Copies with root master resolution, auto-naming, and reload persistence", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const initial = await backend.listPhotos();
    expect(initial.length).toBe(6);

    const master = initial[0];
    await backend.updatePhotoEdits(master.id, {
      ...createDefaultEditSettings(),
      exposure: 0.75,
      temperature: 12,
    });

    // Create Copy 1 from master
    const copy1 = await backend.createVirtualCopy(master.id);
    expect(copy1.id).not.toBe(master.id);
    expect(copy1.isVirtualCopy).toBe(true);
    expect(copy1.parentPhotoId).toBe(master.id);
    expect(copy1.copyName).toBe("Copy 1");
    expect(copy1.filePath).toBe(master.filePath);
    expect(copy1.edits.exposure).toBe(0.75);
    expect(copy1.edits.temperature).toBe(12);

    // Copying a virtual copy resolves root master and increments copyName to Copy 2
    const copy2 = await backend.createVirtualCopy(copy1.id);
    expect(copy2.parentPhotoId).toBe(master.id);
    expect(copy2.copyName).toBe("Copy 2");

    // Custom copyName support
    const bwPrint = await backend.createVirtualCopy(master.id, "B&W Print");
    expect(bwPrint.copyName).toBe("B&W Print");
    expect(bwPrint.parentPhotoId).toBe(master.id);

    // Editing & rating virtual copy leaves master completely untouched
    await backend.updatePhotoEdits(copy1.id, {
      ...createDefaultEditSettings(),
      saturation: -100,
      contrast: 45,
    });
    await backend.updatePhotoMetadata(copy1.id, { rating: 5, flag: "pick" });

    // Demo thumbnail & preview resolve cleanly for Virtual Copies
    const thumb = await backend.getPhotoThumbnail(copy1.id);
    expect(thumb.photoId).toBe(copy1.id);
    expect(thumb.dataUrl.length).toBeGreaterThan(20);

    // Simulate page reload
    const reloadedBackend = createBrowserBackend({ storage, autoSeed: true });
    const reloadedPhotos = await reloadedBackend.listPhotos();
    expect(reloadedPhotos.length).toBe(9);

    const reloadedMaster = reloadedPhotos.find((p) => p.id === master.id)!;
    const reloadedCopy1 = reloadedPhotos.find((p) => p.id === copy1.id)!;

    expect(reloadedMaster.isVirtualCopy).toBe(false);
    expect(reloadedMaster.edits.exposure).toBe(0.75);
    expect(reloadedMaster.edits.saturation).toBe(0);
    expect(reloadedMaster.rating).toBe(0);

    expect(reloadedCopy1.isVirtualCopy).toBe(true);
    expect(reloadedCopy1.edits.saturation).toBe(-100);
    expect(reloadedCopy1.edits.contrast).toBe(45);
    expect(reloadedCopy1.rating).toBe(5);
    expect(reloadedCopy1.flag).toBe("pick");

    // Deleting a virtual copy preserves the master
    expect(await reloadedBackend.deletePhotoFromCatalog(copy1.id)).toBe(true);
    const afterDelete = await reloadedBackend.listPhotos();
    expect(afterDelete.some((p) => p.id === master.id)).toBe(true);
    expect(afterDelete.some((p) => p.id === copy1.id)).toBe(false);
  });

  it("supports Collections CRUD, filtering, cascade cleanup on photo delete, and reload persistence", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();

    // Rejects empty name
    await expect(backend.createCollection({ name: "   " })).rejects.toThrow();

    const colB = await backend.createCollection({ name: "  Portfolio Selects  " });
    const colA = await backend.createCollection({ name: "Client Delivery" });

    expect(colB.name).toBe("Portfolio Selects");
    expect(colB.photoCount).toBe(0);

    // Ordered alphabetically by name ASC
    const listed = await backend.listCollections();
    expect(listed.map((c) => c.name)).toEqual([
      "Client Delivery",
      "Portfolio Selects",
    ]);

    // Add photos with duplicate IDs (deduplicated)
    const updated = await backend.addToCollection({
      collectionId: colB.id,
      photoIds: [photos[0].id, photos[1].id, photos[0].id],
    });
    expect(updated.photoCount).toBe(2);

    // Filter listPhotos by collectionId
    const inPortfolio = await backend.listPhotos({ collectionId: colB.id });
    expect(inPortfolio.map((p) => p.id)).toEqual([photos[0].id, photos[1].id]);

    // Reload persistence
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const reloadedCols = await reloaded.listCollections();
    const reloadedPortfolio = reloadedCols.find((c) => c.id === colB.id)!;
    expect(reloadedPortfolio.photoCount).toBe(2);

    // Remove one photo from collection (does not delete photo from catalog)
    const afterRemove = await reloaded.removeFromCollection({
      collectionId: colB.id,
      photoIds: [photos[1].id],
    });
    expect(afterRemove.photoCount).toBe(1);
    expect((await reloaded.listPhotos()).length).toBe(6);

    // Deleting a photo from catalog cascades collection membership count
    expect(await reloaded.deletePhotoFromCatalog(photos[0].id)).toBe(true);
    const colsAfterPhotoDelete = await reloaded.listCollections();
    expect(colsAfterPhotoDelete.find((c) => c.id === colB.id)!.photoCount).toBe(0);

    // Deleting a collection NEVER deletes catalog photos
    await reloaded.addToCollection({
      collectionId: colA.id,
      photoIds: [photos[2].id, photos[3].id],
    });
    expect(await reloaded.deleteCollection(colA.id)).toBe(true);
    expect(await reloaded.deleteCollection("missing-col")).toBe(false);
    expect((await reloaded.listPhotos()).length).toBe(5);
    expect((await reloaded.listCollections()).length).toBe(1);
  });

  it("exports batches with naming templates, WebP support, and maxEdge downscaling without upscaling", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();

    const formatted = formatBatchExportFilename(
      photos[0],
      "{date}_{seq}_{original}",
      1,
      "webp"
    );
    expect(formatted).toBe("20260918_001_DK_001_Golden_Alps.webp");

    const result = await backend.exportBatch({
      photoIds: [photos[0].id, photos[1].id, photos[2].id],
      outputDir: "ClientExports",
      format: "webp",
      quality: 88,
      maxEdge: 600,
      namingTemplate: "{date}_{seq}_{original}",
    });

    expect(result.totalCount).toBe(3);
    expect(result.succeededCount).toBe(3);
    expect(result.failedCount).toBe(0);
    expect(result.items[0].fileName).toBe("20260918_001_DK_001_Golden_Alps.webp");
    expect(Math.max(result.items[0].width, result.items[0].height)).toBe(600);
    expect(result.items[1].fileName).toBe("20260914_002_DK_002_Neon_Shibuya.webp");
    expect(Math.max(result.items[1].width, result.items[1].height)).toBe(600);

    // Never upscales beyond natural resolution
    const noUpscale = await backend.exportBatch({
      photoIds: [photos[0].id],
      outputDir: "ClientExports",
      format: "png",
      quality: 100,
      maxEdge: 8000,
      namingTemplate: "{original}_full",
    });
    expect(noUpscale.items[0].width).toBe(photos[0].width);
    expect(noUpscale.items[0].height).toBe(photos[0].height);
  });
});

describe("Sprint 4 — Multi-Select & Compare View State Helpers", () => {
  const ordered = ["p1", "p2", "p3", "p4", "p5"];

  it("handles plain click, Ctrl/Cmd+Click toggle, and Shift+Click contiguous range", () => {
    // Plain click on p2
    const s1 = computeNextSelection(
      ordered,
      { selectedPhotoId: "p1", selectedPhotoIds: ["p1"], anchorPhotoId: "p1" },
      "p2"
    );
    expect(s1).toEqual({
      selectedPhotoId: "p2",
      selectedPhotoIds: ["p2"],
      anchorPhotoId: "p2",
    });

    // Ctrl+Click adds p4
    const s2 = computeNextSelection(ordered, s1, "p4", { ctrlKey: true });
    expect(s2.selectedPhotoIds).toEqual(["p2", "p4"]);
    expect(s2.selectedPhotoId).toBe("p4");

    // Ctrl+Click toggles off p4 -> returns primary to p2
    const s3 = computeNextSelection(ordered, s2, "p4", { ctrlKey: true });
    expect(s3.selectedPhotoIds).toEqual(["p2"]);
    expect(s3.selectedPhotoId).toBe("p2");

    // Shift+Click from anchor p2 to p5 -> selects p2..p5
    const s4 = computeNextSelection(ordered, s3, "p5", { shiftKey: true });
    expect(s4.selectedPhotoIds).toEqual(["p2", "p3", "p4", "p5"]);
    expect(s4.anchorPhotoId).toBe("p2");

    // Shift+Click backward from anchor p2 to p1 -> selects p1..p2
    const s5 = computeNextSelection(ordered, s4, "p1", { shiftKey: true });
    expect(s5.selectedPhotoIds).toEqual(["p1", "p2"]);
    expect(s5.anchorPhotoId).toBe("p2");

    // Plain click collapses back to single selection
    const s6 = computeNextSelection(ordered, s5, "p3");
    expect(s6.selectedPhotoIds).toEqual(["p3"]);
  });

  it("picks and cycles Compare View candidate without ever colliding with locked Select", () => {
    // Uses second multi-selected photo when >= 2 selected
    expect(
      pickInitialCompareCandidate(ordered, "p1", ["p1", "p4"], null)
    ).toBe("p4");

    // Otherwise picks next photo after Select
    expect(pickInitialCompareCandidate(ordered, "p2", ["p2"], null)).toBe("p3");

    // Stepping skips locked Select ("p2") seamlessly
    expect(stepCompareCandidate(ordered, "p2", "p1", 1)).toBe("p3");
    expect(stepCompareCandidate(ordered, "p2", "p3", -1)).toBe("p1");
    expect(stepCompareCandidate(ordered, "p2", "p5", 1)).toBe("p1");
  });
});

describe("Sprint 4 — Split Toning, Sharpness & Deterministic Film Grain Math", () => {
  it("clamps and upgrades Sprint 4 EditSettings fields cleanly", () => {
    const normalized = normalizeEditSettings({
      splitHighlightHue: 450,
      splitHighlightSat: 150,
      splitShadowHue: -20,
      splitShadowSat: -10,
      splitBalance: 200,
      sharpness: 180,
      grainAmount: 140,
    });
    expect(normalized.splitHighlightHue).toBe(360);
    expect(normalized.splitHighlightSat).toBe(100);
    expect(normalized.splitShadowHue).toBe(0);
    expect(normalized.splitShadowSat).toBe(0);
    expect(normalized.splitBalance).toBe(100);
    expect(normalized.sharpness).toBe(100);
    expect(normalized.grainAmount).toBe(100);
    expect(hasColorGradingEdits(normalized)).toBe(true);
    expect(hasDetailGrainEdits(normalized)).toBe(true);
    expect(hasEdits(normalized)).toBe(true);

    const defaults = createDefaultEditSettings();
    expect(hasColorGradingEdits(defaults)).toBe(false);
    expect(hasDetailGrainEdits(defaults)).toBe(false);
  });

  it("shifts highlights warmer and shadows cooler under Split Toning while acting as identity at 0 sat", () => {
    // Identity when saturations are 0
    expect(applySplitToningToRgb(0.5, 0.4, 0.3, 40, 0, 220, 0, 0)).toEqual([
      0.5, 0.4, 0.3,
    ]);

    // Warm highlights (40 deg) on bright neutral gray (0.85)
    const [hiR, , hiB] = applySplitToningToRgb(0.85, 0.85, 0.85, 40, 85, 220, 85, 0);
    expect(hiR).toBeGreaterThan(hiB + 0.03);

    // Cool shadows (220 deg) on dark neutral gray (0.18)
    const [shR, , shB] = applySplitToningToRgb(0.18, 0.18, 0.18, 40, 85, 220, 85, 0);
    expect(shB).toBeGreaterThan(shR + 0.015);

    // Single-pixel full pipeline invokes Split Toning automatically
    const [pipeR, , pipeB] = applyEditSettingsToRgb(0.85, 0.85, 0.85, {
      ...createDefaultEditSettings(),
      splitHighlightHue: 40,
      splitHighlightSat: 85,
    });
    expect(pipeR).toBeGreaterThan(pipeB);
  });

  it("applies deterministic organic film grain and unsharp-mask sharpness in RGBA pipeline", () => {
    // Deterministic per pixel coordinate
    const g1 = applyGrainToRgb(0.5, 0.5, 0.5, 17, 42, 90);
    const g2 = applyGrainToRgb(0.5, 0.5, 0.5, 17, 42, 90);
    expect(g1).toEqual(g2);

    // 0 grainAmount is exact identity
    expect(applyGrainToRgb(0.5, 0.5, 0.5, 17, 42, 0)).toEqual([0.5, 0.5, 0.5]);

    // Full RGBA pipeline: sharpness boosts step edge contrast, grain alters uniform gray
    const w = 8;
    const h = 8;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const v = x < 4 ? 90 : 170;
        src[idx] = v;
        src[idx + 1] = v;
        src[idx + 2] = v;
        src[idx + 3] = 255;
      }
    }

    const sharpDst = new Uint8ClampedArray(w * h * 4);
    applyFullPipelineToRgba(src, w, h, sharpDst, w, h, {
      ...createDefaultEditSettings(),
      sharpness: 80,
    });
    // Left side of edge (x=3) should darken, right side (x=4) should brighten
    const edgeLeft = sharpDst[(4 * w + 3) * 4];
    const edgeRight = sharpDst[(4 * w + 4) * 4];
    expect(edgeLeft).toBeLessThan(90);
    expect(edgeRight).toBeGreaterThan(170);

    // Uniform mid-gray + grainAmount = 90 produces measurable pixel variation
    const gray = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < gray.length; i += 4) {
      gray[i] = 128;
      gray[i + 1] = 128;
      gray[i + 2] = 128;
      gray[i + 3] = 255;
    }
    const grainDst = new Uint8ClampedArray(w * h * 4);
    applyFullPipelineToRgba(gray, w, h, grainDst, w, h, {
      ...createDefaultEditSettings(),
      grainAmount: 90,
    });
    let changedCount = 0;
    for (let i = 0; i < grainDst.length; i += 4) {
      if (grainDst[i] !== 128) changedCount++;
    }
    expect(changedCount).toBeGreaterThan(w * h * 0.5);
  });
});
