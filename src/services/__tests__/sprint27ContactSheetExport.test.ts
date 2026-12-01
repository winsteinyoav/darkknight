// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createBrowserBackend } from "../backend";

describe("ARCH-072: Browser Contact Sheet Canvas Export", () => {
  it("exports a Browser Contact Sheet via BackendService cleanly", async () => {
    const backend = createBrowserBackend({ storage: null, autoSeed: true });
    const photos = await backend.listPhotos();
    const res = await backend.exportContactSheet({
      photoIds: photos.slice(0, 4).map((p) => p.id),
      grid: "2x2",
      paper: "square",
      theme: "dark",
      title: "Client Proof",
      showFilenames: true,
      showRatings: true,
      format: "jpeg",
      quality: 90,
    });
    expect(res.width).toBe(1600);
    expect(res.height).toBe(1600);
    expect(res.photoCount).toBe(4);
    expect(res.fileSize).toBeGreaterThan(0);
    expect(res.format).toBe("jpeg");
  });
});
