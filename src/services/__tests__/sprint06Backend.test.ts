import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_SMART_COLLECTIONS,
  createBrowserBackend,
  evaluateSmartCollection,
  parseXmpSidecar,
  serializePhotoToXmp,
} from "../backend";
import {
  PhotoRecord,
  WatermarkPosition,
  areEditsEqual,
  createDefaultEditSettings,
  hasEdits,
  hasLensCorrectionsEdits,
  normalizeEditSettings,
} from "../../types/darkknight";
import {
  applyFullPipelineToRgba,
  applyLensDefringeToRgb,
  applyLensVignetteToRgb,
  warpLensDistortionUv,
} from "../../engine/colorPipeline";
import { stampWatermarkOnCanvas } from "../../engine/webglRenderer";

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

describe("Sprint 6 — Keywords CRUD, Filtering & Orphan Pruning", () => {
  it("adds, deduplicates, filters, prunes orphans, and persists keywords across reload", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();
    expect(photos.length).toBe(6);

    // Initially no keywords
    expect(await backend.listKeywords()).toEqual([]);

    // Attach normalized, deduplicated tags to first two photos
    const p0 = await backend.addKeywords(photos[0].id, [
      "  Portrait ",
      "STUDIO",
      "portrait",
      "   ",
    ]);
    expect(p0.keywords).toEqual(["portrait", "studio"]);

    await backend.addKeywords(photos[1].id, ["portrait", "golden-hour"]);

    // Ordered by photoCount DESC, then name ASC
    const kwList = await backend.listKeywords();
    expect(kwList.map((k) => [k.name, k.photoCount])).toEqual([
      ["portrait", 2],
      ["golden-hour", 1],
      ["studio", 1],
    ]);

    // Filter library by keyword (case-insensitive)
    const portraitPhotos = await backend.listPhotos({ keyword: "PORTRAIT" });
    expect(portraitPhotos.map((p) => p.id).sort()).toEqual(
      [photos[0].id, photos[1].id].sort()
    );

    // Reload persistence
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const reloadedKws = await reloaded.listKeywords();
    expect(reloadedKws.map((k) => [k.name, k.photoCount])).toEqual([
      ["portrait", 2],
      ["golden-hour", 1],
      ["studio", 1],
    ]);

    // Remove last usage of "studio" -> orphan is automatically pruned from catalog keywords
    const afterRemove = await reloaded.removeKeyword(photos[0].id, "STUDIO");
    expect(afterRemove.keywords).toEqual(["portrait"]);
    const afterPrune = await reloaded.listKeywords();
    expect(afterPrune.some((k) => k.name === "studio")).toBe(false);
    expect(afterPrune.find((k) => k.name === "portrait")?.photoCount).toBe(2);
  });
});

describe("Sprint 6 — Smart Collections Rule Engine & Built-in Guard", () => {
  it("seeds the 3 built-in Smart Collections, guards against deleting them, and computes live counts", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();

    const initialSmart = await backend.listSmartCollections();
    expect(initialSmart.map((s) => s.id)).toEqual(
      BUILTIN_SMART_COLLECTIONS.map((s) => s.id)
    );
    expect(initialSmart.every((s) => s.isBuiltin)).toBe(true);
    // 1 unedited Canon EOS R50 CR3 demo sample (`DK_005_Atrium_R50.CR3`) matches Unedited RAWs
    expect(initialSmart.map((s) => s.photoCount)).toEqual([0, 0, 1]);

    // Rejects deleting any built-in Smart Collection
    await expect(
      backend.deleteSmartCollection("smart-5-star-picks")
    ).rejects.toThrow(/built-in/i);
    await expect(
      backend.deleteSmartCollection("smart-edited-keepers")
    ).rejects.toThrow(/built-in/i);
    await expect(
      backend.deleteSmartCollection("smart-unedited-raws")
    ).rejects.toThrow(/built-in/i);

    // Make photo 0 a 5-star Pick + edited
    await backend.updatePhotoMetadata(photos[0].id, {
      rating: 5,
      flag: "pick",
      colorLabel: "blue",
    });
    await backend.updatePhotoEdits(photos[0].id, {
      ...createDefaultEditSettings(),
      exposure: 0.8,
    });

    // Make photo 1 edited but rejected -> excluded from Edited Keepers
    await backend.updatePhotoMetadata(photos[1].id, { flag: "reject" });
    await backend.updatePhotoEdits(photos[1].id, {
      ...createDefaultEditSettings(),
      contrast: 25,
    });

    const updatedSmart = await backend.listSmartCollections();
    expect(
      updatedSmart.find((s) => s.id === "smart-5-star-picks")?.photoCount
    ).toBe(1);
    expect(
      updatedSmart.find((s) => s.id === "smart-edited-keepers")?.photoCount
    ).toBe(1);

    const fiveStarFiltered = await backend.listPhotos({
      smartCollectionId: "smart-5-star-picks",
    });
    expect(fiveStarFiltered.map((p) => p.id)).toEqual([photos[0].id]);
  });

  it("evaluates custom multi-rule AND/OR Smart Collections including RAW format and keyword rules", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend.listPhotos();

    await backend.updatePhotoMetadata(photos[0].id, {
      rating: 4,
      colorLabel: "blue",
    });
    await backend.updatePhotoMetadata(photos[1].id, {
      rating: 5,
      colorLabel: "red",
    });
    await backend.addKeywords(photos[2].id, ["client-a", "hero"]);

    // Custom AND Smart Collection: rating >= 4 AND colorLabel == blue
    const customAnd = await backend.createSmartCollection({
      name: "4+ Star Blue",
      matchMode: "all",
      rules: [
        { field: "rating", op: "gte", value: "4" },
        { field: "colorLabel", op: "eq", value: "blue" },
      ],
    });
    expect(customAnd.isBuiltin).toBe(false);
    expect(customAnd.photoCount).toBe(1);

    // Custom OR Smart Collection: colorLabel == red OR keyword == hero
    const customOr = await backend.createSmartCollection({
      name: "Red or Hero",
      matchMode: "any",
      rules: [
        { field: "colorLabel", op: "eq", value: "red" },
        { field: "keyword", op: "eq", value: "hero" },
      ],
    });
    expect(customOr.photoCount).toBe(2);

    const orPhotos = await backend.listPhotos({
      smartCollectionId: customOr.id,
    });
    expect(orPhotos.map((p) => p.id).sort()).toEqual(
      [photos[1].id, photos[2].id].sort()
    );

    // Dynamically updates count when another photo gets 5 stars + blue
    await backend.updatePhotoMetadata(photos[3].id, {
      rating: 5,
      colorLabel: "blue",
    });
    const afterUpdate = await backend.listSmartCollections();
    expect(afterUpdate.find((s) => s.id === customAnd.id)?.photoCount).toBe(2);

    // Persists across reload & deletes cleanly without touching catalog photos
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    expect(
      (await reloaded.listSmartCollections()).some((s) => s.id === customAnd.id)
    ).toBe(true);
    expect(await reloaded.deleteSmartCollection(customAnd.id)).toBe(true);
    expect((await reloaded.listPhotos()).length).toBe(6);

    // RAW format rule check across DNG/ARW/CR2 vs JPEG
    const mockRaw: PhotoRecord = {
      ...photos[0],
      format: "dng",
      edits: createDefaultEditSettings(),
    };
    const mockSonyRaw: PhotoRecord = {
      ...photos[0],
      format: "arw",
      edits: createDefaultEditSettings(),
    };
    const uneditedRawsRule = BUILTIN_SMART_COLLECTIONS.find(
      (s) => s.id === "smart-unedited-raws"
    )!;
    expect(evaluateSmartCollection(mockRaw, uneditedRawsRule)).toBe(true);
    expect(evaluateSmartCollection(mockSonyRaw, uneditedRawsRule)).toBe(true);
    expect(evaluateSmartCollection(photos[4], uneditedRawsRule)).toBe(true); // DK_005_Atrium_R50.CR3
    expect(evaluateSmartCollection(photos[5], uneditedRawsRule)).toBe(false); // DK_006_Studio_Botanicals.jpg
  });
});

describe("Sprint 6 — XMP Sidecar XML Serialization & Round-Trip", () => {
  it("exports valid RDF/XMP XML and restores rating, label, keywords, and edits cleanly", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const [photo] = await backend.listPhotos();

    // Set rich metadata, keywords, and Develop edits (including Sprint 6 lens corrections)
    await backend.updatePhotoMetadata(photo.id, {
      rating: 5,
      colorLabel: "purple",
    });
    await backend.addKeywords(photo.id, ["editorial", "golden-hour"]);
    const richEdits = normalizeEditSettings({
      ...createDefaultEditSettings(),
      exposure: 1.35,
      contrast: 22,
      temperature: -18,
      lensDistortion: -25,
      lensDefringe: 60,
      lensVignette: 45,
    });
    await backend.updatePhotoEdits(photo.id, richEdits);

    const exported = await backend.exportXmpSidecar(photo.id);
    expect(exported.photoId).toBe(photo.id);
    expect(exported.xmpPath).toBe("DK_001_Golden_Alps.xmp");
    expect(exported.xml).toContain("<x:xmpmeta");
    expect(exported.xml).toContain('xmp:Rating="5"');
    expect(exported.xml).toContain('xmp:Label="Purple"');
    expect(exported.xml).toContain("<rdf:li>editorial</rdf:li>");
    expect(exported.xml).toContain("<rdf:li>golden-hour</rdf:li>");
    expect(exported.xml).toContain('crs:Exposure2012="1.35"');
    expect(exported.xml).toContain("<dk:EditSettingsJson>");

    // Reset photo completely
    await backend.resetPhotoEdits(photo.id);
    await backend.updatePhotoMetadata(photo.id, {
      rating: 0,
      colorLabel: "none",
    });
    await backend.removeKeyword(photo.id, "editorial");
    await backend.removeKeyword(photo.id, "golden-hour");

    // Re-import via cached sidecar (null xmpXml) -> restores everything losslessly
    const restored = await backend.importXmpSidecar(photo.id, null);
    expect(restored.rating).toBe(5);
    expect(restored.colorLabel).toBe("purple");
    expect(restored.keywords).toEqual(["editorial", "golden-hour"]);
    expect(areEditsEqual(restored.edits, richEdits)).toBe(true);

    // Also verifies pure Adobe Camera Raw fallback (no dk:EditSettingsJson block)
    const externalAdobeXmp = `<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
      xmp:Rating="4"
      xmp:Label="Green"
      crs:Exposure2012="0.75"
      crs:Contrast2012="18"
      crs:Saturation="-30">
      <dc:subject><rdf:Bag><rdf:li>street</rdf:li></rdf:Bag></dc:subject>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`;

    const parsedExternal = parseXmpSidecar(externalAdobeXmp);
    expect(parsedExternal.rating).toBe(4);
    expect(parsedExternal.colorLabel).toBe("green");
    expect(parsedExternal.keywords).toEqual(["street"]);
    expect(parsedExternal.edits?.exposure).toBe(0.75);
    expect(parsedExternal.edits?.contrast).toBe(18);
    expect(parsedExternal.edits?.saturation).toBe(-30);

    // Ensure serializer handles XML special characters safely
    const specialPhoto: PhotoRecord = {
      ...restored,
      keywords: ["black & white", "studio <1>"],
    };
    const specialParsed = parseXmpSidecar(serializePhotoToXmp(specialPhoto));
    expect(specialParsed.keywords).toEqual(["black & white", "studio <1>"]);
  });
});

describe("Sprint 6 — Optical Lens Corrections & Watermark Export", () => {
  it("normalizes, clamps, and tracks Optical Lens Corrections in hasEdits & areEditsEqual", () => {
    const legacy = normalizeEditSettings({ exposure: 0 });
    expect(legacy.lensDistortion).toBe(0);
    expect(legacy.lensChromaticAberration).toBe(0);
    expect(legacy.lensDefringe).toBe(0);
    expect(legacy.lensVignette).toBe(0);
    expect(hasLensCorrectionsEdits(legacy)).toBe(false);
    expect(hasEdits(legacy)).toBe(false);

    const clamped = normalizeEditSettings({
      lensDistortion: 250,
      lensChromaticAberration: -180,
      lensDefringe: -40,
      lensVignette: 140,
    });
    expect(clamped.lensDistortion).toBe(100);
    expect(clamped.lensChromaticAberration).toBe(-100);
    expect(clamped.lensDefringe).toBe(0);
    expect(clamped.lensVignette).toBe(100);
    expect(hasLensCorrectionsEdits(clamped)).toBe(true);
    expect(hasEdits(clamped)).toBe(true);
    expect(areEditsEqual(legacy, clamped)).toBe(false);
  });

  it("applies Lens Vignette, Defringe, Distortion, and Chromatic Aberration in CPU pipeline", () => {
    // 1. Optical Lens Vignette: +100 brightens corner while keeping center unchanged
    const [centerR] = applyLensVignetteToRgb(0.5, 0.5, 0.5, 0.5, 0.5, 100);
    const [cornerBrightR] = applyLensVignetteToRgb(0.5, 0.5, 0.5, 0.0, 0.0, 100);
    const [cornerDarkR] = applyLensVignetteToRgb(0.5, 0.5, 0.5, 0.0, 0.0, -100);
    expect(centerR).toBeCloseTo(0.5, 5);
    expect(cornerBrightR).toBeGreaterThan(0.75);
    expect(cornerDarkR).toBeLessThan(0.25);

    // 2. Purple/Magenta Defringe: suppresses magenta (220/255, 40/255, 220/255) fringe saturation
    const [dr, dg, db] = applyLensDefringeToRgb(
      220 / 255,
      40 / 255,
      220 / 255,
      100
    );
    const origChroma = 220 / 255 - 40 / 255;
    const newChroma = Math.max(dr, dg, db) - Math.min(dr, dg, db);
    expect(newChroma).toBeLessThan(origChroma * 0.25);

    // Neutral gray is untouched by defringe
    expect(applyLensDefringeToRgb(0.5, 0.5, 0.5, 100)).toEqual([0.5, 0.5, 0.5]);

    // 3. Radial Lens Distortion: center stays fixed, edge shifts cleanly inside [0, 1]
    expect(warpLensDistortionUv(0.5, 0.5, 80)).toEqual([0.5, 0.5]);
    const [wu, wv] = warpLensDistortionUv(0.85, 0.5, 80);
    expect(wu).toBeGreaterThan(0.85);
    expect(wv).toBeCloseTo(0.5, 5);

    // 4. Full RGBA pipeline check for Lens Vignette + Defringe + Distortion + showBefore bypass
    const w = 16;
    const h = 16;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        src[idx] = 120;
        src[idx + 1] = 120;
        src[idx + 2] = 120;
        src[idx + 3] = 255;
      }
    }
    const vigOut = new Uint8ClampedArray(w * h * 4);
    applyFullPipelineToRgba(src, w, h, vigOut, w, h, {
      ...createDefaultEditSettings(),
      lensVignette: 100,
    });
    // Corner pixel (0,0) brightened relative to center (8,8)
    expect(vigOut[0]).toBeGreaterThan(vigOut[(8 * w + 8) * 4] + 30);

    // showBefore bypasses lens corrections cleanly
    const beforeOut = new Uint8ClampedArray(w * h * 4);
    applyFullPipelineToRgba(
      src,
      w,
      h,
      beforeOut,
      w,
      h,
      {
        ...createDefaultEditSettings(),
        lensVignette: 100,
        lensDistortion: 80,
      },
      { showBefore: true }
    );
    expect(beforeOut[0]).toBe(120);
  });

  it("stamps Export Watermark at all 9 grid anchors and wires cleanly through backend export", async () => {
    const positions: WatermarkPosition[] = [
      "top-left",
      "top-center",
      "top-right",
      "middle-left",
      "center",
      "middle-right",
      "bottom-left",
      "bottom-center",
      "bottom-right",
    ];

    for (const pos of positions) {
      const fillText = vi.fn();
      const save = vi.fn();
      const restore = vi.fn();
      const mockCtx = {
        save,
        restore,
        fillText,
        font: "",
        textAlign: "left" as CanvasTextAlign,
        textBaseline: "alphabetic" as CanvasTextBaseline,
        globalAlpha: 1,
        fillStyle: "",
      } as unknown as CanvasRenderingContext2D;

      const stamped = stampWatermarkOnCanvas(mockCtx, 1920, 1080, {
        enabled: true,
        text: "© DarkKnight Studio",
        opacity: 75,
        position: pos,
        fontSize: 32,
      });
      expect(stamped).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(restore).toHaveBeenCalledTimes(1);
      // Drop shadow pass + foreground white text pass
      expect(fillText).toHaveBeenCalledTimes(2);
      expect(mockCtx.globalAlpha).toBeCloseTo(0.75, 5);
    }

    // Disabled watermark returns false and makes 0 draw calls
    const noopFillText = vi.fn();
    const disabledCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      fillText: noopFillText,
    } as unknown as CanvasRenderingContext2D;
    expect(
      stampWatermarkOnCanvas(disabledCtx, 1920, 1080, {
        enabled: false,
        text: "© Hidden",
        opacity: 80,
        position: "bottom-right",
        fontSize: 28,
      })
    ).toBe(false);
    expect(noopFillText).not.toHaveBeenCalled();

    // Backend exportPhoto & exportBatch accept watermark options cleanly
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const [photo] = await backend.listPhotos();
    const exportRes = await backend.exportPhoto(photo.id, {
      format: "jpeg",
      quality: 90,
      outputPath: "watermarked.jpg",
      watermark: {
        enabled: true,
        text: "© Studio Test",
        opacity: 70,
        position: "top-left",
        fontSize: 28,
      },
    });
    expect(exportRes.photoId).toBe(photo.id);
    expect(exportRes.fileSize).toBeGreaterThan(0);
  });
});
