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

async function getMaskLayerIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="mask-layer-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("mask-layer-", "")
    )
  );
}

test.describe("DarkKnight Deepening Sprint D6 — Pro Scopes, Cursor RGB/L*, Batch Develop Sync & Refactored Panels E2E Suite", () => {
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

  test("AC-D6.2 & AC-D6.3: Pro 3-Mode Scopes (RGB Overlay / Parade / Luminance) & Live Under-Cursor R% G% B% · L* Readout", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const hist = page.getByTestId("develop-histogram");
    const overlayBtn = page.getByTestId("btn-scope-overlay");
    const paradeBtn = page.getByTestId("btn-scope-parade");
    const lumaBtn = page.getByTestId("btn-scope-luma");
    const cursorReadout = page.getByTestId("cursor-rgb-readout");

    await expect(hist).toBeVisible();
    await expect(overlayBtn).toBeVisible();
    await expect(paradeBtn).toBeVisible();
    await expect(lumaBtn).toBeVisible();
    await expect(cursorReadout).toBeVisible();

    // 1. Default scope mode is "overlay"
    await page.mouse.move(10, 10);
    await waitFrames(page, 2);
    await expect(hist).toHaveAttribute("data-scope-mode", "overlay");
    const overlaySnap = await sampleCanvasByTestId(page, "develop-histogram");
    expect(overlaySnap.nonZeroPixels).toBeGreaterThan(50);

    // 2. Switch to RGB Parade -> data-scope-mode="parade" & canvas changes measurably
    await paradeBtn.click();
    await page.mouse.move(10, 10);
    await waitFrames(page, 2);
    await expect(hist).toHaveAttribute("data-scope-mode", "parade");
    const paradeSnap = await sampleCanvasByTestId(page, "develop-histogram");
    expect(
      compareSnapshots(overlaySnap, paradeSnap).meanAbsDelta,
      "Expected RGB Parade mode to visibly redraw histogram canvas into 3 channel columns"
    ).toBeGreaterThan(1.0);

    // 3. Switch to Luminance -> data-scope-mode="luma" & canvas changes measurably
    await lumaBtn.click();
    await page.mouse.move(10, 10);
    await waitFrames(page, 2);
    await expect(hist).toHaveAttribute("data-scope-mode", "luma");
    const lumaSnap = await sampleCanvasByTestId(page, "develop-histogram");
    expect(
      compareSnapshots(paradeSnap, lumaSnap).meanAbsDelta,
      "Expected Luminance mode to visibly redraw histogram canvas"
    ).toBeGreaterThan(1.0);

    // 4. Switch back to Overlay -> restores "overlay" & identical pixels
    await overlayBtn.click();
    await page.mouse.move(10, 10);
    await waitFrames(page, 2);
    await expect(hist).toHaveAttribute("data-scope-mode", "overlay");
    const overlayRestored = await sampleCanvasByTestId(
      page,
      "develop-histogram"
    );
    expect(
      compareSnapshots(overlaySnap, overlayRestored).meanAbsDelta
    ).toBeLessThan(1.5);

    // 5. Move cursor across develop-canvas -> cursor-rgb-readout updates live with R%, G%, B%, L*
    const canvas = page.getByTestId("develop-canvas");
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();

    const probePoints: Array<[number, number]> = [
      [0.5, 0.5], // center
      [0.18, 0.14], // upper-left bright golden sky
      [0.82, 0.88], // lower-right dark alpine pines
    ];

    const observedReadouts: string[] = [];
    for (const [fx, fy] of probePoints) {
      await page.mouse.move(box!.x + box!.width * fx, box!.y + box!.height * fy);
      await waitFrames(page, 2);
      await expect(cursorReadout).toContainText(/R\s*\d+/i);
      await expect(cursorReadout).toContainText(/G\s*\d+/i);
      await expect(cursorReadout).toContainText(/B\s*\d+/i);
      await expect(cursorReadout).toContainText(/L\*\s*\d+/i);

      const text = ((await cursorReadout.textContent()) ?? "").trim();
      expect(text).toMatch(/%/);
      observedReadouts.push(text);
    }

    // Readout must actually change across bright sky vs dark pine foreground!
    expect(
      new Set(observedReadouts).size,
      `Expected cursor-rgb-readout to update across distinct image regions, got: ${observedReadouts.join(" | ")}`
    ).toBeGreaterThanOrEqual(2);
  });

  test("AC-D6.4 & AC-D6.5: Multi-Photo Batch Develop Sync (Ctrl+Shift+S / btn-sync-settings) & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    const id1 = "demo-01-golden-alps";
    const id2 = "demo-02-neon-shibuya";
    const id3 = "demo-03-pacific-dusk";
    const id4 = "demo-04-emerald-mist";

    // 1. Multi-select 3 photos in Library Grid via click + Ctrl+click
    await page.getByTestId(`photo-card-${id1}`).click();
    await page
      .getByTestId(`photo-card-${id2}`)
      .click({ modifiers: ["Control"] });
    await page
      .getByTestId(`photo-card-${id3}`)
      .click({ modifiers: ["Control"] });

    await expect(page.getByTestId("selection-count")).toContainText(
      "3 selected"
    );

    // 2. Press 'd' to enter Develop on the active selected photo; apply Exposure +1.25 & Contrast +30
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await setSliderAndCommit(page, "slider-exposure", 1.25);
    await setSliderAndCommit(page, "slider-contrast", 30);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.25");
    await expect(page.getByTestId("slider-value-contrast")).toHaveText("+30");

    // 3. Click btn-sync-settings -> opens copy-settings-modal in Sync mode showing 2 target photos
    const syncBtn = page.getByTestId("btn-sync-settings");
    await syncBtn.scrollIntoViewIfNeeded();
    await expect(syncBtn).toBeVisible();
    await expect(syncBtn).toBeEnabled();
    await syncBtn.click();

    const modal = page.getByTestId("copy-settings-modal");
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("sync-target-count")).toBeVisible();
    await expect(page.getByTestId("sync-target-count")).toContainText(/2/);

    const confirmSyncBtn = page.getByTestId("btn-confirm-sync-settings");
    await expect(confirmSyncBtn).toBeVisible();
    await confirmSyncBtn.click();
    await expect(modal).toHaveCount(0);
    await waitFrames(page, 3);

    // 4. Verify ALL 3 multi-selected photos now have exposure=1.25 & contrast=30
    for (const syncedId of [id1, id2, id3]) {
      await page.getByTestId(`filmstrip-item-${syncedId}`).click();
      await waitForDevelopReady(page);
      expect(
        Number(await page.getByTestId("slider-exposure").inputValue()),
        `Expected ${syncedId} exposure to equal 1.25 after Batch Sync`
      ).toBeCloseTo(1.25, 2);
      expect(
        Number(await page.getByTestId("slider-contrast").inputValue()),
        `Expected ${syncedId} contrast to equal 30 after Batch Sync`
      ).toBe(30);
    }

    // Unselected photo 4 remains strictly untouched
    await page.getByTestId(`filmstrip-item-${id4}`).click();
    await waitForDevelopReady(page);
    expect(Number(await page.getByTestId("slider-exposure").inputValue())).toBe(
      0
    );
    expect(Number(await page.getByTestId("slider-contrast").inputValue())).toBe(
      0
    );

    // 5. Reload persistence: synced edits on photo 2 persist cleanly across page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();

    await openDevelopForPhoto(page, id2);
    expect(
      Number(await page.getByTestId("slider-exposure").inputValue())
    ).toBeCloseTo(1.25, 2);
    expect(
      Number(await page.getByTestId("slider-contrast").inputValue())
    ).toBe(30);
  });

  test("AC-D6.6: Refactored MasksPanel (MaskLayerList) & BatchExportModal (ExportWatermarkSection) End-to-End", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Refactored MasksPanel + MaskLayerList: add Linear & Radial masks, toggle visibility, delete one
    const masksPanel = page.getByTestId("panel-masks");
    await masksPanel.scrollIntoViewIfNeeded();
    const addLinearBtn = page.getByTestId("btn-add-mask-linear");
    if (!(await addLinearBtn.isVisible().catch(() => false))) {
      await masksPanel.locator('[role="button"], button').first().click();
    }
    await expect(addLinearBtn).toBeVisible();

    await addLinearBtn.click();
    await waitFrames(page, 2);
    const ids1 = await getMaskLayerIds(page);
    expect(ids1.length).toBe(1);
    const linearId = ids1[0];

    await page.getByTestId("btn-add-mask-radial").click();
    await waitFrames(page, 2);
    const ids2 = await getMaskLayerIds(page);
    expect(ids2.length).toBe(2);

    // Toggle visibility eye & delete one layer cleanly
    await page.getByTestId(`btn-mask-toggle-${linearId}`).click();
    await waitFrames(page, 2);
    await page.getByTestId(`btn-mask-delete-${linearId}`).click();
    await waitFrames(page, 2);
    expect((await getMaskLayerIds(page)).length).toBe(1);
    await expect(page.getByTestId(`mask-layer-${linearId}`)).toHaveCount(0);

    // 2. Refactored BatchExportModal + ExportWatermarkSection: enable watermark & update live preview
    await page.getByTestId("btn-open-export").click();
    const exportModal = page.getByTestId("export-modal");
    await expect(exportModal).toBeVisible();
    await expect(page.getByTestId("export-watermark-section")).toBeVisible();

    const wmToggle = page.getByTestId("export-watermark-toggle");
    await expect(wmToggle).not.toBeChecked();
    await wmToggle.check();
    await expect(wmToggle).toBeChecked();

    const wmText = page.getByTestId("export-watermark-text");
    const wmOpacity = page.getByTestId("export-watermark-opacity");
    const wmFontSize = page.getByTestId("export-watermark-fontsize");
    const wmPreview = page.getByTestId("watermark-preview-box");

    await expect(wmText).toBeVisible();
    await expect(wmOpacity).toBeVisible();
    await expect(wmFontSize).toBeVisible();
    await expect(wmPreview).toBeVisible();

    await wmText.fill("© DarkKnight D6");
    await expect(wmPreview).toContainText("© DarkKnight D6");

    await page.keyboard.press("Escape");
    await expect(exportModal).toHaveCount(0);
  });
});
