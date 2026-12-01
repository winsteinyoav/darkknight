import { test, expect, Page } from "@playwright/test";

const LOCAL_MASK_SLIDER_KEYS = [
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "temperature",
  "tint",
  "saturation",
  "clarity",
  "sharpness",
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

async function ensureMasksPanelOpen(page: Page): Promise<void> {
  const panel = page.getByTestId("panel-masks");
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeVisible();
  const addLinearBtn = page.getByTestId("btn-add-mask-linear");
  if (!(await addLinearBtn.isVisible())) {
    const header = panel.locator('[role="button"], button').first();
    await header.click();
  }
  await expect(addLinearBtn).toBeVisible();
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
 * Sets a normalized 0..1 range slider whether its DOM `max` is `1` (0.00..1.00) or `100` (0..100%).
 */
async function setNormalizedRangeSlider(
  page: Page,
  testId: string,
  normValue01: number
): Promise<void> {
  const slider = page.getByTestId(testId);
  await slider.scrollIntoViewIfNeeded();
  const maxAttr = Number((await slider.getAttribute("max")) ?? "1");
  const scaled = maxAttr > 1.5 ? Math.round(normValue01 * 100) : normValue01;
  await slider.fill(String(scaled));
  await slider.dispatchEvent("pointerup");
  await slider.dispatchEvent("mouseup");
  await waitFrames(page, 2);
}

async function getMaskLayerIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="mask-layer-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("mask-layer-", "")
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

test.describe("DarkKnight Sprint 05 — Local Adjustments & Selective Masking E2E Suite", () => {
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

  test("AC-5.3: Linear Gradient Real-Time WebGL2, Localized Pixel Changes & Draggable Pins (M)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    expect(
      await page.getByTestId("develop-canvas").getAttribute("data-renderer")
    ).toBe("webgl2");

    await ensureMasksPanelOpen(page);

    const baseTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const baseLowerMid = await sampleDevelopPatch(page, 0.1, 0.9, 0.68, 0.78);
    const baseBottom = await sampleDevelopPatch(page, 0.1, 0.9, 0.82, 0.96);

    // Add Linear Gradient mask -> shows mask-canvas-overlay with start & end pins
    await page.getByTestId("btn-add-mask-linear").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("mask-canvas-overlay")).toBeVisible();
    await expect(page.getByTestId("mask-handle-start")).toBeVisible();
    await expect(page.getByTestId("mask-handle-end")).toBeVisible();

    // Verify all 9 local mask adjustment sliders render
    for (const key of LOCAL_MASK_SLIDER_KEYS) {
      await expect(page.getByTestId(`slider-mask-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-value-mask-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-label-mask-${key}`)).toBeVisible();
    }

    // 1. Exposure +2.0 brightens top half measurably more than bottom half
    await setSliderAndCommit(page, "slider-mask-exposure", 2.0);
    await expect(page.getByTestId("slider-value-mask-exposure")).toHaveText("+2.00");

    const brightTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const brightLowerMid = await sampleDevelopPatch(page, 0.1, 0.9, 0.68, 0.78);
    const brightBottom = await sampleDevelopPatch(page, 0.1, 0.9, 0.82, 0.96);

    expect(brightTop.meanLuma - baseTop.meanLuma).toBeGreaterThan(30);
    expect(Math.abs(brightBottom.meanLuma - baseBottom.meanLuma)).toBeLessThan(4);
    expect(brightTop.meanLuma - baseTop.meanLuma).toBeGreaterThan(
      (brightBottom.meanLuma - baseBottom.meanLuma) + 25
    );

    // 2. Drag mask-handle-end downward toward bottom (~94% height) -> lower-mid band now brightens!
    const canvasBox = await page.getByTestId("develop-canvas").boundingBox();
    const endBox = await page.getByTestId("mask-handle-end").boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(endBox).not.toBeNull();

    const endCenterX = endBox!.x + endBox!.width / 2;
    const endCenterY = endBox!.y + endBox!.height / 2;
    const targetY = canvasBox!.y + canvasBox!.height * 0.94;

    await page.mouse.move(endCenterX, endCenterY);
    await page.mouse.down();
    await page.mouse.move(endCenterX, targetY, { steps: 10 });
    await page.mouse.up();
    await waitFrames(page, 2);

    const draggedLowerMid = await sampleDevelopPatch(page, 0.1, 0.9, 0.68, 0.78);
    expect(draggedLowerMid.meanLuma).toBeGreaterThan(brightLowerMid.meanLuma + 8);

    // 3. Exposure -3.0 darkens top significantly more than bottom
    await setSliderAndCommit(page, "slider-mask-exposure", -3.0);
    await expect(page.getByTestId("slider-value-mask-exposure")).toHaveText("-3.00");

    const darkTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const darkBottom = await sampleDevelopPatch(page, 0.1, 0.9, 0.82, 0.96);
    expect(baseTop.meanLuma - darkTop.meanLuma).toBeGreaterThan(
      (baseBottom.meanLuma - darkBottom.meanLuma) + 15
    );

    // 4. 'M' key & Escape toggle Masking Mode overlay pins cleanly
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("mask-canvas-overlay")).toHaveCount(0);

    await page.keyboard.press("m");
    await expect(page.getByTestId("mask-canvas-overlay")).toBeVisible();

    await page.getByTestId("btn-mask-mode").click();
    await expect(page.getByTestId("mask-canvas-overlay")).toHaveCount(0);
  });

  test("AC-5.4: Radial Gradient (Shift+M), Center Brightening, Invert, Feather & Draggable Handles", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureMasksPanelOpen(page);

    const baseCenter = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);
    const baseCorners = await sampleFourCornersLuma(page);
    const baseLeft = await sampleDevelopPatch(page, 0.14, 0.28, 0.42, 0.58);

    // Quick-add Radial Gradient via Shift+M -> displays center, radius-x, and radius-y handles
    await page.keyboard.press("Shift+M");
    await waitFrames(page, 2);

    await expect(page.getByTestId("mask-canvas-overlay")).toBeVisible();
    await expect(page.getByTestId("mask-handle-center")).toBeVisible();
    await expect(page.getByTestId("mask-handle-radius-x")).toBeVisible();
    await expect(page.getByTestId("mask-handle-radius-y")).toBeVisible();
    await expect(page.getByTestId("slider-mask-feather")).toBeVisible();

    const maskIds = await getMaskLayerIds(page);
    expect(maskIds.length).toBe(1);
    const radialId = maskIds[0];

    // Set Exposure +2.5 -> brightens center significantly while corners stay near baseline
    await setSliderAndCommit(page, "slider-mask-exposure", 2.5);
    await expect(page.getByTestId("slider-value-mask-exposure")).toHaveText("+2.50");

    const litCenter = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);
    const litCorners = await sampleFourCornersLuma(page);
    expect(litCenter.meanLuma - baseCenter.meanLuma).toBeGreaterThan(25);
    expect(Math.abs(litCorners - baseCorners)).toBeLessThan(5);

    // Adjust Feather slider (0 -> crisp spotlight)
    await setSliderAndCommit(page, "slider-mask-feather", 10);

    // Click Invert -> corners brighten significantly while center returns to baseline
    await page.getByTestId(`btn-mask-invert-${radialId}`).click();
    await waitFrames(page, 2);

    const invCenter = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);
    const invCorners = await sampleFourCornersLuma(page);
    expect(invCorners - baseCorners).toBeGreaterThan(20);
    expect(Math.abs(invCenter.meanLuma - baseCenter.meanLuma)).toBeLessThan(5);

    // Un-invert and drag center pin leftwards -> spotlight shifts onto left patch!
    await page.getByTestId(`btn-mask-invert-${radialId}`).click();
    await waitFrames(page, 2);

    const canvasBox = await page.getByTestId("develop-canvas").boundingBox();
    const centerHandleBox = await page.getByTestId("mask-handle-center").boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(centerHandleBox).not.toBeNull();

    const hx = centerHandleBox!.x + centerHandleBox!.width / 2;
    const hy = centerHandleBox!.y + centerHandleBox!.height / 2;
    const targetLeftX = canvasBox!.x + canvasBox!.width * 0.21;

    await page.mouse.move(hx, hy);
    await page.mouse.down();
    await page.mouse.move(targetLeftX, hy, { steps: 10 });
    await page.mouse.up();
    await waitFrames(page, 2);

    const shiftedLeft = await sampleDevelopPatch(page, 0.14, 0.28, 0.42, 0.58);
    expect(shiftedLeft.meanLuma - baseLeft.meanLuma).toBeGreaterThan(20);
  });

  test("AC-5.5: Ruby-Red Mask Overlay (O Key, Toolbar Button & Panel Toggle)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureMasksPanelOpen(page);

    const canvas = page.getByTestId("develop-canvas");
    await expect(canvas).toHaveAttribute("data-mask-overlay", "false");

    // Add Linear Gradient mask (covers top half, fades out toward bottom)
    await page.getByTestId("btn-add-mask-linear").click();
    await waitFrames(page, 2);

    const maskIds = await getMaskLayerIds(page);
    expect(maskIds.length).toBe(1);
    await expect(canvas).toHaveAttribute("data-active-mask-id", maskIds[0]);

    const preTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const preBottom = await sampleDevelopPatch(page, 0.1, 0.9, 0.82, 0.96);
    const preTopRG = preTop.meanR - preTop.meanG;
    const preBottomRG = preBottom.meanR - preBottom.meanG;

    // Press 'O' -> enables ruby-red overlay on masked top region ONLY
    await page.keyboard.press("o");
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-mask-overlay", "true");

    const ovTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const ovBottom = await sampleDevelopPatch(page, 0.1, 0.9, 0.82, 0.96);
    expect((ovTop.meanR - ovTop.meanG) - preTopRG).toBeGreaterThan(25);
    expect(Math.abs((ovBottom.meanR - ovBottom.meanG) - preBottomRG)).toBeLessThan(5);

    // Press 'O' again -> disables overlay cleanly and removes red tint
    await page.keyboard.press("o");
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-mask-overlay", "false");

    const restoredTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    expect(Math.abs((restoredTop.meanR - restoredTop.meanG) - preTopRG)).toBeLessThan(3);

    // Verify Develop toolbar button and Masks panel toggle also control overlay cleanly
    await page.getByTestId("btn-mask-overlay").click();
    await expect(canvas).toHaveAttribute("data-mask-overlay", "true");
    await page.getByTestId("mask-overlay-toggle").click();
    await expect(canvas).toHaveAttribute("data-mask-overlay", "false");
  });

  test("AC-5.6: Luminance Range Mask Selectivity & Local Slider Reset", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureMasksPanelOpen(page);

    // Golden Alps: bright sun/horizon glow around (52..78%, 36..50%), deep shadow pines around (2..18%, 82..98%)
    const baseBright = await sampleDevelopPatch(page, 0.52, 0.78, 0.36, 0.5);
    const baseDark = await sampleDevelopPatch(page, 0.02, 0.18, 0.82, 0.98);
    expect(baseBright.meanLuma).toBeGreaterThan(140);
    expect(baseDark.meanLuma).toBeLessThan(55);

    // Add Luminance Range mask
    await page.getByTestId("btn-add-mask-luminance").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-mask-lumaMin")).toBeVisible();
    await expect(page.getByTestId("slider-mask-lumaMax")).toBeVisible();
    await expect(page.getByTestId("slider-mask-feather")).toBeVisible();

    await setNormalizedRangeSlider(page, "slider-mask-lumaMin", 0.6);
    await setNormalizedRangeSlider(page, "slider-mask-lumaMax", 1.0);
    await setSliderAndCommit(page, "slider-mask-exposure", -2.5);
    await setSliderAndCommit(page, "slider-mask-saturation", -50);

    // Bright highlights darken dramatically while deep shadow pixels stay largely unaffected
    const afterBright = await sampleDevelopPatch(page, 0.52, 0.78, 0.36, 0.5);
    const afterDark = await sampleDevelopPatch(page, 0.02, 0.18, 0.82, 0.98);

    expect(baseBright.meanLuma - afterBright.meanLuma).toBeGreaterThan(30);
    expect(Math.abs(afterDark.meanLuma - baseDark.meanLuma)).toBeLessThan(6);

    // Double-click single local slider label resets ONLY exposure while preserving saturation
    await page.getByTestId("slider-label-mask-exposure").dblclick();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-mask-exposure")).toHaveText("0.00");
    await expect(page.getByTestId("slider-value-mask-saturation")).toHaveText("-50");

    // Reset Mask Edits zeroes all local sliders on active mask
    await page.getByTestId("btn-reset-mask-adjustments").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-mask-saturation")).toHaveText("0");
    const resetBright = await sampleDevelopPatch(page, 0.52, 0.78, 0.36, 0.5);
    expect(Math.abs(resetBright.meanLuma - baseBright.meanLuma)).toBeLessThan(3);
  });

  test("AC-5.7: Multi-Mask Layer Management (Stacking, Visibility Eye, Duplicate & Delete)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureMasksPanelOpen(page);

    const baseTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const baseCenter = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);

    // Layer 1: Linear Gradient brightening top (+2.0 EV)
    await page.getByTestId("btn-add-mask-linear").click();
    await waitFrames(page, 2);
    const ids1 = await getMaskLayerIds(page);
    expect(ids1.length).toBe(1);
    const linearId = ids1[0];
    await setSliderAndCommit(page, "slider-mask-exposure", 2.0);

    // Layer 2: Radial Gradient darkening center (-2.5 EV)
    await page.getByTestId("btn-add-mask-radial").click();
    await waitFrames(page, 2);
    const ids2 = await getMaskLayerIds(page);
    expect(ids2.length).toBe(2);
    const radialId = ids2.find((id) => id !== linearId)!;
    expect(radialId).toBeTruthy();
    await expect(page.getByTestId(`mask-layer-${radialId}`)).toHaveAttribute(
      "data-active",
      "true"
    );
    await setSliderAndCommit(page, "slider-mask-exposure", -2.5);

    // Both stacked masks are simultaneously visible on canvas
    const stackedTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const stackedCenter = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);
    expect(stackedTop.meanLuma - baseTop.meanLuma).toBeGreaterThan(25);
    expect(baseCenter.meanLuma - stackedCenter.meanLuma).toBeGreaterThan(20);

    // Visibility Eye toggle on Linear layer bypasses ONLY top brightening while keeping Radial darkening
    await page.getByTestId(`btn-mask-toggle-${linearId}`).click();
    await waitFrames(page, 2);

    const mutedLinearTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const mutedLinearCenter = await sampleDevelopPatch(page, 0.42, 0.58, 0.42, 0.58);
    expect(Math.abs(mutedLinearTop.meanLuma - baseTop.meanLuma)).toBeLessThan(6);
    expect(baseCenter.meanLuma - mutedLinearCenter.meanLuma).toBeGreaterThan(20);

    // Toggle Linear layer back ON -> top brightens again
    await page.getByTestId(`btn-mask-toggle-${linearId}`).click();
    await waitFrames(page, 2);
    const restoredTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    expect(restoredTop.meanLuma - baseTop.meanLuma).toBeGreaterThan(25);

    // Duplicate Radial layer -> stack grows from 2 to 3
    await page.getByTestId(`btn-mask-duplicate-${radialId}`).click();
    await waitFrames(page, 2);
    const ids3 = await getMaskLayerIds(page);
    expect(ids3.length).toBe(3);

    // Delete duplicated layer and original Linear layer -> 1 layer remains
    const dupId = ids3.find((id) => id !== linearId && id !== radialId)!;
    await page.getByTestId(`btn-mask-delete-${dupId}`).click();
    await waitFrames(page, 2);
    expect((await getMaskLayerIds(page)).length).toBe(2);

    await page.getByTestId(`btn-mask-delete-${linearId}`).click();
    await waitFrames(page, 2);
    expect((await getMaskLayerIds(page)).length).toBe(1);
    await expect(page.getByTestId(`mask-layer-${linearId}`)).toHaveCount(0);
  });

  test("AC-5.8: Mask Persistence Across Filmstrip Switch & Reload, Undo/Redo & Reset All", async ({
    page,
  }) => {
    const photoIds = await getOrderedCardIds(page);
    const id0 = photoIds[0];
    const id1 = photoIds[1];

    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureMasksPanelOpen(page);

    // Add Linear Gradient mask + local Exposure +1.75 & Temperature +40
    await page.getByTestId("btn-add-mask-linear").click();
    await waitFrames(page, 2);
    const maskId = (await getMaskLayerIds(page))[0];
    await setSliderAndCommit(page, "slider-mask-exposure", 1.75);
    await setSliderAndCommit(page, "slider-mask-temperature", 40);

    // Undo (Ctrl+Z) reverts temperature +40 -> 0 while keeping exposure +1.75
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-mask-temperature")).toHaveText("0");
    await expect(page.getByTestId("slider-value-mask-exposure")).toHaveText("+1.75");

    // Redo (Ctrl+Shift+Z) restores temperature +40
    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-mask-temperature")).toHaveText("+40");

    // Switch to photo 1 via Filmstrip -> photo 1 has 0 masks
    await page.getByTestId(`filmstrip-item-${id1}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      id1
    );
    await expect(page.locator('[data-testid^="mask-layer-"]')).toHaveCount(0);

    // Switch back to photo 0 -> mask & local adjustments restored verbatim
    await page.getByTestId(`filmstrip-item-${id0}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      id0
    );
    await expect(page.getByTestId(`mask-layer-${maskId}`)).toBeVisible();
    await page.getByTestId(`mask-layer-${maskId}`).click();
    await expect(page.getByTestId("slider-value-mask-exposure")).toHaveText("+1.75");
    await expect(page.getByTestId("slider-value-mask-temperature")).toHaveText("+40");

    // Full page.reload() -> mask persists from storage
    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureMasksPanelOpen(page);

    await expect(page.getByTestId(`mask-layer-${maskId}`)).toBeVisible();
    await page.getByTestId(`mask-layer-${maskId}`).click();
    await expect(page.getByTestId("slider-value-mask-exposure")).toHaveText("+1.75");
    await expect(page.getByTestId("slider-value-mask-temperature")).toHaveText("+40");

    // Reset All clears all mask layers back to empty []
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 2);
    await expect(page.locator('[data-testid^="mask-layer-"]')).toHaveCount(0);

    // Undo after Reset All restores the mask layer!
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.locator('[data-testid^="mask-layer-"]')).toHaveCount(1);
  });

  test("AC-5.9: Export Applies Local Masks Without Baking Ruby-Red Overlay & Shortcuts Modal Lists M/Shift+M/O", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensureMasksPanelOpen(page);

    const baseTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);
    const baseBottom = await sampleDevelopPatch(page, 0.1, 0.9, 0.82, 0.96);

    // Add Linear Gradient brightening top (+2.0 EV)
    await page.getByTestId("btn-add-mask-linear").click();
    await waitFrames(page, 2);
    await setSliderAndCommit(page, "slider-mask-exposure", 2.0);
    const cleanMaskedTop = await sampleDevelopPatch(page, 0.1, 0.9, 0.02, 0.16);

    // Turn ON Ruby-Red Mask Overlay ('O') BEFORE exporting
    await page.keyboard.press("o");
    await waitFrames(page, 2);
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-mask-overlay",
      "true"
    );

    // Capture the exported Blob via URL.createObjectURL spy to verify exported pixels directly!
    await page.evaluate(() => {
      const origCreate = URL.createObjectURL.bind(URL);
      (window as unknown as { __CAPTURED_EXPORT_BLOB__?: Blob }).__CAPTURED_EXPORT_BLOB__ =
        undefined;
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        if (obj instanceof Blob) {
          (window as unknown as { __CAPTURED_EXPORT_BLOB__?: Blob }).__CAPTURED_EXPORT_BLOB__ =
            obj;
        }
        return origCreate(obj);
      };
    });

    // Export as lossless PNG
    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await page.getByTestId("export-format-png").click();
    await page.getByTestId("btn-confirm-export").click();
    await expect(page.getByTestId("export-modal")).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();

    // Decode the captured PNG Blob and verify:
    // 1. Local mask Exposure +2.0 WAS applied to top band (and NOT bottom band)
    // 2. Ruby-Red Mask Overlay ('O') was NOT baked into the exported image!
    const exportedStats = await page.evaluate(async () => {
      const blob = (window as unknown as { __CAPTURED_EXPORT_BLOB__?: Blob })
        .__CAPTURED_EXPORT_BLOB__;
      if (!blob) throw new Error("Exported PNG Blob was not captured");
      const bitmap = await createImageBitmap(blob);
      const c = document.createElement("canvas");
      c.width = bitmap.width;
      c.height = bitmap.height;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();

      const sampleRegion = (y0f: number, y1f: number) => {
        const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
        const startX = Math.floor(width * 0.1);
        const endX = Math.ceil(width * 0.9);
        const startY = Math.floor(height * y0f);
        const endY = Math.ceil(height * y1f);
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let lumaSum = 0;
        let n = 0;
        for (let y = startY; y < endY; y += 4) {
          for (let x = startX; x < endX; x += 8) {
            const i = (y * width + x) * 4;
            rSum += data[i];
            gSum += data[i + 1];
            bSum += data[i + 2];
            lumaSum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
            n++;
          }
        }
        return {
          meanR: rSum / n,
          meanG: gSum / n,
          meanB: bSum / n,
          meanLuma: lumaSum / n,
        };
      };

      return {
        top: sampleRegion(0.02, 0.16),
        bottom: sampleRegion(0.82, 0.96),
      };
    });

    // Top band brightened by Linear Gradient mask; bottom band untouched
    expect(exportedStats.top.meanLuma - baseTop.meanLuma).toBeGreaterThan(25);
    expect(Math.abs(exportedStats.bottom.meanLuma - baseBottom.meanLuma)).toBeLessThan(6);

    // Exported top band must match clean masked (R - G), NOT ruby-red overlay!
    const cleanRG = cleanMaskedTop.meanR - cleanMaskedTop.meanG;
    const exportedRG = exportedStats.top.meanR - exportedStats.top.meanG;
    expect(Math.abs(exportedRG - cleanRG)).toBeLessThan(15);

    // Turn overlay back off & verify '?' Shortcuts modal documents Sprint 5 Masking shortcuts
    await page.keyboard.press("o");
    await page.keyboard.press("?");
    const shortcutsModal = page.getByTestId("shortcuts-modal");
    await expect(shortcutsModal).toBeVisible();
    await expect(shortcutsModal).toContainText(/Mask/i);
    await expect(shortcutsModal).toContainText(/Overlay/i);
    await page.keyboard.press("Escape");
    await expect(shortcutsModal).toHaveCount(0);
  });
});
