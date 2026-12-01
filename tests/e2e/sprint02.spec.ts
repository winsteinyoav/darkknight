import { test, expect, Page } from "@playwright/test";

const ALL_SLIDER_KEYS = [
  "temperature",
  "tint",
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "whites",
  "blacks",
  "vibrance",
  "saturation",
] as const;

type SliderKey = (typeof ALL_SLIDER_KEYS)[number];

const TONE_KEYS: readonly SliderKey[] = [
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "whites",
  "blacks",
];

const BUILTIN_PRESET_IDS = [
  "builtin-portra-warm",
  "builtin-trix-mono",
  "builtin-velvia-vivid",
  "builtin-cine-teal-orange",
  "builtin-matte-film",
  "builtin-golden-hour",
  "builtin-moody-noir",
  "builtin-natural-clarity",
] as const;

interface RegionStats {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  maxChannelDiff: number;
  meanChannelDiff: number;
  nonZeroPixels: number;
  sampleCount: number;
}

/**
 * Samples pixel statistics from `develop-canvas` within normalized horizontal bounds [xMinFrac, xMaxFrac].
 */
async function sampleDevelopRegion(
  page: Page,
  xMinFrac = 0,
  xMaxFrac = 1
): Promise<RegionStats> {
  return page.evaluate(
    ({ x0f, x1f }) => {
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
      const spanX = Math.max(1, endX - startX);
      const stepX = Math.max(1, Math.floor(spanX / 50));
      const stepY = Math.max(1, Math.floor(height / 50));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumLuma = 0;
      let sumDiff = 0;
      let maxChannelDiff = 0;
      let nonZeroPixels = 0;
      let sampleCount = 0;

      for (let y = 0; y < height; y += stepY) {
        for (let x = startX; x < endX; x += stepX) {
          const i = (y * width + x) * 4;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          sumR += r;
          sumG += g;
          sumB += b;
          sumLuma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const diff = Math.max(
            Math.abs(r - g),
            Math.abs(g - b),
            Math.abs(r - b)
          );
          sumDiff += diff;
          if (diff > maxChannelDiff) maxChannelDiff = diff;
          if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
          sampleCount++;
        }
      }

      return {
        width,
        height,
        meanR: sumR / sampleCount,
        meanG: sumG / sampleCount,
        meanB: sumB / sampleCount,
        meanLuma: sumLuma / sampleCount,
        maxChannelDiff,
        meanChannelDiff: sumDiff / sampleCount,
        nonZeroPixels,
        sampleCount,
      };
    },
    { x0f: xMinFrac, x1f: xMaxFrac }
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
          const stats = await sampleDevelopRegion(page);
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
  key: SliderKey,
  value: number
): Promise<void> {
  const slider = page.getByTestId(`slider-${key}`);
  await slider.fill(String(value));
  await slider.dispatchEvent("pointerup");
  await slider.dispatchEvent("mouseup");
  await waitFrames(page, 2);
}

async function getOrderedCardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="photo-card-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("photo-card-", "")
    )
  );
}

async function getAllSliderValues(page: Page): Promise<Record<SliderKey, string>> {
  const values = {} as Record<SliderKey, string>;
  for (const key of ALL_SLIDER_KEYS) {
    values[key] = (await page.getByTestId(`slider-value-${key}`).textContent())?.trim() ?? "";
  }
  return values;
}

test.describe("DarkKnight Sprint 02 — Confidence & Speed E2E Suite", () => {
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

  test("AC-2.2: Undo / Redo (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y, Buttons) & Slider Drag Coalescing", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("panel-history")).toBeVisible();
    await expect(page.getByTestId("history-item-0")).toBeVisible();

    const baseline = await sampleDevelopRegion(page);

    // Edit 1: Exposure +1.50
    await setSliderAndCommit(page, "exposure", 1.5);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.50");
    await expect(page.getByTestId("history-item-1")).toBeVisible();
    const afterExposure = await sampleDevelopRegion(page);
    expect(afterExposure.meanLuma).toBeGreaterThan(baseline.meanLuma + 15);

    // Edit 2: Saturation -80
    await setSliderAndCommit(page, "saturation", -80);
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-80");
    await expect(page.getByTestId("history-item-2")).toBeVisible();
    const afterSat = await sampleDevelopRegion(page);
    expect(afterSat.meanChannelDiff).toBeLessThan(afterExposure.meanChannelDiff * 0.45);

    // Ctrl+Z #1: reverts saturation to 0 while preserving exposure = +1.50
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.50");
    const afterUndo1 = await sampleDevelopRegion(page);
    expect(afterUndo1.meanChannelDiff).toBeGreaterThan(afterSat.meanChannelDiff + 5);
    expect(Math.abs(afterUndo1.meanLuma - afterExposure.meanLuma)).toBeLessThan(3);

    // Ctrl+Z #2: reverts exposure to 0.00 (Original)
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    const afterUndo2 = await sampleDevelopRegion(page);
    expect(Math.abs(afterUndo2.meanLuma - baseline.meanLuma)).toBeLessThan(3);

    // Ctrl+Shift+Z: restores exposure = +1.50
    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.50");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");

    // Ctrl+Y: restores saturation = -80
    await page.keyboard.press("Control+y");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-80");

    // Toolbar buttons btn-undo / btn-redo also work identically
    await page.getByTestId("btn-undo").click();
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");
    await page.getByTestId("btn-redo").click();
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-80");

    // Slider drag coalescing: rapid continuous values without pointerup -> exactly 1 history entry
    const countBeforeDrag = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    await page.getByTestId("slider-temperature").evaluate((el) => {
      const input = el as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set;
      for (const v of [10, 20, 30, 40, 50]) {
        setter?.call(input, String(v));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
      input.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      input.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+50");
    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      countBeforeDrag + 1
    );
  });

  test("AC-2.3: Clickable History Time Travel, Dimmed Redo Future & Branch Truncation", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    const baseline = await sampleDevelopRegion(page);

    // Step 1: Exposure +1.75
    await setSliderAndCommit(page, "exposure", 1.75);
    await expect(page.getByTestId("history-item-1")).toBeVisible();

    // Step 2: Saturation -100
    await setSliderAndCommit(page, "saturation", -100);
    await expect(page.getByTestId("history-item-2")).toBeVisible();
    const grayStats = await sampleDevelopRegion(page);
    expect(grayStats.maxChannelDiff).toBeLessThanOrEqual(2);

    // Click history-item-0 ("Original") -> zeroes sliders, restores canvas, dims redo items
    await page.getByTestId("history-item-0").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");
    const restoredOrigin = await sampleDevelopRegion(page);
    expect(Math.abs(restoredOrigin.meanLuma - baseline.meanLuma)).toBeLessThan(3);
    expect(restoredOrigin.maxChannelDiff).toBeGreaterThan(15);

    // Subsequent redo entries remain visible in History but visually dimmed
    await expect(page.getByTestId("history-item-1")).toBeVisible();
    await expect(page.getByTestId("history-item-2")).toBeVisible();
    const redoOpacity = await page
      .getByTestId("history-item-2")
      .evaluate((el) => parseFloat(getComputedStyle(el).opacity));
    expect(redoOpacity).toBeLessThan(0.7);

    // Click history-item-2 -> jumps forward to grayscale + bright state
    await page.getByTestId("history-item-2").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.75");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-100");
    const jumpedForward = await sampleDevelopRegion(page);
    expect(jumpedForward.maxChannelDiff).toBeLessThanOrEqual(2);

    // Jump back to history-item-1 and branch with a new edit -> truncates old redo branch
    await page.getByTestId("history-item-1").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.75");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");

    await setSliderAndCommit(page, "temperature", 60);
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+60");
    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(3);
    await expect(page.getByTestId("history-item-2")).toContainText(/Temp/i);
    await expect(page.getByTestId("btn-redo")).toBeDisabled();

    // Jump back to Original and confirm persistence across page reload
    await page.getByTestId("history-item-0").click();
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    await page.waitForTimeout(300);

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("0");
  });

  test("AC-2.4: Built-In Presets (All 8), Live Hover Preview & Click Apply", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("panel-presets")).toBeVisible();

    // Verify all 8 built-in presets render with NO delete buttons
    for (const id of BUILTIN_PRESET_IDS) {
      await expect(page.getByTestId(`preset-item-${id}`)).toBeVisible();
      await expect(page.getByTestId(`btn-delete-preset-${id}`)).toHaveCount(0);
    }

    const baseline = await sampleDevelopRegion(page);
    expect(baseline.maxChannelDiff).toBeGreaterThan(15);
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // Hover Tri-X Monochrome -> previews grayscale live WITHOUT mutating history or saved sliders
    await page.getByTestId("preset-item-builtin-trix-mono").hover();
    await waitFrames(page, 2);

    const hoveredStats = await sampleDevelopRegion(page);
    expect(hoveredStats.maxChannelDiff).toBeLessThanOrEqual(2);
    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore
    );
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");

    // Move mouse away -> restores original colored canvas
    await page.getByTestId("develop-canvas").hover();
    await waitFrames(page, 2);

    const afterLeave = await sampleDevelopRegion(page);
    expect(afterLeave.maxChannelDiff).toBeGreaterThan(15);
    expect(Math.abs(afterLeave.meanLuma - baseline.meanLuma)).toBeLessThan(3);

    // Click Tri-X Monochrome -> commits saturation = -100, contrast = +42, exposure = +0.10 & pushes History
    await page.getByTestId("preset-item-builtin-trix-mono").click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-100");
    await expect(page.getByTestId("slider-value-contrast")).toHaveText("+42");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+0.10");

    const appliedStats = await sampleDevelopRegion(page);
    expect(appliedStats.maxChannelDiff).toBeLessThanOrEqual(2);
    await expect(page.getByTestId("panel-history")).toContainText(
      "Preset: Tri-X Monochrome"
    );
  });

  test("AC-2.5: Custom User Presets CRUD, Cross-Photo Apply & Reload Persistence", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const id0 = ids[0];
    const id1 = ids[1];

    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Craft custom edits on photo 0
    await setSliderAndCommit(page, "temperature", 35);
    await setSliderAndCommit(page, "exposure", 1.25);
    await setSliderAndCommit(page, "contrast", 30);
    await setSliderAndCommit(page, "saturation", -50);

    // Create custom preset "My Moody Look"
    await page.getByTestId("btn-create-preset").click();
    await expect(page.getByTestId("preset-name-input")).toBeVisible();
    await page.getByTestId("preset-name-input").fill("My Moody Look");
    await page.getByTestId("btn-save-preset").click();

    const customPreset = page
      .locator('[data-testid^="preset-item-"]')
      .filter({ hasText: "My Moody Look" });
    await expect(customPreset).toBeVisible();
    const presetTestId = (await customPreset.getAttribute("data-testid"))!;
    const presetId = presetTestId.replace("preset-item-", "");
    expect(presetId.startsWith("builtin-")).toBe(false);

    // Reload page and confirm custom preset persisted
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId(`preset-item-${presetId}`)).toBeVisible();

    // Switch to photo 1 (unedited) and apply custom preset
    await page.getByTestId(`filmstrip-item-${id1}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      id1
    );
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("0");

    await page.getByTestId(`preset-item-${presetId}`).click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+35");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.25");
    await expect(page.getByTestId("slider-value-contrast")).toHaveText("+30");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-50");
    await expect(page.getByTestId("panel-history")).toContainText(
      "Preset: My Moody Look"
    );

    // Delete custom preset and confirm deletion persists across reload
    await page.getByTestId(`preset-item-${presetId}`).hover();
    await page.getByTestId(`btn-delete-preset-${presetId}`).click();
    await expect(page.getByTestId(`preset-item-${presetId}`)).toHaveCount(0);

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId(`preset-item-${presetId}`)).toHaveCount(0);
    // Built-in presets remain untouched
    await expect(page.getByTestId("preset-item-builtin-portra-warm")).toBeVisible();
  });

  test("AC-2.6: Per-Photo Snapshots CRUD, Restore, Scoping & Reload Persistence", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const id0 = ids[0];
    const id1 = ids[1];

    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("panel-snapshots")).toBeVisible();

    // Apply distinctive edits & save Snapshot "Warm Cut"
    await setSliderAndCommit(page, "temperature", 40);
    await setSliderAndCommit(page, "exposure", 1.0);
    await setSliderAndCommit(page, "vibrance", 30);

    await page.getByTestId("btn-create-snapshot").click();
    await expect(page.getByTestId("snapshot-name-input")).toBeVisible();
    await page.getByTestId("snapshot-name-input").fill("Warm Cut");
    await page.getByTestId("btn-save-snapshot").click();

    const snapItem = page
      .locator('[data-testid^="snapshot-item-"]')
      .filter({ hasText: "Warm Cut" });
    await expect(snapItem).toBeVisible();
    const snapId = (await snapItem.getAttribute("data-testid"))!.replace(
      "snapshot-item-",
      ""
    );

    // Reset all edits so photo 0 returns to 0
    await page.getByTestId("btn-reset-edits").click();
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("0");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    await expect(page.getByTestId("slider-value-vibrance")).toHaveText("0");

    // Click snapshot -> restores exact "Warm Cut" edits & logs History step
    await page.getByTestId(`snapshot-item-${snapId}`).click();
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+40");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.00");
    await expect(page.getByTestId("slider-value-vibrance")).toHaveText("+30");
    await expect(page.getByTestId("panel-history")).toContainText(
      "Snapshot: Warm Cut"
    );

    // Snapshots are strictly scoped per photo -> photo 1 does NOT show photo 0's snapshot
    await page.getByTestId(`filmstrip-item-${id1}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      id1
    );
    await expect(page.getByTestId(`snapshot-item-${snapId}`)).toHaveCount(0);

    // Reload and confirm snapshot persists on photo 0
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId(`snapshot-item-${snapId}`)).toBeVisible();

    // Delete snapshot and confirm persistence across reload
    await page.getByTestId(`snapshot-item-${snapId}`).hover();
    await page.getByTestId(`btn-delete-snapshot-${snapId}`).click();
    await expect(page.getByTestId(`snapshot-item-${snapId}`)).toHaveCount(0);

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId(`snapshot-item-${snapId}`)).toHaveCount(0);
  });

  test("AC-2.7: Selective Copy & Paste Develop Settings (Ctrl+Shift+C / Ctrl+Shift+V)", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const id0 = ids[0];
    const id1 = ids[1];

    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Paste button initially disabled before copying
    await expect(page.getByTestId("btn-paste-settings")).toBeDisabled();

    // Apply edits on photo 0
    await setSliderAndCommit(page, "temperature", 45);
    await setSliderAndCommit(page, "exposure", 1.5);
    await setSliderAndCommit(page, "saturation", -80);

    // Open Copy Settings Modal via Ctrl+Shift+C
    await page.keyboard.press("Control+Shift+C");
    await expect(page.getByTestId("copy-settings-modal")).toBeVisible();

    // Verify all 10 checkboxes and quick-select buttons exist
    for (const key of ALL_SLIDER_KEYS) {
      await expect(page.getByTestId(`copy-checkbox-${key}`)).toBeVisible();
    }
    await page.getByTestId("copy-check-none").click();
    await expect(page.getByTestId("btn-confirm-copy")).toBeDisabled();

    await page.getByTestId("copy-check-all").click();
    await expect(page.getByTestId("btn-confirm-copy")).toBeEnabled();

    // Uncheck saturation while keeping exposure & temperature checked
    await page.getByTestId("copy-checkbox-saturation").uncheck();
    await expect(page.getByTestId("copy-checkbox-saturation")).not.toBeChecked();
    await expect(page.getByTestId("copy-checkbox-exposure")).toBeChecked();
    await expect(page.getByTestId("copy-checkbox-temperature")).toBeChecked();

    await page.getByTestId("btn-confirm-copy").click();
    await expect(page.getByTestId("copy-settings-modal")).toHaveCount(0);
    await expect(page.getByTestId("btn-paste-settings")).toBeEnabled();

    // Switch to unedited photo 1 and capture baseline canvas
    await page.getByTestId(`filmstrip-item-${id1}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      id1
    );
    await waitForDevelopReady(page);
    const photo1Baseline = await sampleDevelopRegion(page);

    // Paste via Ctrl+Shift+V -> applies exposure & temperature ONLY, keeps saturation = 0
    await page.keyboard.press("Control+Shift+V");
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.50");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+45");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");
    await expect(page.getByTestId("panel-history")).toContainText("Paste Settings");

    const photo1Pasted = await sampleDevelopRegion(page);
    expect(photo1Pasted.meanLuma).toBeGreaterThan(photo1Baseline.meanLuma + 15);
  });

  test("AC-2.8: Histogram-Driven Auto Tone (Deterministic, Idempotent, Preserves Color & Undoable)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Pre-set non-tone creative color sliders to confirm Auto Tone preserves them verbatim
    await setSliderAndCommit(page, "temperature", 25);
    await setSliderAndCommit(page, "tint", -10);
    await setSliderAndCommit(page, "vibrance", 15);
    await setSliderAndCommit(page, "saturation", -20);

    // Click Auto Tone
    await page.getByTestId("btn-auto-tone").click();
    await waitFrames(page, 2);

    const afterFirstAuto = await getAllSliderValues(page);

    // At least one of the 6 Tone sliders must have been adjusted away from zero
    const toneChanged = TONE_KEYS.some((k) => {
      const n = parseFloat(afterFirstAuto[k]);
      return Number.isFinite(n) && Math.abs(n) > 1e-4;
    });
    expect(
      toneChanged,
      `Expected Auto Tone to adjust at least one Tone slider, got: ${JSON.stringify(afterFirstAuto)}`
    ).toBe(true);

    // All 4 creative color sliders strictly preserved
    expect(afterFirstAuto.temperature).toBe("+25");
    expect(afterFirstAuto.tint).toBe("-10");
    expect(afterFirstAuto.vibrance).toBe("+15");
    expect(afterFirstAuto.saturation).toBe("-20");
    await expect(page.getByTestId("panel-history")).toContainText("Auto Tone");

    // Clicking Auto Tone a 2nd time MUST produce the exact same idempotent values (no drift)
    await page.getByTestId("btn-auto-tone").click();
    await waitFrames(page, 2);
    const afterSecondAuto = await getAllSliderValues(page);
    expect(afterSecondAuto).toEqual(afterFirstAuto);

    // Undo (Ctrl+Z) cleanly reverts Auto Tone back to zeroed Tone sliders while keeping color sliders
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    await expect(page.getByTestId("slider-value-contrast")).toHaveText("0");
    await expect(page.getByTestId("slider-value-highlights")).toHaveText("0");
    await expect(page.getByTestId("slider-value-shadows")).toHaveText("0");
    await expect(page.getByTestId("slider-value-whites")).toHaveText("0");
    await expect(page.getByTestId("slider-value-blacks")).toHaveText("0");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+25");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-20");
  });

  test("AC-2.9: WebGL2 Split-Screen Before / After (Y), Pixel Verification & Draggable Divider", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    expect(
      await page.getByTestId("develop-canvas").getAttribute("data-renderer")
    ).toBe("webgl2");

    // Apply Tri-X Monochrome (saturation = -100) so Before = Color, After = Grayscale
    await page.getByTestId("preset-item-builtin-trix-mono").click();
    await waitFrames(page, 2);
    const fullGray = await sampleDevelopRegion(page, 0.1, 0.9);
    expect(fullGray.maxChannelDiff).toBeLessThanOrEqual(2);

    // Press Y -> enters Split-Screen Before/After mode
    await page.keyboard.press("y");
    await waitFrames(page, 2);

    await expect(page.getByTestId("split-divider")).toBeVisible();
    await expect(page.getByTestId("split-before-label")).toBeVisible();
    await expect(page.getByTestId("split-after-label")).toBeVisible();

    // Left half (x=10%..35%) = unmodified COLOR; Right half (x=65%..90%) = edited GRAYSCALE
    const leftHalf = await sampleDevelopRegion(page, 0.1, 0.35);
    const rightHalf = await sampleDevelopRegion(page, 0.65, 0.9);
    expect(leftHalf.maxChannelDiff).toBeGreaterThan(15);
    expect(rightHalf.maxChannelDiff).toBeLessThanOrEqual(2);

    // Drag split-divider rightwards to ~82% of canvas width -> region [58%..72%] becomes COLOR
    const canvasBox = await page.getByTestId("develop-canvas").boundingBox();
    const dividerBox = await page.getByTestId("split-divider").boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(dividerBox).not.toBeNull();

    const startX = dividerBox!.x + dividerBox!.width / 2;
    const startY = dividerBox!.y + dividerBox!.height / 2;
    const targetX = canvasBox!.x + canvasBox!.width * 0.82;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(targetX, startY, { steps: 10 });
    await page.mouse.up();
    await waitFrames(page, 2);

    const shiftedRegion = await sampleDevelopRegion(page, 0.58, 0.72);
    expect(shiftedRegion.maxChannelDiff).toBeGreaterThan(15);

    // Press Y again -> exits Split mode and restores full edited grayscale
    await page.keyboard.press("y");
    await waitFrames(page, 2);
    await expect(page.getByTestId("split-divider")).toHaveCount(0);
    const exitedStats = await sampleDevelopRegion(page, 0.1, 0.9);
    expect(exitedStats.maxChannelDiff).toBeLessThanOrEqual(2);

    // Clicking btn-split-view enters Split mode; pressing '\' switches cleanly to full-frame Before
    await page.getByTestId("btn-split-view").click();
    await expect(page.getByTestId("split-divider")).toBeVisible();

    await page.keyboard.press("\\");
    await expect(page.getByTestId("before-badge")).toBeVisible();
    await expect(page.getByTestId("split-divider")).toHaveCount(0);
  });

  test("AC-2.10: Keyboard Shortcuts Cheat Sheet (?) & Modal Shortcut Guard", async ({
    page,
  }) => {
    // Press '?' -> opens shortcuts-modal
    await page.keyboard.press("?");
    const modal = page.getByTestId("shortcuts-modal");
    await expect(modal).toBeVisible();

    // Verify both Sprint 1 and Sprint 2 shortcuts are documented
    await expect(modal).toContainText(/Before\s*\/\s*After/i);
    await expect(modal).toContainText(/Split/i);
    await expect(modal).toContainText(/Undo/i);
    await expect(modal).toContainText(/Redo/i);
    await expect(modal).toContainText(/Copy/i);
    await expect(modal).toContainText(/Paste/i);

    // Modal Guard Rule: pressing 'd' while modal is open must NOT switch to Develop
    await page.keyboard.press("d");
    await expect(page.getByTestId("develop-canvas")).toHaveCount(0);
    await expect(modal).toBeVisible();

    // Pressing Escape closes modal cleanly
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);

    // Clicking TopBar '?' button opens modal, and btn-close-shortcuts closes it
    await page.getByTestId("btn-shortcuts-help").click();
    await expect(modal).toBeVisible();
    await page.getByTestId("btn-close-shortcuts").click();
    await expect(modal).toHaveCount(0);
  });
});
