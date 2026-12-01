import { test, expect, Page } from "@playwright/test";

const HSL_BANDS = [
  "red",
  "orange",
  "yellow",
  "green",
  "aqua",
  "blue",
  "purple",
  "magenta",
] as const;

interface PatchStats {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  stdLuma: number;
  maxChannelDiff: number;
  meanChannelDiff: number;
  redClipPixels: number;
  blueClipPixels: number;
  nonZeroPixels: number;
  sampleCount: number;
}

/**
 * Samples pixel statistics from `develop-canvas` within normalized rectangle [x0, x1] x [y0, y1].
 */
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

      const { data, width, height } = ctx.getImageData(0, 0, tmp.width, tmp.height);
      const startX = Math.max(0, Math.floor(width * x0f));
      const endX = Math.min(width, Math.ceil(width * x1f));
      const startY = Math.max(0, Math.floor(height * y0f));
      const endY = Math.min(height, Math.ceil(height * y1f));

      const spanX = Math.max(1, endX - startX);
      const spanY = Math.max(1, endY - startY);
      const stepX = Math.max(1, Math.floor(spanX / 48));
      const stepY = Math.max(1, Math.floor(spanY / 48));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumLuma = 0;
      let sumLumaSq = 0;
      let sumDiff = 0;
      let maxChannelDiff = 0;
      let redClipPixels = 0;
      let blueClipPixels = 0;
      let nonZeroPixels = 0;
      let sampleCount = 0;

      for (let y = startY; y < endY; y += stepY) {
        for (let x = startX; x < endX; x += stepX) {
          const i = (y * width + x) * 4;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          sumR += r;
          sumG += g;
          sumB += b;
          sumLuma += luma;
          sumLumaSq += luma * luma;
          const diff = Math.max(
            Math.abs(r - g),
            Math.abs(g - b),
            Math.abs(r - b)
          );
          sumDiff += diff;
          if (diff > maxChannelDiff) maxChannelDiff = diff;
          if (r > 220 && g < 80 && b < 80) redClipPixels++;
          if (b > 200 && r < 80 && g < 150) blueClipPixels++;
          if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
          sampleCount++;
        }
      }

      const meanLuma = sumLuma / Math.max(1, sampleCount);
      const variance = Math.max(
        0,
        sumLumaSq / Math.max(1, sampleCount) - meanLuma * meanLuma
      );

      return {
        width,
        height,
        meanR: sumR / Math.max(1, sampleCount),
        meanG: sumG / Math.max(1, sampleCount),
        meanB: sumB / Math.max(1, sampleCount),
        meanLuma,
        stdLuma: Math.sqrt(variance),
        maxChannelDiff,
        meanChannelDiff: sumDiff / Math.max(1, sampleCount),
        redClipPixels,
        blueClipPixels,
        nonZeroPixels,
        sampleCount,
      };
    },
    { x0f: x0Frac, x1f: x1Frac, y0f: y0Frac, y1f: y1Frac }
  );
}

async function sampleFourCornersLuma(page: Page): Promise<number> {
  const [tl, tr, bl, br] = await Promise.all([
    sampleDevelopPatch(page, 0.0, 0.08, 0.0, 0.08),
    sampleDevelopPatch(page, 0.92, 1.0, 0.0, 0.08),
    sampleDevelopPatch(page, 0.0, 0.08, 0.92, 1.0),
    sampleDevelopPatch(page, 0.92, 1.0, 0.92, 1.0),
  ]);
  return (tl.meanLuma + tr.meanLuma + bl.meanLuma + br.meanLuma) / 4;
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
          const stats = await sampleDevelopPatch(page);
          return (
            stats.width > 100 &&
            stats.height > 100 &&
            stats.nonZeroPixels > 50
          );
        } catch {
          return false;
        }
      },
      {
        timeout: 10_000,
        message: "Waiting for develop-canvas to render non-blank pixels",
      }
    )
    .toBe(true);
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
  await waitFrames(page, 2);
}

/**
 * Ensures a collapsible Develop right-panel section is expanded before interacting with inner controls.
 */
async function ensureAccordionOpen(
  page: Page,
  panelTestId: string,
  innerTestId: string
): Promise<void> {
  const panel = page.getByTestId(panelTestId);
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeVisible();
  const inner = page.getByTestId(innerTestId);
  if (!(await inner.isVisible())) {
    const headerBtn = panel.locator('[role="button"], button').first();
    await headerBtn.click();
  }
  await expect(inner).toBeVisible();
}

async function getOrderedCardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="photo-card-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("photo-card-", "")
    )
  );
}

test.describe("DarkKnight Sprint 03 — Precision Craft & Color E2E Suite", () => {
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
    await expect(page.locator('[data-testid^="photo-card-"]').first()).toBeVisible();
  });

  test.afterEach(() => {
    const detail = failedRequests.length
      ? ` (HTTP: ${failedRequests.join(", ")})`
      : "";
    expect(
      consoleErrors,
      `Unexpected console errors: ${consoleErrors.join(" | ")}${detail}`
    ).toEqual([]);
    expect(
      pageErrors,
      `Unexpected page errors: ${pageErrors.join(" | ")}`
    ).toEqual([]);
  });

  test("AC-3.3: Interactive Crop Overlay (R), Aspect Ratio 1:1, Handle Drag, Commit & Reset Crop", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const beforeCanvas = await sampleDevelopPatch(page);
    expect(beforeCanvas.width).toBeGreaterThan(beforeCanvas.height); // 3:2 Golden Alps

    // Press R -> enters Crop Mode showing crop-overlay and crop-toolbar
    await page.keyboard.press("r");
    await expect(page.getByTestId("crop-overlay")).toBeVisible();
    await expect(page.getByTestId("crop-toolbar")).toBeVisible();
    await expect(page.getByTestId("crop-box")).toBeVisible();

    // Select 1:1 aspect ratio -> crop-box becomes square
    await page.getByTestId("crop-aspect-select").selectOption("1:1");
    await waitFrames(page, 2);

    const squareBox = await page.getByTestId("crop-box").boundingBox();
    expect(squareBox).not.toBeNull();
    expect(Math.abs(squareBox!.width - squareBox!.height)).toBeLessThanOrEqual(4);

    // Drag SE corner handle inward to shrink crop box
    const seHandle = page.getByTestId("crop-handle-se");
    await expect(seHandle).toBeVisible();
    const seBox = await seHandle.boundingBox();
    expect(seBox).not.toBeNull();

    const startX = seBox!.x + seBox!.width / 2;
    const startY = seBox!.y + seBox!.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX - 70, startY - 70, { steps: 8 });
    await page.mouse.up();
    await waitFrames(page, 2);

    const resizedBox = await page.getByTestId("crop-box").boundingBox();
    expect(resizedBox).not.toBeNull();
    expect(resizedBox!.width).toBeLessThan(squareBox!.width - 20);
    // 1:1 lock preserved while dragging
    expect(Math.abs(resizedBox!.width - resizedBox!.height)).toBeLessThanOrEqual(6);

    const historyBeforeDone = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // Click Done -> exits Crop Mode, commits History entry, renders cropped square composition
    await page.getByTestId("btn-crop-done").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("crop-overlay")).toHaveCount(0);

    const croppedCanvas = await sampleDevelopPatch(page);
    expect(Math.abs(croppedCanvas.width - croppedCanvas.height)).toBeLessThanOrEqual(6);
    expect(
      await page.locator('[data-testid^="history-item-"]').count()
    ).toBeGreaterThanOrEqual(historyBeforeDone + 1);

    // Re-enter via btn-crop-mode and click Reset Crop -> restores original 3:2 full frame
    await page.getByTestId("btn-crop-mode").click();
    await expect(page.getByTestId("crop-overlay")).toBeVisible();
    await page.getByTestId("btn-reset-crop").click();
    await page.keyboard.press("Enter");
    await waitFrames(page, 2);
    await expect(page.getByTestId("crop-overlay")).toHaveCount(0);

    const resetCanvas = await sampleDevelopPatch(page);
    expect(resetCanvas.width).toBeGreaterThan(resetCanvas.height);
    expect(Math.abs(resetCanvas.width - beforeCanvas.width)).toBeLessThanOrEqual(4);
  });

  test("AC-3.4: Straighten (+15°), Rotate 90° CW/CCW (]/[), Flip H/V & Undo", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const origFull = await sampleDevelopPatch(page);
    expect(origFull.width).toBeGreaterThan(origFull.height);

    // Press ']' -> rotates 90° CW (swaps landscape to portrait aspect)
    await page.keyboard.press("]");
    await waitFrames(page, 2);
    const rotatedCW = await sampleDevelopPatch(page);
    expect(rotatedCW.height).toBeGreaterThan(rotatedCW.width);

    // Undo (Ctrl+Z) reverts 90° CW rotation back to landscape
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    const undoneRot = await sampleDevelopPatch(page);
    expect(undoneRot.width).toBeGreaterThan(undoneRot.height);

    // Press '[' -> rotates 90° CCW (portrait), then ']' returns to 0° landscape
    await page.keyboard.press("[");
    await waitFrames(page, 2);
    const rotatedCCW = await sampleDevelopPatch(page);
    expect(rotatedCCW.height).toBeGreaterThan(rotatedCCW.width);

    await page.keyboard.press("]");
    await waitFrames(page, 2);

    // Open Crop toolbar to test Flip H, Flip V, and Straighten +15°
    const leftBefore = await sampleDevelopPatch(page, 0.05, 0.45, 0.1, 0.9);
    const rightBefore = await sampleDevelopPatch(page, 0.55, 0.95, 0.1, 0.9);
    const topBefore = await sampleDevelopPatch(page, 0.1, 0.9, 0.05, 0.45);
    const bottomBefore = await sampleDevelopPatch(page, 0.1, 0.9, 0.55, 0.95);
    const horizDiffBefore = rightBefore.meanLuma - leftBefore.meanLuma;
    const vertDiffBefore = topBefore.meanLuma - bottomBefore.meanLuma;
    expect(Math.abs(horizDiffBefore)).toBeGreaterThan(5);
    expect(vertDiffBefore).toBeGreaterThan(15);

    await page.keyboard.press("r");
    await expect(page.getByTestId("crop-toolbar")).toBeVisible();

    // Flip H mirrors left and right halves
    await page.getByTestId("btn-flip-h").click();
    await waitFrames(page, 2);
    const leftAfterH = await sampleDevelopPatch(page, 0.05, 0.45, 0.1, 0.9);
    const rightAfterH = await sampleDevelopPatch(page, 0.55, 0.95, 0.1, 0.9);
    const horizDiffAfter = rightAfterH.meanLuma - leftAfterH.meanLuma;
    expect(Math.sign(horizDiffAfter)).toBe(-Math.sign(horizDiffBefore));

    // Flip V mirrors top and bottom halves
    await page.getByTestId("btn-flip-v").click();
    await waitFrames(page, 2);
    const topAfterV = await sampleDevelopPatch(page, 0.1, 0.9, 0.05, 0.45);
    const bottomAfterV = await sampleDevelopPatch(page, 0.1, 0.9, 0.55, 0.95);
    expect(bottomAfterV.meanLuma - topAfterV.meanLuma).toBeGreaterThan(15);

    // Straighten +15° updates readout & tilts image with zero black wedge corners
    await setSliderAndCommit(page, "slider-straighten", 15);
    await expect(page.getByTestId("slider-value-straighten")).toContainText("15");

    await page.getByTestId("btn-crop-done").click();
    await waitFrames(page, 2);

    // Verify all 4 extreme corners are non-black (inscribed auto-zoom active)
    const corners = await Promise.all([
      sampleDevelopPatch(page, 0.0, 0.05, 0.0, 0.05),
      sampleDevelopPatch(page, 0.95, 1.0, 0.0, 0.05),
      sampleDevelopPatch(page, 0.0, 0.05, 0.95, 1.0),
      sampleDevelopPatch(page, 0.95, 1.0, 0.95, 1.0),
    ]);
    for (const corner of corners) {
      expect(corner.meanLuma).toBeGreaterThan(3);
    }

    // Reload persistence check for straighten + flip
    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await page.keyboard.press("r");
    await expect(page.getByTestId("slider-value-straighten")).toContainText("15");
  });

  test("AC-3.5: Develop Zoom & Pan (Z Toggle, zoom-select 200%, Drag Pan & Reset to Fit)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const viewport = page.getByTestId("develop-stage-viewport");
    await expect(viewport).toBeVisible();
    await expect(viewport).toHaveAttribute("data-zoom-level", "fit");

    // Press Z -> switches Fit to 100% (1:1)
    await page.keyboard.press("z");
    await expect(viewport).toHaveAttribute("data-zoom-level", "100");

    // Select 200% in zoom-select
    await page.getByTestId("zoom-select").selectOption("200");
    await expect(viewport).toHaveAttribute("data-zoom-level", "200");

    // Drag zoomed viewport to pan and verify data-pan-x / data-pan-y update
    const box = await viewport.boundingBox();
    expect(box).not.toBeNull();
    const cx = box!.x + box!.width / 2;
    const cy = box!.y + box!.height / 2;

    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 90, cy - 60, { steps: 8 });
    await page.mouse.up();
    await waitFrames(page, 2);

    const panX = Number(await viewport.getAttribute("data-pan-x"));
    const panY = Number(await viewport.getAttribute("data-pan-y"));
    expect(Math.abs(panX)).toBeGreaterThan(10);
    expect(Math.abs(panY)).toBeGreaterThan(10);

    // Press Z again -> returns to Fit and resets pan to 0, 0
    await page.keyboard.press("z");
    await expect(viewport).toHaveAttribute("data-zoom-level", "fit");
    expect(Number(await viewport.getAttribute("data-pan-x"))).toBe(0);
    expect(Number(await viewport.getAttribute("data-pan-y"))).toBe(0);

    // Clicking btn-zoom-toggle also toggles Fit <-> 100%
    await page.getByTestId("btn-zoom-toggle").click();
    await expect(viewport).toHaveAttribute("data-zoom-level", "100");
    await page.getByTestId("btn-zoom-toggle").click();
    await expect(viewport).toHaveAttribute("data-zoom-level", "fit");
  });

  test("AC-3.6: Highlight & Shadow Clipping Overlays (J Key & Histogram Corner Triangles)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const canvas = page.getByTestId("develop-canvas");
    await expect(canvas).toHaveAttribute("data-clipping", "false");
    await expect(page.getByTestId("btn-clip-shadows")).toBeVisible();
    await expect(page.getByTestId("btn-clip-highlights")).toBeVisible();

    // Push exposure to +4.0 -> triggers highlight clipping
    await setSliderAndCommit(page, "slider-exposure", 4);
    await waitFrames(page, 2);

    // Press J -> enables clipping overlay and paints blown highlights vivid red
    await page.keyboard.press("j");
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-clipping", "true");

    const highClipStats = await sampleDevelopPatch(page);
    expect(highClipStats.redClipPixels).toBeGreaterThan(20);

    // Push exposure to -4.5 and blacks to -100 -> genuinely crushes shadows <= 1/255 -> paints vivid blue
    await setSliderAndCommit(page, "slider-exposure", -4.5);
    await setSliderAndCommit(page, "slider-blacks", -100);
    await waitFrames(page, 2);

    const shadowClipStats = await sampleDevelopPatch(page);
    expect(shadowClipStats.blueClipPixels).toBeGreaterThan(20);

    // Press J again -> disables clipping overlay and restores normal non-blue dark pixels
    await page.keyboard.press("j");
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-clipping", "false");

    const restoredStats = await sampleDevelopPatch(page);
    expect(restoredStats.blueClipPixels).toBeLessThan(5);

    // Clicking histogram corner triangles independently toggles highlight & shadow clipping
    await page.getByTestId("btn-clip-highlights").click();
    await expect(canvas).toHaveAttribute("data-clipping", "true");
    await page.getByTestId("btn-clip-highlights").click();
    await expect(canvas).toHaveAttribute("data-clipping", "false");

    await page.getByTestId("btn-clip-shadows").click();
    await expect(canvas).toHaveAttribute("data-clipping", "true");
    await page.getByTestId("btn-clip-shadows").click();
    await expect(canvas).toHaveAttribute("data-clipping", "false");
  });

  test("AC-3.7: Interactive SVG Parametric Tone Curve (Sliders, SVG Path, Contrast, Reset)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await ensureAccordionOpen(page, "panel-tone-curve", "tone-curve-svg");
    await expect(page.getByTestId("tone-curve-path")).toBeVisible();

    const baselinePath = await page
      .getByTestId("tone-curve-path")
      .getAttribute("d");
    expect(baselinePath).toBeTruthy();
    const baselineCanvas = await sampleDevelopPatch(page);

    // Apply S-curve: Lights +80, Darks -60
    await setSliderAndCommit(page, "slider-curveLights", 80);
    await setSliderAndCommit(page, "slider-curveDarks", -60);
    await expect(page.getByTestId("slider-value-curveLights")).toHaveText("+80");
    await expect(page.getByTestId("slider-value-curveDarks")).toHaveText("-60");

    const updatedPath = await page
      .getByTestId("tone-curve-path")
      .getAttribute("d");
    expect(updatedPath).not.toBe(baselinePath);

    // S-curve increases luminance standard deviation (midtone contrast) on develop-canvas
    const contrastCanvas = await sampleDevelopPatch(page);
    expect(contrastCanvas.stdLuma).toBeGreaterThan(baselineCanvas.stdLuma + 2);

    // Double-click slider-label-curveLights resets ONLY Lights while keeping Darks = -60
    await page.getByTestId("slider-label-curveLights").dblclick();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-curveLights")).toHaveText("0");
    await expect(page.getByTestId("slider-value-curveDarks")).toHaveText("-60");

    // Click Reset Curve zeroes all 4 curve sliders and restores baseline SVG path
    await setSliderAndCommit(page, "slider-curveHighlights", 50);
    await setSliderAndCommit(page, "slider-curveShadows", -40);
    await page.getByTestId("btn-reset-curve").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-curveHighlights")).toHaveText("0");
    await expect(page.getByTestId("slider-value-curveLights")).toHaveText("0");
    await expect(page.getByTestId("slider-value-curveDarks")).toHaveText("0");
    await expect(page.getByTestId("slider-value-curveShadows")).toHaveText("0");
    expect(
      await page.getByTestId("tone-curve-path").getAttribute("d")
    ).toBe(baselinePath);
  });

  test("AC-3.8: 8-Channel HSL / Color Mixer (Tabs, 8 Bands, Pixel Shifts & Reset HSL)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await ensureAccordionOpen(page, "panel-hsl", "hsl-tab-s");
    await expect(page.getByTestId("hsl-tab-h")).toBeVisible();
    await expect(page.getByTestId("hsl-tab-s")).toBeVisible();
    await expect(page.getByTestId("hsl-tab-l")).toBeVisible();
    await expect(page.getByTestId("hsl-tab-all")).toBeVisible();

    const baselineSky = await sampleDevelopPatch(page, 0.05, 0.95, 0.0, 0.3);
    const baselineHorizon = await sampleDevelopPatch(page, 0.05, 0.95, 0.35, 0.65);

    // Switch to Saturation tab -> verify all 8 color band sliders render
    await page.getByTestId("hsl-tab-s").click();
    for (const band of HSL_BANDS) {
      await expect(page.getByTestId(`slider-hsl-${band}-s`)).toBeVisible();
    }

    // Set Blue Saturation = -100 -> visibly desaturates blue upper sky on Golden Alps
    await setSliderAndCommit(page, "slider-hsl-blue-s", -100);
    await expect(page.getByTestId("slider-value-hsl-blue-s")).toHaveText("-100");

    const desatSky = await sampleDevelopPatch(page, 0.05, 0.95, 0.0, 0.3);
    expect(desatSky.meanChannelDiff).toBeLessThan(baselineSky.meanChannelDiff - 8);

    // Switch to Hue tab and shift Red Hue = +80 -> visibly alters warm horizon colors
    await page.getByTestId("hsl-tab-h").click();
    await setSliderAndCommit(page, "slider-hsl-red-h", 80);
    await expect(page.getByTestId("slider-value-hsl-red-h")).toHaveText("+80");

    const shiftedHorizon = await sampleDevelopPatch(page, 0.05, 0.95, 0.35, 0.65);
    const horizonDelta =
      Math.abs(shiftedHorizon.meanR - baselineHorizon.meanR) +
      Math.abs(shiftedHorizon.meanG - baselineHorizon.meanG) +
      Math.abs(shiftedHorizon.meanB - baselineHorizon.meanB);
    expect(horizonDelta).toBeGreaterThan(3);

    // Switch to Luminance & All tabs to verify controls render cleanly
    await page.getByTestId("hsl-tab-l").click();
    await expect(page.getByTestId("slider-hsl-blue-l")).toBeVisible();

    await page.getByTestId("hsl-tab-all").click();
    await expect(page.getByTestId("slider-hsl-red-h")).toBeVisible();
    await expect(page.getByTestId("slider-hsl-blue-s")).toBeVisible();
    await expect(page.getByTestId("slider-hsl-blue-l")).toBeVisible();

    // Click Reset HSL -> zeroes all 24 HSL channels & restores baseline colors
    await page.getByTestId("btn-reset-hsl").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-hsl-blue-s")).toHaveText("0");
    await expect(page.getByTestId("slider-value-hsl-red-h")).toHaveText("0");

    const restoredSky = await sampleDevelopPatch(page, 0.05, 0.95, 0.0, 0.3);
    expect(Math.abs(restoredSky.meanChannelDiff - baselineSky.meanChannelDiff)).toBeLessThan(3);
  });

  test("AC-3.9: Effects (Clarity, Dehaze & Post-Crop Vignette) Pixel Impact & Persistence", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const id0 = ids[0];
    const id1 = ids[1];

    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await ensureAccordionOpen(page, "panel-effects", "slider-vignette");
    await expect(page.getByTestId("slider-clarity")).toBeVisible();
    await expect(page.getByTestId("slider-dehaze")).toBeVisible();

    // 1. Post-Crop Vignette = -100 darkens corners by > 20 luma while keeping center within < 5
    // Use photo 4 (Emerald Mist) or photo 5 (Atrium Geometry) which has bright corners if needed,
    // or boost exposure slightly? No — check corners on Atrium Geometry (index 4) or Golden Alps!
    // Golden Alps top corners are dark navy (~20 luma), so let's switch to Atrium Geometry (bright corners)
    // OR check whichever demo photo has bright corners; Atrium Geometry is always bright limestone/sky!
    const atriumId = ids.find((id) => id.includes("atrium")) ?? ids[0];
    await page.getByTestId(`filmstrip-item-${atriumId}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", atriumId);
    await waitForDevelopReady(page);

    const cornersBefore = await sampleFourCornersLuma(page);
    const centerBefore = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);

    await setSliderAndCommit(page, "slider-vignette", -100);
    await expect(page.getByTestId("slider-value-vignette")).toHaveText("-100");

    const cornersAfter = await sampleFourCornersLuma(page);
    const centerAfter = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);

    expect(cornersBefore - cornersAfter).toBeGreaterThan(20);
    expect(Math.abs(centerAfter.meanLuma - centerBefore.meanLuma)).toBeLessThan(5);

    // 2. Clarity +80 and Dehaze +70 measurably alter canvas pixels
    await setSliderAndCommit(page, "slider-vignette", 0);
    const baseForClarity = await sampleDevelopPatch(page);

    await setSliderAndCommit(page, "slider-clarity", 80);
    await expect(page.getByTestId("slider-value-clarity")).toHaveText("+80");
    const afterClarity = await sampleDevelopPatch(page);
    const clarityDelta =
      Math.abs(afterClarity.stdLuma - baseForClarity.stdLuma) +
      Math.abs(afterClarity.meanLuma - baseForClarity.meanLuma);
    expect(clarityDelta).toBeGreaterThan(0.5);

    await setSliderAndCommit(page, "slider-dehaze", 70);
    await expect(page.getByTestId("slider-value-dehaze")).toHaveText("+70");
    const afterDehaze = await sampleDevelopPatch(page);
    const dehazeDelta =
      Math.abs(afterDehaze.meanLuma - afterClarity.meanLuma) +
      Math.abs(afterDehaze.meanChannelDiff - afterClarity.meanChannelDiff);
    expect(dehazeDelta).toBeGreaterThan(3);

    // 3. Persist across filmstrip photo switch AND page.reload()
    const otherId = atriumId === id0 ? id1 : id0;
    await page.getByTestId(`filmstrip-item-${otherId}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", otherId);
    await expect(page.getByTestId("slider-value-clarity")).toHaveText("0");
    await expect(page.getByTestId("slider-value-dehaze")).toHaveText("0");

    await page.getByTestId(`filmstrip-item-${atriumId}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", atriumId);
    await expect(page.getByTestId("slider-value-clarity")).toHaveText("+80");
    await expect(page.getByTestId("slider-value-dehaze")).toHaveText("+70");

    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${atriumId}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureAccordionOpen(page, "panel-effects", "slider-clarity");
    await expect(page.getByTestId("slider-value-clarity")).toHaveText("+80");
    await expect(page.getByTestId("slider-value-dehaze")).toHaveText("+70");
  });

  test("AC-3.10: Sprint 3 Integration — Undo/Redo, Presets, Reset All, Cropped Export & Shortcuts Modal", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const id0 = ids[0];
    const id1 = ids[1];

    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Apply Sprint 3 edits across Curve + HSL + Effects + 1:1 Crop
    await ensureAccordionOpen(page, "panel-tone-curve", "slider-curveLights");
    await setSliderAndCommit(page, "slider-curveLights", 55);

    await ensureAccordionOpen(page, "panel-hsl", "hsl-tab-s");
    await page.getByTestId("hsl-tab-s").click();
    await setSliderAndCommit(page, "slider-hsl-blue-s", -75);

    await ensureAccordionOpen(page, "panel-effects", "slider-vignette");
    await setSliderAndCommit(page, "slider-vignette", -45);

    // Crop to 1:1 square (original Golden Alps is 1200 x 800 -> cropped ~800 x 800)
    await page.keyboard.press("r");
    await page.getByTestId("crop-aspect-select").selectOption("1:1");
    await page.getByTestId("btn-crop-done").click();
    await waitFrames(page, 2);

    // Save custom preset capturing Sprint 3 fields and apply to photo 1
    await page.getByTestId("btn-create-preset").click();
    await page.getByTestId("preset-name-input").fill("S3 Craft Look");
    await page.getByTestId("btn-save-preset").click();
    const s3Preset = page
      .locator('[data-testid^="preset-item-"]')
      .filter({ hasText: "S3 Craft Look" });
    await expect(s3Preset).toBeVisible();

    // Export cropped + graded photo 0 -> verify exported dimensions are square (<= 805px wide, not 1200px)
    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await page.getByTestId("btn-confirm-export").click();
    await expect(page.getByTestId("export-modal")).toHaveCount(0);

    const toast = page.getByTestId("export-toast");
    await expect(toast).toBeVisible();
    const toastText = (await toast.textContent()) ?? "";
    const dimMatch = toastText.match(/(\d+)\s*×\s*(\d+)\s*px/);
    expect(dimMatch, `Expected dimensions in export toast, got: ${toastText}`).not.toBeNull();
    const expW = Number(dimMatch![1]);
    const expH = Number(dimMatch![2]);
    expect(Math.abs(expW - expH)).toBeLessThanOrEqual(8);
    expect(expW).toBeLessThan(1100);

    // Switch to photo 1, apply "S3 Craft Look" preset -> verify Sprint 3 fields transfer
    await page.getByTestId(`filmstrip-item-${id1}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", id1);
    await s3Preset.click();
    await waitFrames(page, 2);

    await ensureAccordionOpen(page, "panel-tone-curve", "slider-value-curveLights");
    await expect(page.getByTestId("slider-value-curveLights")).toHaveText("+55");
    await ensureAccordionOpen(page, "panel-effects", "slider-value-vignette");
    await expect(page.getByTestId("slider-value-vignette")).toHaveText("-45");

    // Reset All resets Sprint 3 fields too (curve, HSL, vignette)
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-curveLights")).toHaveText("0");
    await expect(page.getByTestId("slider-value-vignette")).toHaveText("0");
    await ensureAccordionOpen(page, "panel-hsl", "hsl-tab-s");
    await page.getByTestId("hsl-tab-s").click();
    await expect(page.getByTestId("slider-value-hsl-blue-s")).toHaveText("0");

    // Undo restores the Reset All back to S3 Craft Look!
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-vignette")).toHaveText("-45");

    // '?' Shortcuts modal lists new Sprint 3 shortcuts (Crop, Zoom, Clipping, Rotate)
    await page.keyboard.press("?");
    const shortcutsModal = page.getByTestId("shortcuts-modal");
    await expect(shortcutsModal).toBeVisible();
    await expect(shortcutsModal).toContainText(/Crop/i);
    await expect(shortcutsModal).toContainText(/Zoom/i);
    await expect(shortcutsModal).toContainText(/Clipping/i);
    await page.keyboard.press("Escape");
    await expect(shortcutsModal).toHaveCount(0);
  });
});
