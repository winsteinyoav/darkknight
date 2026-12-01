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

async function ensureHalationPanelOpen(page: Page): Promise<void> {
  const halationPanel = page.getByTestId("panel-halation");
  if (!(await halationPanel.isVisible().catch(() => false))) {
    // Expand parent accordion if HalationSection is nested inside Color Grading or Effects
    for (const parentId of ["panel-color-grading", "panel-effects"]) {
      const parent = page.getByTestId(parentId);
      if (await parent.isVisible().catch(() => false)) {
        await parent.scrollIntoViewIfNeeded();
        const header = parent.locator('[role="button"], button').first();
        if (await header.isVisible().catch(() => false)) {
          await header.click();
          await waitFrames(page, 2);
          if (await halationPanel.isVisible().catch(() => false)) break;
        }
      }
    }
  }

  await halationPanel.scrollIntoViewIfNeeded();
  await expect(halationPanel).toBeVisible();

  const amountSlider = page.getByTestId("slider-halationAmount");
  if (!(await amountSlider.isVisible().catch(() => false))) {
    await halationPanel.locator('[role="button"], button').first().click();
  }
  await expect(amountSlider).toBeVisible();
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

async function expectModalDialogVisible(
  page: Page,
  modalTestId: string
): Promise<void> {
  const modal = page.getByTestId(modalTestId);
  await expect(modal).toBeVisible({ timeout: 10_000 });
  const hasDialogRole = await modal.evaluate(
    (el) =>
      el.getAttribute("role") === "dialog" ||
      Boolean(el.closest('[role="dialog"]'))
  );
  expect(
    hasDialogRole,
    `Expected ${modalTestId} or its dialog container to expose role="dialog"`
  ).toBe(true);
}

async function closeModalCleanly(
  page: Page,
  modalTestId: string
): Promise<void> {
  const modal = page.getByTestId(modalTestId);
  await page.keyboard.press("Escape");
  if (await modal.isVisible().catch(() => false)) {
    const closeBtn = modal
      .locator(
        '[aria-label*="Close" i], button:has-text("Cancel"), button:has-text("Close")'
      )
      .first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    }
  }
  await expect(modal).toHaveCount(0);
}

test.describe("DarkKnight Deepening Sprint D18 (v0.28.0) — Physical Film Halation, EXIF Capture Time Shift & Smart Photo Stacking E2E Suite", () => {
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

  test("AC-D18.1: Physical Film Halation & Highlight Bloom (panel-halation), Live WebGL2 Render, Reload Persistence & Reset", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    // Golden Alps features a bright sunlit highlight glow (> 0.70 luma) alongside deep shadows
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    await ensureHalationPanelOpen(page);

    // 1. Set Halation Amount=85, Threshold=55, Spread=75 (catches Golden Alps sunlit horizon & sun glow while preserving dark peaks)
    await setSliderAndCommit(page, "slider-halationAmount", 85);
    await setSliderAndCommit(page, "slider-halationThreshold", 55);
    await setSliderAndCommit(page, "slider-halationSpread", 75);

    await expect(page.getByTestId("slider-value-halationAmount")).toContainText(
      "85"
    );
    await expect(
      page.getByTestId("slider-value-halationThreshold")
    ).toContainText("55");
    await expect(page.getByTestId("slider-value-halationSpread")).toContainText(
      "75"
    );

    // 2. Verify measurable warm red-orange highlight bloom on develop-canvas (localized specular peak + frame mean)
    await expect
      .poll(
        async () => {
          const snap = await sampleCanvasByTestId(page, "develop-canvas");
          const diff = compareSnapshots(baseSnap, snap);
          return diff.maxPixelDelta >= 4 && diff.meanAbsDelta > 0.25;
        },
        {
          timeout: 5_000,
          message:
            "Expected Physical Film Halation (85/55/75) to measurably bloom highlights (maxPixelDelta >= 4 & meanAbsDelta > 0.25)",
        }
      )
      .toBe(true);

    const halationSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const deltaR = halationSnap.meanR - baseSnap.meanR;
    const deltaB = halationSnap.meanB - baseSnap.meanB;
    expect(
      deltaR,
      `Expected red-orange film halation to boost red channel (${deltaR.toFixed(2)}) more than blue (${deltaB.toFixed(2)})`
    ).toBeGreaterThan(deltaB);

    // 3. Reload -> verify halation settings persist cleanly
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureHalationPanelOpen(page);

    await expect(page.getByTestId("slider-halationAmount")).toHaveValue("85");
    await expect(page.getByTestId("slider-halationThreshold")).toHaveValue(
      "55"
    );
    await expect(page.getByTestId("slider-halationSpread")).toHaveValue("75");

    // 4. Reset Halation -> restores amount to 0 cleanly
    const resetBtn = page.getByTestId("btn-reset-halation");
    await resetBtn.scrollIntoViewIfNeeded();
    await expect(resetBtn).toBeVisible();
    await resetBtn.click();
    await waitFrames(page, 3);

    await expect(page.getByTestId("slider-halationAmount")).toHaveValue("0");
  });

  test("AC-D18.2: EXIF Capture Date-Time Batch Shift (date-shift-modal) & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Record original capture time preview for demo-01-golden-alps
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page.getByTestId("btn-open-date-shift").click();
    await expectModalDialogVisible(page, "date-shift-modal");

    const photo1Before = (
      (await page.getByTestId("date-shift-preview-before").textContent()) ?? ""
    ).trim();
    expect(photo1Before.length).toBeGreaterThan(0);
    await closeModalCleanly(page, "date-shift-modal");

    // 2. Multi-select 2 photos (demo-01-golden-alps & demo-02-neon-shibuya)
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page
      .getByTestId("photo-card-demo-02-neon-shibuya")
      .click({ modifiers: ["Control"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "2 selected"
    );

    // 3. Open date-shift-modal & apply +2h 30m relative shift
    await page.getByTestId("btn-open-date-shift").click();
    await expectModalDialogVisible(page, "date-shift-modal");

    const hoursInput = page.getByTestId("input-shift-hours");
    if (!(await hoursInput.isVisible().catch(() => false))) {
      await page.getByTestId("date-shift-mode-relative").click();
    }
    await expect(hoursInput).toBeVisible();

    const batchBefore = (
      (await page.getByTestId("date-shift-preview-before").textContent()) ?? ""
    ).trim();
    expect(batchBefore.length).toBeGreaterThan(0);

    await hoursInput.fill("2");
    await page.getByTestId("input-shift-minutes").fill("30");

    const afterPreview = page.getByTestId("date-shift-preview-after");
    await expect(afterPreview).toBeVisible();
    await expect
      .poll(async () => ((await afterPreview.textContent()) ?? "").trim(), {
        timeout: 5_000,
        message:
          "Expected date-shift-preview-after to reflect +2h 30m offset from before preview",
      })
      .not.toBe(batchBefore);

    const expectedBatchAfter = ((await afterPreview.textContent()) ?? "").trim();
    expect(expectedBatchAfter.length).toBeGreaterThan(0);

    // 4. Confirm batch shift -> modal closes cleanly
    await page.getByTestId("btn-confirm-date-shift").click();
    await expect(page.getByTestId("date-shift-modal")).toHaveCount(0, {
      timeout: 10_000,
    });

    // 5. Reload -> verify shifted timestamp persisted for both the multi-selection hero & demo-01
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(
      page.locator('[data-testid^="photo-card-"]').first()
    ).toBeVisible();

    // Verify same multi-selection hero now displays shifted time as its "before" baseline
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page
      .getByTestId("photo-card-demo-02-neon-shibuya")
      .click({ modifiers: ["Control"] });
    await page.getByTestId("btn-open-date-shift").click();
    await expectModalDialogVisible(page, "date-shift-modal");
    await expect(page.getByTestId("date-shift-preview-before")).toHaveText(
      expectedBatchAfter
    );
    await closeModalCleanly(page, "date-shift-modal");

    // Verify demo-01-golden-alps individually persisted its shifted capture time
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page.getByTestId("btn-open-date-shift").click();
    await expectModalDialogVisible(page, "date-shift-modal");
    const photo1AfterReload = (
      (await page.getByTestId("date-shift-preview-before").textContent()) ?? ""
    ).trim();
    expect(photo1AfterReload).not.toBe(photo1Before);
    await closeModalCleanly(page, "date-shift-modal");
  });

  test("AC-D18.3: Smart Photo Stacking (Ctrl+G), Expand/Collapse Stack Badge, Reload Persistence & Unstack", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    const cards = page.locator('[data-testid^="photo-card-"]');
    const initialCount = await cards.count();
    expect(initialCount).toBeGreaterThanOrEqual(6);

    // 1. Multi-select 2 photos & stack via Ctrl+G
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page
      .getByTestId("photo-card-demo-02-neon-shibuya")
      .click({ modifiers: ["Control"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "2 selected"
    );

    await page.keyboard.press("Control+g");

    // Visible card count collapses from N -> N - 1 with a "2" stack badge
    await expect(cards).toHaveCount(initialCount - 1, { timeout: 10_000 });
    const stackBadge = page.locator('[data-testid^="stack-badge-"]').first();
    await expect(stackBadge).toBeVisible();
    await expect(stackBadge).toContainText("2");

    // 2. Click stack badge to expand -> card count returns to N
    await stackBadge.click();
    await expect(cards).toHaveCount(initialCount, { timeout: 10_000 });

    // 3. Click stack badge again to collapse -> returns to N - 1
    await page.locator('[data-testid^="stack-badge-"]').first().click();
    await expect(cards).toHaveCount(initialCount - 1, { timeout: 10_000 });

    // 4. Reload -> stack badge & collapsed count persist cleanly
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(cards).toHaveCount(initialCount - 1, { timeout: 10_000 });
    await expect(
      page.locator('[data-testid^="stack-badge-"]').first()
    ).toBeVisible();
    await expect(
      page.locator('[data-testid^="stack-badge-"]').first()
    ).toContainText("2");

    // 5. Select the stacked hero card & press Ctrl+G to unstack -> badge disappears & count returns to N
    const heroCard = cards
      .filter({ has: page.locator('[data-testid^="stack-badge-"]') })
      .first();
    await expect(heroCard).toBeVisible();
    await heroCard.click();
    await expect(heroCard).toHaveAttribute("data-selected", "true");

    await page.keyboard.press("Control+g");

    await expect(page.locator('[data-testid^="stack-badge-"]')).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(cards).toHaveCount(initialCount, { timeout: 10_000 });
  });
});
