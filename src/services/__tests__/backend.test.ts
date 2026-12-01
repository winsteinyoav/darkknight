import { describe, expect, it } from "vitest";
import { createBrowserBackend } from "../backend";
import { createDefaultEditSettings } from "../../types/darkknight";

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

describe("Browser BackendService", () => {
  it("auto-seeds 6 demo photos on first launch ordered by capturedAt DESC", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });

    expect(backend.isDesktopRuntime()).toBe(false);

    const photos = await backend.listPhotos();
    expect(photos.length).toBe(6);
    expect(photos[0].fileName).toBe("DK_001_Golden_Alps.jpg");
    expect(photos[0].exif.cameraModel).toBe("ILCE-7M4");
    expect(photos[0].edits).toEqual(createDefaultEditSettings());
  });

  it("updates metadata, filters accurately, and persists across reloads", async () => {
    const storage = new MemoryStorage();
    const backend1 = createBrowserBackend({ storage, autoSeed: true });
    const photos = await backend1.listPhotos();
    const first = photos[0];
    const second = photos[1];

    const updated1 = await backend1.updatePhotoMetadata(first.id, {
      rating: 5,
      flag: "pick",
      colorLabel: "red",
    });
    expect(updated1.rating).toBe(5);
    expect(updated1.flag).toBe("pick");
    expect(updated1.colorLabel).toBe("red");

    // Rating clamps to 0..5
    const updated2 = await backend1.updatePhotoMetadata(second.id, {
      rating: 99,
      flag: "reject",
      colorLabel: "blue",
    });
    expect(updated2.rating).toBe(5);
    expect(updated2.flag).toBe("reject");

    // Filter checks
    const picked = await backend1.listPhotos({ flag: "pick" });
    expect(picked.map((p) => p.id)).toEqual([first.id]);

    const rated4Plus = await backend1.listPhotos({ minRating: 4 });
    expect(rated4Plus.length).toBe(2);

    const redOnly = await backend1.listPhotos({ colorLabel: "red" });
    expect(redOnly.map((p) => p.id)).toEqual([first.id]);

    const searchShibuya = await backend1.listPhotos({ searchQuery: "shibuya" });
    expect(searchShibuya.map((p) => p.id)).toEqual([second.id]);

    // Simulate reload with a fresh backend sharing the same storage
    const backend2 = createBrowserBackend({ storage, autoSeed: true });
    const reloaded = await backend2.listPhotos();
    const reloadedFirst = reloaded.find((p) => p.id === first.id)!;
    expect(reloadedFirst.rating).toBe(5);
    expect(reloadedFirst.flag).toBe("pick");
    expect(reloadedFirst.colorLabel).toBe("red");
  });

  it("persists non-destructive edits, clamps values, and resets cleanly", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const [photo] = await backend.listPhotos();

    const edited = await backend.updatePhotoEdits(photo.id, {
      ...createDefaultEditSettings(),
      exposure: 2.5,
      saturation: -100,
      temperature: 999,
    });

    expect(edited.edits.exposure).toBe(2.5);
    expect(edited.edits.saturation).toBe(-100);
    expect(edited.edits.temperature).toBe(100);

    // Reload and verify edit persistence
    const reloadedBackend = createBrowserBackend({ storage, autoSeed: true });
    const [reloaded] = await reloadedBackend.listPhotos();
    expect(reloaded.edits.exposure).toBe(2.5);
    expect(reloaded.edits.saturation).toBe(-100);

    // Reset all edits
    const reset = await reloadedBackend.resetPhotoEdits(photo.id);
    expect(reset.edits).toEqual(createDefaultEditSettings());
  });

  it("removes photos from catalog persistently and allows re-loading demo gallery without duplicates", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const initial = await backend.listPhotos();
    expect(initial.length).toBe(6);

    const deleted = await backend.deletePhotoFromCatalog(initial[0].id);
    expect(deleted).toBe(true);
    expect(await backend.deletePhotoFromCatalog("non-existent-id")).toBe(false);

    // Verify stays deleted on reload
    const backend2 = createBrowserBackend({ storage, autoSeed: true });
    const afterReload = await backend2.listPhotos();
    expect(afterReload.length).toBe(5);

    // Re-load demo gallery restores only the 1 missing photo
    const loadResult = await backend2.loadDemoGallery();
    expect(loadResult.importedCount).toBe(1);
    expect(loadResult.skippedCount).toBe(5);
    expect((await backend2.listPhotos()).length).toBe(6);
  });

  it("sorts null capturedAt using importedAt fallback (COALESCE parity with Rust)", async () => {
    const storage = new MemoryStorage();
    const base = {
      folderPath: "test",
      width: 100,
      height: 100,
      fileSize: 1000,
      format: "jpeg",
      rating: 0,
      flag: "none",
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
      edits: createDefaultEditSettings(),
    };
    storage.setItem(
      "darkknight_catalog_v1",
      JSON.stringify([
        {
          ...base,
          id: "older-captured",
          filePath: "/older.jpg",
          fileName: "older.jpg",
          capturedAt: "2025-01-01T00:00:00.000Z",
          importedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          ...base,
          id: "null-captured-recent-import",
          filePath: "/recent.jpg",
          fileName: "recent.jpg",
          capturedAt: null,
          importedAt: "2026-06-01T00:00:00.000Z",
        },
      ])
    );
    storage.setItem("darkknight_seeded_v1", "true");

    const backend = createBrowserBackend({ storage, autoSeed: true });
    const list = await backend.listPhotos();
    expect(list.map((p) => p.id)).toEqual([
      "null-captured-recent-import",
      "older-captured",
    ]);
  });

  it("seeds 8 built-in presets, supports user preset CRUD, and protects built-ins from deletion", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });

    const initialPresets = await backend.listPresets();
    expect(initialPresets.length).toBe(8);
    expect(initialPresets.every((p) => p.isBuiltin)).toBe(true);
    expect(initialPresets.some((p) => p.id === "builtin-trix-mono")).toBe(true);

    // Rejects deleting built-in preset
    await expect(backend.deletePreset("builtin-trix-mono")).rejects.toThrow(
      /built-in/i
    );

    // Rejects blank preset name
    await expect(
      backend.createPreset({ name: "   ", edits: createDefaultEditSettings() })
    ).rejects.toThrow();

    // Creates custom preset with clamped edits and persists across reload
    const created = await backend.createPreset({
      name: "  My Moody Look  ",
      edits: {
        ...createDefaultEditSettings(),
        exposure: 9.0,
        contrast: 35,
      },
    });
    expect(created.name).toBe("My Moody Look");
    expect(created.category).toBe("User");
    expect(created.isBuiltin).toBe(false);
    expect(created.edits.exposure).toBe(5);
    expect(created.edits.contrast).toBe(35);

    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const afterReload = await reloaded.listPresets();
    expect(afterReload.length).toBe(9);
    expect(afterReload.some((p) => p.id === created.id)).toBe(true);

    // Delete custom preset persists
    expect(await reloaded.deletePreset(created.id)).toBe(true);
    expect(await reloaded.deletePreset("missing-id")).toBe(false);

    const afterDelete = await createBrowserBackend({
      storage,
      autoSeed: true,
    }).listPresets();
    expect(afterDelete.length).toBe(8);
  });

  it("supports per-photo snapshots CRUD, reload persistence, and cascade delete on photo removal", async () => {
    const storage = new MemoryStorage();
    const backend = createBrowserBackend({ storage, autoSeed: true });
    const [photoA, photoB] = await backend.listPhotos();

    const snapA = await backend.createSnapshot({
      photoId: photoA.id,
      name: "Warm Cut",
      edits: { ...createDefaultEditSettings(), temperature: 32, exposure: 0.5 },
    });
    const snapB = await backend.createSnapshot({
      photoId: photoB.id,
      name: "Mono Study",
      edits: { ...createDefaultEditSettings(), saturation: -100 },
    });

    expect((await backend.listSnapshots(photoA.id)).map((s) => s.id)).toEqual([
      snapA.id,
    ]);
    expect((await backend.listSnapshots(photoB.id)).map((s) => s.id)).toEqual([
      snapB.id,
    ]);

    // Reload persistence
    const reloaded = createBrowserBackend({ storage, autoSeed: true });
    const reloadedSnapsA = await reloaded.listSnapshots(photoA.id);
    expect(reloadedSnapsA.length).toBe(1);
    expect(reloadedSnapsA[0].name).toBe("Warm Cut");
    expect(reloadedSnapsA[0].edits.temperature).toBe(32);

    // Delete individual snapshot
    expect(await reloaded.deleteSnapshot(snapB.id)).toBe(true);
    expect(await reloaded.listSnapshots(photoB.id)).toEqual([]);

    // Deleting photoA cascades its snapshots
    expect(await reloaded.deletePhotoFromCatalog(photoA.id)).toBe(true);
    expect(await reloaded.listSnapshots(photoA.id)).toEqual([]);
  });
});
