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
  meanLuma: number;
  nonZeroPixels: number;
  samples: CanvasSamplePoint[];
}

const VALID_CLIP_COLORS = new Set([
  "red",
  "green",
  "blue",
  "yellow",
  "cyan",
  "magenta",
  "white",
]);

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

async function isCheckboxOn(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => {
    if (el instanceof HTMLInputElement && el.type === "checkbox") {
      return el.checked;
    }
    const checked = el.getAttribute("aria-checked");
    if (checked !== null) return checked === "true";
    const pressed = el.getAttribute("aria-pressed");
    if (pressed !== null) return pressed === "true";
    return el.classList.contains("is-active");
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

test.describe("DarkKnight Deepening Sprint D4 — RGB Clipping, 1x/2x/4x Loupe, Auto Enhance Amount, TIFF 16-bit & Worker SuperRes E2E Suite", () => {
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

  test("AC-D4.6: Per-Channel Color-Coded Histogram Clipping Triangles (Highlight Warm Push & Shadow Crush)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const shadowClipBtn = page
      .locator(
        '[data-testid="btn-clip-shadows"], [data-testid="btn-shadow-clipping"]'
      )
      .first();
    const highlightClipBtn = page
      .locator(
        '[data-testid="btn-clip-highlights"], [data-testid="btn-highlight-clipping"]'
      )
      .first();

    await expect(shadowClipBtn).toBeVisible();
    await expect(highlightClipBtn).toBeVisible();

    // Both triangles expose per-channel data-*-clip-color attributes
    await expect
      .poll(async () => await shadowClipBtn.getAttribute("data-shadow-clip-color"))
      .not.toBeNull();
    await expect
      .poll(
        async () =>
          await highlightClipBtn.getAttribute("data-highlight-clip-color")
      )
      .not.toBeNull();

    // 1. Push Exposure +4.0 & Temperature +80 -> highlight triangle lights up with a non-"none" RGB channel color
    await setSliderAndCommit(page, "slider-exposure", 4.0);
    await setSliderAndCommit(page, "slider-temperature", 80);

    await expect
      .poll(
        async () => {
          const color =
            (await highlightClipBtn.getAttribute(
              "data-highlight-clip-color"
            )) ?? "none";
          return VALID_CLIP_COLORS.has(color) ? color : "none";
        },
        {
          timeout: 8_000,
          message:
            "Expected highlight clipping triangle to detect a clipped RGB channel color under +4.0 EV / +80 Temp",
        }
      )
      .not.toBe("none");

    // 2. Pull Exposure -4.5 & Blacks -100 -> shadow triangle lights up with a non-"none" RGB channel color
    await setSliderAndCommit(page, "slider-temperature", 0);
    await setSliderAndCommit(page, "slider-exposure", -4.5);
    await setSliderAndCommit(page, "slider-blacks", -100);

    await expect
      .poll(
        async () => {
          const color =
            (await shadowClipBtn.getAttribute("data-shadow-clip-color")) ??
            "none";
          return VALID_CLIP_COLORS.has(color) ? color : "none";
        },
        {
          timeout: 8_000,
          message:
            "Expected shadow clipping triangle to detect a clipped RGB channel color under -4.5 EV / -100 Blacks",
        }
      )
      .not.toBe("none");
  });

  test("AC-D4.7 (Loupe): Embedded Detail Loupe 1:1 / 2:1 / 4:1 Crisp Magnification Switcher", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");
    await ensureNoiseReductionExpanded(page);
    await waitForCanvasReady(page, "detail-loupe-canvas", 100, 80);

    const loupeCanvas = page.getByTestId("detail-loupe-canvas");
    const zoom1xBtn = page.getByTestId("btn-loupe-zoom-1x");
    const zoom2xBtn = page.getByTestId("btn-loupe-zoom-2x");
    const zoom4xBtn = page.getByTestId("btn-loupe-zoom-4x");

    await expect(zoom1xBtn).toBeVisible();
    await expect(zoom2xBtn).toBeVisible();
    await expect(zoom4xBtn).toBeVisible();

    // Default zoom is 1:1
    await expect(loupeCanvas).toHaveAttribute("data-loupe-zoom", "1");
    const snap1x = await sampleCanvasByTestId(page, "detail-loupe-canvas");
    expect(snap1x.nonZeroPixels).toBeGreaterThan(50);

    // Switch to 2:1 -> data-loupe-zoom="2" & pixels zoom in measurably
    await zoom2xBtn.click();
    await waitFrames(page, 3);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-zoom", "2");
    const snap2x = await sampleCanvasByTestId(page, "detail-loupe-canvas");
    expect(snap2x.nonZeroPixels).toBeGreaterThan(50);
    expect(
      compareSnapshots(snap1x, snap2x).meanAbsDelta,
      "Expected switching Detail Loupe from 1:1 to 2:1 to visibly magnify pixels"
    ).toBeGreaterThan(1.5);

    // Switch to 4:1 -> data-loupe-zoom="4" & pixels zoom in further measurably
    await zoom4xBtn.click();
    await waitFrames(page, 3);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-zoom", "4");
    const snap4x = await sampleCanvasByTestId(page, "detail-loupe-canvas");
    expect(snap4x.nonZeroPixels).toBeGreaterThan(50);
    expect(
      compareSnapshots(snap2x, snap4x).meanAbsDelta,
      "Expected switching Detail Loupe from 2:1 to 4:1 to visibly magnify pixels further"
    ).toBeGreaterThan(0.5);
    expect(
      compareSnapshots(snap1x, snap4x).meanAbsDelta,
      "Expected 4:1 Detail Loupe crop to differ substantially from 1:1 crop"
    ).toBeGreaterThan(1.5);

    // Return to 1:1 -> restores data-loupe-zoom="1" & exact 1:1 crop pixels
    await zoom1xBtn.click();
    await waitFrames(page, 3);
    await expect(loupeCanvas).toHaveAttribute("data-loupe-zoom", "1");
    const snap1xRestored = await sampleCanvasByTestId(
      page,
      "detail-loupe-canvas"
    );
    expect(compareSnapshots(snap1x, snap1xRestored).meanAbsDelta).toBeLessThan(
      1.5
    );
  });

  test("AC-D4.7 (Amount): Auto Enhance Intensity / Amount Slider (0%–150%), Integer Clamping & Reset Hide", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const amountSlider = page.getByTestId("slider-auto-enhance-amount");
    const amountReadout = page
      .locator(
        '[data-testid="slider-value-auto-enhance-amount"], [data-testid="auto-enhance-amount-value"]'
      )
      .first();

    // Amount slider is hidden before Auto Enhance runs
    await expect(amountSlider).toHaveCount(0);

    const readBasicNumericState = async () => ({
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

    // 1. Run Auto Enhance -> scene pill & amount slider appear at 100%
    await page.getByTestId("btn-auto-enhance").click();
    await waitFrames(page, 3);

    await expect(page.getByTestId("auto-enhance-scene-pill")).toBeVisible();
    await expect(amountSlider).toBeVisible();
    await expect(amountSlider).toHaveValue("100");
    await expect(amountReadout).toContainText("100%");

    const state100 = await readBasicNumericState();
    const nonZeroAt100 = Object.values(state100).filter(
      (v) => Math.abs(v) > 0
    ).length;
    expect(nonZeroAt100).toBeGreaterThanOrEqual(1);

    // 2. Slide Amount to 0% -> restores all Auto Enhance sliders to 0 & unedited baseline canvas
    await setSliderAndCommit(page, "slider-auto-enhance-amount", 0);
    await expect(amountReadout).toContainText("0%");

    const state0 = await readBasicNumericState();
    expect(state0.exposure).toBe(0);
    expect(state0.contrast).toBe(0);
    expect(state0.highlights).toBe(0);
    expect(state0.shadows).toBe(0);
    expect(state0.whites).toBe(0);
    expect(state0.blacks).toBe(0);
    expect(state0.vibrance).toBe(0);
    expect(state0.temperature).toBe(0);
    expect(state0.tint).toBe(0);

    const snap0 = await sampleCanvasByTestId(page, "develop-canvas");
    expect(compareSnapshots(baseSnap, snap0).meanAbsDelta).toBeLessThan(2.0);

    // 3. Slide Amount to 150% -> amplifies Auto Enhance deltas & keeps all integer sliders strict integers
    await setSliderAndCommit(page, "slider-auto-enhance-amount", 150);
    await expect(amountReadout).toContainText("150%");

    const state150 = await readBasicNumericState();
    const sumMag100 =
      Math.abs(state100.exposure) * 20 +
      Math.abs(state100.contrast) +
      Math.abs(state100.highlights) +
      Math.abs(state100.shadows) +
      Math.abs(state100.whites) +
      Math.abs(state100.blacks) +
      Math.abs(state100.vibrance);
    const sumMag150 =
      Math.abs(state150.exposure) * 20 +
      Math.abs(state150.contrast) +
      Math.abs(state150.highlights) +
      Math.abs(state150.shadows) +
      Math.abs(state150.whites) +
      Math.abs(state150.blacks) +
      Math.abs(state150.vibrance);

    expect(
      sumMag150,
      `Expected 150% Auto Enhance amount to amplify slider magnitudes over 100% (${sumMag100.toFixed(1)}), got ${sumMag150.toFixed(1)}`
    ).toBeGreaterThan(sumMag100);

    for (const intKey of [
      "temperature",
      "tint",
      "contrast",
      "highlights",
      "shadows",
      "whites",
      "blacks",
      "vibrance",
    ] as const) {
      expect(
        Number.isInteger(state150[intKey]),
        `Expected integer slider "${intKey}" at 150% amount to remain an integer, got ${state150[intKey]}`
      ).toBe(true);
    }

    // 4. Reset All hides slider-auto-enhance-amount & scene pill cleanly
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 3);
    await expect(amountSlider).toHaveCount(0);
    await expect(page.getByTestId("auto-enhance-scene-pill")).toHaveCount(0);
  });

  test("AC-D4.4 & AC-D4.8: Pro Export TIFF 16-bit + Include EXIF Toggle & Non-Blocking Worker 2x Super Resolution", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const initialCount = await getGridPhotoCount(page);
    expect(initialCount).toBe(6);

    await openDevelopForPhoto(page, "demo-05-atrium-geometry");

    // 1. Open Export Modal -> verify TIFF 16-bit format & Include EXIF toggle (checked by default)
    await page.getByTestId("btn-open-export").click();
    const exportModal = page.getByTestId("export-modal");
    await expect(exportModal).toBeVisible();

    const tiff16Btn = page.getByTestId("export-format-tiff16");
    const includeExifToggle = page.getByTestId("toggle-export-include-exif");
    await expect(tiff16Btn).toBeVisible();
    await expect(includeExifToggle).toBeVisible();
    expect(
      await isCheckboxOn(includeExifToggle),
      "Expected Include EXIF toggle to default ON (true)"
    ).toBe(true);

    // Select TIFF 16-bit & toggle Include EXIF off then back on cleanly
    await tiff16Btn.click();
    await includeExifToggle.click();
    expect(await isCheckboxOn(includeExifToggle)).toBe(false);
    await includeExifToggle.click();
    expect(await isCheckboxOn(includeExifToggle)).toBe(true);

    // Close Export Modal cleanly
    await page.keyboard.press("Escape");
    await expect(exportModal).toHaveCount(0);

    // 2. Run 2x Structure-Tensor Super Resolution via Web Worker (non-blocking)
    await page.getByTestId("btn-open-enhance").click();
    const srModal = page.getByTestId("super-res-modal");
    await expect(srModal).toBeVisible();
    await expect(page.getByTestId("super-res-engine-badge")).toContainText(
      /Structure-Tensor/i
    );
    await waitForCanvasReady(page, "super-res-preview-canvas", 100, 100);

    await page.getByTestId("btn-confirm-super-res").click();
    await expect(srModal).toBeHidden({ timeout: 30_000 });
    await waitForDevelopReady(page);

    const enhancedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(enhancedSnap.nonZeroPixels).toBeGreaterThan(50);

    // 3. Verify enhanced photo added to Library Grid (6 -> 7) and persists cleanly across page.reload()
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
  });
});
