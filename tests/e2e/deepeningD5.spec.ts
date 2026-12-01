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
}

async function getGridPhotoCount(page: Page): Promise<number> {
  return page.locator('[data-testid^="photo-card-"]').count();
}

test.describe("DarkKnight Deepening Sprint D5 — Soft-Proofing Gamut Warning, WebGL Variants & Refactored SuperRes Modal E2E Suite", () => {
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

  test("AC-D5.4: Soft-Proofing Print-CMYK Gamut Warning (btn-soft-proof & Shift+S), Histogram Invariance & Shortcuts Modal", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");

    // Push Saturation +85 & Vibrance +60 so vivid neon blues/magentas exceed print CMYK gamut
    await setSliderAndCommit(page, "slider-saturation", 85);
    await setSliderAndCommit(page, "slider-vibrance", 60);

    // Move pointer away from Histogram so no hover tint differs between snapshots
    await page.mouse.move(10, 10);
    await waitFrames(page, 3);

    const canvas = page.getByTestId("develop-canvas");
    const softProofBtn = page.getByTestId("btn-soft-proof");
    const softProofBadge = page.getByTestId("soft-proof-badge");

    await expect(softProofBtn).toBeVisible();
    await expect(canvas).toHaveAttribute("data-soft-proof", "false");
    await expect(softProofBadge).toHaveCount(0);

    const canvasOffSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const histOffSnap = await sampleCanvasByTestId(page, "develop-histogram");

    // 1. Click btn-soft-proof -> activates CMYK gamut warning overlay without altering Histogram FBO
    await softProofBtn.click();
    await page.mouse.move(10, 10);
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute("data-soft-proof", "true");
    await expect(softProofBadge).toBeVisible();

    const canvasOnSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const histOnSnap = await sampleCanvasByTestId(page, "develop-histogram");

    const canvasDiff = compareSnapshots(canvasOffSnap, canvasOnSnap);
    expect(
      canvasDiff.meanAbsDelta > 1.0 || canvasDiff.maxPixelDelta >= 15,
      `Expected Soft-Proofing gamut overlay to visibly highlight out-of-gamut neon regions (mean=${canvasDiff.meanAbsDelta.toFixed(2)}, max=${canvasDiff.maxPixelDelta.toFixed(2)})`
    ).toBe(true);

    const histDiff = compareSnapshots(histOffSnap, histOnSnap);
    expect(
      histDiff.meanAbsDelta,
      `Expected Soft-Proofing to be strictly display-only without polluting Histogram FBO (meanAbsDelta=${histDiff.meanAbsDelta.toFixed(3)})`
    ).toBeLessThan(1.0);

    // 2. Press Shift+S -> turns Soft-Proofing OFF & restores clean canvas pixels
    await page.keyboard.press("Shift+S");
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute("data-soft-proof", "false");
    await expect(softProofBadge).toHaveCount(0);

    const canvasRestoredSnap = await sampleCanvasByTestId(
      page,
      "develop-canvas"
    );
    expect(
      compareSnapshots(canvasOffSnap, canvasRestoredSnap).meanAbsDelta
    ).toBeLessThan(1.5);

    // 3. Press Shift+S again -> toggles ON cleanly
    await page.keyboard.press("Shift+S");
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-soft-proof", "true");
    await expect(softProofBadge).toBeVisible();

    // 4. Shortcuts Modal (?) documents Shift+S / Soft Proof
    await page.keyboard.press("?");
    const shortcutsModal = page.getByTestId("shortcuts-modal");
    await expect(shortcutsModal).toBeVisible();
    await expect(shortcutsModal).toContainText(/Shift\s*\+\s*S/i);
    await expect(shortcutsModal).toContainText(/Soft[\s-]*Proof/i);
    await page.keyboard.press("Escape");
    await expect(shortcutsModal).toBeHidden();
  });

  test("AC-D5.3: Modular WebGL2 Renderer Multi-Variant Activation (Spots + Masks + Night Denoise + Soft Proof)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");

    // 1. Base variant renders non-blank
    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(baseSnap.nonZeroPixels).toBeGreaterThan(50);

    // 2. Activate Pass 1 ENABLE_SPOTS variant via Spot Removal (Q)
    await page.keyboard.press("q");
    const spotOverlay = page.getByTestId("spot-canvas-overlay");
    await expect(spotOverlay).toBeVisible();
    const spotBox = await spotOverlay.boundingBox();
    expect(spotBox).not.toBeNull();
    await page.mouse.click(
      spotBox!.x + spotBox!.width * 0.45,
      spotBox!.y + spotBox!.height * 0.45
    );
    await waitFrames(page, 3);
    await page.keyboard.press("q");
    await waitFrames(page, 2);

    const spotsSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(spotsSnap.nonZeroPixels).toBeGreaterThan(50);

    // 3. Activate Pass 2 ENABLE_MASKS variant via Linear Gradient Mask
    const masksPanel = page.getByTestId("panel-masks");
    await masksPanel.scrollIntoViewIfNeeded();
    const addLinearBtn = page.getByTestId("btn-add-mask-linear");
    if (!(await addLinearBtn.isVisible().catch(() => false))) {
      await masksPanel.locator('[role="button"], button').first().click();
    }
    await expect(addLinearBtn).toBeVisible();
    await addLinearBtn.click();
    await waitFrames(page, 2);
    await setSliderAndCommit(page, "slider-mask-exposure", 1.2);
    await page.keyboard.press("Escape");
    await waitFrames(page, 2);

    const masksSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(masksSnap.nonZeroPixels).toBeGreaterThan(50);

    // 4. Activate Pass 2 ENABLE_NIGHT_DENOISE variant simultaneously with Spots + Masks
    await ensureNoiseReductionExpanded(page);
    await page.getByTestId("btn-night-denoise").click();
    await waitFrames(page, 3);
    expect(
      await isToggleOn(page.getByTestId("toggle-nr-night-mode"))
    ).toBe(true);

    const nightSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(nightSnap.nonZeroPixels).toBeGreaterThan(50);

    // 5. Activate Pass 2 ENABLE_SOFT_PROOF variant with ALL variants active together
    await setSliderAndCommit(page, "slider-saturation", 80);
    await page.getByTestId("btn-soft-proof").click();
    await waitFrames(page, 3);
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-soft-proof",
      "true"
    );

    const allVariantsSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(allVariantsSnap.nonZeroPixels).toBeGreaterThan(50);

    // 6. Deactivate Soft Proof & Reset All -> returns cleanly to lean base shader variant
    await page.getByTestId("btn-soft-proof").click();
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 3);
    const resetSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(resetSnap.nonZeroPixels).toBeGreaterThan(50);
    expect(compareSnapshots(baseSnap, resetSnap).meanAbsDelta).toBeLessThan(
      2.5
    );
  });

  test("AC-D5.5: Refactored SuperResolutionModal + SuperResPreviewPane (Split Preview, 2x/4x Toggle, 2x Upscale & Reload Persistence)", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const initialCount = await getGridPhotoCount(page);
    expect(initialCount).toBe(6);

    await openDevelopForPhoto(page, "demo-05-atrium-geometry");

    // 1. Open SuperResolutionModal -> verify SuperResPreviewPane renders non-blank split preview
    await page.getByTestId("btn-open-enhance").click();
    const modal = page.getByTestId("super-res-modal");
    await expect(modal).toBeVisible();
    await waitForCanvasReady(page, "super-res-preview-canvas", 100, 100);

    const dimsReadout = page.getByTestId("super-res-dimensions-readout");
    await expect(dimsReadout).toContainText(/2000\s*[×x]\s*2000/i);

    // 2. Toggle 4x -> 4000 x 4000, then back to 2x -> 2000 x 2000
    await page.getByTestId("super-res-scale-4x").click();
    await waitFrames(page, 2);
    await expect(dimsReadout).toContainText(/4000\s*[×x]\s*4000/i);

    await page.getByTestId("super-res-scale-2x").click();
    await waitFrames(page, 2);
    await expect(dimsReadout).toContainText(/2000\s*[×x]\s*2000/i);

    // 3. Scrub super-res-split-slider across split preview
    const splitSlider = page.getByTestId("super-res-split-slider");
    await expect(splitSlider).toBeVisible();
    await splitSlider.fill("20");
    await waitFrames(page, 2);
    const splitLeftSnap = await sampleCanvasByTestId(
      page,
      "super-res-preview-canvas"
    );
    await splitSlider.fill("80");
    await waitFrames(page, 2);
    const splitRightSnap = await sampleCanvasByTestId(
      page,
      "super-res-preview-canvas"
    );
    expect(splitLeftSnap.nonZeroPixels).toBeGreaterThan(50);
    expect(splitRightSnap.nonZeroPixels).toBeGreaterThan(50);

    // 4. Confirm 2x upscale -> enhanced catalog photo created & persists across page.reload()
    await page.getByTestId("btn-confirm-super-res").click();
    await expect(modal).toBeHidden({ timeout: 30_000 });
    await waitForDevelopReady(page);

    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(() => getGridPhotoCount(page), { timeout: 10_000 })
      .toBe(initialCount + 1);
    await expect(
      page
        .locator('[data-testid^="photo-card-"]')
        .filter({ hasText: /Enhanced-SR2x/i })
        .first()
    ).toBeVisible();

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(() => getGridPhotoCount(page), { timeout: 10_000 })
      .toBe(initialCount + 1);
    await expect(
      page
        .locator('[data-testid^="photo-card-"]')
        .filter({ hasText: /Enhanced-SR2x/i })
        .first()
    ).toBeVisible();
  });
});
