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

const VALID_SKIN_STATUSES = new Set([
  "none",
  "aligned",
  "green-cast",
  "magenta-cast",
]);

async function sampleCanvasByTestId(
  page: Page,
  testId: string,
  dense = false
): Promise<CanvasSnapshot> {
  return page.evaluate(
    ({ id, useDense }) => {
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
      const targetGrid = useDense ? 96 : 48;
      const stepX = Math.max(1, Math.floor(width / targetGrid));
      const stepY = Math.max(1, Math.floor(height / targetGrid));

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
    },
    { id: testId, useDense: dense }
  );
}

function compareSnapshots(
  a: CanvasSnapshot,
  b: CanvasSnapshot
): { meanAbsDelta: number; maxPixelDelta: number; changedPixels: number } {
  const len = Math.min(a.samples.length, b.samples.length);
  let sumDelta = 0;
  let maxPixelDelta = 0;
  let changedPixels = 0;

  for (let i = 0; i < len; i++) {
    const pa = a.samples[i];
    const pb = b.samples[i];
    const d =
      (Math.abs(pa.r - pb.r) + Math.abs(pa.g - pb.g) + Math.abs(pa.b - pb.b)) /
      3;
    sumDelta += d;
    if (d > maxPixelDelta) maxPixelDelta = d;
    if (d > 2) changedPixels++;
  }

  return {
    meanAbsDelta: sumDelta / Math.max(1, len),
    maxPixelDelta,
    changedPixels,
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

test.describe("DarkKnight Deepening Sprint D17 (v0.27.0) — Broadcast BT.709 Vectorscope, 64-bit dHash Duplicate Review & Contact Sheet Export E2E Suite", () => {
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

  test("AC-D17.1: Broadcast BT.709 Vectorscope, 123° Skin-Tone I-Line Hint, Live Chroma Scrub & Clean Mode Return", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Switch Scope panel to Vectorscope mode
    const vectorscopeBtn = page.getByTestId("btn-histogram-mode-vectorscope");
    await expect(vectorscopeBtn).toBeVisible();
    await vectorscopeBtn.click();
    await waitFrames(page, 2);

    const histContainer = page.getByTestId("develop-histogram");
    await expect(histContainer).toHaveAttribute(
      "data-scope-mode",
      "vectorscope"
    );

    // 2. Verify HiDPI vectorscope-canvas renders non-blank graticule + chroma scatter
    const vectorscopeCanvas = page.getByTestId("vectorscope-canvas");
    await expect(vectorscopeCanvas).toBeVisible();
    const dprAttr = await vectorscopeCanvas.getAttribute("data-dpr");
    expect(dprAttr).not.toBeNull();
    expect(Number(dprAttr)).toBeGreaterThanOrEqual(1);

    await expect
      .poll(
        async () => {
          try {
            const snap = await sampleCanvasByTestId(
              page,
              "vectorscope-canvas",
              true
            );
            return (
              snap.width > 60 && snap.height > 60 && snap.nonZeroPixels > 50
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          message:
            "Waiting for vectorscope-canvas to render non-blank BT.709 scatter pixels",
        }
      )
      .toBe(true);

    // 3. Verify 123° Skin-Tone I-Line alignment hint badge exposes a valid status
    const skinHint = page.getByTestId("vectorscope-skin-hint");
    await expect(skinHint).toBeVisible();
    const skinStatus = (await skinHint.getAttribute("data-skin-status")) ?? "";
    expect(
      VALID_SKIN_STATUSES.has(skinStatus),
      `Expected vectorscope-skin-hint data-skin-status in ${Array.from(VALID_SKIN_STATUSES).join(", ")}, got "${skinStatus}"`
    ).toBe(true);
    await expect(skinHint).not.toHaveText("");

    // 4. Scrub Tint & Saturation -> vectorscope-canvas updates live off the cached readback
    const beforeSnap = await sampleCanvasByTestId(
      page,
      "vectorscope-canvas",
      true
    );

    await setSliderAndCommit(page, "slider-tint", 65);
    await setSliderAndCommit(page, "slider-saturation", 85);

    await expect
      .poll(
        async () => {
          const afterSnap = await sampleCanvasByTestId(
            page,
            "vectorscope-canvas",
            true
          );
          const diff = compareSnapshots(beforeSnap, afterSnap);
          return diff.changedPixels >= 8 && diff.maxPixelDelta >= 8;
        },
        {
          timeout: 5_000,
          message:
            "Expected vectorscope-canvas chroma scatter to update live after scrubbing Tint & Saturation",
        }
      )
      .toBe(true);

    // 5. Switch cleanly back to RGB Overlay scope mode
    const overlayBtn = page
      .locator(
        '[data-testid="btn-scope-overlay"], [data-testid="btn-histogram-mode-overlay"]'
      )
      .first();
    await expect(overlayBtn).toBeVisible();
    await overlayBtn.click();
    await waitFrames(page, 2);

    await expect(histContainer).toHaveAttribute("data-scope-mode", "overlay");
    await expect(vectorscopeCanvas).not.toBeVisible();
  });

  test("AC-D17.2: Smart 64-bit dHash Duplicate / Burst Review Modal & Non-Destructive Keep Best / Reject Rest", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Create a deterministic Virtual Copy duplicate pair of demo-01-golden-alps
    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();
    expect(initialCount).toBeGreaterThanOrEqual(6);

    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page.keyboard.press("Control+'");
    const totalAfterCopy = initialCount + 1;
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalAfterCopy,
      { timeout: 10_000 }
    );

    const rejectedBefore = await page
      .locator('[data-testid^="photo-card-"][data-flag="reject"]')
      .count();

    // 2. Open Duplicate / Burst Review modal via TopBar button
    const openDupBtn = page.getByTestId("btn-open-duplicate-review");
    await expect(openDupBtn).toBeVisible();
    await openDupBtn.click();
    await expectModalDialogVisible(page, "duplicate-review-modal");

    // 3. Run 64-bit dHash scan & assert summary, offline integrity readout & >= 1 group
    const runScanBtn = page.getByTestId("btn-run-duplicate-scan");
    await expect(runScanBtn).toBeVisible();
    await runScanBtn.click();

    const summary = page.getByTestId("duplicate-scan-summary");
    await expect(summary).toBeVisible({ timeout: 15_000 });
    await expect(summary).not.toHaveText("");

    const offlineCount = page.getByTestId("offline-integrity-count");
    await expect(offlineCount).toBeVisible();
    await expect(offlineCount).toContainText(/\d+/);

    const groupCards = page.locator('[data-testid^="duplicate-group-"]');
    await expect(groupCards.first()).toBeVisible({ timeout: 15_000 });
    expect(await groupCards.count()).toBeGreaterThanOrEqual(1);

    // 4. Click "Keep Best / Reject Rest" for the detected duplicate group
    const keepBestBtn = page
      .locator('[data-testid^="btn-keep-best-group-"]')
      .first();
    await expect(keepBestBtn).toBeVisible();
    await keepBestBtn.click();
    await waitFrames(page, 3);

    // 5. Close Duplicate Review modal cleanly
    const modal = page.getByTestId("duplicate-review-modal");
    await page.keyboard.press("Escape");
    if (await modal.isVisible().catch(() => false)) {
      const closeBtn = modal
        .locator(
          '[aria-label*="Close" i], button:has-text("Close"), button:has-text("Done")'
        )
        .first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
      }
    }
    await expect(modal).toHaveCount(0);

    // 6. Verify non-destructive behavior: total photo count unchanged & duplicate flagged "reject"
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalAfterCopy
    );
    await expect(page.getByTestId("photo-count")).toContainText(
      `Showing ${totalAfterCopy} of ${totalAfterCopy}`
    );

    await expect
      .poll(
        () =>
          page
            .locator('[data-testid^="photo-card-"][data-flag="reject"]')
            .count(),
        {
          timeout: 10_000,
          message:
            "Expected Keep Best / Reject Rest to non-destructively flag at least 1 duplicate as reject",
        }
      )
      .toBeGreaterThan(rejectedBefore);

    const rejectedAfter = await page
      .locator('[data-testid^="photo-card-"][data-flag="reject"]')
      .count();
    expect(
      rejectedAfter,
      "Expected at least one best frame to remain unrejected"
    ).toBeLessThan(totalAfterCopy);
  });

  test("AC-D17.3: Multi-Photo Print Contact Sheet / Client Proof Sheet Export (2x2, Square, Dark, Studio Proof Sheet)", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Multi-select 3 photos in Library Grid
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page
      .getByTestId("photo-card-demo-02-neon-shibuya")
      .click({ modifiers: ["Control"] });
    await page
      .getByTestId("photo-card-demo-03-pacific-dusk")
      .click({ modifiers: ["Control"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "3 selected"
    );

    // 2. Open Contact Sheet modal via TopBar
    const openContactBtn = page.getByTestId("btn-open-contact-sheet");
    await expect(openContactBtn).toBeVisible();
    await openContactBtn.click();
    await expectModalDialogVisible(page, "contact-sheet-modal");

    // 3. Configure 2x2 grid, Square paper, Dark archival mat, custom title & metadata toggles
    const gridSelect = page.getByTestId("select-contact-grid");
    await expect(gridSelect).toBeVisible();
    await gridSelect.selectOption("2x2");
    await expect(gridSelect).toHaveValue("2x2");

    const paperSelect = page.getByTestId("select-contact-paper");
    await expect(paperSelect).toBeVisible();
    await paperSelect.selectOption("square");
    await expect(paperSelect).toHaveValue("square");

    const themeSelect = page.getByTestId("select-contact-theme");
    await expect(themeSelect).toBeVisible();
    await themeSelect.selectOption("dark");
    await expect(themeSelect).toHaveValue("dark");

    const titleInput = page.getByTestId("input-contact-title");
    await expect(titleInput).toBeVisible();
    await titleInput.fill("Studio Proof Sheet");
    await expect(titleInput).toHaveValue("Studio Proof Sheet");

    const filenamesToggle = page.getByTestId("toggle-contact-filenames");
    await expect(filenamesToggle).toBeVisible();
    await expect(filenamesToggle).toBeEnabled();
    await filenamesToggle.check();
    await expect(filenamesToggle).toBeChecked();

    const ratingsToggle = page.getByTestId("toggle-contact-ratings");
    await expect(ratingsToggle).toBeVisible();
    await expect(ratingsToggle).toBeEnabled();
    await ratingsToggle.check();
    await expect(ratingsToggle).toBeChecked();

    // 4. Confirm export -> modal closes & export-toast confirms completion cleanly
    const confirmBtn = page.getByTestId("btn-confirm-contact-sheet");
    await expect(confirmBtn).toBeVisible();
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    await expect(page.getByTestId("contact-sheet-modal")).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(page.getByTestId("export-toast")).toBeVisible({
      timeout: 15_000,
    });
  });
});
