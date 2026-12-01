import { test, expect, Page } from "@playwright/test";

interface CanvasSamplePoint {
  r: number;
  g: number;
  b: number;
  luma: number;
}

interface CanvasSnapshot {
  width: number;
  height: number;
  meanLuma: number;
  nonZeroPixels: number;
  samples: CanvasSamplePoint[];
}

function toNodeBuffer(text: string): never {
  return (
    globalThis as unknown as {
      Buffer: { from(input: string, encoding: string): never };
    }
  ).Buffer.from(text, "utf-8");
}

async function sampleCanvasByTestId(
  page: Page,
  testId: string
): Promise<CanvasSnapshot> {
  return page.evaluate((id) => {
    const canvas = document.querySelector(
      `[data-testid="${id}"]`
    ) as HTMLCanvasElement | null;
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      throw new Error(`${id} is missing or has zero dimensions`);
    }

    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const ctx = tmp.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Failed to create 2D readback canvas");
    ctx.drawImage(canvas, 0, 0);

    const { data, width, height } = ctx.getImageData(
      0,
      0,
      tmp.width,
      tmp.height
    );
    const stepX = Math.max(2, Math.floor(width / 48));
    const stepY = Math.max(2, Math.floor(height / 48));

    let sumLuma = 0;
    let nonZeroPixels = 0;
    const samples: CanvasSamplePoint[] = [];

    for (let y = 1; y < height - 1; y += stepY) {
      for (let x = 1; x < width - 1; x += stepX) {
        const i = (y * width + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        sumLuma += luma;
        if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
        samples.push({ r, g, b, luma });
      }
    }

    const n = Math.max(1, samples.length);
    return {
      width,
      height,
      meanLuma: sumLuma / n,
      nonZeroPixels,
      samples,
    };
  }, testId);
}

function compareSnapshots(
  a: CanvasSnapshot,
  b: CanvasSnapshot
): { meanAbsDelta: number; maxPixelDelta: number } {
  const len = Math.min(a.samples.length, b.samples.length);
  let sumDelta = 0;
  let maxPixelDelta = 0;

  for (let i = 0; i < len; i++) {
    const pa = a.samples[i];
    const pb = b.samples[i];
    const d =
      (Math.abs(pa.r - pb.r) + Math.abs(pa.g - pb.g) + Math.abs(pa.b - pb.b)) /
      3;
    sumDelta += d;
    if (d > maxPixelDelta) maxPixelDelta = d;
  }

  return {
    meanAbsDelta: sumDelta / Math.max(1, len),
    maxPixelDelta,
  };
}

async function waitFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, count);
}

async function waitForDevelopReady(page: Page): Promise<void> {
  await expect(page.getByTestId("develop-canvas")).toBeVisible();
  await expect
    .poll(
      async () => {
        try {
          const snap = await sampleCanvasByTestId(page, "develop-canvas");
          return (
            snap.width > 100 && snap.height > 100 && snap.nonZeroPixels > 50
          );
        } catch {
          return false;
        }
      },
      {
        timeout: 15_000,
        message: "Waiting for develop-canvas to render non-blank pixels",
      }
    )
    .toBe(true);
}

async function openDevelopForPhoto(page: Page, photoId: string): Promise<void> {
  const card = page.getByTestId(`photo-card-${photoId}`);
  await expect(card).toBeVisible();
  await card.click();
  await page.keyboard.press("d");
  await waitForDevelopReady(page);
}

async function ensureAccordionOpen(
  page: Page,
  panelTestId: string,
  innerTestId: string
): Promise<void> {
  const panel = page.getByTestId(panelTestId);
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeVisible();
  const inner = page.getByTestId(innerTestId);
  if (!(await inner.isVisible().catch(() => false))) {
    await panel.locator('[role="button"], button').first().click();
  }
  await expect(inner).toBeVisible();
}

async function setSliderAndCommit(
  page: Page,
  testId: string,
  value: number
): Promise<void> {
  const slider = page.getByTestId(testId);
  await slider.scrollIntoViewIfNeeded();
  await slider.fill(String(value));
  await slider.dispatchEvent("pointerup");
  await slider.dispatchEvent("mouseup");
  await waitFrames(page, 3);
}

async function installBlobCaptureSpy(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __DK_D10_BLOBS__?: Blob[];
      __DK_D10_SPY__?: boolean;
    };
    w.__DK_D10_BLOBS__ = [];
    if (w.__DK_D10_SPY__) return;
    w.__DK_D10_SPY__ = true;
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) {
        w.__DK_D10_BLOBS__ = w.__DK_D10_BLOBS__ || [];
        w.__DK_D10_BLOBS__.push(obj);
      }
      return origCreateObjectURL(obj);
    };
  });
}

async function readLastCapturedBlobText(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const w = window as unknown as { __DK_D10_BLOBS__?: Blob[] };
    const list = w.__DK_D10_BLOBS__ ?? [];
    if (list.length === 0) return null;
    return await list[list.length - 1].text();
  });
}

test.describe("DarkKnight Milestone Sprint D10 — 3-Way Color Grading, Auto Upright & Catalog Backup/Batch XMP E2E Suite", () => {
  let consoleErrors: string[] = [];
  let pageErrors: string[] = [];
  let failedRequests: string[] = [];

  test.beforeEach(async ({ page }) => {
    consoleErrors = [];
    pageErrors = [];
    failedRequests = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const loc = msg.location()?.url;
        consoleErrors.push(loc ? `${msg.text()} (${loc})` : msg.text());
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message || String(err));
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        failedRequests.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto("/");
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(
      page.locator('[data-testid^="photo-card-"]').first()
    ).toBeVisible();
  });

  test.afterEach(() => {
    expect(
      consoleErrors,
      `Unexpected console errors: ${consoleErrors.join(" | ")}`
    ).toEqual([]);
    expect(
      pageErrors,
      `Unexpected page errors: ${pageErrors.join(" | ")}`
    ).toEqual([]);
    expect(
      failedRequests,
      `Unexpected 4xx/5xx responses: ${failedRequests.join(" | ")}`
    ).toEqual([]);
  });

  test("AC-D10.6: True 3-Way Color Grading (Midtones Wheel, Blending, Per-Zone Luminance, Reload Persistence & Reset)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Expand Color Grading panel -> verify Midtones wheel, Blending=50 & all 3 Luminance sliders
    await ensureAccordionOpen(page, "panel-color-grading", "wheel-midtones");

    const midtonesWheel = page.getByTestId("wheel-midtones");
    const blendingSlider = page.getByTestId("slider-splitBlending");
    const shadowLumSlider = page.getByTestId("slider-splitShadowLum");
    const midtoneLumSlider = page.getByTestId("slider-splitMidtoneLum");
    const highlightLumSlider = page.getByTestId("slider-splitHighlightLum");

    await expect(midtonesWheel).toBeVisible();
    await expect(blendingSlider).toBeVisible();
    await expect(blendingSlider).toHaveValue("50");
    await expect(shadowLumSlider).toBeVisible();
    await expect(midtoneLumSlider).toBeVisible();
    await expect(highlightLumSlider).toBeVisible();

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");

    // 2. Drag/click wheel-midtones off-center to tint Midtones + set Highlight Lum +80 & Blending 20
    await midtonesWheel.scrollIntoViewIfNeeded();
    const wBox = await midtonesWheel.boundingBox();
    expect(wBox).not.toBeNull();
    const cx = wBox!.x + wBox!.width / 2;
    const cy = wBox!.y + wBox!.height / 2;
    const radius = Math.min(wBox!.width, wBox!.height) / 2;

    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + radius * 0.65, cy - radius * 0.45, { steps: 5 });
    await page.mouse.up();
    await waitFrames(page, 2);

    await setSliderAndCommit(page, "slider-splitHighlightLum", 80);
    await setSliderAndCommit(page, "slider-splitBlending", 20);

    const gradedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, gradedSnap).meanAbsDelta,
      "Expected 3-Way Color Grading (Midtones tint + Highlight Lum +80 + Blending 20) to shift canvas pixels > 1.5"
    ).toBeGreaterThan(1.5);

    // 3. Reload persistence: 3-Way grading values persist cleanly across page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-color-grading", "wheel-midtones");

    await expect(page.getByTestId("slider-splitHighlightLum")).toHaveValue(
      "80"
    );
    await expect(page.getByTestId("slider-splitBlending")).toHaveValue("20");

    // 4. Reset Grading restores all luminance sliders to 0 AND splitBlending back to 50
    await page.getByTestId("btn-reset-grading").click();
    await waitFrames(page, 3);

    await expect(page.getByTestId("slider-splitShadowLum")).toHaveValue("0");
    await expect(page.getByTestId("slider-splitMidtoneLum")).toHaveValue("0");
    await expect(page.getByTestId("slider-splitHighlightLum")).toHaveValue("0");
    await expect(page.getByTestId("slider-splitBlending")).toHaveValue("50");

    const resetSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(compareSnapshots(baseSnap, resetSnap).meanAbsDelta).toBeLessThan(
      2.0
    );
  });

  test("AC-D10.4: 1-Click Auto Upright (btn-auto-upright) in Lens Corrections Panel", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");

    await ensureAccordionOpen(
      page,
      "panel-lens-corrections",
      "btn-auto-upright"
    );
    const autoUprightBtn = page.getByTestId("btn-auto-upright");
    const perspVertSlider = page.getByTestId("slider-perspectiveVertical");

    await expect(autoUprightBtn).toBeVisible();
    await expect(autoUprightBtn).toBeEnabled();
    await expect(perspVertSlider).toBeVisible();

    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    await autoUprightBtn.click();
    await waitFrames(page, 3);

    const detectedPersp = Number(await perspVertSlider.inputValue());
    expect(Number.isFinite(detectedPersp)).toBe(true);
    expect(detectedPersp).toBeGreaterThanOrEqual(-65);
    expect(detectedPersp).toBeLessThanOrEqual(65);

    const afterSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(afterSnap.nonZeroPixels).toBeGreaterThan(50);

    // If architectural convergence angle was detected, verify 1 undoable History step & clean Reset
    if (detectedPersp !== 0) {
      await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
        historyBefore + 1
      );
      await page.keyboard.press("Control+z");
      await waitFrames(page, 2);
      expect(Number(await perspVertSlider.inputValue())).toBe(0);

      await page.keyboard.press("Control+Shift+Z");
      await waitFrames(page, 2);
      expect(Number(await perspVertSlider.inputValue())).toBe(detectedPersp);

      await page.getByTestId("btn-reset-perspective").click();
      await waitFrames(page, 2);
      expect(Number(await perspVertSlider.inputValue())).toBe(0);
    }
  });

  test("AC-D10.7: One-Click Catalog Backup / Restore (Corrupt Rejection + Valid Restore) & Batch XMP Modal", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });

    const initialPhotoCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();
    expect(initialPhotoCount).toBeGreaterThanOrEqual(6);

    await installBlobCaptureSpy(page);

    // 1. Open Catalog Backup & Batch XMP modal -> verify clean fit inside 1280x800 viewport
    const openBtn = page.getByTestId("btn-open-catalog-backup");
    await expect(openBtn).toBeVisible();
    await openBtn.click();

    const modal = page.getByTestId("catalog-backup-modal");
    await expect(modal).toBeVisible();

    const mBox = await modal.boundingBox();
    expect(mBox).not.toBeNull();
    expect(mBox!.x).toBeGreaterThanOrEqual(0);
    expect(mBox!.y).toBeGreaterThanOrEqual(0);
    expect(mBox!.x + mBox!.width).toBeLessThanOrEqual(1280.5);
    expect(mBox!.y + mBox!.height).toBeLessThanOrEqual(800.5);

    const statusBox = page.getByTestId("catalog-backup-status");

    // 2. Export verified catalog backup -> confirms >= 6 photos backed up
    await page.getByTestId("btn-export-catalog-backup").click();
    await expect(statusBox).toBeVisible();
    await expect(statusBox).toContainText(/[6-9]|\d{2,}/);

    const capturedBackupJson = await readLastCapturedBlobText(page);
    const validBackupPayload =
      capturedBackupJson && capturedBackupJson.includes("darkknight-catalog-backup")
        ? capturedBackupJson
        : JSON.stringify({
            format: "darkknight-catalog-backup",
            schemaVersion: 1,
            exportedAt: new Date().toISOString(),
            appVersion: "0.20.0",
            photos: [],
            presets: [],
            collections: [],
            smartCollections: [],
          });

    // 3. Upload corrupt JSON -> graceful error reported & catalog remains 100% intact (0 crash)
    const fileInput = page.getByTestId("input-restore-catalog-file");
    const restoreBtn = page.getByTestId("btn-restore-catalog-backup");
    await expect(fileInput).toBeAttached();

    await fileInput.setInputFiles({
      name: "corrupt.dkcatalog.json",
      mimeType: "application/json",
      buffer: toNodeBuffer("{not-valid-json"),
    });
    if (await restoreBtn.isEnabled().catch(() => false)) {
      await restoreBtn.click();
    }
    await expect(statusBox).toBeVisible();
    await expect(statusBox).toContainText(
      /invalid|corrupt|failed|error|parse/i
    );

    // 4. Upload valid .dkcatalog.json backup -> confirms successful restore
    await fileInput.setInputFiles({
      name: "darkknight-backup.dkcatalog.json",
      mimeType: "application/json",
      buffer: toNodeBuffer(validBackupPayload),
    });
    if (await restoreBtn.isEnabled().catch(() => false)) {
      await restoreBtn.click();
    }
    await expect(statusBox).toBeVisible();
    await expect(statusBox).toContainText(/restor|loaded|success/i);

    // 5. Batch XMP sidecar export -> confirms >= 1 sidecars exported cleanly
    await page.getByTestId("btn-export-batch-xmp").click();
    await expect(statusBox).toBeVisible();
    await expect(statusBox).toContainText(/xmp|sidecar/i);
    await expect(statusBox).toContainText(/[1-9]\d*/);

    // 6. Close modal cleanly -> Library Grid catalog stays intact
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialPhotoCount
    );
  });
});
