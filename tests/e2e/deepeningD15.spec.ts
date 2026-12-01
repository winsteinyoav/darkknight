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

test.describe("DarkKnight Milestone D15 (v0.25.0) — Auto Mask Subject, 12-Lens Profile DB & Lazy Zero-Monolith Stability E2E Suite", () => {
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

  test("AC-D15.3: One-Click Auto Mask Subject (btn-auto-mask-subject), Range Intersect & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");
    await ensureAccordionOpen(page, "panel-masks", "btn-auto-mask-subject");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // 1. Click Auto Mask Subject -> creates editable "Auto Subject" radial+intersect mask & logs 1 History step
    await page.getByTestId("btn-auto-mask-subject").click();

    const maskLayers = page.locator('[data-testid^="mask-layer-"]');
    await expect(maskLayers).toHaveCount(1);
    await expect(maskLayers.first()).toContainText(/Auto Subject/i);

    const intersectSelect = page.getByTestId("select-mask-intersect-mode");
    await intersectSelect.scrollIntoViewIfNeeded();
    await expect(intersectSelect).toBeVisible();
    const intersectMode = await intersectSelect.inputValue();
    expect(
      intersectMode,
      `Expected Auto Subject intersection mode to be "colorRange" or "luminance", got "${intersectMode}"`
    ).toMatch(/^(colorRange|luminance)$/);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // Wait for the temporary 700ms Ruby-Red overlay flash to finish before sampling pixels
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-mask-overlay-auto",
      "false",
      { timeout: 3_000 }
    );
    await waitFrames(page, 2);

    // 2. Apply local mask exposure -2.0 -> measurably alters develop-canvas pixels
    await setSliderAndCommit(page, "slider-mask-exposure", -2.0);
    const afterSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, afterSnap).meanAbsDelta,
      "Expected Auto Subject exposure -2.0 to measurably update develop-canvas (> 0.5)"
    ).toBeGreaterThan(0.5);

    // 3. Reload persistence: Auto Subject mask & exposure survive page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-02-neon-shibuya");
    await ensureAccordionOpen(page, "panel-masks", "slider-mask-exposure");

    await expect(page.locator('[data-testid^="mask-layer-"]')).toHaveCount(1);
    await expect(
      page.locator('[data-testid^="mask-layer-"]').first()
    ).toContainText(/Auto Subject/i);
    expect(
      Number(await page.getByTestId("slider-mask-exposure").inputValue())
    ).toBeCloseTo(-2.0, 1);
  });

  test("AC-D15.4: Canonical 12-Lens Optical Profile DB & 1-Click Auto Profile on Canon EOS R50 RF-S 18-45mm @ 35mm", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");

    await ensureAccordionOpen(
      page,
      "panel-lens-corrections",
      "btn-auto-lens-profile"
    );

    const badge = page.getByTestId("lens-profile-badge");
    const autoProfileBtn = page.getByTestId("btn-auto-lens-profile");
    await expect(badge).toBeVisible();
    await expect(badge).toContainText(/RF-S\s*18-45|Canon RF-S/i);
    await expect(autoProfileBtn).toBeEnabled();

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // 1. Click Auto Profile -> applies exact piecewise-linear interpolated values (-3 / +19 / +7)
    await autoProfileBtn.click();
    await waitFrames(page, 3);

    await expect(page.getByTestId("slider-lensDistortion")).toHaveValue("-3");
    await expect(page.getByTestId("slider-lensVignette")).toHaveValue("19");
    await expect(
      page.getByTestId("slider-lensChromaticAberration")
    ).toHaveValue("7");

    const correctedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, correctedSnap).meanAbsDelta,
      "Expected Auto Lens Profile (-3 dist / +19 vig / +7 CA) to measurably update develop-canvas (> 0.5)"
    ).toBeGreaterThan(0.5);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // 2. Reload persistence: applied optical profile values survive page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");
    await ensureAccordionOpen(
      page,
      "panel-lens-corrections",
      "slider-lensDistortion"
    );

    await expect(page.getByTestId("slider-lensDistortion")).toHaveValue("-3");
    await expect(page.getByTestId("slider-lensVignette")).toHaveValue("19");
    await expect(
      page.getByTestId("slider-lensChromaticAberration")
    ).toHaveValue("7");
  });

  test("AC-D15.2 & AC-D15.5: Lazy-Loaded Modals, Compare/Survey Views & Zero-Monolith Develop Scrub Stability", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Lazy ShortcutsModal (?)
    await page.keyboard.press("?");
    await expect(page.getByTestId("shortcuts-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("shortcuts-modal")).toHaveCount(0);

    // 2. Lazy CatalogBackupModal
    await page.getByTestId("btn-open-catalog-backup").click();
    await expect(page.getByTestId("catalog-backup-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("catalog-backup-modal")).toHaveCount(0);

    // 3. Lazy BatchExportModal
    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("export-modal")).toHaveCount(0);

    // 4. Lazy CompareView (c) & SurveyView (n) -> back to Library Grid (g)
    await page.keyboard.press("c");
    await expect(page.getByTestId("library-compare")).toBeVisible();

    await page.keyboard.press("n");
    await expect(page.getByTestId("library-survey")).toBeVisible();

    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();

    // 5. Enter Develop & scrub slider-exposure 3 times cleanly with 0 console/page/HTTP errors
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    await setSliderAndCommit(page, "slider-exposure", 1.2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.20");

    await setSliderAndCommit(page, "slider-exposure", -0.8);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("-0.80");

    await setSliderAndCommit(page, "slider-exposure", 0.5);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+0.50");

    const finalSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(finalSnap.nonZeroPixels).toBeGreaterThan(50);
  });
});
