import { test, expect, Page } from "@playwright/test";

const BW_MIX_BANDS = [
  "red",
  "orange",
  "yellow",
  "green",
  "aqua",
  "blue",
  "purple",
  "magenta",
] as const;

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
  maxChannelDiff: number;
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
    let maxChannelDiff = 0;
    let nonZeroPixels = 0;
    const samples: CanvasSamplePoint[] = [];

    for (let y = 1; y < height - 1; y += stepY) {
      for (let x = 1; x < width - 1; x += stepX) {
        const i = (y * width + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const diff = Math.max(
          Math.abs(r - g),
          Math.abs(g - b),
          Math.abs(r - b)
        );
        if (diff > maxChannelDiff) maxChannelDiff = diff;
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
      maxChannelDiff,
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

test.describe("DarkKnight Deepening Sprint D13 — B&W Mixer, Mask Range Intersection & Split-Screen Curtain E2E Suite", () => {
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

  test("AC-D13.4: 8-Channel B&W Luminance Mixer (V Shortcut, Blue Sky Darken, Auto B&W Mix, Reload & Reset)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // 1. Press 'v' -> activates B&W Monochrome mode, renders R==G==B (<= 2) & logs 1 History step
    await page.keyboard.press("v");
    await waitFrames(page, 3);

    await ensureAccordionOpen(page, "panel-bw-mixer", "toggle-bw-mix");
    await expect(page.getByTestId("toggle-bw-mix")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    const bwBaseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      bwBaseSnap.maxChannelDiff,
      `Expected B&W mode (V) to render monochrome (maxChannelDiff <= 2), got ${bwBaseSnap.maxChannelDiff}`
    ).toBeLessThanOrEqual(2);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // 2. Pull Blue channel to -80 -> measurably darkens blue twilight sky & alpine lake
    await ensureAccordionOpen(page, "panel-bw-mixer", "slider-bwMix-blue");
    await setSliderAndCommit(page, "slider-bwMix-blue", -80);

    const darkBlueSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(darkBlueSnap.maxChannelDiff).toBeLessThanOrEqual(2);
    expect(
      compareSnapshots(bwBaseSnap, darkBlueSnap).meanAbsDelta,
      "Expected slider-bwMix-blue = -80 to measurably shift B&W canvas luminance (> 1.0)"
    ).toBeGreaterThan(1.0);

    // 3. Click Auto B&W Mix -> applies non-zero channel separation & persists across page.reload()
    await page.getByTestId("btn-auto-bw-mix").click();
    await waitFrames(page, 3);

    let nonZeroBands = 0;
    for (const band of BW_MIX_BANDS) {
      const val = Number(
        await page.getByTestId(`slider-bwMix-${band}`).inputValue()
      );
      if (Math.abs(val) > 0) nonZeroBands++;
    }
    expect(
      nonZeroBands,
      "Expected Auto B&W Mix to apply non-zero separation across at least one channel"
    ).toBeGreaterThanOrEqual(1);

    const savedBlueAfterAuto = await page
      .getByTestId("slider-bwMix-blue")
      .inputValue();

    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-bw-mixer", "slider-bwMix-blue");

    await expect(page.getByTestId("toggle-bw-mix")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await expect(page.getByTestId("slider-bwMix-blue")).toHaveValue(
      savedBlueAfterAuto
    );

    // 4. Reset B&W Mix zeroes all channels cleanly
    await page.getByTestId("btn-reset-bw-mix").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-bwMix-blue")).toHaveValue("0");
  });

  test("AC-D13.5: Mask Range Intersection (Linear + Luminance Range & Color Range + Reload Persistence)", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Add Linear Gradient mask & apply -2.0 EV exposure -> capture un-intersected baseline
    await ensureAccordionOpen(page, "panel-masks", "btn-add-mask-linear");
    await page.getByTestId("btn-add-mask-linear").click();
    await waitFrames(page, 2);

    await setSliderAndCommit(page, "slider-mask-exposure", -2.0);
    const fullLinearSnap = await sampleCanvasByTestId(page, "develop-canvas");

    // 2. Intersect Linear mask with Luminance Range -> restrict to bright sky highlights (>= 65%)
    const intersectSelect = page.getByTestId("select-mask-intersect-mode");
    await intersectSelect.scrollIntoViewIfNeeded();
    await expect(intersectSelect).toBeVisible();
    await intersectSelect.selectOption("luminance");
    await waitFrames(page, 2);

    const minSlider = page.getByTestId("slider-mask-intersect-min");
    await expect(minSlider).toBeVisible();
    await expect(page.getByTestId("slider-mask-intersect-max")).toBeVisible();
    await expect(
      page.getByTestId("slider-mask-intersect-feather")
    ).toBeVisible();

    const maxAttr = Number((await minSlider.getAttribute("max")) ?? "1");
    const targetMin = maxAttr <= 1 ? 0.65 : 65;
    await setSliderAndCommit(page, "slider-mask-intersect-min", targetMin);

    const lumaIntersectSnap = await sampleCanvasByTestId(
      page,
      "develop-canvas"
    );
    expect(
      compareSnapshots(fullLinearSnap, lumaIntersectSnap).meanAbsDelta,
      "Expected Luminance Range intersection to visibly restrict Linear Gradient mask (> 0.5)"
    ).toBeGreaterThan(0.5);

    // 3. Switch intersection mode to Color Range -> verify hue/range controls & reload persistence
    await intersectSelect.selectOption("colorRange");
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-mask-intersect-hue")).toBeVisible();
    await expect(page.getByTestId("slider-mask-intersect-range")).toBeVisible();
    await setSliderAndCommit(page, "slider-mask-intersect-hue", 210);
    await setSliderAndCommit(page, "slider-mask-intersect-range", 35);

    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-masks", "select-mask-intersect-mode");

    await expect(page.getByTestId("select-mask-intersect-mode")).toHaveValue(
      "colorRange"
    );
    await expect(page.getByTestId("slider-mask-intersect-hue")).toHaveValue(
      "210"
    );
    await expect(page.getByTestId("slider-mask-intersect-range")).toHaveValue(
      "35"
    );
  });

  test("AC-D13.6: Split-Screen Double-Click 50% Recenter, BEFORE/AFTER Badges & Vertical/Horizontal Orientation", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    // 1. Enter Split-Screen view via btn-split-view -> verify BEFORE/AFTER badges & vertical orientation
    await page.getByTestId("btn-split-view").click();
    await waitFrames(page, 2);

    const canvas = page.getByTestId("develop-canvas");
    const divider = page.getByTestId("split-divider");

    await expect(divider).toBeVisible();
    await expect(page.getByTestId("split-badge-before")).toBeVisible();
    await expect(page.getByTestId("split-badge-after")).toBeVisible();
    await expect(canvas).toHaveAttribute("data-split-orientation", "vertical");

    // 2. Record initial centered divider X, drag +120px right -> verify off-center shift
    const initBox = await divider.boundingBox();
    expect(initBox).not.toBeNull();
    const initCenterX = initBox!.x + initBox!.width / 2;
    const midY = initBox!.y + initBox!.height / 2;

    await page.mouse.move(initCenterX, midY);
    await page.mouse.down();
    await page.mouse.move(initCenterX + 120, midY, { steps: 8 });
    await page.mouse.up();
    await waitFrames(page, 2);

    const draggedBox = await divider.boundingBox();
    expect(draggedBox).not.toBeNull();
    const draggedCenterX = draggedBox!.x + draggedBox!.width / 2;
    expect(
      Math.abs(draggedCenterX - initCenterX),
      `Expected dragging split-divider +120px to shift center X significantly (delta=${Math.abs(draggedCenterX - initCenterX).toFixed(1)}px)`
    ).toBeGreaterThan(40);

    // 3. Double-click split-divider -> snaps right back to 50% center (within <= 8px)
    await divider.dblclick();
    await waitFrames(page, 2);

    const recenteredBox = await divider.boundingBox();
    expect(recenteredBox).not.toBeNull();
    const recenteredX = recenteredBox!.x + recenteredBox!.width / 2;
    expect(
      Math.abs(recenteredX - initCenterX),
      `Expected double-clicking split-divider to snap back within 8px of center (${initCenterX.toFixed(1)}), got ${recenteredX.toFixed(1)}`
    ).toBeLessThanOrEqual(8);

    // 4. Toggle Vertical <-> Horizontal split orientation via btn-split-orientation
    const orientBtn = page.getByTestId("btn-split-orientation");
    await expect(orientBtn).toBeVisible();
    await orientBtn.click();
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute(
      "data-split-orientation",
      "horizontal"
    );

    await orientBtn.click();
    await waitFrames(page, 2);
    await expect(canvas).toHaveAttribute("data-split-orientation", "vertical");
  });
});
