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

function parseKelvin(text: string): number {
  const digits = text.replace(/[^0-9]/g, "");
  return digits ? Number(digits) : NaN;
}

test.describe("DarkKnight Deepening Sprint D8 — Horizon Ruler, Color Range Mask & Kelvin WB E2E Suite", () => {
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

  test("AC-D8.2: Crop Mode Auto Straighten & Interactive Horizon Level Ruler (Drag Line, Level Angle & Undo)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Open Crop Mode (R) -> verify Auto Straighten & Horizon Ruler buttons are visible and enabled
    await page.keyboard.press("r");
    const cropOverlay = page.getByTestId("crop-overlay");
    const cropToolbar = page.getByTestId("crop-toolbar");
    await expect(cropOverlay).toBeVisible();
    await expect(cropToolbar).toBeVisible();

    const autoStraightenBtn = page.getByTestId("btn-auto-straighten");
    const horizonToolBtn = page.getByTestId("btn-horizon-tool");
    await expect(autoStraightenBtn).toBeVisible();
    await expect(autoStraightenBtn).toBeEnabled();
    await expect(horizonToolBtn).toBeVisible();
    await expect(horizonToolBtn).toBeEnabled();

    // 2. Click Auto Straighten cleanly (zero errors)
    await autoStraightenBtn.click();
    await waitFrames(page, 2);

    const straightenSlider = page.getByTestId("slider-straighten");
    const straightenBeforeRuler = Number(await straightenSlider.inputValue());

    // 3. Activate Horizon Level Ruler -> drag a ~7.5 deg tilted line across crop-overlay
    await horizonToolBtn.click();
    await expect(cropOverlay).toHaveAttribute("data-horizon-mode", "true");

    const box = await cropOverlay.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width * 0.25;
    const startY = box!.y + box!.height * 0.45;
    const endX = box!.x + box!.width * 0.75;
    const endY = box!.y + box!.height * 0.55;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(endX, endY, { steps: 6 });
    await waitFrames(page, 2);

    // Live SVG horizon ruler line renders while dragging
    await expect(page.getByTestId("horizon-ruler-line")).toBeVisible();

    // 4. Release pointer -> exits horizon mode & applies non-zero leveling angle (|angle| >= 1.5 deg)
    await page.mouse.up();
    await waitFrames(page, 3);

    await expect(cropOverlay).toHaveAttribute("data-horizon-mode", "false");
    const leveledAngle = Number(await straightenSlider.inputValue());
    expect(
      Math.abs(leveledAngle),
      `Expected Horizon Level Ruler drag to set a non-zero straighten angle (|angle| >= 1.5°), got ${leveledAngle}°`
    ).toBeGreaterThanOrEqual(1.5);
    await expect(page.getByTestId("slider-value-straighten")).not.toHaveText(
      "0.0°"
    );

    // 5. Undo (Ctrl+Z) restores straighten cleanly back to pre-ruler value
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    expect(Number(await straightenSlider.inputValue())).toBeCloseTo(
      straightenBeforeRuler,
      1
    );
  });

  test("AC-D8.3: Color Range Local Masking (Real-Time WebGL2, Ruby-Red Selective Preview & Reload Persistence)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");

    // 1. Expand Masks panel & add Color Range mask -> verify all 4 Color Range sliders render
    await ensureAccordionOpen(page, "panel-masks", "btn-add-mask-color-range");
    await page.getByTestId("btn-add-mask-color-range").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-mask-colorHue")).toBeVisible();
    await expect(page.getByTestId("slider-mask-colorRange")).toBeVisible();
    await expect(page.getByTestId("slider-mask-colorSatMin")).toBeVisible();
    await expect(page.getByTestId("slider-mask-colorFeather")).toBeVisible();

    // 2. Target Sky/Lake Blue (Hue 210°) and pull local Exposure to -3.0 -> measurable canvas update
    await setSliderAndCommit(page, "slider-mask-colorHue", 210);
    await setSliderAndCommit(page, "slider-mask-exposure", -3.0);

    const maskedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const maskDiff = compareSnapshots(baseSnap, maskedSnap);
    expect(
      maskDiff.meanAbsDelta > 1.0 || maskDiff.maxPixelDelta >= 12,
      `Expected Color Range mask (Hue 210°, Exp -3.0) to measurably darken blue regions (mean=${maskDiff.meanAbsDelta.toFixed(2)}, max=${maskDiff.maxPixelDelta.toFixed(2)})`
    ).toBe(true);

    // 3. Toggle Ruby-Red Mask Overlay ('o') -> selectively previews masked color regions, then restores cleanly
    await page.keyboard.press("o");
    await waitFrames(page, 3);
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-mask-overlay",
      "true"
    );
    const overlayOnSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(maskedSnap, overlayOnSnap).meanAbsDelta
    ).toBeGreaterThan(1.0);

    await page.keyboard.press("o");
    await waitFrames(page, 3);
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-mask-overlay",
      "false"
    );
    const overlayOffSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(maskedSnap, overlayOffSnap).meanAbsDelta
    ).toBeLessThan(2.0);

    // 4. Reload persistence: Color Range mask & sliders survive page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    await ensureAccordionOpen(page, "panel-masks", "slider-mask-colorHue");
    await expect(page.getByTestId("slider-mask-colorHue")).toHaveValue("210");
    expect(
      Number(await page.getByTestId("slider-mask-exposure").inputValue())
    ).toBeCloseTo(-3.0, 1);
  });

  test("AC-D8.4: Real Kelvin (2000K-12000K) Dual Readout & 6 Studio WB Presets (Tungsten, Shade, Custom & Undo)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const kelvinReadout = page.getByTestId("wb-kelvin-readout");
    const presetSelect = page.getByTestId("wb-preset-select");
    const tempSlider = page.getByTestId("slider-temperature");

    await expect(kelvinReadout).toBeVisible();
    await expect(presetSelect).toBeVisible();

    // 1. Default state: 5,500 K and "as-shot"
    await expect(kelvinReadout).toContainText("5,500 K");
    await expect(presetSelect).toHaveValue("as-shot");
    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");

    // 2. Select "tungsten" (3,200 K) -> cools temperature negative, shifts canvas cooler & logs WB Preset in History
    await presetSelect.selectOption("tungsten");
    await waitFrames(page, 3);

    const tungstenText = ((await kelvinReadout.textContent()) ?? "").trim();
    const tungstenK = parseKelvin(tungstenText);
    expect(
      tungstenK,
      `Expected Tungsten preset Kelvin readout <= 3300 K (around 3,200 K), got "${tungstenText}"`
    ).toBeLessThanOrEqual(3300);
    expect(tungstenK).toBeGreaterThanOrEqual(3000);
    expect(Number(await tempSlider.inputValue())).toBeLessThan(-25);

    const tungstenSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      tungstenSnap.meanB - tungstenSnap.meanR,
      "Expected Tungsten WB preset to shift develop-canvas visibly cooler (higher B - R)"
    ).toBeGreaterThan(baseSnap.meanB - baseSnap.meanR + 5);

    await expectHistoryEntry(page, /WB Preset/i);

    // 3. Select "shade" (7,500 K) -> warms temperature positive & Kelvin >= 7,400 K
    await presetSelect.selectOption("shade");
    await waitFrames(page, 3);

    const shadeText = ((await kelvinReadout.textContent()) ?? "").trim();
    const shadeK = parseKelvin(shadeText);
    expect(
      shadeK,
      `Expected Shade preset Kelvin readout >= 7400 K (around 7,500 K), got "${shadeText}"`
    ).toBeGreaterThanOrEqual(7400);
    expect(Number(await tempSlider.inputValue())).toBeGreaterThan(15);

    // 4. Manual temperature scrub updates Kelvin readout live & switches wb-preset-select to "custom"
    await setSliderAndCommit(page, "slider-temperature", -75);
    const customText = ((await kelvinReadout.textContent()) ?? "").trim();
    const customK = parseKelvin(customText);
    expect(customK).toBeLessThan(3000);
    await expect(presetSelect).toHaveValue("custom");

    // 5. Undo (Ctrl+Z) restores previous Shade preset cleanly
    await page.keyboard.press("Control+z");
    await waitFrames(page, 3);
    const undoneK = parseKelvin(
      ((await kelvinReadout.textContent()) ?? "").trim()
    );
    expect(undoneK).toBeGreaterThanOrEqual(7400);
  });
});
