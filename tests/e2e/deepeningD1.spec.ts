import { test, expect, Locator, Page } from "@playwright/test";

interface CanvasSamplePoint {
  r: number;
  g: number;
  b: number;
  luma: number;
}

interface CanvasSnapshot {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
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

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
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

        sumR += r;
        sumG += g;
        sumB += b;
        sumLuma += luma;
        if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
        samples.push({ r, g, b, luma });
      }
    }

    const n = Math.max(1, samples.length);
    return {
      width,
      height,
      meanR: sumR / n,
      meanG: sumG / n,
      meanB: sumB / n,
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

async function waitForCanvasReady(
  page: Page,
  testId: string,
  minWidth = 100,
  minHeight = 80
): Promise<void> {
  await expect(page.getByTestId(testId)).toBeVisible();
  await expect
    .poll(
      async () => {
        try {
          const snap = await sampleCanvasByTestId(page, testId);
          return (
            snap.width >= minWidth &&
            snap.height >= minHeight &&
            snap.nonZeroPixels > 50
          );
        } catch {
          return false;
        }
      },
      {
        timeout: 15_000,
        message: `Waiting for ${testId} to render non-blank pixels`,
      }
    )
    .toBe(true);
}

async function waitForDevelopReady(page: Page): Promise<void> {
  await waitForCanvasReady(page, "develop-canvas", 100, 100);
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
  key: string,
  value: number
): Promise<void> {
  const slider = page.getByTestId(`slider-${key}`);
  await slider.scrollIntoViewIfNeeded();
  await slider.fill(String(value));
  await slider.dispatchEvent("pointerup");
  await slider.dispatchEvent("mouseup");
  await waitFrames(page, 2);
}

async function isToggleOn(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => {
    if (el instanceof HTMLInputElement && el.type === "checkbox") {
      return el.checked;
    }
    const pressed = el.getAttribute("aria-pressed");
    if (pressed !== null) return pressed === "true";
    const checked = el.getAttribute("aria-checked");
    if (checked !== null) return checked === "true";
    return el.classList.contains("is-active") || el.classList.contains("active");
  });
}

async function ensureNoiseReductionExpanded(page: Page): Promise<void> {
  const nrHeader = page.getByTestId("accordion-header-noise-reduction");
  const nrPanel = page.getByTestId("panel-noise-reduction");

  if (!(await nrHeader.isVisible().catch(() => false))) {
    const detailPanel = page.getByTestId("panel-detail");
    if (await detailPanel.isVisible().catch(() => false)) {
      await detailPanel.scrollIntoViewIfNeeded();
      await detailPanel.locator('button, [role="button"]').first().click();
    }
  }

  await nrPanel.scrollIntoViewIfNeeded();
  await expect(nrPanel).toBeVisible();

  const nrSlider = page.getByTestId("slider-nrLuminance");
  if (!(await nrSlider.isVisible().catch(() => false))) {
    await nrHeader.scrollIntoViewIfNeeded();
    await nrHeader.click();
  }
  await expect(nrSlider).toBeVisible();
  await expect(page.getByTestId("slider-nrColor")).toBeVisible();
}

async function expectHistoryEntry(page: Page, pattern: RegExp): Promise<void> {
  const historyBody = page.locator(".history-list-body");
  if (!(await historyBody.isVisible().catch(() => false))) {
    const historyHeader = page
      .locator(".accordion-header")
      .filter({ hasText: "History" })
      .first();
    if (await historyHeader.isVisible().catch(() => false)) {
      await historyHeader.click();
    }
  }
  await expect(historyBody).toBeVisible();
  await expect(
    page
      .locator('[data-testid^="history-item-"]')
      .filter({ hasText: pattern })
      .first()
  ).toBeVisible();
}

async function readLoupeCoords(
  page: Page
): Promise<{ x: number; y: number; rawX: string; rawY: string }> {
  const canvas = page.getByTestId("detail-loupe-canvas");
  const rawX = (await canvas.getAttribute("data-loupe-x")) ?? "";
  const rawY = (await canvas.getAttribute("data-loupe-y")) ?? "";
  return {
    x: Number(rawX),
    y: Number(rawY),
    rawX,
    rawY,
  };
}

test.describe("DarkKnight Deepening Sprint D1 — Scene-Adaptive Auto Enhance & 1:1 Detail Loupe E2E Suite", () => {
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

  test("AC-D1.4: Scene-Adaptive Auto Enhance Pill (Button & Shift+A), Canvas Update, Single History Step, Undo, Reset & Photo Switch Clear", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const scenePill = page.getByTestId("auto-enhance-scene-pill");
    await expect(scenePill).toHaveCount(0);

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    const readBasicState = async () => ({
      temperature: Number(
        await page.getByTestId("slider-temperature").inputValue()
      ),
      tint: Number(await page.getByTestId("slider-tint").inputValue()),
      exposure: Number(await page.getByTestId("slider-exposure").inputValue()),
      contrast: Number(await page.getByTestId("slider-contrast").inputValue()),
      highlights: Number(
        await page.getByTestId("slider-highlights").inputValue()
      ),
      shadows: Number(await page.getByTestId("slider-shadows").inputValue()),
      whites: Number(await page.getByTestId("slider-whites").inputValue()),
      blacks: Number(await page.getByTestId("slider-blacks").inputValue()),
      vibrance: Number(await page.getByTestId("slider-vibrance").inputValue()),
    });

    // 1. Click Auto Enhance -> displays detected scene pill, updates canvas & logs single History step
    const autoEnhanceBtn = page.getByTestId("btn-auto-enhance");
    await expect(autoEnhanceBtn).toBeVisible();
    await autoEnhanceBtn.click();
    await waitFrames(page, 3);

    await expect(scenePill).toBeVisible();
    const firstSceneLabel = ((await scenePill.textContent()) ?? "").trim();
    expect(
      firstSceneLabel.length,
      `Expected non-empty scene label in auto-enhance-scene-pill, got "${firstSceneLabel}"`
    ).toBeGreaterThanOrEqual(3);

    const enhancedState = await readBasicState();
    const nonZeroSliders = Object.values(enhancedState).filter(
      (v) => Math.abs(v) > 0
    ).length;
    expect(nonZeroSliders).toBeGreaterThanOrEqual(1);

    const enhancedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const enhanceDiff = compareSnapshots(baseSnap, enhancedSnap);
    expect(
      enhanceDiff.meanAbsDelta > 0.5 || enhanceDiff.maxPixelDelta >= 3,
      `Expected Auto Enhance to measurably update develop-canvas pixels (mean=${enhanceDiff.meanAbsDelta.toFixed(2)}, max=${enhanceDiff.maxPixelDelta.toFixed(2)})`
    ).toBe(true);

    await expectHistoryEntry(page, /Auto Enhance/i);
    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // 2. Single Undo (Ctrl+Z) restores all basic sliders back to 0 and baseline pixels
    await page.keyboard.press("Control+z");
    await waitFrames(page, 3);
    const undoneState = await readBasicState();
    expect(undoneState.exposure).toBe(0);
    expect(undoneState.contrast).toBe(0);
    expect(undoneState.highlights).toBe(0);
    expect(undoneState.shadows).toBe(0);
    expect(undoneState.vibrance).toBe(0);
    expect(undoneState.temperature).toBe(0);
    expect(undoneState.tint).toBe(0);

    const undoneSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(compareSnapshots(baseSnap, undoneSnap).meanAbsDelta).toBeLessThan(
      2.0
    );

    // 3. Re-apply Auto Enhance then Reset All -> clears auto-enhance-scene-pill cleanly
    await autoEnhanceBtn.click();
    await waitFrames(page, 3);
    await expect(scenePill).toBeVisible();

    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 3);
    await expect(scenePill).toHaveCount(0);

    // 4. Switch to second photo via Filmstrip and trigger Auto Enhance with Shift+A
    await page.getByTestId("filmstrip-item-demo-02-neon-shibuya").click();
    await waitForDevelopReady(page);
    await expect(scenePill).toHaveCount(0);

    const nightBaseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    await page.keyboard.press("Shift+A");
    await waitFrames(page, 3);

    await expect(scenePill).toBeVisible();
    const secondSceneLabel = ((await scenePill.textContent()) ?? "").trim();
    expect(secondSceneLabel.length).toBeGreaterThanOrEqual(3);

    const nightEnhancedSnap = await sampleCanvasByTestId(
      page,
      "develop-canvas"
    );
    const nightDiff = compareSnapshots(nightBaseSnap, nightEnhancedSnap);
    expect(
      nightDiff.meanAbsDelta > 0.3 || nightDiff.maxPixelDelta >= 3
    ).toBe(true);

    // 5. Switching to another photo clears stale auto-enhance-scene-pill automatically
    await page.getByTestId("filmstrip-item-demo-03-pacific-dusk").click();
    await waitForDevelopReady(page);
    await expect(scenePill).toHaveCount(0);
  });

  test("AC-D1.6: Embedded 1:1 Live Detail Loupe — Non-Blank Render, Before/After Toggle, Pointer Drag Pan & Reset Center", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");
    await ensureNoiseReductionExpanded(page);

    const loupeContainer = page.getByTestId("detail-loupe-container");
    const loupeCanvas = page.getByTestId("detail-loupe-canvas");
    const beforeAfterBtn = page.getByTestId("btn-loupe-before-after");
    const resetCenterBtn = page.getByTestId("btn-loupe-reset-center");

    await expect(loupeContainer).toBeVisible();
    await expect(beforeAfterBtn).toBeVisible();
    await expect(resetCenterBtn).toBeVisible();
    await waitForCanvasReady(page, "detail-loupe-canvas", 100, 80);

    // Verify default center coordinates & After mode
    const initialCoords = await readLoupeCoords(page);
    expect(initialCoords.x).toBeCloseTo(0.5, 2);
    expect(initialCoords.y).toBeCloseTo(0.5, 2);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-before", "false");

    // 1. Apply Night Denoise -> capture After 1:1 loupe snapshot
    await page.getByTestId("btn-night-denoise").click();
    await waitFrames(page, 3);
    const loupeAfterSnap = await sampleCanvasByTestId(
      page,
      "detail-loupe-canvas"
    );
    expect(loupeAfterSnap.nonZeroPixels).toBeGreaterThan(50);

    // 2. Toggle Before/After -> shows unmodified 1:1 crop & measurable pixel diff
    await beforeAfterBtn.click();
    await waitFrames(page, 3);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-before", "true");

    const loupeBeforeSnap = await sampleCanvasByTestId(
      page,
      "detail-loupe-canvas"
    );
    const beforeAfterDiff = compareSnapshots(loupeAfterSnap, loupeBeforeSnap);
    expect(
      beforeAfterDiff.meanAbsDelta > 0.1 || beforeAfterDiff.maxPixelDelta >= 2,
      `Expected Detail Loupe Before/After toggle to show un-denoised 1:1 difference (mean=${beforeAfterDiff.meanAbsDelta.toFixed(2)}, max=${beforeAfterDiff.maxPixelDelta.toFixed(2)})`
    ).toBe(true);

    // Toggle back to After -> returns to denoised 1:1 pixels
    await beforeAfterBtn.click();
    await waitFrames(page, 3);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-before", "false");
    const loupeAfterRestored = await sampleCanvasByTestId(
      page,
      "detail-loupe-canvas"
    );
    expect(
      compareSnapshots(loupeAfterSnap, loupeAfterRestored).meanAbsDelta
    ).toBeLessThan(1.5);

    // 3. Pointer-drag inside detail-loupe-canvas -> updates data-loupe-x/y & pans 1:1 crop visibly
    await loupeCanvas.scrollIntoViewIfNeeded();
    const box = await loupeCanvas.boundingBox();
    expect(box).not.toBeNull();

    const startX = box!.x + box!.width * 0.5;
    const startY = box!.y + box!.height * 0.5;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 45, startY + 28, { steps: 6 });
    await page.mouse.up();
    await waitFrames(page, 3);

    const pannedCoords = await readLoupeCoords(page);
    expect(
      Math.abs(pannedCoords.x - 0.5) > 0.01 ||
        Math.abs(pannedCoords.y - 0.5) > 0.01,
      `Expected dragging detail-loupe-canvas to pan center from (0.500, 0.500), got (${pannedCoords.rawX}, ${pannedCoords.rawY})`
    ).toBe(true);

    const loupePannedSnap = await sampleCanvasByTestId(
      page,
      "detail-loupe-canvas"
    );
    expect(
      compareSnapshots(loupeAfterSnap, loupePannedSnap).meanAbsDelta,
      "Expected dragging detail-loupe-canvas to visibly shift rendered 1:1 crop pixels"
    ).toBeGreaterThan(1.5);

    // 4. Reset Center -> returns coordinates to (0.500, 0.500) & restores center 1:1 pixels
    await resetCenterBtn.click();
    await waitFrames(page, 3);

    const resetCoords = await readLoupeCoords(page);
    expect(resetCoords.x).toBeCloseTo(0.5, 2);
    expect(resetCoords.y).toBeCloseTo(0.5, 2);
    const loupeRecenteredSnap = await sampleCanvasByTestId(
      page,
      "detail-loupe-canvas"
    );
    expect(
      compareSnapshots(loupeAfterSnap, loupeRecenteredSnap).meanAbsDelta
    ).toBeLessThan(1.5);
  });

  test("AC-D1.7: Detail Loupe & Develop Canvas Live Responsiveness to Night Denoise & Lazy WebGL2 Shader Activation", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");
    await ensureNoiseReductionExpanded(page);
    await waitForCanvasReady(page, "detail-loupe-canvas", 100, 80);

    const baseDevelop = await sampleCanvasByTestId(page, "develop-canvas");
    const baseLoupe = await sampleCanvasByTestId(page, "detail-loupe-canvas");

    // 1. Activate 1-click Night Denoise (triggers lazy #ifdef ENABLE_NIGHT_DENOISE WebGL2 shader)
    await page.getByTestId("btn-night-denoise").click();
    await waitFrames(page, 3);

    expect(
      await isToggleOn(page.getByTestId("toggle-nr-night-mode"))
    ).toBe(true);

    const nightDevelop = await sampleCanvasByTestId(page, "develop-canvas");
    const nightLoupe = await sampleCanvasByTestId(page, "detail-loupe-canvas");

    const devDiff = compareSnapshots(baseDevelop, nightDevelop);
    const loupeDiff = compareSnapshots(baseLoupe, nightLoupe);
    expect(
      devDiff.meanAbsDelta > 0.15 || devDiff.maxPixelDelta >= 3,
      `Expected Night Denoise to update develop-canvas (mean=${devDiff.meanAbsDelta.toFixed(2)}, max=${devDiff.maxPixelDelta.toFixed(2)})`
    ).toBe(true);
    expect(
      loupeDiff.meanAbsDelta > 0.1 || loupeDiff.maxPixelDelta >= 2,
      `Expected Night Denoise to update detail-loupe-canvas (mean=${loupeDiff.meanAbsDelta.toFixed(2)}, max=${loupeDiff.maxPixelDelta.toFixed(2)})`
    ).toBe(true);

    // 2. Scrub nrLuminance / nrColor / nrDetail / nrSmoothness -> both canvases respond cleanly with 0 WebGL errors
    await setSliderAndCommit(page, "nrLuminance", 100);
    await setSliderAndCommit(page, "nrColor", 100);
    await setSliderAndCommit(page, "nrDetail", 10);
    await setSliderAndCommit(page, "nrSmoothness", 100);
    await waitFrames(page, 3);

    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("100");
    await expect(page.getByTestId("slider-nrDetail")).toHaveValue("10");
    await expect(page.getByTestId("slider-nrSmoothness")).toHaveValue("100");

    const maxNrDevelop = await sampleCanvasByTestId(page, "develop-canvas");
    const maxNrLoupe = await sampleCanvasByTestId(page, "detail-loupe-canvas");
    expect(maxNrDevelop.nonZeroPixels).toBeGreaterThan(50);
    expect(maxNrLoupe.nonZeroPixels).toBeGreaterThan(50);

    const maxDevDiff = compareSnapshots(baseDevelop, maxNrDevelop);
    const maxLoupeDiff = compareSnapshots(baseLoupe, maxNrLoupe);
    expect(
      maxDevDiff.meanAbsDelta > 0.25 || maxDevDiff.maxPixelDelta >= 4
    ).toBe(true);
    expect(
      maxLoupeDiff.meanAbsDelta > 0.15 || maxLoupeDiff.maxPixelDelta >= 3
    ).toBe(true);

    // 3. Reset NR restores both canvases cleanly back to baseline
    await page.getByTestId("btn-reset-nr").click();
    await waitFrames(page, 3);
    const resetDevelop = await sampleCanvasByTestId(page, "develop-canvas");
    const resetLoupe = await sampleCanvasByTestId(page, "detail-loupe-canvas");
    expect(
      compareSnapshots(baseDevelop, resetDevelop).meanAbsDelta
    ).toBeLessThan(2.0);
    expect(compareSnapshots(baseLoupe, resetLoupe).meanAbsDelta).toBeLessThan(
      2.0
    );
  });

  test("AC-D1.9: Canon EOS R50 .CR3 + Scene-Adaptive Auto Enhance + Patch-NLM Night Denoise + Detail Loupe & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");

    // Verify Canon EOS R50 .CR3 metadata banner is active
    await expect(page.getByTestId("raw-camera-readout")).toContainText(
      /Canon EOS R50/i
    );

    // 1. Run Scene-Adaptive Auto Enhance -> verify scene pill appears
    await page.getByTestId("btn-auto-enhance").click();
    await waitFrames(page, 3);

    const scenePill = page.getByTestId("auto-enhance-scene-pill");
    await expect(scenePill).toBeVisible();
    const detectedScene = ((await scenePill.textContent()) ?? "").trim();
    expect(detectedScene.length).toBeGreaterThanOrEqual(3);

    const savedExposure = await page
      .getByTestId("slider-exposure")
      .inputValue();
    const savedContrast = await page
      .getByTestId("slider-contrast")
      .inputValue();
    const savedVibrance = await page
      .getByTestId("slider-vibrance")
      .inputValue();

    // 2. Expand Noise Reduction, engage Night Denoise & toggle 1:1 Detail Loupe Before/After
    await ensureNoiseReductionExpanded(page);
    await waitForCanvasReady(page, "detail-loupe-canvas", 100, 80);

    await page.getByTestId("btn-night-denoise").click();
    await waitFrames(page, 3);

    expect(
      await isToggleOn(page.getByTestId("toggle-nr-night-mode"))
    ).toBe(true);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("65");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("80");

    const loupeCanvas = page.getByTestId("detail-loupe-canvas");
    const beforeAfterBtn = page.getByTestId("btn-loupe-before-after");
    await beforeAfterBtn.click();
    await waitFrames(page, 2);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-before", "true");
    await beforeAfterBtn.click();
    await waitFrames(page, 2);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-before", "false");

    // 3. Reload page -> verify Auto Enhance + Night Denoise edits persist cleanly on EOS R50 .CR3
    await page.waitForTimeout(450);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();

    await openDevelopForPhoto(page, "demo-05-atrium-geometry");
    await expect(page.getByTestId("slider-exposure")).toHaveValue(
      savedExposure
    );
    await expect(page.getByTestId("slider-contrast")).toHaveValue(
      savedContrast
    );
    await expect(page.getByTestId("slider-vibrance")).toHaveValue(
      savedVibrance
    );

    await ensureNoiseReductionExpanded(page);
    await waitForCanvasReady(page, "detail-loupe-canvas", 100, 80);
    expect(
      await isToggleOn(page.getByTestId("toggle-nr-night-mode"))
    ).toBe(true);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("65");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("80");
    await expect(page.getByTestId("slider-nrDetail")).toHaveValue("60");
    await expect(page.getByTestId("slider-nrSmoothness")).toHaveValue("75");
  });
});
