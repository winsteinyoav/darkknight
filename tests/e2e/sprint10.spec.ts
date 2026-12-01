import { test, expect, Locator, Page } from "@playwright/test";

interface CanvasSamplePoint {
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
  meanNeighborDiff: number;
  nonZeroPixels: number;
  pureBlackRatio: number;
  pureWhiteRatio: number;
  thresholdOnlyRatio: number;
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
    const stepX = Math.max(2, Math.floor(width / 64));
    const stepY = Math.max(2, Math.floor(height / 64));

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumLuma = 0;
    let sumNeighborDiff = 0;
    let neighborPairs = 0;
    let nonZeroPixels = 0;
    let pureBlackCount = 0;
    let pureWhiteCount = 0;
    let thresholdOnlyCount = 0;
    const samples: CanvasSamplePoint[] = [];

    const isChannelExtreme = (v: number) => v <= 4 || v >= 251;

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
        if (r <= 4 && g <= 4 && b <= 4) pureBlackCount++;
        if (r >= 251 && g >= 251 && b >= 251) pureWhiteCount++;
        if (isChannelExtreme(r) && isChannelExtreme(g) && isChannelExtreme(b)) {
          thresholdOnlyCount++;
        }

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
        sumNeighborDiff +=
          (Math.abs(lumaRight - luma) + Math.abs(lumaDown - luma)) * 0.5;
        neighborPairs++;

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
      meanNeighborDiff: sumNeighborDiff / Math.max(1, neighborPairs),
      nonZeroPixels,
      pureBlackRatio: pureBlackCount / n,
      pureWhiteRatio: pureWhiteCount / n,
      thresholdOnlyRatio: thresholdOnlyCount / n,
      samples,
    };
  }, testId);
}

async function sampleDevelopCanvas(page: Page): Promise<DevelopCanvasSnapshot> {
  return sampleCanvasByTestId(page, "develop-canvas");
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

async function waitForCanvasReady(page: Page, testId: string): Promise<void> {
  await expect(page.getByTestId(testId)).toBeVisible();
  await expect
    .poll(
      async () => {
        try {
          const snap = await sampleCanvasByTestId(page, testId);
          return (
            snap.width > 100 && snap.height > 100 && snap.nonZeroPixels > 50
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
  await waitForCanvasReady(page, "develop-canvas");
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
  const nrPanel = page.getByTestId("panel-noise-reduction");
  if (!(await nrPanel.isVisible().catch(() => false))) {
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
    await nrPanel.locator('button, [role="button"]').first().click();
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
    page.locator('[data-testid^="history-item-"]').filter({ hasText: pattern }).first()
  ).toBeVisible();
}

async function openDevelopForPhoto(page: Page, photoId: string): Promise<void> {
  const card = page.getByTestId(`photo-card-${photoId}`);
  await expect(card).toBeVisible();
  await card.click();
  await page.keyboard.press("d");
  await waitForDevelopReady(page);
}

async function getGridPhotoCount(page: Page): Promise<number> {
  return page.locator('[data-testid^="photo-card-"]').count();
}

test.describe("DarkKnight Sprint 10 — Alt-Clip, Auto Enhance, SuperRes 2x/4x & Night Denoise E2E Suite", () => {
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

  test("AC-10.3: Dedicated Clipping (J) Button & Blown-Out Alt-Drag Threshold Clipping Mask (Highlights & Shadows)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const canvas = page.getByTestId("develop-canvas");
    const clipBtn = page.getByTestId("btn-toggle-clipping");
    await expect(clipBtn).toBeVisible();
    await expect(canvas).toHaveAttribute("data-clipping", "false");
    await expect(canvas).toHaveAttribute("data-clipping-threshold", "off");
    await expect(page.getByTestId("alt-clipping-badge")).toHaveCount(0);

    // Push exposure high so blown-out highlights exist on the canvas
    await setSliderAndCommit(page, "exposure", 2.5);
    const brightColorSnap = await sampleDevelopCanvas(page);
    expect(brightColorSnap.pureBlackRatio).toBeLessThan(0.5);

    // 1. Dedicated Clipping (J) toolbar button toggles clipping overlay
    await clipBtn.click();
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-clipping", "true");
    const overlayOnSnap = await sampleDevelopCanvas(page);
    expect(
      compareSnapshots(brightColorSnap, overlayOnSnap).maxPixelDelta
    ).toBeGreaterThan(20);

    await clipBtn.click();
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-clipping", "false");

    // 2. Hold Alt + drag slider-whites -> pure-black Highlight Clipping Threshold Mask
    const whitesSlider = page.getByTestId("slider-whites");
    await whitesSlider.scrollIntoViewIfNeeded();
    const whitesBox = await whitesSlider.boundingBox();
    expect(whitesBox).not.toBeNull();

    await page.keyboard.down("Alt");
    await page.mouse.move(
      whitesBox!.x + whitesBox!.width * 0.65,
      whitesBox!.y + whitesBox!.height / 2
    );
    await page.mouse.down();
    await page.mouse.move(
      whitesBox!.x + whitesBox!.width * 0.85,
      whitesBox!.y + whitesBox!.height / 2,
      { steps: 4 }
    );
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute(
      "data-clipping-threshold",
      "highlights"
    );
    await expect(page.getByTestId("alt-clipping-badge")).toBeVisible();

    const hiMaskSnap = await sampleDevelopCanvas(page);
    // Highlight mask renders safe pixels pure black (0,0,0) and blown channels at 0/255 extremes
    expect(hiMaskSnap.thresholdOnlyRatio).toBeGreaterThan(0.9);
    expect(hiMaskSnap.pureBlackRatio).toBeGreaterThan(0.15);
    expect(
      compareSnapshots(brightColorSnap, hiMaskSnap).meanAbsDelta
    ).toBeGreaterThan(20);

    // Release pointer & Alt -> normal full-color image restores cleanly
    await page.mouse.up();
    await page.keyboard.up("Alt");
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute("data-clipping-threshold", "off");
    await expect(page.getByTestId("alt-clipping-badge")).toHaveCount(0);
    const restoredAfterHi = await sampleDevelopCanvas(page);
    expect(restoredAfterHi.thresholdOnlyRatio).toBeLessThan(0.6);

    // 3. Hold Alt + drag slider-blacks -> pure-white Shadow Clipping Threshold Mask
    await setSliderAndCommit(page, "exposure", -1.5);
    const darkColorSnap = await sampleDevelopCanvas(page);

    const blacksSlider = page.getByTestId("slider-blacks");
    await blacksSlider.scrollIntoViewIfNeeded();
    const blacksBox = await blacksSlider.boundingBox();
    expect(blacksBox).not.toBeNull();

    await page.keyboard.down("Alt");
    await page.mouse.move(
      blacksBox!.x + blacksBox!.width * 0.4,
      blacksBox!.y + blacksBox!.height / 2
    );
    await page.mouse.down();
    await page.mouse.move(
      blacksBox!.x + blacksBox!.width * 0.15,
      blacksBox!.y + blacksBox!.height / 2,
      { steps: 4 }
    );
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute("data-clipping-threshold", "shadows");
    await expect(page.getByTestId("alt-clipping-badge")).toBeVisible();

    const shMaskSnap = await sampleDevelopCanvas(page);
    // Shadow mask renders safe pixels pure white (255,255,255) and crushed channels at 0/255 extremes
    expect(shMaskSnap.thresholdOnlyRatio).toBeGreaterThan(0.9);
    expect(shMaskSnap.pureWhiteRatio).toBeGreaterThan(0.15);
    expect(
      compareSnapshots(darkColorSnap, shMaskSnap).meanAbsDelta
    ).toBeGreaterThan(20);

    // Release pointer & Alt -> restores full color view cleanly
    await page.mouse.up();
    await page.keyboard.up("Alt");
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute("data-clipping-threshold", "off");
    await expect(page.getByTestId("alt-clipping-badge")).toHaveCount(0);
    const restoredAfterSh = await sampleDevelopCanvas(page);
    expect(restoredAfterSh.thresholdOnlyRatio).toBeLessThan(0.6);
  });

  test("AC-10.4: 1-Click Auto Enhance (btn-auto-enhance & Shift+A), Idempotency, History & Single Undo", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const baseSnap = await sampleDevelopCanvas(page);
    const autoEnhanceBtn = page.getByTestId("btn-auto-enhance");
    await expect(autoEnhanceBtn).toBeVisible();
    await expect(autoEnhanceBtn).toBeEnabled();

    // 1. Click Auto Enhance -> updates Tone + WB + Presence (+18 Vibrance, +12 Clarity, +6 Dehaze)
    await autoEnhanceBtn.click();
    await waitFrames(page, 3);

    const readBasicState = async () => ({
      temperature: await page.getByTestId("slider-temperature").inputValue(),
      tint: await page.getByTestId("slider-tint").inputValue(),
      exposure: await page.getByTestId("slider-exposure").inputValue(),
      contrast: await page.getByTestId("slider-contrast").inputValue(),
      highlights: await page.getByTestId("slider-highlights").inputValue(),
      shadows: await page.getByTestId("slider-shadows").inputValue(),
      whites: await page.getByTestId("slider-whites").inputValue(),
      blacks: await page.getByTestId("slider-blacks").inputValue(),
      vibrance: await page.getByTestId("slider-vibrance").inputValue(),
    });

    const firstRun = await readBasicState();
    // Deepening D1 Scene-Adaptive Auto Enhance: adaptive vibrance in [0, 26] & multiple sliders tuned
    expect(Number(firstRun.vibrance)).toBeGreaterThanOrEqual(0);
    expect(Number(firstRun.vibrance)).toBeLessThanOrEqual(26);
    const nonZeroCount = Object.values(firstRun).filter(
      (v) => Math.abs(Number(v)) > 0
    ).length;
    expect(nonZeroCount).toBeGreaterThanOrEqual(2);

    // Verify Effects presence polish stays strictly within D1 noise-aware adaptive bounds
    const effectsPanel = page.getByTestId("panel-effects");
    if (await effectsPanel.isVisible().catch(() => false)) {
      const claritySlider = page.getByTestId("slider-clarity");
      if (!(await claritySlider.isVisible().catch(() => false))) {
        await effectsPanel.scrollIntoViewIfNeeded();
        await effectsPanel.locator('button, [role="button"]').first().click();
      }
      const clarityVal = Number(await claritySlider.inputValue());
      const dehazeVal = Number(await page.getByTestId("slider-dehaze").inputValue());
      expect(clarityVal).toBeGreaterThanOrEqual(0);
      expect(clarityVal).toBeLessThanOrEqual(14);
      expect(dehazeVal).toBeGreaterThanOrEqual(0);
      expect(dehazeVal).toBeLessThanOrEqual(14);
    }

    const enhancedSnap = await sampleDevelopCanvas(page);
    expect(compareSnapshots(baseSnap, enhancedSnap).meanAbsDelta).toBeGreaterThan(
      1.5
    );

    // 2. Verify History logs "Auto Enhance"
    await expectHistoryEntry(page, /Auto Enhance/i);

    // 3. Idempotency: clicking Auto Enhance again produces exact same slider values
    await autoEnhanceBtn.scrollIntoViewIfNeeded();
    await autoEnhanceBtn.click();
    await waitFrames(page, 2);
    const secondRun = await readBasicState();
    expect(secondRun).toEqual(firstRun);

    // 4. Single Ctrl+Z restores ALL Auto Enhance adjustments back to baseline
    await page.keyboard.press("Control+z");
    await waitFrames(page, 3);
    const undoneState = await readBasicState();
    expect(Number(undoneState.exposure)).toBe(0);
    expect(Number(undoneState.vibrance)).toBe(0);
    expect(Number(undoneState.temperature)).toBe(0);
    expect(Number(undoneState.tint)).toBe(0);

    const undoneSnap = await sampleDevelopCanvas(page);
    expect(compareSnapshots(baseSnap, undoneSnap).meanAbsDelta).toBeLessThan(
      2.0
    );

    // 5. Shift+A keyboard shortcut triggers identical Auto Enhance & is undoable
    await page.keyboard.press("Shift+A");
    await waitFrames(page, 3);
    const shortcutRun = await readBasicState();
    expect(shortcutRun).toEqual(firstRun);

    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    expect(Number(await page.getByTestId("slider-vibrance").inputValue())).toBe(
      0
    );
  });

  test("AC-10.6 & AC-10.7: Super Resolution Modal (Ctrl+Shift+I & Button), 2x/4x Readout, Live Split, ONNX Hook & Catalog Persistence", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const initialCount = await getGridPhotoCount(page);
    expect(initialCount).toBe(6);

    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Open modal via Ctrl+Shift+I
    await page.keyboard.press("Control+Shift+I");
    const modal = page.getByTestId("super-res-modal");
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("super-res-engine-badge")).toBeVisible();
    await expect(page.getByTestId("super-res-onnx-input")).toBeAttached();

    // 2. Verify live preview canvas renders non-blank pixels & 2x dimensions (1200x800 -> 2400x1600)
    await waitForCanvasReady(page, "super-res-preview-canvas");
    const dimsReadout = page.getByTestId("super-res-dimensions-readout");
    await expect(dimsReadout).toContainText(/2400\s*[×x]\s*1600/i);

    // 3. Switch to 4x -> dimensions double to 4800 x 3200
    await page.getByTestId("super-res-scale-4x").click();
    await waitFrames(page, 2);
    await expect(dimsReadout).toContainText(/4800\s*[×x]\s*3200/i);

    // 4. Switch back to 2x & scrub split + denoise/sharpen sliders
    await page.getByTestId("super-res-scale-2x").click();
    await waitFrames(page, 2);
    await expect(dimsReadout).toContainText(/2400\s*[×x]\s*1600/i);

    const splitSlider = page.getByTestId("super-res-split-slider");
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

    await page.getByTestId("slider-superres-denoise").fill("30");
    await page.getByTestId("slider-superres-sharpen").fill("65");
    await waitFrames(page, 2);

    // 5. Exercise Local ONNX model selector hook with valid protobuf header bytes (graceful fallback)
    const onnxBuffer = (
      globalThis as unknown as {
        Buffer: { from(data: readonly number[]): never };
      }
    ).Buffer.from([
      0x08, 0x07, 0x12, 0x09, 0x44, 0x61, 0x72, 0x6b, 0x4b, 0x6e, 0x69, 0x67,
      0x68, 0x74, 0x00, 0x01,
    ]);
    await page.getByTestId("super-res-onnx-input").setInputFiles({
      name: "RealESRGAN_x2plus.onnx",
      mimeType: "application/octet-stream",
      buffer: onnxBuffer,
    });
    await waitFrames(page, 2);
    await expect(page.getByTestId("super-res-engine-badge")).toBeVisible();

    // 6. Cancel closes cleanly without mutating catalog
    await page.getByTestId("btn-cancel-super-res").click();
    await expect(modal).toBeHidden();

    // 7. Re-open via Develop Toolbar button and run 2x Super Resolution
    await page.getByTestId("btn-open-enhance").click();
    await expect(modal).toBeVisible();
    await page.getByTestId("super-res-scale-2x").click();
    await page.getByTestId("btn-confirm-super-res").click();
    await expect(modal).toBeHidden({ timeout: 30_000 });
    await waitFrames(page, 3);

    // 8. Verify Library Grid now shows 7 photos with new _Enhanced-SR2x (2x dims) & original intact
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(() => getGridPhotoCount(page), { timeout: 10_000 })
      .toBe(initialCount + 1);
    await expect(page.getByTestId("photo-card-demo-01-golden-alps")).toBeVisible();
    const sr2xCard = page
      .locator('[data-testid^="photo-card-"]')
      .filter({ hasText: /Enhanced-SR2x/i })
      .first();
    await expect(sr2xCard).toBeVisible();
    await sr2xCard.click();
    await expect(page.locator("aside.side-panel-right")).toContainText(
      /2400\s*[×x]\s*1600/i
    );

    // 9. Reload persistence: all 7 photos remain intact after full page reload
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(() => getGridPhotoCount(page), { timeout: 10_000 })
      .toBe(initialCount + 1);
    await expect(page.getByTestId("library-grid")).toContainText(
      /Enhanced-SR2x/i
    );
  });

  test("AC-10.8: One-Click Night Denoise, Multi-Scale Controls, History, Undo, Reload Persistence & Reset NR", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");

    const baseSnap = await sampleDevelopCanvas(page);
    await ensureNoiseReductionExpanded(page);

    const nightBtn = page.getByTestId("btn-night-denoise");
    const nightToggle = page.getByTestId("toggle-nr-night-mode");
    const detailSlider = page.getByTestId("slider-nrDetail");
    const smoothSlider = page.getByTestId("slider-nrSmoothness");

    await expect(nightBtn).toBeVisible();
    await expect(nightToggle).toBeVisible();
    await expect(detailSlider).toBeVisible();
    await expect(smoothSlider).toBeVisible();

    // Defaults: nrDetail = 50, nrSmoothness = 50, Night Mode OFF
    expect(await isToggleOn(nightToggle)).toBe(false);
    await expect(detailSlider).toHaveValue("50");
    await expect(smoothSlider).toHaveValue("50");

    // 1. Click 1-click Night Denoise -> sets canonical preset values & engages Night Mode
    await nightBtn.click();
    await waitFrames(page, 3);

    expect(await isToggleOn(nightToggle)).toBe(true);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("65");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("80");
    await expect(detailSlider).toHaveValue("60");
    await expect(smoothSlider).toHaveValue("75");
    await expect(page.getByTestId("slider-value-nrDetail")).toContainText("60");
    await expect(page.getByTestId("slider-value-nrSmoothness")).toContainText(
      "75"
    );

    const nightSnap = await sampleDevelopCanvas(page);
    const diffNight = compareSnapshots(baseSnap, nightSnap);
    expect(
      diffNight.meanAbsDelta > 0.25 || diffNight.maxPixelDelta >= 3
    ).toBe(true);

    // 2. Verify History logs "Night Denoise" & Ctrl+Z undoes cleanly
    await expectHistoryEntry(page, /Night Denoise/i);

    await page.keyboard.press("Control+z");
    await waitFrames(page, 3);
    expect(await isToggleOn(nightToggle)).toBe(false);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("0");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("0");
    await expect(detailSlider).toHaveValue("50");
    await expect(smoothSlider).toHaveValue("50");

    // Redo restores Night Denoise
    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    expect(await isToggleOn(nightToggle)).toBe(true);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("65");

    // 3. Customize Detail & Smoothness and verify persistence across reload
    await setSliderAndCommit(page, "nrDetail", 85);
    await setSliderAndCommit(page, "nrSmoothness", 90);
    await page.waitForTimeout(450);

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");
    await ensureNoiseReductionExpanded(page);

    expect(await isToggleOn(page.getByTestId("toggle-nr-night-mode"))).toBe(
      true
    );
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("65");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("80");
    await expect(page.getByTestId("slider-nrDetail")).toHaveValue("85");
    await expect(page.getByTestId("slider-nrSmoothness")).toHaveValue("90");

    // 4. Reset NR restores defaults & turns Night Mode OFF
    await page.getByTestId("btn-reset-nr").click();
    await waitFrames(page, 2);
    expect(await isToggleOn(page.getByTestId("toggle-nr-night-mode"))).toBe(
      false
    );
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("0");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("0");
    await expect(page.getByTestId("slider-nrDetail")).toHaveValue("50");
    await expect(page.getByTestId("slider-nrSmoothness")).toHaveValue("50");
  });

  test("AC-10.9: Canon EOS R50 .CR3 Workflow — Auto Enhance + Night Denoise + 2x Super Resolution Preserves EXIF", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");

    // Verify Canon EOS R50 RAW info is visible
    await expect(page.locator("body")).toContainText(/Canon EOS R50/i);

    // 1. Apply 1-click Scene-Adaptive Auto Enhance
    await page.getByTestId("btn-auto-enhance").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("auto-enhance-scene-pill")).toBeVisible();
    const r50Vib = Number(await page.getByTestId("slider-vibrance").inputValue());
    expect(r50Vib).toBeGreaterThanOrEqual(0);
    expect(r50Vib).toBeLessThanOrEqual(26);

    // 2. Apply 1-click Night Denoise
    await ensureNoiseReductionExpanded(page);
    await page.getByTestId("btn-night-denoise").click();
    await waitFrames(page, 2);
    expect(await isToggleOn(page.getByTestId("toggle-nr-night-mode"))).toBe(
      true
    );

    // 3. Run 2x Super Resolution (1000x1000 -> 2000x2000)
    await page.getByTestId("btn-open-enhance").click();
    const modal = page.getByTestId("super-res-modal");
    await expect(modal).toBeVisible();
    await expect(
      page.getByTestId("super-res-dimensions-readout")
    ).toContainText(/2000\s*[×x]\s*2000/i);

    await page.getByTestId("btn-confirm-super-res").click();
    await expect(modal).toBeHidden({ timeout: 30_000 });
    await waitFrames(page, 3);

    // 4. Verify enhanced photo in Library Grid preserves Canon EOS R50 EXIF & original stays intact
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(() => getGridPhotoCount(page), { timeout: 10_000 })
      .toBe(7);
    await expect(
      page.getByTestId("photo-card-demo-05-atrium-geometry")
    ).toBeVisible();

    const enhancedCard = page
      .locator('[data-testid^="photo-card-"]')
      .filter({ hasText: /Enhanced-SR2x/i })
      .first();
    await expect(enhancedCard).toBeVisible();
    await enhancedCard.click();
    const inspector = page.locator("aside.side-panel-right");
    await expect(inspector).toContainText(/Canon EOS R50/i);
    await expect(inspector).toContainText(/2000\s*[×x]\s*2000/i);
  });

  test("AC-10.10: Sprint 10 Keyboard Shortcuts (Shift+A, Alt+Drag, Ctrl+Shift+I) Documented in Shortcuts Modal (?)", async ({
    page,
  }) => {
    await page.keyboard.press("?");
    const modal = page.getByTestId("shortcuts-modal");
    await expect(modal).toBeVisible();

    await expect(modal).toContainText(/Shift\s*\+\s*A/i);
    await expect(modal).toContainText(/Auto Enhance/i);
    await expect(modal).toContainText(/Alt\s*\+\s*Drag/i);
    await expect(modal).toContainText(/Shift\s*\+\s*I/i);
    await expect(modal).toContainText(/Super Resolution/i);

    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();
  });
});
