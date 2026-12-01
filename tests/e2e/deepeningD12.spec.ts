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

test.describe("DarkKnight Deepening Sprint D12 — TAT (HSL & Curve), Output Sharpening & Ctrl+' Virtual Copy E2E Suite", () => {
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

  test("AC-D12.4: Targeted Adjustment Tool (TAT) for HSL — Canvas Drag, Live HUD, History & Escape Exit", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    await ensureAccordionOpen(page, "panel-hsl", "btn-tat-hsl");
    const tatHslBtn = page.getByTestId("btn-tat-hsl");
    const canvas = page.getByTestId("develop-canvas");

    await expect(tatHslBtn).toHaveAttribute("aria-pressed", "false");
    await tatHslBtn.click();
    await expect(tatHslBtn).toHaveAttribute("aria-pressed", "true");
    await expect(canvas).toHaveAttribute("data-tat-mode", "hsl");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // Pointer-down on the broad upper sky (x=0.50, y=0.22) & drag vertically downward 140px
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width * 0.50;
    const startY = box!.y + box!.height * 0.22;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY + 140, { steps: 10 });
    await waitFrames(page, 2);

    // Live TAT drag HUD is visible during drag
    await expect(page.getByTestId("tat-drag-hud")).toBeVisible();

    // Release commits 1 History step & visibly shifts canvas pixels
    await page.mouse.up();
    await waitFrames(page, 3);

    const afterSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, afterSnap).meanAbsDelta,
      "Expected HSL TAT vertical drag to measurably alter develop-canvas pixels (> 0.5)"
    ).toBeGreaterThan(0.5);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // Pressing Escape exits TAT cleanly
    await page.keyboard.press("Escape");
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-tat-mode", "off");
    await expect(tatHslBtn).toHaveAttribute("aria-pressed", "false");
  });

  test("AC-D12.5: Targeted Adjustment Tool (TAT) for Parametric Tone Curve — Canvas Drag, Live HUD, History & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    await ensureAccordionOpen(page, "panel-tone-curve", "btn-tat-curve");
    const tatCurveBtn = page.getByTestId("btn-tat-curve");
    const canvas = page.getByTestId("develop-canvas");

    await expect(tatCurveBtn).toHaveAttribute("aria-pressed", "false");
    await tatCurveBtn.click();
    await expect(tatCurveBtn).toHaveAttribute("aria-pressed", "true");
    await expect(canvas).toHaveAttribute("data-tat-mode", "curve");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const initialPathD =
      (await page.getByTestId("tone-curve-path").getAttribute("d")) ?? "";
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // Drag vertically upward on midtone/bright region of develop-canvas
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width * 0.5;
    const startY = box!.y + box!.height * 0.45;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY - 70, { steps: 8 });
    await waitFrames(page, 2);

    await expect(page.getByTestId("tat-drag-hud")).toBeVisible();

    await page.mouse.up();
    await waitFrames(page, 3);

    const afterSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, afterSnap).meanAbsDelta,
      "Expected Tone Curve TAT drag to measurably update develop-canvas pixels (> 0.5)"
    ).toBeGreaterThan(0.5);

    const updatedPathD =
      (await page.getByTestId("tone-curve-path").getAttribute("d")) ?? "";
    expect(updatedPathD).not.toBe(initialPathD);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // Record parametric curve slider values & verify reload persistence
    const savedCurve = {
      highlights: await page
        .getByTestId("slider-curveHighlights")
        .inputValue(),
      lights: await page.getByTestId("slider-curveLights").inputValue(),
      darks: await page.getByTestId("slider-curveDarks").inputValue(),
      shadows: await page.getByTestId("slider-curveShadows").inputValue(),
    };

    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(
      page,
      "panel-tone-curve",
      "slider-curveHighlights"
    );

    await expect(page.getByTestId("slider-curveHighlights")).toHaveValue(
      savedCurve.highlights
    );
    await expect(page.getByTestId("slider-curveLights")).toHaveValue(
      savedCurve.lights
    );
    await expect(page.getByTestId("slider-curveDarks")).toHaveValue(
      savedCurve.darks
    );
    await expect(page.getByTestId("slider-curveShadows")).toHaveValue(
      savedCurve.shadows
    );
  });

  test("AC-D12.6 & AC-D12.7: Ctrl+' Virtual Copy Shortcut & Export Output Sharpening UI (Glossy + High)", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Ctrl+' Virtual Copy keyboard shortcut in Library Grid increases catalog card count by 1
    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();
    expect(initialCount).toBeGreaterThanOrEqual(6);

    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page.keyboard.press("Control+'");
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 1,
      { timeout: 10_000 }
    );

    // 2. Open Export Modal -> enable Output Sharpening -> verify Target & Amount selects
    await page.getByTestId("btn-open-export").click();
    const modal = page.getByTestId("export-modal");
    await expect(modal).toBeVisible();

    const sharpenToggle = page.getByTestId("toggle-export-output-sharpening");
    await expect(sharpenToggle).toBeVisible();
    await sharpenToggle.check();
    await expect(sharpenToggle).toBeChecked();

    const targetSelect = page.getByTestId("select-export-sharpen-target");
    const amountSelect = page.getByTestId("select-export-sharpen-amount");
    await expect(targetSelect).toBeVisible();
    await expect(amountSelect).toBeVisible();

    // Select Glossy + High & export cleanly
    await targetSelect.selectOption("glossy");
    await amountSelect.selectOption("high");
    await expect(targetSelect).toHaveValue("glossy");
    await expect(amountSelect).toHaveValue("high");

    await page.getByTestId("btn-confirm-export").click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();
  });
});
