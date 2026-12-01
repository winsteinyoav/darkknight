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

async function ensureTextureSliderVisible(page: Page): Promise<void> {
  const slider = page.getByTestId("slider-texture");
  if (!(await slider.isVisible().catch(() => false))) {
    await ensureAccordionOpen(page, "panel-effects", "slider-texture");
  }
  await slider.scrollIntoViewIfNeeded();
  await expect(slider).toBeVisible();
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

test.describe("DarkKnight Deepening Sprint D11 — Texture, Freehand Brush Mask & Navigator Minimap E2E Suite", () => {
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

  test("AC-D11.5: Band-Pass Micro-Contrast Texture Slider (+80/-80 Pixel Shifts, Persistence & Double-Click Reset)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureTextureSliderVisible(page);

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");

    // 1. Push Texture to +80 -> measurable micro-contrast boost
    await setSliderAndCommit(page, "slider-texture", 80);
    await expect(page.getByTestId("slider-value-texture")).toContainText("80");

    const posSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, posSnap).meanAbsDelta,
      "Expected Texture +80 to measurably alter develop-canvas micro-contrast (> 0.5)"
    ).toBeGreaterThan(0.5);

    // 2. Pull Texture to -80 -> visibly softer / distinct from +80 (> 1.0)
    await setSliderAndCommit(page, "slider-texture", -80);
    await expect(page.getByTestId("slider-value-texture")).toContainText("-80");

    const negSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(posSnap, negSnap).meanAbsDelta,
      "Expected Texture -80 to differ measurably from +80 (> 1.0)"
    ).toBeGreaterThan(1.0);

    // 3. Persistence across photo switch & page.reload()
    await page.getByTestId("filmstrip-item-demo-02-neon-shibuya").click();
    await waitForDevelopReady(page);
    await ensureTextureSliderVisible(page);
    await expect(page.getByTestId("slider-texture")).toHaveValue("0");

    await page.getByTestId("filmstrip-item-demo-01-golden-alps").click();
    await waitForDevelopReady(page);
    await ensureTextureSliderVisible(page);
    await expect(page.getByTestId("slider-texture")).toHaveValue("-80");

    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureTextureSliderVisible(page);
    await expect(page.getByTestId("slider-texture")).toHaveValue("-80");

    // 4. Double-click slider-label-texture -> resets cleanly to 0
    await page.getByTestId("slider-label-texture").dblclick();
    await waitFrames(page, 3);
    await expect(page.getByTestId("slider-texture")).toHaveValue("0");
    await expect(page.getByTestId("slider-value-texture")).toHaveText("0");
  });

  test("AC-D11.6: Interactive Freehand Brush Mask (K, [/] Resize, Paint, Erase & Reload Persistence)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-masks", "btn-add-mask-brush");

    // 1. Press 'k' to create Freehand Brush Mask & engage Paint mode
    await page.keyboard.press("k");
    await waitFrames(page, 3);

    const overlay = page.getByTestId("mask-canvas-overlay");
    await expect(overlay).toBeVisible();
    await expect(overlay).toHaveAttribute("data-brush-mode", "paint");

    const radiusSlider = page.getByTestId("slider-brush-radius");
    const eraseToggle = page.getByTestId("btn-brush-erase-toggle");
    const clearBtn = page.getByTestId("btn-brush-clear-strokes");

    await expect(radiusSlider).toBeVisible();
    await expect(eraseToggle).toBeVisible();
    await expect(clearBtn).toBeVisible();

    // 2. Blur inputs so ']' increases brush radius and '[' decreases it cleanly
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    const initRadius = Number(await radiusSlider.inputValue());
    await page.keyboard.press("]");
    await waitFrames(page, 2);
    const largerRadius = Number(await radiusSlider.inputValue());
    expect(
      largerRadius,
      `Expected ']' to increase brush radius above ${initRadius}, got ${largerRadius}`
    ).toBeGreaterThan(initRadius);

    await page.keyboard.press("[");
    await waitFrames(page, 2);
    const smallerRadius = Number(await radiusSlider.inputValue());
    expect(
      smallerRadius,
      `Expected '[' to decrease brush radius below ${largerRadius}, got ${smallerRadius}`
    ).toBeLessThan(largerRadius);

    // Bump brush radius slightly for bold visible stroke
    await page.keyboard.press("]");
    await page.keyboard.press("]");
    await waitFrames(page, 2);

    // 3. Set local mask exposure to -2.5 & capture baseline before painting
    await setSliderAndCommit(page, "slider-mask-exposure", -2.5);
    const beforeStrokeSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const historyBeforeStroke = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // 4. Drag freehand paint stroke across center of mask-canvas-overlay
    const box = await overlay.boundingBox();
    expect(box).not.toBeNull();
    const yMid = box!.y + box!.height * 0.45;
    const xStart = box!.x + box!.width * 0.22;
    const xEnd = box!.x + box!.width * 0.78;

    await page.mouse.move(xStart, yMid);
    await page.mouse.down();
    await page.mouse.move(xEnd, yMid, { steps: 12 });
    await page.mouse.up();
    await waitFrames(page, 3);

    const afterStrokeSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const paintDelta = compareSnapshots(beforeStrokeSnap, afterStrokeSnap);
    expect(
      paintDelta.meanAbsDelta,
      `Expected freehand Brush paint stroke to darken develop-canvas locally (> 0.8), got ${paintDelta.meanAbsDelta.toFixed(2)}`
    ).toBeGreaterThan(0.8);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBeforeStroke + 1
    );

    // 5. Toggle Erase mode -> drag across same stroke -> erased region recovers toward baseline
    await eraseToggle.click();
    await expect(eraseToggle).toHaveAttribute("aria-pressed", "true");
    await expect(overlay).toHaveAttribute("data-brush-mode", "erase");

    await page.mouse.move(xStart, yMid);
    await page.mouse.down();
    await page.mouse.move(xEnd, yMid, { steps: 12 });
    await page.mouse.up();
    await waitFrames(page, 3);

    const afterEraseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const eraseResidual = compareSnapshots(
      beforeStrokeSnap,
      afterEraseSnap
    ).meanAbsDelta;
    expect(
      eraseResidual,
      `Expected Erase stroke to recover toward baseline (residual=${eraseResidual.toFixed(2)} < painted=${paintDelta.meanAbsDelta.toFixed(2)})`
    ).toBeLessThan(paintDelta.meanAbsDelta);

    // 6. Switch back to Paint, paint a stroke & verify Brush mask persists across page.reload()
    await eraseToggle.click();
    await expect(overlay).toHaveAttribute("data-brush-mode", "paint");
    await page.mouse.move(xStart, yMid);
    await page.mouse.down();
    await page.mouse.move(xEnd, yMid, { steps: 10 });
    await page.mouse.up();
    await waitFrames(page, 3);

    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-masks", "slider-brush-radius");

    await expect(page.locator('[data-testid^="mask-layer-"]')).toHaveCount(1);
    await expect(page.getByTestId("slider-brush-radius")).toBeVisible();
  });

  test("AC-D11.7: Pro Darkroom Navigator Minimap (200% Zoom, Draggable Viewport Frame & Reset to Fit)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const navPanel = page.getByTestId("navigator-panel");
    const navPreview = page.getByTestId("navigator-preview-img");
    const fitBtn = page.getByTestId("btn-nav-zoom-fit");
    const z100Btn = page.getByTestId("btn-nav-zoom-100");
    const z200Btn = page.getByTestId("btn-nav-zoom-200");
    const viewport = page.getByTestId("develop-stage-viewport");

    await expect(navPanel).toBeVisible();
    await expect(navPreview).toBeVisible();
    await expect(fitBtn).toBeVisible();
    await expect(z100Btn).toBeVisible();
    await expect(z200Btn).toBeVisible();
    await expect(viewport).toHaveAttribute("data-zoom-level", "fit");

    // 1. Click 2:1 (200%) -> zooms canvas to 200% & reveals draggable navigator-viewport-rect
    await z200Btn.click();
    await waitFrames(page, 3);

    await expect(viewport).toHaveAttribute("data-zoom-level", "200");
    const viewportRect = page.getByTestId("navigator-viewport-rect");
    await expect(viewportRect).toBeVisible();

    const initPanX = Number(await viewport.getAttribute("data-pan-x"));
    const initPanY = Number(await viewport.getAttribute("data-pan-y"));

    // 2. Drag inside navigator preview area -> updates develop-stage-viewport data-pan-x / data-pan-y live
    const navBox = await navPreview.boundingBox();
    expect(navBox).not.toBeNull();
    const cx = navBox!.x + navBox!.width * 0.5;
    const cy = navBox!.y + navBox!.height * 0.5;

    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(
      navBox!.x + navBox!.width * 0.78,
      navBox!.y + navBox!.height * 0.74,
      { steps: 6 }
    );
    await page.mouse.up();
    await waitFrames(page, 2);

    const pannedX = Number(await viewport.getAttribute("data-pan-x"));
    const pannedY = Number(await viewport.getAttribute("data-pan-y"));
    expect(
      Math.abs(pannedX - initPanX) > 5 || Math.abs(pannedY - initPanY) > 5,
      `Expected dragging inside Navigator minimap to pan stage viewport from (${initPanX}, ${initPanY}), got (${pannedX}, ${pannedY})`
    ).toBe(true);

    // 3. Click 1:1 -> switches to 100%; click Fit -> returns cleanly to "fit"
    await z100Btn.click();
    await waitFrames(page, 2);
    await expect(viewport).toHaveAttribute("data-zoom-level", "100");

    await fitBtn.click();
    await waitFrames(page, 2);
    await expect(viewport).toHaveAttribute("data-zoom-level", "fit");
  });
});
