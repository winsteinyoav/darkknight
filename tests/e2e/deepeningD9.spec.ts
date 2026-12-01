import { test, expect, Page } from "@playwright/test";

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

interface CanvasSamplePoint {
  r: number;
  g: number;
  b: number;
  luma: number;
}

interface PatchStats {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  nonZeroPixels: number;
  samples: CanvasSamplePoint[];
}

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

      const { data, width, height } = ctx.getImageData(
        0,
        0,
        tmp.width,
        tmp.height
      );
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
      const samples: CanvasSamplePoint[] = [];

      for (let y = startY; y < endY; y += stepY) {
        for (let x = startX; x < endX; x += stepX) {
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
    },
    { x0f: x0Frac, x1f: x1Frac, y0f: y0Frac, y1f: y1Frac }
  );
}

function compareSnapshots(
  a: PatchStats,
  b: PatchStats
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
          const snap = await sampleDevelopPatch(page);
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

test.describe("DarkKnight Deepening Sprint D9 — Perspective Keystone, Color Range Eyedropper & Presets Search/Favorites E2E Suite", () => {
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

  test("AC-D9.3: Optical Perspective / Upright Keystone (Zero Black Corners, Photo Switch & Reload Persistence, Reset)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    // Architectural scene (DK_005_Atrium_R50.CR3) — all 4 corners are well-lit for zero-black-wedge verification
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");

    const baseSnap = await sampleDevelopPatch(page);

    // 1. Expand Lens Corrections panel -> verify perspective sliders & reset button
    await ensureAccordionOpen(
      page,
      "panel-lens-corrections",
      "slider-perspectiveVertical"
    );
    await expect(page.getByTestId("slider-perspectiveHorizontal")).toBeVisible();
    await expect(page.getByTestId("btn-reset-perspective")).toBeVisible();

    // 2. Apply strong Vertical (-80) & Horizontal (+60) keystone correction
    await setSliderAndCommit(page, "slider-perspectiveVertical", -80);
    await setSliderAndCommit(page, "slider-perspectiveHorizontal", 60);

    await expect(
      page.getByTestId("slider-value-perspectiveVertical")
    ).toContainText("-80");
    await expect(
      page.getByTestId("slider-value-perspectiveHorizontal")
    ).toContainText("+60");

    const warpedSnap = await sampleDevelopPatch(page);
    expect(
      compareSnapshots(baseSnap, warpedSnap).meanAbsDelta,
      "Expected Perspective V=-80 / H=+60 to measurably warp develop-canvas pixels"
    ).toBeGreaterThan(2.0);

    // 3. Auto-inscribed crop guarantees ZERO black corner wedges across all 4 corners!
    const corners = await Promise.all([
      sampleDevelopPatch(page, 0.0, 0.04, 0.0, 0.04),
      sampleDevelopPatch(page, 0.96, 1.0, 0.0, 0.04),
      sampleDevelopPatch(page, 0.0, 0.04, 0.96, 1.0),
      sampleDevelopPatch(page, 0.96, 1.0, 0.96, 1.0),
    ]);
    for (let idx = 0; idx < corners.length; idx++) {
      expect(
        corners[idx].meanLuma,
        `Expected corner #${idx + 1} to stay lit with zero black wedge (meanLuma=${corners[idx].meanLuma.toFixed(1)})`
      ).toBeGreaterThan(8);
    }

    // 4. Persists across Filmstrip photo switch & full page.reload()
    await page.getByTestId("filmstrip-item-demo-01-golden-alps").click();
    await waitForDevelopReady(page);
    await expect(page.getByTestId("slider-perspectiveVertical")).toHaveValue(
      "0"
    );

    await page.getByTestId("filmstrip-item-demo-05-atrium-geometry").click();
    await waitForDevelopReady(page);
    await expect(page.getByTestId("slider-perspectiveVertical")).toHaveValue(
      "-80"
    );
    await expect(page.getByTestId("slider-perspectiveHorizontal")).toHaveValue(
      "60"
    );

    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-05-atrium-geometry");
    await ensureAccordionOpen(
      page,
      "panel-lens-corrections",
      "slider-perspectiveVertical"
    );
    await expect(page.getByTestId("slider-perspectiveVertical")).toHaveValue(
      "-80"
    );
    await expect(page.getByTestId("slider-perspectiveHorizontal")).toHaveValue(
      "60"
    );

    // 5. Reset Perspective restores both sliders to 0 & canvas back to baseline
    await page.getByTestId("btn-reset-perspective").click();
    await waitFrames(page, 3);
    await expect(page.getByTestId("slider-perspectiveVertical")).toHaveValue(
      "0"
    );
    await expect(page.getByTestId("slider-perspectiveHorizontal")).toHaveValue(
      "0"
    );
    const resetSnap = await sampleDevelopPatch(page);
    expect(compareSnapshots(baseSnap, resetSnap).meanAbsDelta).toBeLessThan(
      2.0
    );
  });

  test("AC-D9.4: On-Canvas Color Range Eyedropper (Toggle, Escape Cancel, Canvas Sample, Auto-Exit, History & Reload)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Add a Color Range mask -> verify Pick Color eyedropper defaults OFF
    await ensureAccordionOpen(page, "panel-masks", "btn-add-mask-color-range");
    await page.getByTestId("btn-add-mask-color-range").click();
    await waitFrames(page, 2);

    const pickerBtn = page.getByTestId("btn-mask-color-picker");
    const canvas = page.getByTestId("develop-canvas");
    const hueSlider = page.getByTestId("slider-mask-colorHue");
    const satMinSlider = page.getByTestId("slider-mask-colorSatMin");

    await expect(pickerBtn).toBeVisible();
    await expect(pickerBtn).toHaveAttribute("aria-pressed", "false");
    await expect(canvas).toHaveAttribute("data-mask-color-picker", "false");

    const initialHue = Number(await hueSlider.inputValue());

    // 2. Activate picker -> Escape cancels cleanly without modifying colorHue
    await pickerBtn.click();
    await expect(pickerBtn).toHaveAttribute("aria-pressed", "true");
    await expect(canvas).toHaveAttribute("data-mask-color-picker", "true");

    await page.keyboard.press("Escape");
    await waitFrames(page, 2);
    await expect(pickerBtn).toHaveAttribute("aria-pressed", "false");
    await expect(canvas).toHaveAttribute("data-mask-color-picker", "false");
    expect(Number(await hueSlider.inputValue())).toBe(initialHue);

    // 3. Re-activate picker & click warm golden sunset sky on develop-canvas -> samples HSV, logs 1 History step & auto-exits
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    await pickerBtn.click();
    await expect(canvas).toHaveAttribute("data-mask-color-picker", "true");

    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(
      box!.x + box!.width * 0.35,
      box!.y + box!.height * 0.28
    );
    await waitFrames(page, 3);

    await expect(canvas).toHaveAttribute("data-mask-color-picker", "false");
    await expect(pickerBtn).toHaveAttribute("aria-pressed", "false");

    const sampledHue = Number(await hueSlider.inputValue());
    const sampledSatMin = Number(await satMinSlider.inputValue());
    expect(
      sampledHue,
      `Expected sampling warm sunset sky at (0.35, 0.28) to update colorHue away from initial ${initialHue}°`
    ).not.toBe(initialHue);
    expect(sampledSatMin).toBeGreaterThanOrEqual(0.05);
    expect(sampledSatMin).toBeLessThanOrEqual(0.6);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // 4. Reload persistence: sampled Color Range hue survives page.reload()
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-masks", "slider-mask-colorHue");

    expect(Number(await page.getByTestId("slider-mask-colorHue").inputValue())).toBe(
      sampledHue
    );
  });

  test("AC-D9.5: Presets Quick-Search, Categories & Star Favorites Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    await expect(page.getByTestId("panel-presets")).toBeVisible();
    const searchInput = page.getByTestId("input-preset-search");
    await expect(searchInput).toBeVisible();

    // 1. Type "tri" -> narrows instantaneously to Tri-X Monochrome while hiding Golden Hour
    await searchInput.fill("tri");
    await expect(
      page.getByTestId("preset-item-builtin-trix-mono")
    ).toBeVisible();
    await expect(
      page.getByTestId("preset-item-builtin-golden-hour")
    ).toHaveCount(0);

    // 2. Clear search -> restores full built-in preset catalog
    await searchInput.fill("");
    for (const id of BUILTIN_PRESET_IDS) {
      await expect(page.getByTestId(`preset-item-${id}`)).toBeVisible();
    }

    // 3. Star Golden Hour -> appears in preset-category-favorites with strictly 1 DOM row
    const favCategory = page.getByTestId("preset-category-favorites");
    await expect(favCategory).toHaveCount(0);

    const favGoldenBtn = page.getByTestId(
      "btn-favorite-preset-builtin-golden-hour"
    );
    await expect(favGoldenBtn).toHaveAttribute("aria-pressed", "false");
    await favGoldenBtn.click();

    await expect(favGoldenBtn).toHaveAttribute("aria-pressed", "true");
    await expect(favCategory).toBeVisible();
    await expect(favCategory).toContainText("Golden Hour");
    await expect(
      page.getByTestId("preset-item-builtin-golden-hour")
    ).toHaveCount(1);

    // 4. Reload persistence: Favorites category & starred state persist cleanly via localStorage
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    await expect(page.getByTestId("preset-category-favorites")).toBeVisible();
    await expect(page.getByTestId("preset-category-favorites")).toContainText(
      "Golden Hour"
    );
    const reloadedFavBtn = page.getByTestId(
      "btn-favorite-preset-builtin-golden-hour"
    );
    await expect(reloadedFavBtn).toHaveAttribute("aria-pressed", "true");

    // 5. Unstarring removes preset-category-favorites cleanly
    await reloadedFavBtn.click();
    await expect(reloadedFavBtn).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("preset-category-favorites")).toHaveCount(0);
  });
});
