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

test.describe("DarkKnight Deepening Sprint D7 — Curve Histogram Underlay, Live Mask Feathering & ColorGrading E2E Suite", () => {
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

  test("AC-D7.1: Live Tone Curve Histogram Underlay in Parametric & Point Curve Editors (RGB / Red / Green / Blue)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Expand Tone Curve (Parametric default) -> verify tone-curve-svg histogram underlay
    await ensureAccordionOpen(page, "panel-tone-curve", "tone-curve-svg");
    const parametricSvg = page.getByTestId("tone-curve-svg");
    await expect(parametricSvg).toHaveAttribute("data-has-histogram", "true");

    const parametricHistPath = parametricSvg.getByTestId("curve-histogram-path");
    await expect(parametricHistPath).toBeVisible();
    const paramD = (await parametricHistPath.getAttribute("d")) ?? "";
    expect(
      paramD.length,
      `Expected non-empty Parametric curve-histogram-path d (> 20 chars), got len=${paramD.length}`
    ).toBeGreaterThan(20);

    // 2. Switch to Point Curve -> verify point-curve-svg histogram underlay defaults to channel="rgb"
    await page.getByTestId("curve-mode-point").click();
    const pointSvg = page.getByTestId("point-curve-svg");
    await expect(pointSvg).toBeVisible();
    await expect(pointSvg).toHaveAttribute("data-has-histogram", "true");

    const pointHistPath = pointSvg.getByTestId("curve-histogram-path");
    await expect(pointHistPath).toBeVisible();
    await expect(pointHistPath).toHaveAttribute("data-channel", "rgb");
    const rgbD = (await pointHistPath.getAttribute("d")) ?? "";
    expect(rgbD.length).toBeGreaterThan(20);

    // 3. Switch across Red / Green / Blue channels -> data-channel & non-empty SVG path update cleanly
    const channelChecks: Array<{ ch: "red" | "green" | "blue" }> = [
      { ch: "red" },
      { ch: "green" },
      { ch: "blue" },
    ];
    for (const { ch } of channelChecks) {
      const chBtn = page
        .locator(
          `[data-testid="point-curve-channel-${ch}"], [data-testid="btn-curve-channel-${ch}"]`
        )
        .first();
      await chBtn.click();
      await waitFrames(page, 2);

      await expect(pointHistPath).toHaveAttribute("data-channel", ch);
      const chD = (await pointHistPath.getAttribute("d")) ?? "";
      expect(
        chD.length,
        `Expected non-empty ${ch} curve-histogram-path d (> 20 chars)`
      ).toBeGreaterThan(20);
    }
  });

  test("AC-D7.3 & AC-D7.4: On-Canvas Auto Ruby-Red Mask Overlay, Draggable Radial Feather Ring & Live Drag HUD", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Expand Masks panel and add a Radial Gradient mask (manual overlay 'O' stays OFF)
    await ensureAccordionOpen(page, "panel-masks", "btn-add-mask-radial");
    await page.getByTestId("btn-add-mask-radial").click();
    await waitFrames(page, 3);

    const canvas = page.getByTestId("develop-canvas");
    await expect(canvas).toHaveAttribute("data-mask-overlay", "false");
    await expect(canvas).toHaveAttribute("data-mask-overlay-auto", "false");

    const featherSlider = page.getByTestId("slider-mask-feather");
    await expect(featherSlider).toBeVisible();
    const initialFeather = Number(await featherSlider.inputValue());

    // 2. Verify draggable inner Radial Feather handle renders on mask-canvas-overlay
    const overlay = page.getByTestId("mask-canvas-overlay");
    await expect(overlay).toBeVisible();

    const featherHandle = page.getByTestId("mask-radial-feather-handle");
    const centerHandle = page.getByTestId("mask-handle-center");
    await expect(featherHandle).toBeVisible();
    await expect(centerHandle).toBeVisible();

    const featherBox = await featherHandle.boundingBox();
    const centerBox = await centerHandle.boundingBox();
    expect(featherBox).not.toBeNull();
    expect(centerBox).not.toBeNull();

    const fx = featherBox!.x + featherBox!.width / 2;
    const fy = featherBox!.y + featherBox!.height / 2;
    const cx = centerBox!.x + centerBox!.width / 2;
    const cy = centerBox!.y + centerBox!.height / 2;

    // Drag radially outward along center->feather direction (works for any rim anchor!)
    const vx = fx - cx;
    const vy = fy - cy;
    const vLen = Math.hypot(vx, vy) || 1;
    const targetX = fx + (vx / vLen) * 36;
    const targetY = fy + (vy / vLen) * 36;

    // 3. Pointer-down & drag -> auto Ruby-Red overlay activates + live Feather HUD displays
    await page.mouse.move(fx, fy);
    await page.mouse.down();
    await page.mouse.move(targetX, targetY, { steps: 6 });
    await waitFrames(page, 2);

    await expect(canvas).toHaveAttribute("data-mask-overlay-auto", "true");
    const dragHud = page.getByTestId("mask-drag-hud");
    await expect(dragHud).toBeVisible();
    await expect(dragHud).toContainText(/Feather\s+\d+%/i);

    // 4. Release pointer -> auto overlay turns OFF, drag HUD hides & feather slider updated cleanly
    await page.mouse.up();
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute("data-mask-overlay-auto", "false");
    await expect(dragHud).toHaveCount(0);

    const updatedFeather = Number(await featherSlider.inputValue());
    expect(
      updatedFeather,
      `Expected dragging mask-radial-feather-handle to update feather from ${initialFeather}, got ${updatedFeather}`
    ).not.toBe(initialFeather);
  });

  test("AC-D7.2: Refactored ColorGradingPanel (ColorWheelControl & DetailGrainSection) Pixel Updates & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");

    // 1. Expand refactored Color Grading panel -> apply warm Highlights & cool Shadows split toning
    await ensureAccordionOpen(
      page,
      "panel-color-grading",
      "slider-splitHighlightHue"
    );
    await setSliderAndCommit(page, "slider-splitHighlightHue", 42);
    await setSliderAndCommit(page, "slider-splitHighlightSat", 75);
    await setSliderAndCommit(page, "slider-splitShadowHue", 215);
    await setSliderAndCommit(page, "slider-splitShadowSat", 70);

    const gradedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(compareSnapshots(baseSnap, gradedSnap).meanAbsDelta).toBeGreaterThan(
      2.0
    );

    // 2. Expand refactored Detail & Grain section -> apply Sharpness & Film Grain
    await ensureAccordionOpen(page, "panel-detail", "slider-sharpness");
    await setSliderAndCommit(page, "slider-sharpness", 65);
    await setSliderAndCommit(page, "slider-grainAmount", 55);

    const detailedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(gradedSnap, detailedSnap).meanAbsDelta
    ).toBeGreaterThan(1.5);

    // 3. Reload persistence -> both Color Grading & Detail/Grain persist cleanly
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    await ensureAccordionOpen(
      page,
      "panel-color-grading",
      "slider-splitHighlightHue"
    );
    await expect(page.getByTestId("slider-splitHighlightHue")).toHaveValue(
      "42"
    );
    await expect(page.getByTestId("slider-splitHighlightSat")).toHaveValue(
      "75"
    );
    await expect(page.getByTestId("slider-splitShadowHue")).toHaveValue("215");
    await expect(page.getByTestId("slider-splitShadowSat")).toHaveValue("70");

    await ensureAccordionOpen(page, "panel-detail", "slider-sharpness");
    await expect(page.getByTestId("slider-sharpness")).toHaveValue("65");
    await expect(page.getByTestId("slider-grainAmount")).toHaveValue("55");
  });
});
