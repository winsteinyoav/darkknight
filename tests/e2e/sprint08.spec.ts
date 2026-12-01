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
  samples: CanvasSamplePoint[];
}

async function sampleDevelopCanvas(page: Page): Promise<DevelopCanvasSnapshot> {
  return page.evaluate(() => {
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
      samples,
    };
  });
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

async function waitForDevelopReady(page: Page): Promise<void> {
  await expect(page.getByTestId("develop-canvas")).toBeVisible();
  await expect
    .poll(
      async () => {
        try {
          const snap = await sampleDevelopCanvas(page);
          return (
            snap.width > 100 && snap.height > 100 && snap.nonZeroPixels > 50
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

async function setFormControlValue(
  control: Locator,
  value: string
): Promise<void> {
  const tagName = await control.evaluate((el) => el.tagName.toUpperCase());
  if (tagName === "SELECT") {
    await control.selectOption(value);
  } else {
    await control.fill(value);
  }
}

/**
 * Expands Detail & Noise Reduction sections regardless of whether `NoiseReductionSection`
 * is mounted inside `panel-detail` or as a standalone collapsible accordion.
 */
async function ensureNoiseReductionExpanded(page: Page): Promise<void> {
  const nrPanel = page.getByTestId("panel-noise-reduction");
  if (!(await nrPanel.isVisible().catch(() => false))) {
    const detailPanel = page.getByTestId("panel-detail");
    if (await detailPanel.isVisible().catch(() => false)) {
      await detailPanel.scrollIntoViewIfNeeded();
      const detailHeader = detailPanel.locator('button, [role="button"]').first();
      await detailHeader.click();
    }
  }

  await nrPanel.scrollIntoViewIfNeeded();
  await expect(nrPanel).toBeVisible();

  const nrSlider = page.getByTestId("slider-nrLuminance");
  if (!(await nrSlider.isVisible().catch(() => false))) {
    const nrHeader = nrPanel.locator('button, [role="button"]').first();
    await nrHeader.click();
  }
  await expect(nrSlider).toBeVisible();
  await expect(page.getByTestId("slider-nrColor")).toBeVisible();
}

async function selectExportPreset(
  page: Page,
  presetId: string,
  presetLabel: string
): Promise<void> {
  const selector = page.getByTestId("export-preset-select");
  await expect(selector).toBeVisible();
  const tagName = await selector.evaluate((el) => el.tagName.toUpperCase());
  if (tagName === "SELECT") {
    // Try selecting by ID value first, falling back to label
    const hasId = await selector.evaluate(
      (el, id) =>
        Array.from((el as HTMLSelectElement).options).some((o) => o.value === id),
      presetId
    );
    if (hasId) {
      await selector.selectOption(presetId);
    } else {
      await selector.selectOption({ label: presetLabel });
    }
  } else {
    await selector.getByText(presetLabel).click();
  }
}

async function getOrderedCardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="photo-card-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("photo-card-", "")
    )
  );
}

async function getCardNameById(page: Page, photoId: string): Promise<string> {
  const raw = await page
    .getByTestId(`photo-card-${photoId}`)
    .locator(".photo-card-name")
    .textContent();
  return (raw ?? "").trim();
}

test.describe("DarkKnight Sprint 08 — Studio Finishing & Colorist Ergonomics E2E Suite", () => {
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

  test("AC-8.3: White Balance Eyedropper (W & Button), Live Loupe on Hover, Neutralizing Click, History & Undo/Redo", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const canvas = page.getByTestId("develop-canvas");
    expect(await canvas.getAttribute("data-renderer")).toBe("webgl2");
    await expect(page.getByTestId("slider-temperature")).toHaveValue("0");
    await expect(page.getByTestId("slider-tint")).toHaveValue("0");

    const baseline = await sampleDevelopCanvas(page);

    // 1. Activate WB Eyedropper via 'W' keyboard shortcut
    await page.keyboard.press("w");
    await expect(canvas).toHaveAttribute("data-wb-picker", "true");

    // Hover over develop-canvas -> floating RGB loupe appears
    const canvasBox = await canvas.boundingBox();
    expect(canvasBox).not.toBeNull();
    const targetX = canvasBox!.x + canvasBox!.width * 0.5;
    const targetY = canvasBox!.y + canvasBox!.height * 0.22;

    await page.mouse.move(targetX, targetY);
    const loupe = page.getByTestId("wb-eyedropper-loupe");
    await expect(loupe).toBeVisible();
    await expect(loupe).toContainText(/\d+/);

    // Escape exits WB Eyedropper without modifying Temperature/Tint
    await page.keyboard.press("Escape");
    await expect(canvas).toHaveAttribute("data-wb-picker", "false");
    await expect(page.getByTestId("slider-temperature")).toHaveValue("0");
    await expect(page.getByTestId("slider-tint")).toHaveValue("0");

    // 2. Re-activate WB Eyedropper via btn-wb-eyedropper button
    const wbBtn = page.getByTestId("btn-wb-eyedropper").first();
    await expect(wbBtn).toBeVisible();
    await wbBtn.click();
    await expect(canvas).toHaveAttribute("data-wb-picker", "true");

    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // Hover & click a warm golden sky region on Golden Alps to neutralize cast
    await page.mouse.move(targetX, targetY);
    await expect(loupe).toBeVisible();
    await page.mouse.click(targetX, targetY);
    await waitFrames(page, 2);

    // Auto-exits Eyedropper mode after sampling
    await expect(canvas).toHaveAttribute("data-wb-picker", "false");

    // Temperature and/or Tint updated to neutralize sampled color
    const pickedTemp = Number(
      await page.getByTestId("slider-temperature").inputValue()
    );
    const pickedTint = Number(
      await page.getByTestId("slider-tint").inputValue()
    );
    expect(
      Math.abs(pickedTemp) + Math.abs(pickedTint),
      `Expected WB Eyedropper to compute non-zero Temp/Tint, got temp=${pickedTemp}, tint=${pickedTint}`
    ).toBeGreaterThan(0);

    const afterWb = await sampleDevelopCanvas(page);
    expect(compareSnapshots(baseline, afterWb).meanAbsDelta).toBeGreaterThan(
      1.5
    );

    // Exactly 1 History step committed ("WB Eyedropper")
    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );
    await expect(page.getByTestId("panel-history")).toContainText(
      /WB Eyedropper/i
    );

    // 3. Undo (Ctrl+Z) cleanly restores baseline Temp/Tint & canvas pixels
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-temperature")).toHaveValue("0");
    await expect(page.getByTestId("slider-tint")).toHaveValue("0");
    const afterUndo = await sampleDevelopCanvas(page);
    expect(compareSnapshots(baseline, afterUndo).meanAbsDelta).toBeLessThan(2);

    // Redo (Ctrl+Shift+Z) restores exact neutralized Temp/Tint
    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-temperature")).toHaveValue(
      String(pickedTemp)
    );
    await expect(page.getByTestId("slider-tint")).toHaveValue(
      String(pickedTint)
    );
  });

  test("AC-8.4: Reference View (Shift+R & Button), Filmstrip Pinning & Locked Reference vs Editable Active", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    expect(ids.length).toBeGreaterThanOrEqual(6);

    const names: string[] = [];
    for (const id of ids) {
      names.push(await getCardNameById(page, id));
    }

    // Open photo 0 in Develop
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      ids[0]
    );

    // Toggle Reference View via Shift+R -> splits into Reference & Active panes
    await page.keyboard.press("Shift+R");
    const refPane = page.getByTestId("develop-reference-pane");
    const activePane = page.getByTestId("develop-active-pane");

    await expect(refPane).toBeVisible();
    await expect(page.getByTestId("reference-badge")).toBeVisible();
    await expect(activePane).toBeVisible();
    await expect(activePane.getByTestId("develop-canvas")).toBeVisible();

    // Pin photo 2 as Reference from Filmstrip WITHOUT switching the Active photo
    const filmItem2 = page.getByTestId(`filmstrip-item-${ids[2]}`);
    await filmItem2.hover();
    await page.getByTestId(`btn-pin-reference-${ids[2]}`).click();

    await expect(refPane).toContainText(names[2]);
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      ids[0]
    );

    // Edit Active photo (Exposure +2.0, Saturation -100) -> ONLY Active photo changes
    const activeBaseline = await sampleDevelopCanvas(page);
    await setSliderAndCommit(page, "exposure", 2);
    await setSliderAndCommit(page, "saturation", -100);

    const activeEdited = await sampleDevelopCanvas(page);
    expect(activeEdited.meanLuma).toBeGreaterThan(
      activeBaseline.meanLuma + 20
    );
    await expect(refPane).toContainText(names[2]);
    await expect(page.getByTestId("reference-badge")).toBeVisible();

    // Exit Reference View via Shift+R -> restores full-width single Develop stage
    await page.keyboard.press("Shift+R");
    await expect(refPane).toHaveCount(0);
    await expect(page.getByTestId("develop-canvas")).toBeVisible();

    // Confirm pinned Reference photo (ids[2]) edits were NOT modified at all
    await page.getByTestId(`filmstrip-item-${ids[2]}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      ids[2]
    );
    await expect(page.getByTestId("slider-exposure")).toHaveValue("0");
    await expect(page.getByTestId("slider-saturation")).toHaveValue("0");

    // Toolbar button btn-reference-view also toggles Reference View ON & OFF
    await page.getByTestId("btn-reference-view").click();
    await expect(refPane).toBeVisible();
    await page.getByTestId("btn-reference-view").click();
    await expect(refPane).toHaveCount(0);
  });

  test("AC-8.5: Auto-Advance Culling Mode (Default OFF, ON Auto-Advances on P/5/X & CapsLock Toggle)", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    expect(ids.length).toBeGreaterThanOrEqual(6);

    const autoAdvBtn = page.getByTestId("btn-auto-advance");
    await expect(autoAdvBtn).toBeVisible();

    // Default MUST be OFF (aria-pressed="false") so standard culling stays on photo
    await expect(autoAdvBtn).toHaveAttribute("aria-pressed", "false");

    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("p");
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-flag",
      "pick"
    );
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toHaveAttribute(
      "data-selected",
      "false"
    );

    // Toggle Auto-Advance ON via FilterBar button
    await autoAdvBtn.click();
    await expect(autoAdvBtn).toHaveAttribute("aria-pressed", "true");

    // Select photo 1 -> 'P' flags Pick AND advances to photo 2
    await page.getByTestId(`photo-card-${ids[1]}`).click();
    await page.keyboard.press("p");
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toHaveAttribute(
      "data-flag",
      "pick"
    );
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );

    // '5' rates photo 2 as 5 stars AND advances to photo 3
    await page.keyboard.press("5");
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute(
      "data-rating",
      "5"
    );
    await expect(page.getByTestId(`photo-card-${ids[3]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );

    // 'X' flags photo 3 as Reject AND advances to photo 4
    await page.keyboard.press("x");
    await expect(page.getByTestId(`photo-card-${ids[3]}`)).toHaveAttribute(
      "data-flag",
      "reject"
    );
    await expect(page.getByTestId(`photo-card-${ids[4]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );

    // Pressing CapsLock toggles Auto-Advance back OFF
    await page.keyboard.press("CapsLock");
    await expect(autoAdvBtn).toHaveAttribute("aria-pressed", "false");

    // With Auto-Advance OFF, rating photo 4 stays on photo 4
    await page.keyboard.press("3");
    await expect(page.getByTestId(`photo-card-${ids[4]}`)).toHaveAttribute(
      "data-rating",
      "3"
    );
    await expect(page.getByTestId(`photo-card-${ids[4]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );
    await expect(page.getByTestId(`photo-card-${ids[5]}`)).toHaveAttribute(
      "data-selected",
      "false"
    );
  });

  test("AC-8.6 & AC-8.9: Noise Reduction (Luminance & Color NR), Pixel Smoothing, Double-Click Reset, Reset NR, Before/After, Undo & Persistence", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    expect(
      await page.getByTestId("develop-canvas").getAttribute("data-renderer")
    ).toBe("webgl2");

    const baseline = await sampleDevelopCanvas(page);

    // Expand Detail / Noise Reduction section and verify all controls
    await ensureNoiseReductionExpanded(page);
    await expect(page.getByTestId("slider-label-nrLuminance")).toBeVisible();
    await expect(page.getByTestId("slider-value-nrLuminance")).toBeVisible();
    await expect(page.getByTestId("slider-label-nrColor")).toBeVisible();
    await expect(page.getByTestId("slider-value-nrColor")).toBeVisible();
    await expect(page.getByTestId("btn-reset-nr")).toBeVisible();

    // Apply strong Luminance NR (90) & Color NR (90) -> visibly smooths canvas pixels
    await setSliderAndCommit(page, "nrLuminance", 90);
    await setSliderAndCommit(page, "nrColor", 90);
    await expect(page.getByTestId("slider-value-nrLuminance")).toContainText(
      "90"
    );
    await expect(page.getByTestId("slider-value-nrColor")).toContainText("90");

    const afterNr = await sampleDevelopCanvas(page);
    const nrDiff = compareSnapshots(baseline, afterNr);
    expect(nrDiff.meanAbsDelta).toBeGreaterThan(0.15);
    expect(nrDiff.maxPixelDelta).toBeGreaterThanOrEqual(2);
    expect(
      afterNr.meanNeighborDiff,
      `Expected Noise Reduction to smooth (not amplify) adjacent pixel variance (base=${baseline.meanNeighborDiff.toFixed(2)}, nr=${afterNr.meanNeighborDiff.toFixed(2)})`
    ).toBeLessThanOrEqual(baseline.meanNeighborDiff + 0.2);

    // Before/After ('\') restores baseline pixels & toggles back to NR pixels (AC-8.9)
    await page.keyboard.press("\\");
    await expect(page.getByTestId("before-badge")).toBeVisible();
    await waitFrames(page, 2);
    const beforeView = await sampleDevelopCanvas(page);
    expect(compareSnapshots(baseline, beforeView).meanAbsDelta).toBeLessThan(2);

    await page.keyboard.press("\\");
    await expect(page.getByTestId("before-badge")).toHaveCount(0);
    await waitFrames(page, 2);

    // Double-click slider-label-nrLuminance resets ONLY nrLuminance (keeps nrColor = 90)
    await page.getByTestId("slider-label-nrLuminance").dblclick();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("0");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("90");

    // Undo (Ctrl+Z) restores nrLuminance = 90; Redo (Ctrl+Shift+Z) returns to 0
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("90");

    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("0");

    // Verify persistence across Filmstrip photo switching & full page reload
    await setSliderAndCommit(page, "nrLuminance", 75);
    await setSliderAndCommit(page, "nrColor", 80);

    await page.getByTestId(`filmstrip-item-${ids[1]}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      ids[1]
    );
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("0");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("0");

    await page.getByTestId(`filmstrip-item-${ids[0]}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      ids[0]
    );
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("75");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("80");

    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureNoiseReductionExpanded(page);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("75");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("80");

    // Reset NR zeroes both sliders & restores baseline canvas
    await page.getByTestId("btn-reset-nr").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("0");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("0");
    const afterNrReset = await sampleDevelopCanvas(page);
    expect(compareSnapshots(baseline, afterNrReset).meanAbsDelta).toBeLessThan(
      2
    );

    // Reset All (btn-reset-edits) also zeroes Noise Reduction cleanly (AC-8.9)
    await setSliderAndCommit(page, "nrLuminance", 60);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("60");
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-nrLuminance")).toHaveValue("0");
    await expect(page.getByTestId("slider-nrColor")).toHaveValue("0");
  });

  test("AC-8.7: Export Presets Bar — 4 Built-In Presets, Custom Save, Reload Persistence, Delete & Built-In Guard", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    await page.getByTestId(`photo-card-${ids[0]}`).click();

    await page.getByTestId("btn-open-export").click();
    const modal = page.getByTestId("export-modal");
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("export-presets-bar")).toBeVisible();

    const presetSelect = page.getByTestId("export-preset-select");
    await expect(presetSelect).toBeVisible();

    // Verify all 4 canonical built-in Export Presets exist and configure the modal in 1 click
    await expect(presetSelect).toContainText("Web 2048px JPEG");
    await expect(presetSelect).toContainText("Print Full-Res PNG");
    await expect(presetSelect).toContainText("Social 1080px WebP");
    await expect(presetSelect).toContainText("Client Proof Watermarked");

    // 1. Web 2048px JPEG: JPEG, q=85, maxEdge=2048, no watermark
    await selectExportPreset(page, "export-web-2048-jpeg", "Web 2048px JPEG");
    await expect(page.getByTestId("export-quality-slider")).toBeEnabled();
    await expect(page.getByTestId("export-quality-slider")).toHaveValue("85");
    await expect(page.getByTestId("export-resize-toggle")).toBeChecked();
    await expect(page.getByTestId("export-max-edge-input")).toHaveValue("2048");
    await expect(
      page.getByTestId("export-watermark-toggle")
    ).not.toBeChecked();

    // 2. Print Full-Res PNG: PNG (quality disabled), resize unchecked
    await selectExportPreset(
      page,
      "export-print-full-png",
      "Print Full-Res PNG"
    );
    await expect(page.getByTestId("export-quality-slider")).toBeDisabled();
    await expect(page.getByTestId("export-resize-toggle")).not.toBeChecked();

    // 3. Social 1080px WebP: WebP (quality enabled = 82), resize=1080
    await selectExportPreset(
      page,
      "export-instagram-webp",
      "Social 1080px WebP"
    );
    await expect(page.getByTestId("export-quality-slider")).toBeEnabled();
    await expect(page.getByTestId("export-quality-slider")).toHaveValue("82");
    await expect(page.getByTestId("export-resize-toggle")).toBeChecked();
    await expect(page.getByTestId("export-max-edge-input")).toHaveValue("1080");

    // 4. Client Proof Watermarked: JPEG q=78, resize=1600, watermark enabled & populated
    await selectExportPreset(
      page,
      "export-client-proof",
      "Client Proof Watermarked"
    );
    await expect(page.getByTestId("export-quality-slider")).toBeEnabled();
    await expect(page.getByTestId("export-quality-slider")).toHaveValue("78");
    await expect(page.getByTestId("export-resize-toggle")).toBeChecked();
    await expect(page.getByTestId("export-max-edge-input")).toHaveValue("1600");
    await expect(page.getByTestId("export-watermark-toggle")).toBeChecked();
    await expect(page.getByTestId("export-watermark-text")).toHaveValue(
      "© Proof — Do Not Print"
    );
    await expect(page.getByTestId("export-watermark-opacity")).toHaveValue(
      "55"
    );

    // Built-in delete guard: built-in presets CANNOT be deleted (disabled or hidden)
    const deleteBtn = page.getByTestId("btn-delete-export-preset");
    if ((await deleteBtn.count()) > 0 && (await deleteBtn.isVisible())) {
      await expect(deleteBtn).toBeDisabled();
    }

    // 5. Save a custom Export Preset ("My 4K WebP": WebP, q=92, 3840px, no watermark)
    await page.getByTestId("export-format-webp").click();
    await page.getByTestId("export-quality-slider").fill("92");
    await page.getByTestId("export-resize-toggle").check();
    await setFormControlValue(page.getByTestId("export-max-edge-input"), "3840");
    await page.getByTestId("export-watermark-toggle").uncheck();

    await page.getByTestId("btn-save-export-preset-toggle").click();
    await expect(page.getByTestId("export-preset-name-input")).toBeVisible();
    await page.getByTestId("export-preset-name-input").fill("My 4K WebP");
    await page.getByTestId("btn-confirm-save-export-preset").click();

    await expect(presetSelect).toContainText("My 4K WebP");

    // 6. Reload -> custom Export Preset persists and re-applies exact values cleanly
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId("btn-open-export").click();
    await expect(modal).toBeVisible();

    await expect(presetSelect).toContainText("My 4K WebP");

    // Switch to Print Full-Res PNG first, then re-apply "My 4K WebP"
    await selectExportPreset(
      page,
      "export-print-full-png",
      "Print Full-Res PNG"
    );
    await expect(page.getByTestId("export-resize-toggle")).not.toBeChecked();

    await selectExportPreset(page, "__by_label__", "My 4K WebP");
    await expect(page.getByTestId("export-quality-slider")).toBeEnabled();
    await expect(page.getByTestId("export-quality-slider")).toHaveValue("92");
    await expect(page.getByTestId("export-resize-toggle")).toBeChecked();
    await expect(page.getByTestId("export-max-edge-input")).toHaveValue("3840");
    await expect(
      page.getByTestId("export-watermark-toggle")
    ).not.toBeChecked();

    // 7. Delete custom Export Preset -> removed & persists across reload, built-ins intact
    await expect(deleteBtn).toBeVisible();
    await expect(deleteBtn).toBeEnabled();
    await deleteBtn.click();

    await expect(presetSelect).not.toContainText("My 4K WebP");
    await expect(presetSelect).toContainText("Web 2048px JPEG");

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId("btn-open-export").click();
    await expect(modal).toBeVisible();
    await expect(presetSelect).not.toContainText("My 4K WebP");
    await expect(presetSelect).toContainText("Client Proof Watermarked");

    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  });

  test("AC-8.10: Sprint 8 Keyboard Shortcuts (W, Shift+R, CapsLock / Auto-Advance) Documented in Shortcuts Modal (?)", async ({
    page,
  }) => {
    await page.keyboard.press("?");
    const modal = page.getByTestId("shortcuts-modal");
    await expect(modal).toBeVisible();

    await expect(modal).toContainText(/Eyedropper|White Balance/i);
    await expect(modal).toContainText(/Reference/i);
    await expect(modal).toContainText(/Auto-Advance|CapsLock/i);

    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  });
});
