import { test, expect, Page } from "@playwright/test";

const CALIBRATION_KEYS = [
  "calShadowTint",
  "calRedHue",
  "calRedSat",
  "calGreenHue",
  "calGreenSat",
  "calBlueHue",
  "calBlueSat",
] as const;

interface PatchStats {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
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
      const stepX = Math.max(1, Math.floor(spanX / 40));
      const stepY = Math.max(1, Math.floor(spanY / 40));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumLuma = 0;
      let nonZeroPixels = 0;
      let sampleCount = 0;

      for (let y = startY; y < endY; y += stepY) {
        for (let x = startX; x < endX; x += stepX) {
          const i = (y * width + x) * 4;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          sumR += r;
          sumG += g;
          sumB += b;
          sumLuma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
          sampleCount++;
        }
      }

      const denom = Math.max(1, sampleCount);
      return {
        width,
        height,
        meanR: sumR / denom,
        meanG: sumG / denom,
        meanB: sumB / denom,
        meanLuma: sumLuma / denom,
        nonZeroPixels,
        sampleCount,
      };
    },
    { x0f: x0Frac, x1f: x1Frac, y0f: y0Frac, y1f: y1Frac }
  );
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
    const header = panel.locator('[role="button"], button').first();
    await header.click();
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
  await waitFrames(page, 2);
}

/**
 * Sets spot radius slider whether DOM max is normalized (0.15) or percentage/pixel (15..100).
 */
async function setSpotRadiusLarge(page: Page): Promise<void> {
  const slider = page.getByTestId("slider-spot-radius");
  await slider.scrollIntoViewIfNeeded();
  const maxAttr = Number((await slider.getAttribute("max")) ?? "0.15");
  const targetVal = maxAttr <= 1 ? Math.min(maxAttr, 0.08) : Math.round(maxAttr * 0.55);
  await slider.fill(String(targetVal));
  await slider.dispatchEvent("pointerup");
  await slider.dispatchEvent("mouseup");
  await waitFrames(page, 2);
}

async function getSpotIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="spot-list-item-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("spot-list-item-", "")
    )
  );
}

async function getOrderedCardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="photo-card-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("photo-card-", "")
    )
  );
}

test.describe("DarkKnight Sprint 07 — Pro Darkroom Mastery E2E Suite", () => {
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

  test("AC-7.3: Direct 5-Zone Interactive Histogram Scrubbing (Hover Zones, Exposure Drag & Single Undo)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const hist = page.getByTestId("develop-histogram");
    await expect(hist).toBeVisible();
    const box = await hist.boundingBox();
    expect(box).not.toBeNull();

    const midY = box!.y + box!.height * 0.5;
    const zones: Array<[number, RegExp]> = [
      [0.08, /Blacks/i],
      [0.26, /Shadows/i],
      [0.5, /Exposure/i],
      [0.74, /Highlights/i],
      [0.93, /Whites/i],
    ];

    // Hover across all 5 tonal zones and verify histogram-zone-label HUD updates
    for (const [frac, pattern] of zones) {
      await page.mouse.move(box!.x + box!.width * frac, midY);
      await expect(page.getByTestId("histogram-zone-label")).toBeVisible();
      await expect(page.getByTestId("histogram-zone-label")).toContainText(pattern);
    }

    const baselineCanvas = await sampleDevelopPatch(page);
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // Drag right horizontally starting inside the center Exposure zone (50%)
    const startX = box!.x + box!.width * 0.5;
    await page.mouse.move(startX, midY);
    await page.mouse.down();
    await page.mouse.move(startX + 85, midY, { steps: 10 });
    await page.mouse.up();
    await waitFrames(page, 2);

    const exposureText =
      (await page.getByTestId("slider-value-exposure").textContent())?.trim() ?? "0";
    const exposureVal = parseFloat(exposureText);
    expect(
      exposureVal,
      `Expected dragging right on Exposure histogram zone to increase exposure, got "${exposureText}"`
    ).toBeGreaterThan(0.3);

    const afterScrubCanvas = await sampleDevelopPatch(page);
    expect(afterScrubCanvas.meanLuma).toBeGreaterThan(baselineCanvas.meanLuma + 10);

    // Commits exactly 1 undoable History step on pointer release
    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // Single Undo (Ctrl+Z) restores exposure back to 0.00 and baseline brightness
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    const undoneCanvas = await sampleDevelopPatch(page);
    expect(Math.abs(undoneCanvas.meanLuma - baselineCanvas.meanLuma)).toBeLessThan(3);
  });

  test("AC-7.6: Interactive RGB / Red / Green / Blue Point Tone Curve (Add, Drag, Delete & Reset)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await ensureAccordionOpen(page, "panel-tone-curve", "curve-mode-point");
    await expect(page.getByTestId("curve-mode-parametric")).toBeVisible();

    // Switch to Point Curve tab
    await page.getByTestId("curve-mode-point").click();
    await expect(page.getByTestId("panel-point-curve")).toBeVisible();
    await expect(page.getByTestId("point-curve-svg")).toBeVisible();
    await expect(page.getByTestId("point-curve-path")).toBeVisible();

    // Verify all 4 channel tabs render
    await expect(page.getByTestId("point-curve-channel-rgb")).toBeVisible();
    await expect(page.getByTestId("point-curve-channel-red")).toBeVisible();
    await expect(page.getByTestId("point-curve-channel-green")).toBeVisible();
    await expect(page.getByTestId("point-curve-channel-blue")).toBeVisible();

    const baselineCanvas = await sampleDevelopPatch(page);
    const baselineDark = await sampleDevelopPatch(page, 0.1, 0.9, 0.78, 0.96);

    // 1. Switch to Red channel -> click above diagonal at (50%, 22%) to lift midtone Red
    await page.getByTestId("point-curve-channel-red").click();
    await expect(page.locator('[data-testid^="point-curve-handle-"]')).toHaveCount(2);
    const redIdentityPath = await page.getByTestId("point-curve-path").getAttribute("d");

    const svgBox = await page.getByTestId("point-curve-svg").boundingBox();
    expect(svgBox).not.toBeNull();

    // Click to insert a control point lifting Red strongly at midtones
    const insertX = svgBox!.x + svgBox!.width * 0.5;
    const insertY = svgBox!.y + svgBox!.height * 0.22;
    await page.mouse.click(insertX, insertY);
    await waitFrames(page, 2);

    await expect(page.locator('[data-testid^="point-curve-handle-"]')).toHaveCount(3);
    const redLiftedPath = await page.getByTestId("point-curve-path").getAttribute("d");
    expect(redLiftedPath).not.toBe(redIdentityPath);

    // Drag the new interior handle slightly higher to verify interactive dragging
    const midHandle = page.getByTestId("point-curve-handle-1");
    const mhBox = await midHandle.boundingBox();
    expect(mhBox).not.toBeNull();
    await page.mouse.move(mhBox!.x + mhBox!.width / 2, mhBox!.y + mhBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(mhBox!.x + mhBox!.width / 2, svgBox!.y + svgBox!.height * 0.15, {
      steps: 6,
    });
    await page.mouse.up();
    await waitFrames(page, 2);

    const redLiftedCanvas = await sampleDevelopPatch(page);
    expect(redLiftedCanvas.meanR).toBeGreaterThan(baselineCanvas.meanR + 15);

    // Double-click interior handle removes it and restores identity Red channel
    await page.getByTestId("point-curve-handle-1").dblclick();
    await waitFrames(page, 2);
    await expect(page.locator('[data-testid^="point-curve-handle-"]')).toHaveCount(2);
    const redRestoredCanvas = await sampleDevelopPatch(page);
    expect(Math.abs(redRestoredCanvas.meanR - baselineCanvas.meanR)).toBeLessThan(4);

    // 2. Switch to Blue channel -> lift shadows at (22%, 38%) -> dark pixels shift visibly bluer
    await page.getByTestId("point-curve-channel-blue").click();
    const blueSvg = page.getByTestId("point-curve-svg");
    await blueSvg.scrollIntoViewIfNeeded();
    const blueSvgBox = await blueSvg.boundingBox();
    expect(blueSvgBox).not.toBeNull();
    await page.mouse.click(
      blueSvgBox!.x + blueSvgBox!.width * 0.22,
      blueSvgBox!.y + blueSvgBox!.height * 0.38
    );
    await waitFrames(page, 2);
    await expect(page.locator('[data-testid^="point-curve-handle-"]')).toHaveCount(3);

    const blueShadowsDark = await sampleDevelopPatch(page, 0.1, 0.9, 0.78, 0.96);
    expect(blueShadowsDark.meanB).toBeGreaterThan(baselineDark.meanB + 15);

    // 3. Reset Point Curve restores Blue channel back to identity
    await page.getByTestId("btn-reset-point-curve").click();
    await waitFrames(page, 2);
    await expect(page.locator('[data-testid^="point-curve-handle-"]')).toHaveCount(2);
    const blueResetDark = await sampleDevelopPatch(page, 0.1, 0.9, 0.78, 0.96);
    expect(Math.abs(blueResetDark.meanB - baselineDark.meanB)).toBeLessThan(4);
  });

  test("AC-7.7: Camera Color Calibration (Primary Hue/Sat, Shadow Tint, White Preservation, Persistence & Reset)", async ({
    page,
  }) => {
    const photoIds = await getOrderedCardIds(page);
    const id0 = photoIds[0];
    const id1 = photoIds[1];

    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await ensureAccordionOpen(page, "panel-calibration", "slider-calBlueHue");

    // Verify all 7 Calibration sliders render
    for (const key of CALIBRATION_KEYS) {
      await expect(page.getByTestId(`slider-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-value-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-label-${key}`)).toBeVisible();
    }

    const baseSky = await sampleDevelopPatch(page, 0.05, 0.95, 0.02, 0.26);
    const baseSunCore = await sampleDevelopPatch(page, 0.64, 0.68, 0.42, 0.46);

    // Shift Blue Primary Hue/Sat, Red Primary Hue/Sat, and Shadow Tint
    await setSliderAndCommit(page, "slider-calBlueHue", -100);
    await setSliderAndCommit(page, "slider-calBlueSat", 80);
    await setSliderAndCommit(page, "slider-calRedHue", 60);
    await setSliderAndCommit(page, "slider-calRedSat", 45);
    await setSliderAndCommit(page, "slider-calShadowTint", 80);

    await expect(page.getByTestId("slider-value-calBlueHue")).toHaveText("-100");
    await expect(page.getByTestId("slider-value-calBlueSat")).toHaveText("+80");
    await expect(page.getByTestId("slider-value-calShadowTint")).toHaveText("+80");

    // Verify visible color shift in blue twilight sky while near-white sun core remains bright white
    const calSky = await sampleDevelopPatch(page, 0.05, 0.95, 0.02, 0.26);
    const skyDelta =
      Math.abs(calSky.meanR - baseSky.meanR) +
      Math.abs(calSky.meanG - baseSky.meanG) +
      Math.abs(calSky.meanB - baseSky.meanB);
    expect(skyDelta).toBeGreaterThan(10);

    const calSunCore = await sampleDevelopPatch(page, 0.64, 0.68, 0.42, 0.46);
    expect(Math.abs(calSunCore.meanLuma - baseSunCore.meanLuma)).toBeLessThan(15);

    // Persists across Filmstrip switching & full page.reload()
    await page.getByTestId(`filmstrip-item-${id1}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", id1);
    await expect(page.getByTestId("slider-value-calBlueHue")).toHaveText("0");

    await page.getByTestId(`filmstrip-item-${id0}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", id0);
    await expect(page.getByTestId("slider-value-calBlueHue")).toHaveText("-100");
    await expect(page.getByTestId("slider-value-calBlueSat")).toHaveText("+80");

    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureAccordionOpen(page, "panel-calibration", "slider-calBlueHue");
    await expect(page.getByTestId("slider-value-calBlueHue")).toHaveText("-100");
    await expect(page.getByTestId("slider-value-calBlueSat")).toHaveText("+80");

    // Reset Calibration zeroes all 7 sliders & restores sky colors
    await page.getByTestId("btn-reset-calibration").click();
    await waitFrames(page, 2);
    for (const key of CALIBRATION_KEYS) {
      await expect(page.getByTestId(`slider-value-${key}`)).toHaveText("0");
    }
    const resetSky = await sampleDevelopPatch(page, 0.05, 0.95, 0.02, 0.26);
    expect(Math.abs(resetSky.meanB - baseSky.meanB)).toBeLessThan(4);
  });

  test("AC-7.4 & AC-7.8: Spot Healing & Clone Tool (Q), Canvas Pins, Controls, Delete, Clear All, Undo & Reload", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Press Q -> enters Spot Removal mode and displays spot-canvas-overlay
    await page.keyboard.press("q");
    await expect(page.getByTestId("spot-canvas-overlay")).toBeVisible();

    await ensureAccordionOpen(page, "panel-spot-removal", "spot-mode-clone");
    await expect(page.getByTestId("spot-mode-heal")).toBeVisible();
    await expect(page.getByTestId("spot-mode-clone")).toBeVisible();
    await expect(page.getByTestId("slider-spot-radius")).toBeVisible();
    await expect(page.getByTestId("slider-spot-feather")).toBeVisible();
    await expect(page.getByTestId("slider-spot-opacity")).toBeVisible();

    // Switch to Clone mode for stark deterministic pixel copy verification
    await page.getByTestId("spot-mode-clone").click();
    await setSpotRadiusLarge(page);

    const canvasBox = await page.getByTestId("develop-canvas").boundingBox();
    expect(canvasBox).not.toBeNull();

    // Sample bright golden horizon area (x=66%, y=44%) and distant top-left corner before placing spot
    const targetBefore = await sampleDevelopPatch(page, 0.62, 0.7, 0.4, 0.48);
    const distantBefore = await sampleDevelopPatch(page, 0.05, 0.15, 0.05, 0.15);

    // Click bright sun area (x=66%, y=44%) to place Spot #1
    await page.mouse.click(
      canvasBox!.x + canvasBox!.width * 0.66,
      canvasBox!.y + canvasBox!.height * 0.44
    );
    await waitFrames(page, 2);

    const spotIds1 = await getSpotIds(page);
    expect(spotIds1.length).toBe(1);
    const spot1 = spotIds1[0];
    await expect(page.getByTestId(`spot-target-${spot1}`)).toBeVisible();
    await expect(page.getByTestId(`spot-source-${spot1}`)).toBeVisible();

    // Drag spot-source-{spot1} onto dark foreground lake (x=20%, y=88%) so target becomes starkly darker!
    const srcBox = await page.getByTestId(`spot-source-${spot1}`).boundingBox();
    expect(srcBox).not.toBeNull();
    await page.mouse.move(srcBox!.x + srcBox!.width / 2, srcBox!.y + srcBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      canvasBox!.x + canvasBox!.width * 0.2,
      canvasBox!.y + canvasBox!.height * 0.88,
      { steps: 10 }
    );
    await page.mouse.up();
    await waitFrames(page, 2);

    const targetAfterClone = await sampleDevelopPatch(page, 0.62, 0.7, 0.4, 0.48);
    const distantAfterClone = await sampleDevelopPatch(page, 0.05, 0.15, 0.05, 0.15);
    expect(targetBefore.meanLuma - targetAfterClone.meanLuma).toBeGreaterThan(25);
    expect(Math.abs(distantAfterClone.meanLuma - distantBefore.meanLuma)).toBeLessThan(3);

    // Toggle to Heal mode and tune Feather & Opacity
    await page.getByTestId("spot-mode-heal").click();
    await setSliderAndCommit(page, "slider-spot-feather", 25);
    await setSliderAndCommit(page, "slider-spot-opacity", 85);

    // Place Spot #2 in another region -> 2 spots total
    await page.mouse.click(
      canvasBox!.x + canvasBox!.width * 0.3,
      canvasBox!.y + canvasBox!.height * 0.3
    );
    await waitFrames(page, 2);
    const spotIds2 = await getSpotIds(page);
    expect(spotIds2.length).toBe(2);
    const spot2 = spotIds2.find((id) => id !== spot1)!;

    // Delete Spot #2 via panel delete button -> 1 spot remains
    await page.getByTestId(`btn-delete-spot-${spot2}`).click();
    await waitFrames(page, 2);
    expect((await getSpotIds(page)).length).toBe(1);

    // Reload persistence -> Spot #1 survives full page reload!
    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureAccordionOpen(page, "panel-spot-removal", "btn-clear-spots");
    await expect(page.getByTestId(`spot-list-item-${spot1}`)).toBeVisible();

    // Clear All Spots removes all spots in one undoable step; Ctrl+Z restores it!
    await page.getByTestId("btn-clear-spots").click();
    await waitFrames(page, 2);
    expect((await getSpotIds(page)).length).toBe(0);

    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    expect((await getSpotIds(page)).length).toBe(1);

    // Exit Spot Mode cleanly via Q / Escape
    await page.keyboard.press("q");
    await expect(page.getByTestId("spot-canvas-overlay")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("spot-canvas-overlay")).toHaveCount(0);
  });

  test("AC-7.5: Preset Strength / Amount Slider (0-200%) & .dkpreset JSON Export / Import", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const baselineCanvas = await sampleDevelopPatch(page);

    // Apply built-in Golden Hour preset (temp +34, exposure +0.25, contrast +12, ...)
    await page.getByTestId("preset-item-builtin-golden-hour").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-preset-amount")).toBeVisible();
    await expect(page.getByTestId("slider-value-preset-amount")).toContainText("100");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+34");
    const canvasAt100 = await sampleDevelopPatch(page);

    // Slide Amount to 0% -> neutralizes edits & restores baseline canvas
    await setSliderAndCommit(page, "slider-preset-amount", 0);
    await expect(page.getByTestId("slider-value-preset-amount")).toContainText("0");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("0");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    const canvasAt0 = await sampleDevelopPatch(page);
    expect(Math.abs(canvasAt0.meanLuma - baselineCanvas.meanLuma)).toBeLessThan(3);

    // Slide Amount to 150% -> amplifies numeric preset values proportionally (temp 34 * 1.5 = +51, contrast 12 * 1.5 = +18)
    await setSliderAndCommit(page, "slider-preset-amount", 150);
    await expect(page.getByTestId("slider-value-preset-amount")).toContainText("150");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+51");
    await expect(page.getByTestId("slider-value-contrast")).toHaveText("+18");
    const canvasAt150 = await sampleDevelopPatch(page);
    expect(canvasAt150.meanR - canvasAt150.meanB).toBeGreaterThan(
      (canvasAt100.meanR - canvasAt100.meanB) + 3
    );

    // Export .dkpreset -> spy on URL.createObjectURL Blob and validate darkknight-preset JSON schema
    await page.evaluate(() => {
      const origCreate = URL.createObjectURL.bind(URL);
      (window as unknown as { __CAPTURED_PRESET_BLOB__?: Blob }).__CAPTURED_PRESET_BLOB__ =
        undefined;
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        if (obj instanceof Blob) {
          (window as unknown as { __CAPTURED_PRESET_BLOB__?: Blob }).__CAPTURED_PRESET_BLOB__ =
            obj;
        }
        return origCreate(obj);
      };
    });

    const presetRow = page.getByTestId("preset-item-builtin-golden-hour");
    await presetRow.hover();
    await page.getByTestId("btn-export-preset-builtin-golden-hour").click();

    const exportedJsonText = await page.evaluate(async () => {
      const blob = (window as unknown as { __CAPTURED_PRESET_BLOB__?: Blob })
        .__CAPTURED_PRESET_BLOB__;
      if (!blob) throw new Error("Exported .dkpreset Blob was not captured");
      return blob.text();
    });
    const parsedPreset = JSON.parse(exportedJsonText) as {
      format: string;
      version: number;
      name: string;
      edits: { temperature: number };
    };
    expect(parsedPreset.format).toBe("darkknight-preset");
    expect(parsedPreset.version).toBe(1);
    expect(parsedPreset.name).toBe("Golden Hour");
    expect(parsedPreset.edits.temperature).toBe(34);

    // Import a custom .dkpreset JSON via btn-import-preset file chooser
    const customDkPreset = JSON.stringify({
      format: "darkknight-preset",
      version: 1,
      name: "Imported Mastery Film",
      category: "User",
      edits: {
        temperature: 28,
        exposure: 0.75,
        calBlueHue: -45,
        calBlueSat: 40,
      },
    });

    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByTestId("btn-import-preset").click(),
    ]);
    await fileChooser.setFiles({
      name: "imported-mastery.dkpreset",
      mimeType: "application/json",
      buffer: Buffer.from(customDkPreset, "utf-8"),
    });

    const importedItem = page
      .locator('[data-testid^="preset-item-"]')
      .filter({ hasText: "Imported Mastery Film" });
    await expect(importedItem).toBeVisible();

    // Clicking the imported preset applies its Sprint 7 calibration & Basic values cleanly
    await importedItem.click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+28");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+0.75");
    await ensureAccordionOpen(page, "panel-calibration", "slider-value-calBlueHue");
    await expect(page.getByTestId("slider-value-calBlueHue")).toHaveText("-45");
  });

  test("AC-7.9 & AC-7.10: Sprint 7 Integration — Before/After (\\ & Y), Reset All, Undo, Export Parity & Shortcuts Modal (?)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    const baselineCanvas = await sampleDevelopPatch(page);

    // Apply Point Curve Red lift + Camera Calibration
    await ensureAccordionOpen(page, "panel-tone-curve", "curve-mode-point");
    await page.getByTestId("curve-mode-point").click();
    await page.getByTestId("point-curve-channel-red").click();
    const svgBox = await page.getByTestId("point-curve-svg").boundingBox();
    expect(svgBox).not.toBeNull();
    await page.mouse.click(
      svgBox!.x + svgBox!.width * 0.5,
      svgBox!.y + svgBox!.height * 0.18
    );
    await waitFrames(page, 2);

    await ensureAccordionOpen(page, "panel-calibration", "slider-calBlueHue");
    await setSliderAndCommit(page, "slider-calBlueHue", -80);
    await setSliderAndCommit(page, "slider-calBlueSat", 60);

    const gradedCanvas = await sampleDevelopPatch(page);
    expect(gradedCanvas.meanR).toBeGreaterThan(baselineCanvas.meanR + 15);

    // 1. Before/After ('\') shows unmodified baseline pixels, then restores Sprint 7 grade
    await page.keyboard.press("\\");
    await waitFrames(page, 2);
    await expect(page.getByTestId("before-badge")).toBeVisible();
    const beforeView = await sampleDevelopPatch(page);
    expect(Math.abs(beforeView.meanR - baselineCanvas.meanR)).toBeLessThan(3);

    await page.keyboard.press("\\");
    await waitFrames(page, 2);
    await expect(page.getByTestId("before-badge")).toHaveCount(0);

    // 2. Split-Screen ('Y') renders baseline left vs Red-lifted Sprint 7 right
    await page.keyboard.press("y");
    await waitFrames(page, 2);
    await expect(page.getByTestId("split-divider")).toBeVisible();
    const leftSplit = await sampleDevelopPatch(page, 0.1, 0.35, 0.1, 0.9);
    const rightSplit = await sampleDevelopPatch(page, 0.65, 0.9, 0.1, 0.9);
    expect(rightSplit.meanR - rightSplit.meanB).toBeGreaterThan(
      (leftSplit.meanR - leftSplit.meanB) + 12
    );
    await page.keyboard.press("y");
    await expect(page.getByTestId("split-divider")).toHaveCount(0);

    // 3. Export PNG and verify exported pixels reflect Sprint 7 Point Curve + Calibration grade
    await page.evaluate(() => {
      const origCreate = URL.createObjectURL.bind(URL);
      (window as unknown as { __S7_EXPORT_BLOB__?: Blob }).__S7_EXPORT_BLOB__ =
        undefined;
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        if (obj instanceof Blob) {
          (window as unknown as { __S7_EXPORT_BLOB__?: Blob }).__S7_EXPORT_BLOB__ =
            obj;
        }
        return origCreate(obj);
      };
    });

    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await page.getByTestId("export-format-png").click();
    await page.getByTestId("btn-confirm-export").click();
    await expect(page.getByTestId("export-modal")).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();

    const exportedMeanR = await page.evaluate(async () => {
      const blob = (window as unknown as { __S7_EXPORT_BLOB__?: Blob })
        .__S7_EXPORT_BLOB__;
      if (!blob) throw new Error("Sprint 7 export PNG Blob not captured");
      const bitmap = await createImageBitmap(blob);
      const c = document.createElement("canvas");
      c.width = bitmap.width;
      c.height = bitmap.height;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
      let rSum = 0;
      let n = 0;
      for (let y = 0; y < height; y += 8) {
        for (let x = 0; x < width; x += 8) {
          rSum += data[(y * width + x) * 4];
          n++;
        }
      }
      return rSum / Math.max(1, n);
    });
    expect(exportedMeanR).toBeGreaterThan(baselineCanvas.meanR + 15);

    // 4. Reset All resets Sprint 7 Point Curves + Calibration + Spots; Undo restores them!
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-calBlueHue")).toHaveText("0");
    await expect(page.locator('[data-testid^="point-curve-handle-"]')).toHaveCount(2);

    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-calBlueHue")).toHaveText("-80");
    await expect(page.locator('[data-testid^="point-curve-handle-"]')).toHaveCount(3);

    // 5. '?' Shortcuts modal documents Sprint 7 Spot Removal ('Q')
    await page.keyboard.press("?");
    const shortcutsModal = page.getByTestId("shortcuts-modal");
    await expect(shortcutsModal).toBeVisible();
    await expect(shortcutsModal).toContainText(/Spot/i);
    await page.keyboard.press("Escape");
    await expect(shortcutsModal).toHaveCount(0);
  });
});
