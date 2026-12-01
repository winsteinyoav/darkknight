import { test, expect, Page } from "@playwright/test";

interface CanvasSamplePoint {
  r: number;
  g: number;
  b: number;
  luma: number;
}

interface PatchStats {
  width: number;
  height: number;
  meanLuma: number;
  nonZeroPixels: number;
  samples: CanvasSamplePoint[];
}

async function sampleDevelopPatch(
  page: Page,
  x0Frac = 0,
  x1Frac = 1,
  y0Frac = 0,
  y1Frac = 1
): Promise<PatchStats> {
  return page.evaluate(
    ({ x0f, x1f, y0f, y1f }) => {
      const canvas = document.querySelector(
        '[data-testid="develop-canvas"]'
      ) as HTMLCanvasElement | null;
      if (!canvas || canvas.width === 0 || canvas.height === 0) {
        throw new Error("develop-canvas is missing or has zero dimensions");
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
      const startX = Math.max(0, Math.floor(width * x0f));
      const endX = Math.min(width, Math.ceil(width * x1f));
      const startY = Math.max(0, Math.floor(height * y0f));
      const endY = Math.min(height, Math.ceil(height * y1f));

      const spanX = Math.max(1, endX - startX);
      const spanY = Math.max(1, endY - startY);
      const stepX = Math.max(1, Math.floor(spanX / 40));
      const stepY = Math.max(1, Math.floor(spanY / 40));

      let sumLuma = 0;
      let nonZeroPixels = 0;
      const samples: CanvasSamplePoint[] = [];

      for (let y = startY; y < endY; y += stepY) {
        for (let x = startX; x < endX; x += stepX) {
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
    },
    { x0f: x0Frac, x1f: x1Frac, y0f: y0Frac, y1f: y1Frac }
  );
}

function compareSnapshots(
  a: PatchStats,
  b: PatchStats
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
          const snap = await sampleDevelopPatch(page);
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

test.describe("DarkKnight Deepening Sprint D14 — Auto Mask Sky, Point Curve Film Presets, EXIF Facets & Wide-Gamut Export E2E Suite", () => {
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

  test("AC-D14.3: One-Click Auto Mask Sky (btn-auto-mask-sky), Selective Sky Darkening & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-masks", "btn-auto-mask-sky");

    const baseFull = await sampleDevelopPatch(page);
    const baseTopSky = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.22);
    const baseBottomFg = await sampleDevelopPatch(page, 0.1, 0.9, 0.78, 0.96);
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // 1. Click Auto Mask Sky -> creates editable "Auto Sky" mask with range intersection & logs 1 History step
    await page.getByTestId("btn-auto-mask-sky").click();

    const maskLayers = page.locator('[data-testid^="mask-layer-"]');
    await expect(maskLayers).toHaveCount(1);
    await expect(maskLayers.first()).toContainText(/Auto Sky/i);

    const intersectSelect = page.getByTestId("select-mask-intersect-mode");
    await intersectSelect.scrollIntoViewIfNeeded();
    await expect(intersectSelect).toBeVisible();
    const intersectMode = await intersectSelect.inputValue();
    expect(
      intersectMode,
      `Expected Auto Sky intersection mode to be "colorRange" or "luminance", got "${intersectMode}"`
    ).toMatch(/^(colorRange|luminance)$/);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // Wait for the temporary 700ms Ruby-Red overlay flash to finish before sampling pixels
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-mask-overlay-auto",
      "false",
      { timeout: 3_000 }
    );
    await waitFrames(page, 2);

    // 2. Lower mask exposure to -2.0 -> darkens top sky measurably more than bottom foreground
    await setSliderAndCommit(page, "slider-mask-exposure", -2.0);

    const afterFull = await sampleDevelopPatch(page);
    const afterTopSky = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.22);
    const afterBottomFg = await sampleDevelopPatch(page, 0.1, 0.9, 0.78, 0.96);

    expect(
      compareSnapshots(baseFull, afterFull).meanAbsDelta,
      "Expected Auto Sky exposure -2.0 to measurably update develop-canvas (> 0.5)"
    ).toBeGreaterThan(0.5);

    const skyDrop = baseTopSky.meanLuma - afterTopSky.meanLuma;
    const fgShift = Math.abs(baseBottomFg.meanLuma - afterBottomFg.meanLuma);
    expect(
      skyDrop,
      `Expected Auto Sky to darken top sky (${skyDrop.toFixed(2)}) more than bottom foreground (${fgShift.toFixed(2)})`
    ).toBeGreaterThan(fgShift + 3);

    // 3. Reload persistence: Auto Sky mask & exposure survive page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-masks", "slider-mask-exposure");

    await expect(page.locator('[data-testid^="mask-layer-"]')).toHaveCount(1);
    await expect(
      page.locator('[data-testid^="mask-layer-"]').first()
    ).toContainText(/Auto Sky/i);
    expect(
      Number(await page.getByTestId("slider-mask-exposure").inputValue())
    ).toBeCloseTo(-2.0, 1);
  });

  test("AC-D14.4: 5 Point Curve Film Presets (Matte Film Fade, History, Reload Persistence & Linear Reset)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // Expand Tone Curve & switch to Point Curve mode so panel-point-curve & select-curve-preset mount
    await ensureAccordionOpen(page, "panel-tone-curve", "curve-mode-point");
    await page.getByTestId("curve-mode-point").click();
    await expect(page.getByTestId("panel-point-curve")).toBeVisible();

    const presetSelect = page.getByTestId("select-curve-preset");
    await expect(presetSelect).toBeVisible();

    const baseSnap = await sampleDevelopPatch(page);
    const identityPathD =
      (await page.getByTestId("point-curve-path").getAttribute("d")) ?? "";
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // 1. Select "matte-film" -> lifts blacks visibly, updates curve path & logs 1 History step
    await presetSelect.selectOption("matte-film");
    await waitFrames(page, 3);

    const mattePathD =
      (await page.getByTestId("point-curve-path").getAttribute("d")) ?? "";
    expect(mattePathD).not.toBe(identityPathD);

    const matteSnap = await sampleDevelopPatch(page);
    expect(
      compareSnapshots(baseSnap, matteSnap).meanAbsDelta,
      "Expected Matte Film Fade curve preset to visibly alter develop-canvas (> 0.8)"
    ).toBeGreaterThan(0.8);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // 2. Reload persistence: Matte Film curve survives page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-tone-curve", "curve-mode-point");
    await page.getByTestId("curve-mode-point").click();

    await expect(page.getByTestId("select-curve-preset")).toHaveValue(
      "matte-film"
    );
    await expect(
      page.locator('[data-testid^="point-curve-handle-"]')
    ).toHaveCount(4);

    // 3. Select "linear" -> resets Point Curve cleanly back to 2-handle identity
    await page.getByTestId("select-curve-preset").selectOption("linear");
    await waitFrames(page, 3);

    await expect(
      page.locator('[data-testid^="point-curve-handle-"]')
    ).toHaveCount(2);
    const resetSnap = await sampleDevelopPatch(page);
    expect(compareSnapshots(baseSnap, resetSnap).meanAbsDelta).toBeLessThan(
      2.0
    );
  });

  test("AC-D14.5 & AC-D14.6: EXIF Metadata Facet Bar (CR3 Filter & Clear) & Wide-Gamut Export Color Space (Display P3 / Adobe RGB)", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Record initial catalog photo count (>= 6)
    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();
    expect(initialCount).toBeGreaterThanOrEqual(6);

    // 2. Open EXIF Metadata Facet strip -> verify Camera, Lens, ISO & Format buckets
    await page.getByTestId("btn-toggle-metadata-facets").click();
    const facetStrip = page.getByTestId("metadata-facet-strip");
    await expect(facetStrip).toBeVisible();
    await expect(facetStrip).toContainText(/Camera/i);
    await expect(facetStrip).toContainText(/Lens/i);
    await expect(facetStrip).toContainText(/ISO/i);
    await expect(facetStrip).toContainText(/Format/i);

    // 3. Click facet-format-cr3 -> narrows strictly to Canon EOS R50 .CR3 photo(s)
    const cr3Facet = page.getByTestId("facet-format-cr3");
    await expect(cr3Facet).toBeVisible();
    await cr3Facet.click();

    const filteredCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();
    expect(filteredCount).toBeGreaterThanOrEqual(1);
    expect(filteredCount).toBeLessThan(initialCount);
    await expect(
      page.getByTestId("photo-card-demo-05-atrium-geometry")
    ).toBeVisible();

    // 4. Clear filters -> restores full catalog count cleanly
    await page.getByTestId("filter-clear").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount
    );

    // 5. Open Export Modal -> verify Wide-Gamut Color Space selector (sRGB -> Display P3 -> Adobe RGB) & clean export
    await page.getByTestId("photo-card-demo-05-atrium-geometry").click();
    await page.getByTestId("btn-open-export").click();
    const exportModal = page.getByTestId("export-modal");
    await expect(exportModal).toBeVisible();

    const colorSpaceSelect = page.getByTestId("select-export-color-space");
    await expect(colorSpaceSelect).toBeVisible();
    await expect(colorSpaceSelect).toHaveValue("srgb");

    await colorSpaceSelect.selectOption("displayP3");
    await expect(colorSpaceSelect).toHaveValue("displayP3");

    await colorSpaceSelect.selectOption("adobeRgb");
    await expect(colorSpaceSelect).toHaveValue("adobeRgb");

    await page.getByTestId("btn-confirm-export").click();
    await expect(exportModal).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();
  });
});
