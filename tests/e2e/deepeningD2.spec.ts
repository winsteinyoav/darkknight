import { test, expect, Page } from "@playwright/test";

interface CanvasSamplePoint {
  xFrac: number;
  yFrac: number;
  r: number;
  g: number;
  b: number;
  luma: number;
}

interface DevelopCanvasSnapshot {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  upperBandStdLuma: number;
  darkP05Luma: number;
  pureWhiteRatio: number;
  meanEdgeGrad: number;
  nonZeroPixels: number;
  samples: CanvasSamplePoint[];
}

async function sampleCanvasByTestId(
  page: Page,
  testId: string
): Promise<DevelopCanvasSnapshot> {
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
    const stepX = Math.max(2, Math.floor(width / 56));
    const stepY = Math.max(2, Math.floor(height / 56));

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumLuma = 0;
    let pureWhiteCount = 0;
    let nonZeroPixels = 0;
    let sumEdgeGrad = 0;
    let edgePairs = 0;
    const upperLumas: number[] = [];
    const allLumas: number[] = [];
    const samples: CanvasSamplePoint[] = [];

    for (let y = 1; y < height - 1; y += stepY) {
      const yFrac = y / height;
      for (let x = 1; x < width - 1; x += stepX) {
        const xFrac = x / width;
        const i = (y * width + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;

        sumR += r;
        sumG += g;
        sumB += b;
        sumLuma += luma;
        allLumas.push(luma);
        if (yFrac >= 0.04 && yFrac <= 0.45) {
          upperLumas.push(luma);
        }
        if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
        if (r >= 251 && g >= 251 && b >= 251) pureWhiteCount++;

        const iRight = (y * width + (x + 1)) * 4;
        const lumaRight =
          0.2126 * data[iRight] +
          0.7152 * data[iRight + 1] +
          0.0722 * data[iRight + 2];
        const iDown = ((y + 1) * width + x) * 4;
        const lumaDown =
          0.2126 * data[iDown] +
          0.7152 * data[iDown + 1] +
          0.0722 * data[iDown + 2];
        sumEdgeGrad +=
          (Math.abs(lumaRight - luma) + Math.abs(lumaDown - luma)) * 0.5;
        edgePairs++;

        samples.push({ xFrac, yFrac, r, g, b, luma });
      }
    }

    const n = Math.max(1, samples.length);
    const upperMean =
      upperLumas.reduce((acc, v) => acc + v, 0) / Math.max(1, upperLumas.length);
    const upperVar =
      upperLumas.reduce((acc, v) => acc + (v - upperMean) * (v - upperMean), 0) /
      Math.max(1, upperLumas.length);

    allLumas.sort((a, b) => a - b);
    const p05Idx = Math.min(
      allLumas.length - 1,
      Math.max(0, Math.floor(allLumas.length * 0.05))
    );

    return {
      width,
      height,
      meanR: sumR / n,
      meanG: sumG / n,
      meanB: sumB / n,
      meanLuma: sumLuma / n,
      upperBandStdLuma: Math.sqrt(upperVar),
      darkP05Luma: allLumas[p05Idx] ?? 0,
      pureWhiteRatio: pureWhiteCount / n,
      meanEdgeGrad: sumEdgeGrad / Math.max(1, edgePairs),
      nonZeroPixels,
      samples,
    };
  }, testId);
}

function compareSnapshots(
  a: DevelopCanvasSnapshot,
  b: DevelopCanvasSnapshot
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
  await waitFrames(page, 3);
}

async function getGridPhotoCount(page: Page): Promise<number> {
  return page.locator('[data-testid^="photo-card-"]').count();
}

test.describe("DarkKnight Deepening Sprint D2 — HDR RGBA16F Filmic Roll-Off & Structure-Tensor SuperRes E2E Suite", () => {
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

  test("AC-D2.3 & AC-D2.7: RGBA16F HDR FBO Detection & Extended Highlight Recovery (+2.0 EV Exposure + -80 Highlights)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Verify develop-canvas exposes data-hdr-fbo ("rgba16f" or graceful "rgba8" fallback)
    const canvas = page.getByTestId("develop-canvas");
    const hdrFboMode = await canvas.getAttribute("data-hdr-fbo");
    expect(
      hdrFboMode,
      `Expected data-hdr-fbo to be "rgba16f" or "rgba8", got "${hdrFboMode}"`
    ).toMatch(/^(rgba16f|rgba8)$/);

    // 2. Baseline snapshot: untouched highlights remain bright with zero Before/After pop
    const baselineSnap = await sampleCanvasByTestId(page, "develop-canvas");
    await page.keyboard.press("\\");
    await waitFrames(page, 2);
    await expect(page.getByTestId("before-badge")).toBeVisible();
    const beforeBaselineSnap = await sampleCanvasByTestId(
      page,
      "develop-canvas"
    );
    await page.keyboard.press("\\");
    await waitFrames(page, 2);

    expect(
      compareSnapshots(baselineSnap, beforeBaselineSnap).meanAbsDelta,
      "Expected untouched Develop canvas to match Before view with <= 1.0 mean delta (zero gray pop)"
    ).toBeLessThanOrEqual(1.0);

    // 3. Push Exposure to +2.0 EV -> image brightens strongly & pushes highlights toward ceiling
    await setSliderAndCommit(page, "exposure", 2.0);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+2.00");
    const overexposedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      overexposedSnap.meanLuma,
      `Expected +2.0 EV to brighten meanLuma significantly over baseline (${baselineSnap.meanLuma.toFixed(1)})`
    ).toBeGreaterThan(baselineSnap.meanLuma + 25);

    // 4. Pull Highlights to -80 -> recovers extended HDR highlight range cleanly without flat-gray collapse
    await setSliderAndCommit(page, "highlights", -80);
    await expect(page.getByTestId("slider-value-highlights")).toHaveText("-80");
    const recoveredSnap = await sampleCanvasByTestId(page, "develop-canvas");

    expect(
      recoveredSnap.meanLuma,
      `Expected Highlights -80 to recover brightness below overexposed (${overexposedSnap.meanLuma.toFixed(1)}), got ${recoveredSnap.meanLuma.toFixed(1)}`
    ).toBeLessThan(overexposedSnap.meanLuma - 6);

    expect(
      recoveredSnap.pureWhiteRatio,
      `Expected Highlights -80 to reduce/keep pureWhiteRatio <= overexposed (${overexposedSnap.pureWhiteRatio.toFixed(3)})`
    ).toBeLessThanOrEqual(overexposedSnap.pureWhiteRatio);

    if (overexposedSnap.pureWhiteRatio > 0.05) {
      expect(recoveredSnap.pureWhiteRatio).toBeLessThan(
        overexposedSnap.pureWhiteRatio - 0.02
      );
    }

    // Upper sky / bright zone retains healthy tonal gradient texture (not collapsed to flat gray!)
    expect(
      recoveredSnap.upperBandStdLuma,
      `Expected recovered bright sky band to preserve tonal gradient variance (> 8.0), got ${recoveredSnap.upperBandStdLuma.toFixed(2)}`
    ).toBeGreaterThan(8.0);

    // 5. Reset All restores baseline cleanly
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 3);
    const resetSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(compareSnapshots(baselineSnap, resetSnap).meanAbsDelta).toBeLessThan(
      2.0
    );
  });

  test("AC-D2.4: Black-Point Anchor Under Strong Shadow Lift (+80) & Untouched Before/After C1 Identity", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    // High-contrast night scene with deep true blacks + rich shadows + bright neon highlights
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");

    // 1. Untouched Before/After (\) identity check: <= 1.0 mean pixel delta (exact 1.0 -> 1.0 shoulder)
    const untouchedAfter = await sampleCanvasByTestId(page, "develop-canvas");
    await page.keyboard.press("\\");
    await waitFrames(page, 2);
    await expect(page.getByTestId("before-badge")).toBeVisible();
    const untouchedBefore = await sampleCanvasByTestId(page, "develop-canvas");
    await page.keyboard.press("\\");
    await waitFrames(page, 2);
    await expect(page.getByTestId("before-badge")).toHaveCount(0);

    const identityDiff = compareSnapshots(untouchedAfter, untouchedBefore);
    expect(
      identityDiff.meanAbsDelta,
      `Expected untouched Before/After identity <= 1.0 mean delta, got ${identityDiff.meanAbsDelta.toFixed(3)}`
    ).toBeLessThanOrEqual(1.0);

    // 2. Push Shadows to +80 -> mid-shadows lift visibly while deepest blacks remain anchored (no milky gray washout)
    await setSliderAndCommit(page, "shadows", 80);
    await expect(page.getByTestId("slider-value-shadows")).toHaveText("+80");
    const liftedSnap = await sampleCanvasByTestId(page, "develop-canvas");

    let midShadowCount = 0;
    let midShadowLiftSum = 0;
    let deepBlackCount = 0;
    let deepBlackLiftSum = 0;

    const len = Math.min(
      untouchedAfter.samples.length,
      liftedSnap.samples.length
    );
    for (let i = 0; i < len; i++) {
      const baseL = untouchedAfter.samples[i].luma;
      const liftedL = liftedSnap.samples[i].luma;
      if (baseL >= 20 && baseL <= 105) {
        midShadowLiftSum += liftedL - baseL;
        midShadowCount++;
      } else if (baseL <= 12) {
        deepBlackLiftSum += liftedL - baseL;
        deepBlackCount++;
      }
    }

    expect(midShadowCount).toBeGreaterThan(20);
    const meanMidShadowLift = midShadowLiftSum / midShadowCount;
    expect(
      meanMidShadowLift,
      `Expected Shadows +80 to visibly lift mid-shadows (>= +8 luma), got ${meanMidShadowLift.toFixed(2)}`
    ).toBeGreaterThanOrEqual(8.0);

    // Darkest 5% tones stay rich and anchored instead of washing out to milky gray
    expect(
      liftedSnap.darkP05Luma,
      `Expected black-point anchor to keep darkest 5% luma < 45 (not milky gray), got ${liftedSnap.darkP05Luma.toFixed(2)}`
    ).toBeLessThan(45);

    if (deepBlackCount >= 10) {
      const meanDeepBlackLift = deepBlackLiftSum / deepBlackCount;
      expect(
        meanDeepBlackLift,
        `Expected black-anchored deep blacks (lift=${meanDeepBlackLift.toFixed(2)}) to lift less than mid-shadows (${meanMidShadowLift.toFixed(2)})`
      ).toBeLessThan(meanMidShadowLift);
    }

    // 3. Undo (Ctrl+Z) restores baseline cleanly
    await page.keyboard.press("Control+z");
    await waitFrames(page, 3);
    await expect(page.getByTestId("slider-value-shadows")).toHaveText("0");
    const undoneSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(untouchedAfter, undoneSnap).meanAbsDelta
    ).toBeLessThan(2.0);
  });

  test("AC-D2.7: Structure-Tensor Tiled Super Resolution Modal (2x on EOS R50 .CR3), Sharp Develop Render & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const initialCount = await getGridPhotoCount(page);
    expect(initialCount).toBe(6);

    // 1. Open Canon EOS R50 .CR3 (DK_005_Atrium_R50.CR3, 1000x1000) in Develop
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");
    await expect(page.getByTestId("raw-camera-readout")).toContainText(
      /Canon EOS R50/i
    );

    // 2. Open Super Resolution Modal -> verify Structure-Tensor engine badge & 2000 x 2000 readout
    await page.getByTestId("btn-open-enhance").click();
    const modal = page.getByTestId("super-res-modal");
    await expect(modal).toBeVisible();

    const engineBadge = page.getByTestId("super-res-engine-badge");
    await expect(engineBadge).toBeVisible();
    await expect(engineBadge).toContainText(/Structure-Tensor/i);

    const dimsReadout = page.getByTestId("super-res-dimensions-readout");
    await expect(dimsReadout).toContainText(/2000\s*[×x]\s*2000/i);
    await waitForCanvasReady(page, "super-res-preview-canvas", 100, 100);

    // 3. Run 2x Structure-Tensor Tiled Super Resolution -> modal closes & enhanced photo is selected in Develop
    await page.getByTestId("btn-confirm-super-res").click();
    await expect(modal).toBeHidden({ timeout: 30_000 });
    await waitForDevelopReady(page);

    const enhancedDevelopSnap = await sampleCanvasByTestId(
      page,
      "develop-canvas"
    );
    expect(enhancedDevelopSnap.nonZeroPixels).toBeGreaterThan(50);
    // At 2x pixel density (2000x2000), 1px-adjacent slope across Atrium's smooth architectural walls halves (~0.63) while edges remain crisp
    expect(
      enhancedDevelopSnap.meanEdgeGrad,
      `Expected sharp non-blurry enhanced photo on develop-canvas (meanEdgeGrad=${enhancedDevelopSnap.meanEdgeGrad.toFixed(2)})`
    ).toBeGreaterThan(0.35);

    // 4. Verify enhanced 2000 x 2000 photo in Library Grid & Inspector (original intact, count 6 -> 7)
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(() => getGridPhotoCount(page), { timeout: 10_000 })
      .toBe(initialCount + 1);

    const enhancedCard = page
      .locator('[data-testid^="photo-card-"]')
      .filter({ hasText: /Enhanced-SR2x/i })
      .first();
    await expect(enhancedCard).toBeVisible();
    await enhancedCard.click();

    const inspector = page.locator("aside.side-panel-right");
    await expect(inspector).toContainText(/2000\s*[×x]\s*2000/i);
    await expect(inspector).toContainText(/Canon EOS R50/i);

    // 5. Full reload persistence: enhanced 2000 x 2000 photo survives reload & renders cleanly in Develop
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(() => getGridPhotoCount(page), { timeout: 10_000 })
      .toBe(initialCount + 1);

    const reloadedEnhancedCard = page
      .locator('[data-testid^="photo-card-"]')
      .filter({ hasText: /Enhanced-SR2x/i })
      .first();
    await expect(reloadedEnhancedCard).toBeVisible();
    await reloadedEnhancedCard.click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const reloadedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(reloadedSnap.nonZeroPixels).toBeGreaterThan(50);
    expect(reloadedSnap.meanEdgeGrad).toBeGreaterThan(0.35);
  });
});
