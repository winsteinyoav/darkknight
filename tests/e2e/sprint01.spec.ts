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

interface CanvasStats {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  maxChannelDiff: number;
  nonZeroPixels: number;
  sampleCount: number;
}

interface HistogramStats {
  width: number;
  height: number;
  activePixels: number;
  centerOfMassX: number;
}

async function sampleDevelopCanvas(page: Page): Promise<CanvasStats> {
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

    const { data, width, height } = ctx.getImageData(0, 0, tmp.width, tmp.height);
    // Sample a dense grid across the full image for speed & accuracy
    const stepX = Math.max(1, Math.floor(width / 80));
    const stepY = Math.max(1, Math.floor(height / 80));

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumLuma = 0;
    let maxChannelDiff = 0;
    let nonZeroPixels = 0;
    let sampleCount = 0;

    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const i = (y * width + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        sumR += r;
        sumG += g;
        sumB += b;
        sumLuma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const diff = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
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
      nonZeroPixels,
      sampleCount,
    };
  });
}

async function sampleHistogramCanvas(page: Page): Promise<HistogramStats> {
  return page.evaluate(() => {
    const canvas = document.querySelector(
      '[data-testid="develop-histogram"]'
    ) as HTMLCanvasElement | null;
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      throw new Error("develop-histogram is missing or has zero dimensions");
    }
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Failed to get 2D context for histogram");

    const { data, width, height } = ctx.getImageData(
      0,
      0,
      canvas.width,
      canvas.height
    );

    // Backdrop is #1c1c1c = rgb(28, 28, 28); subtle grid lines add ~18 across RGB
    let activePixels = 0;
    let totalWeight = 0;
    let weightedX = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const dr = Math.max(0, data[i] - 28);
        const dg = Math.max(0, data[i + 1] - 28);
        const db = Math.max(0, data[i + 2] - 28);
        const energy = dr + dg + db;
        if (energy > 35) {
          activePixels++;
          totalWeight += energy;
          weightedX += x * energy;
        }
      }
    }

    return {
      width,
      height,
      activePixels,
      centerOfMassX: totalWeight > 0 ? weightedX / totalWeight : -1,
    };
  });
}

async function waitForDevelopReady(page: Page): Promise<void> {
  await expect(page.getByTestId("develop-canvas")).toBeVisible();
  await expect
    .poll(
      async () => {
        try {
          const stats = await sampleDevelopCanvas(page);
          return stats.width > 100 && stats.height > 100 && stats.nonZeroPixels > 50;
        } catch {
          return false;
        }
      },
      { timeout: 10_000, message: "Waiting for develop-canvas to render non-blank pixels" }
    )
    .toBe(true);
}

async function setSlider(page: Page, key: SliderKey, value: number): Promise<void> {
  const slider = page.getByTestId(`slider-${key}`);
  await slider.fill(String(value));
  // Wait a frame for WebGL2 render & histogram readback
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function getOrderedCardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="photo-card-"]').evaluateAll((els) =>
    els.map((el) => (el.getAttribute("data-testid") || "").replace("photo-card-", ""))
  );
}

test.describe("DarkKnight Sprint 01 — Full E2E Acceptance Suite", () => {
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

    // Ensure clean isolated localStorage before each test
    await page.goto("/");
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.locator('[data-testid^="photo-card-"]').first()).toBeVisible();
  });

  test.afterEach(() => {
    const detail = failedRequests.length ? ` (HTTP: ${failedRequests.join(", ")})` : "";
    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join(" | ")}${detail}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join(" | ")}`).toEqual([]);
  });

  test("AC-1: App Launch, Calibrated Darkroom Colors & Auto-Seeded Demo Sample Gallery", async ({
    page,
  }) => {
    // Verify calibrated darkroom colors (#1a1a1a = rgb(26, 26, 26), #242424 = rgb(36, 36, 36))
    const colors = await page.evaluate(() => {
      const shell = document.querySelector(".darkknight-shell");
      const topBar = document.querySelector(".top-bar");
      const sidePanel = document.querySelector(".side-panel");
      const filmstrip = document.querySelector('[data-testid="filmstrip"]');
      return {
        bodyBg: getComputedStyle(document.body).backgroundColor,
        shellBg: shell ? getComputedStyle(shell).backgroundColor : "",
        topBarBg: topBar ? getComputedStyle(topBar).backgroundColor : "",
        panelBg: sidePanel ? getComputedStyle(sidePanel).backgroundColor : "",
        filmstripBg: filmstrip ? getComputedStyle(filmstrip).backgroundColor : "",
      };
    });

    expect(colors.bodyBg).toBe("rgb(26, 26, 26)");
    expect(colors.shellBg).toBe("rgb(26, 26, 26)");
    expect(colors.topBarBg).toBe("rgb(36, 36, 36)");
    expect(colors.panelBg).toBe("rgb(36, 36, 36)");
    expect(colors.filmstripBg).toBe("rgb(36, 36, 36)");

    // Verify >= 6 auto-seeded Demo Sample Gallery photos rendered in Library Grid
    const cards = page.locator('[data-testid^="photo-card-"]');
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(6);
    await expect(page.getByTestId("photo-count")).toContainText(`Showing ${count} of ${count} photos`);

    // Verify every card displays a loaded non-empty thumbnail and non-empty filename
    await expect
      .poll(
        async () =>
          page.locator('[data-testid^="photo-card-"] img').evaluateAll((imgs) =>
            imgs.length >= 6 &&
            imgs.every((img) => {
              const el = img as HTMLImageElement;
              return el.complete && el.naturalWidth > 0 && el.naturalHeight > 0;
            })
          ),
        { timeout: 10_000 }
      )
      .toBe(true);

    const names = await page.locator(".photo-card-name").allTextContents();
    expect(names.length).toBeGreaterThanOrEqual(6);
    for (const name of names) {
      expect(name.trim().length).toBeGreaterThan(0);
    }

    // Verify Right Inspector renders File Info and EXIF metadata for active selection
    const inspector = page.locator(".side-panel-right");
    await expect(inspector).toContainText("File Info");
    await expect(inspector).toContainText("EXIF Metadata");
    await expect(inspector).toContainText(names[0].trim());
  });

  test("AC-3: Grid, Loupe, Develop & Filmstrip Navigation (Click, Double-Click, Arrow Keys, G/E/D)", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    expect(ids.length).toBeGreaterThanOrEqual(6);

    // First photo selected by default across Grid and Filmstrip
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute("data-selected", "true");
    await expect(page.getByTestId(`filmstrip-item-${ids[0]}`)).toHaveAttribute("data-selected", "true");

    // Click 3rd card -> updates Grid, Filmstrip, and Inspector
    await page.getByTestId(`photo-card-${ids[2]}`).click();
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute("data-selected", "true");
    await expect(page.getByTestId(`filmstrip-item-${ids[2]}`)).toHaveAttribute("data-selected", "true");
    const thirdName = (await page.getByTestId(`photo-card-${ids[2]}`).locator(".photo-card-name").textContent())!.trim();
    await expect(page.locator(".side-panel-right")).toContainText(thirdName);

    // ArrowRight moves to 4th, ArrowLeft returns to 3rd
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId(`photo-card-${ids[3]}`)).toHaveAttribute("data-selected", "true");
    await expect(page.getByTestId(`filmstrip-item-${ids[3]}`)).toHaveAttribute("data-selected", "true");

    await page.keyboard.press("ArrowLeft");
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute("data-selected", "true");
    await expect(page.getByTestId(`filmstrip-item-${ids[2]}`)).toHaveAttribute("data-selected", "true");

    // Double-click opens Loupe view
    await page.getByTestId(`photo-card-${ids[1]}`).dblclick();
    await expect(page.getByTestId("library-loupe")).toBeVisible();
    await expect(page.getByTestId(`filmstrip-item-${ids[1]}`)).toHaveAttribute("data-selected", "true");

    // ArrowRight inside Loupe advances filmstrip selection
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId(`filmstrip-item-${ids[2]}`)).toHaveAttribute("data-selected", "true");

    // G returns to Grid view with selection intact
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute("data-selected", "true");

    // E opens Loupe view via keyboard
    await page.keyboard.press("e");
    await expect(page.getByTestId("library-loupe")).toBeVisible();

    // D opens Develop module with synced filmstrip
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId(`filmstrip-item-${ids[2]}`)).toHaveAttribute("data-selected", "true");

    // G returns from Develop to Library Grid
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
  });

  test("AC-4: Keyboard-First Culling (0-5, P/X/U, 6-9) Persists Across Module Switches & Reload", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const id0 = ids[0];
    const id1 = ids[1];
    const card0 = page.getByTestId(`photo-card-${id0}`);
    const card1 = page.getByTestId(`photo-card-${id1}`);

    // Select photo 0 (click photo 0)
    await card0.click();

    // Rating: 5 -> 5, 0 -> 0, then 4 -> 4
    await page.keyboard.press("5");
    await expect(card0).toHaveAttribute("data-rating", "5");

    await page.keyboard.press("0");
    await expect(card0).toHaveAttribute("data-rating", "0");

    await page.keyboard.press("5");
    await expect(card0).toHaveAttribute("data-rating", "5");

    // Flag: P -> pick, X -> reject (dims card), U -> none, then P -> pick
    await page.keyboard.press("p");
    await expect(card0).toHaveAttribute("data-flag", "pick");

    await page.keyboard.press("x");
    await expect(card0).toHaveAttribute("data-flag", "reject");
    await expect(card0).toHaveClass(/is-rejected/);
    // Verify visual dimming on rejected card (transition 150ms: 0.72 when selected, 0.45 when unselected)
    await expect
      .poll(() => card0.evaluate((el) => parseFloat(getComputedStyle(el).opacity)), {
        timeout: 2000,
      })
      .toBeLessThan(0.8);

    // Move selection away so rejected card settles to full 0.45 dimming
    await card1.click();
    await expect
      .poll(() => card0.evaluate((el) => parseFloat(getComputedStyle(el).opacity)), {
        timeout: 2000,
      })
      .toBeLessThanOrEqual(0.5);
    await card0.click();

    await page.keyboard.press("u");
    await expect(card0).toHaveAttribute("data-flag", "none");

    await page.keyboard.press("p");
    await expect(card0).toHaveAttribute("data-flag", "pick");

    // Color labels: 6=red (and toggle off), 7=yellow, 8=green, 9=blue
    await page.keyboard.press("6");
    await expect(card0).toHaveAttribute("data-color", "red");
    await page.keyboard.press("6");
    await expect(card0).toHaveAttribute("data-color", "none");
    await page.keyboard.press("7");
    await expect(card0).toHaveAttribute("data-color", "yellow");
    await page.keyboard.press("8");
    await expect(card0).toHaveAttribute("data-color", "green");
    await page.keyboard.press("9");
    await expect(card0).toHaveAttribute("data-color", "blue");

    // Also reject photo 1 and give it red label so we verify multiple persisted states
    await card1.click();
    await page.keyboard.press("x");
    await page.keyboard.press("6");
    await expect(card1).toHaveAttribute("data-flag", "reject");
    await expect(card1).toHaveAttribute("data-color", "red");

    // Shortcuts must be ignored when focused inside search input
    const searchInput = page.getByTestId("filter-search-input");
    await searchInput.focus();
    await page.keyboard.type("d");
    // Must stay in Library (NOT jump to Develop)
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await searchInput.fill("");
    await page.keyboard.press("Escape");

    // Switch G -> D -> G and verify persistence
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();

    await expect(page.getByTestId(`photo-card-${id0}`)).toHaveAttribute("data-rating", "5");
    await expect(page.getByTestId(`photo-card-${id0}`)).toHaveAttribute("data-flag", "pick");
    await expect(page.getByTestId(`photo-card-${id0}`)).toHaveAttribute("data-color", "blue");
    await expect(page.getByTestId(`photo-card-${id1}`)).toHaveAttribute("data-flag", "reject");
    await expect(page.getByTestId(`photo-card-${id1}`)).toHaveAttribute("data-color", "red");

    // Full page reload and verify persistence from localStorage
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${id0}`)).toHaveAttribute("data-rating", "5");
    await expect(page.getByTestId(`photo-card-${id0}`)).toHaveAttribute("data-flag", "pick");
    await expect(page.getByTestId(`photo-card-${id0}`)).toHaveAttribute("data-color", "blue");
    await expect(page.getByTestId(`photo-card-${id1}`)).toHaveAttribute("data-flag", "reject");
    await expect(page.getByTestId(`photo-card-${id1}`)).toHaveAttribute("data-color", "red");
  });

  test("AC-5: Library Filters (Flag, Min Rating, Color Label, Search) & Clear Filters", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const total = ids.length;
    expect(total).toBeGreaterThanOrEqual(6);

    // Tag known photos for deterministic filtering:
    // photo 0: Pick, 5 stars, Red
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("p");
    await page.keyboard.press("5");
    await page.keyboard.press("6");

    // photo 1: Pick, 4 stars, Green
    await page.getByTestId(`photo-card-${ids[1]}`).click();
    await page.keyboard.press("p");
    await page.keyboard.press("4");
    await page.keyboard.press("8");

    // photo 2: Reject, 2 stars, Red
    await page.getByTestId(`photo-card-${ids[2]}`).click();
    await page.keyboard.press("x");
    await page.keyboard.press("2");
    await page.keyboard.press("6");

    // 1. Flag = Picked -> 2 photos
    await page.getByTestId("filter-flag-pick").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(2);
    await expect(page.locator('[data-testid^="filmstrip-item-"]')).toHaveCount(2);
    await expect(page.getByTestId("photo-count")).toContainText(`Showing 2 of ${total} photos`);

    // 2. Flag = Rejected -> 1 photo
    await page.getByTestId("filter-flag-reject").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(1);
    await expect(page.locator('[data-testid^="filmstrip-item-"]')).toHaveCount(1);
    await expect(page.getByTestId("photo-count")).toContainText(`Showing 1 of ${total} photos`);

    // Reset flag to All
    await page.getByTestId("filter-flag-all").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(total);

    // 3. Min Star Rating >= 4 -> 2 photos
    await page.getByTestId("filter-rating-4").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(2);
    await expect(page.locator('[data-testid^="filmstrip-item-"]')).toHaveCount(2);
    await expect(page.getByTestId("photo-count")).toContainText(`Showing 2 of ${total} photos`);

    // 4. Combine with Color Label Red -> 1 photo (photo 0)
    await page.getByTestId("filter-color-red").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(1);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toBeVisible();
    await expect(page.getByTestId("photo-count")).toContainText(`Showing 1 of ${total} photos`);

    // Clear Filters restores all photos
    await page.getByTestId("filter-clear").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(total);
    await expect(page.locator('[data-testid^="filmstrip-item-"]')).toHaveCount(total);
    await expect(page.getByTestId("photo-count")).toContainText(`Showing ${total} of ${total} photos`);

    // 5. Filename search (case-insensitive, debounced 150ms)
    await page.getByTestId("filter-search-input").fill("shibuya");
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(1);
    await expect(page.locator('[data-testid^="filmstrip-item-"]')).toHaveCount(1);
    await expect(page.getByTestId("photo-count")).toContainText(`Showing 1 of ${total} photos`);

    // Clear Filters restores all photos and empties search input
    await page.getByTestId("filter-clear").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(total);
    await expect(page.getByTestId("filter-search-input")).toHaveValue("");
  });

  test("AC-6: WebGL2 Develop Canvas Pixel Processing & All 10 Basic Sliders", async ({ page }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Confirm WebGL2 renderer is active on develop-canvas
    const rendererMode = await page.getByTestId("develop-canvas").getAttribute("data-renderer");
    expect(rendererMode).toBe("webgl2");

    // Verify all 10 sliders, labels, and readouts exist and default to 0
    for (const key of ALL_SLIDER_KEYS) {
      await expect(page.getByTestId(`slider-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-label-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-value-${key}`)).toBeVisible();
    }

    const baseline = await sampleDevelopCanvas(page);
    expect(baseline.nonZeroPixels).toBeGreaterThan(50);

    // 1. Exposure +2.0 measurably increases mean canvas RGB brightness
    await setSlider(page, "exposure", 2);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+2.00");
    const bright = await sampleDevelopCanvas(page);
    expect(bright.meanLuma).toBeGreaterThan(baseline.meanLuma + 25);

    // Reset via Reset All before testing Saturation
    await page.getByTestId("btn-reset-edits").click();
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");

    // 2. Saturation -100 produces grayscale: max(|R-G|, |G-B|) <= 2 across sampled pixels
    await setSlider(page, "saturation", -100);
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-100");
    const gray = await sampleDevelopCanvas(page);
    expect(gray.maxChannelDiff).toBeLessThanOrEqual(2);

    // Reset before testing Temperature
    await page.getByTestId("btn-reset-edits").click();
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");

    // 3. Temperature +80 shifts mean R > B relative to baseline
    await setSlider(page, "temperature", 80);
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+80");
    const warm = await sampleDevelopCanvas(page);
    const baseRB = baseline.meanR - baseline.meanB;
    const warmRB = warm.meanR - warm.meanB;
    expect(warmRB).toBeGreaterThan(baseRB + 15);
    expect(warm.meanR).toBeGreaterThan(warm.meanB);

    // 4. Verify remaining 7 sliders update numeric readouts AND produce measurable pixel changes
    const remaining: Array<[SliderKey, number, string]> = [
      ["tint", 60, "+60"],
      ["contrast", 75, "+75"],
      ["highlights", -80, "-80"],
      ["shadows", 80, "+80"],
      ["whites", 70, "+70"],
      ["blacks", -70, "-70"],
      ["vibrance", 80, "+80"],
    ];

    for (const [key, val, expectedText] of remaining) {
      await page.getByTestId("btn-reset-edits").click();
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const before = await sampleDevelopCanvas(page);

      await setSlider(page, key, val);
      await expect(page.getByTestId(`slider-value-${key}`)).toHaveText(expectedText);

      const after = await sampleDevelopCanvas(page);
      const totalDelta =
        Math.abs(after.meanR - before.meanR) +
        Math.abs(after.meanG - before.meanG) +
        Math.abs(after.meanB - before.meanB);
      expect(
        totalDelta,
        `Slider '${key}' = ${val} should visibly change develop-canvas pixels`
      ).toBeGreaterThan(0.5);
    }
  });

  test("AC-7: Live RGB Histogram Renders & Shifts Right (+2.0 EV) and Left (-2.0 EV)", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("develop-histogram")).toBeVisible();

    const baseHist = await sampleHistogramCanvas(page);
    expect(baseHist.activePixels).toBeGreaterThan(200);
    expect(baseHist.centerOfMassX).toBeGreaterThan(10);
    expect(baseHist.centerOfMassX).toBeLessThan(245);

    // Exposure +2.0 -> histogram shifts RIGHT (poll cleanly past ARCH-056's 64ms trailing flush)
    await setSlider(page, "exposure", 2);
    await expect
      .poll(
        async () => {
          const brightHist = await sampleHistogramCanvas(page);
          return (
            brightHist.activePixels > 100 &&
            brightHist.centerOfMassX > baseHist.centerOfMassX + 20
          );
        },
        {
          timeout: 2_000,
          message:
            "Waiting for histogram centerOfMassX to shift right at +2.0 EV",
        }
      )
      .toBe(true);

    // Exposure -2.0 -> histogram shifts LEFT relative to baseline
    await setSlider(page, "exposure", -2);
    await expect
      .poll(
        async () => {
          const darkHist = await sampleHistogramCanvas(page);
          return (
            darkHist.activePixels > 100 &&
            darkHist.centerOfMassX < baseHist.centerOfMassX - 15
          );
        },
        {
          timeout: 2_000,
          message:
            "Waiting for histogram centerOfMassX to shift left at -2.0 EV",
        }
      )
      .toBe(true);
  });

  test("AC-8: Before / After Toggle (\\) & Button Show before-badge and Restore Original/Edited Pixels", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const baseline = await sampleDevelopCanvas(page);

    // Apply unmistakable edits: Exposure +2.5, Saturation -100
    await setSlider(page, "exposure", 2.5);
    await setSlider(page, "saturation", -100);
    const edited = await sampleDevelopCanvas(page);
    expect(edited.meanLuma).toBeGreaterThan(baseline.meanLuma + 25);
    expect(edited.maxChannelDiff).toBeLessThanOrEqual(2);

    // Press '\' directly after editing sliders -> should show before-badge and restore baseline pixels
    await page.keyboard.press("\\");
    await expect(page.getByTestId("before-badge")).toBeVisible();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const beforeView = await sampleDevelopCanvas(page);
    expect(Math.abs(beforeView.meanLuma - baseline.meanLuma)).toBeLessThan(2);
    expect(Math.abs(beforeView.meanR - baseline.meanR)).toBeLessThan(2);
    expect(Math.abs(beforeView.meanB - baseline.meanB)).toBeLessThan(2);
    expect(beforeView.maxChannelDiff).toBeGreaterThan(10);

    // Press '\' again -> hides before-badge and restores edited pixels
    await page.keyboard.press("\\");
    await expect(page.getByTestId("before-badge")).toHaveCount(0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const restoredEdited = await sampleDevelopCanvas(page);
    expect(Math.abs(restoredEdited.meanLuma - edited.meanLuma)).toBeLessThan(2);
    expect(restoredEdited.maxChannelDiff).toBeLessThanOrEqual(2);

    // Also verify clicking btn-before-after toggles cleanly
    await page.getByTestId("btn-before-after").click();
    await expect(page.getByTestId("before-badge")).toBeVisible();
    await page.getByTestId("btn-before-after").click();
    await expect(page.getByTestId("before-badge")).toHaveCount(0);
  });

  test("AC-9: Double-Click Slider Label Resets Only That Slider; Reset All Zeroes All 10 Sliders", async ({
    page,
  }) => {
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    const baseline = await sampleDevelopCanvas(page);

    await setSlider(page, "exposure", 1.5);
    await setSlider(page, "saturation", -60);
    await setSlider(page, "temperature", 45);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.50");
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-60");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+45");

    // Double-click slider-label-exposure -> resets ONLY exposure
    await page.getByTestId("slider-label-exposure").dblclick();
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    await expect(page.getByTestId("slider-exposure")).toHaveValue("0");
    // Other edits remain intact
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-60");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+45");

    // Click Reset All -> zeroes all 10 sliders & restores baseline canvas
    await page.getByTestId("btn-reset-edits").click();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    for (const key of ALL_SLIDER_KEYS) {
      await expect(page.getByTestId(`slider-${key}`)).toHaveValue("0");
    }
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");

    const afterReset = await sampleDevelopCanvas(page);
    expect(Math.abs(afterReset.meanLuma - baseline.meanLuma)).toBeLessThan(2);
    expect(Math.abs(afterReset.meanR - baseline.meanR)).toBeLessThan(2);
    expect(Math.abs(afterReset.meanB - baseline.meanB)).toBeLessThan(2);
  });

  test("AC-10: Non-Destructive Edit Persistence Across Filmstrip Photo Switching & Library Edited Badge", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const id0 = ids[0];
    const id1 = ids[1];

    // Open Develop on photo 0
    await page.getByTestId(`photo-card-${id0}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Apply edits to photo 0
    await setSlider(page, "exposure", 1.75);
    await setSlider(page, "temperature", 40);
    await setSlider(page, "contrast", 25);

    // Switch to photo 1 via Filmstrip (must flush pending edits on photo 0)
    await page.getByTestId(`filmstrip-item-${id1}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", id1);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("0");
    await expect(page.getByTestId("slider-value-contrast")).toHaveText("0");

    // Switch back to photo 0 via Filmstrip -> exact saved EditSettings restored
    await page.getByTestId(`filmstrip-item-${id0}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute("data-photo-id", id0);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.75");
    await expect(page.getByTestId("slider-value-temperature")).toHaveText("+40");
    await expect(page.getByTestId("slider-value-contrast")).toHaveText("+25");

    // Return to Library Grid -> edited indicator badge visible on photo 0, absent on photo 1
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${id0}`)).toHaveAttribute("data-edited", "true");
    await expect(page.getByTestId(`edited-badge-${id0}`)).toBeVisible();
    await expect(page.getByTestId(`photo-card-${id1}`)).toHaveAttribute("data-edited", "false");
    await expect(page.getByTestId(`edited-badge-${id1}`)).toHaveCount(0);
  });

  test("AC-11: Export Modal (Ctrl+Shift+E & Button), JPEG Quality / PNG Toggle & Export Toast", async ({
    page,
  }) => {
    // Open via Ctrl+Shift+E shortcut
    await page.keyboard.press("Control+Shift+E");
    await expect(page.getByTestId("export-modal")).toBeVisible();

    // Escape closes modal
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("export-modal")).toHaveCount(0);

    // Reopen via TopBar button
    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();

    // Default JPEG: quality slider visible & enabled, filename ends in .jpg
    const qualitySlider = page.getByTestId("export-quality-slider");
    await expect(qualitySlider).toBeVisible();
    await expect(qualitySlider).toBeEnabled();
    await expect(page.getByTestId("export-filename-input")).toHaveValue(/\.jpg$/);

    // Adjust JPEG quality
    await qualitySlider.fill("85");
    await expect(qualitySlider).toHaveValue("85");

    // Switch to PNG: filename updates to .png and quality slider disabled
    await page.getByTestId("export-format-png").click();
    await expect(page.getByTestId("export-filename-input")).toHaveValue(/\.png$/);
    await expect(qualitySlider).toBeDisabled();

    // Switch back to JPEG and export
    await page.getByTestId("export-format-jpeg").click();
    await expect(qualitySlider).toBeEnabled();
    await expect(page.getByTestId("export-filename-input")).toHaveValue(/\.jpg$/);

    await page.getByTestId("btn-confirm-export").click();
    await expect(page.getByTestId("export-modal")).toHaveCount(0);

    // Export toast displays dimensions and file size
    const toast = page.getByTestId("export-toast");
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(/JPEG/i);
    await expect(toast).toContainText(/\d+\s*×\s*\d+\s*px/);
    await expect(toast).toContainText(/KB/);

    // Verify PNG export completes cleanly too
    await page.getByTestId("btn-open-export").click();
    await page.getByTestId("export-format-png").click();
    await page.getByTestId("btn-confirm-export").click();
    await expect(page.getByTestId("export-modal")).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();
    await expect(page.getByTestId("export-toast")).toContainText(/PNG/i);
    await expect(page.getByTestId("export-toast")).toContainText(/\d+\s*×\s*\d+\s*px/);
    await expect(page.getByTestId("export-toast")).toContainText(/KB/);
  });

  test("AC-12: Non-Destructive Catalog Removal Confirmation & Persistence", async ({ page }) => {
    const ids = await getOrderedCardIds(page);
    const initialCount = ids.length;
    expect(initialCount).toBeGreaterThanOrEqual(6);

    const targetId = ids[0];
    await page.getByTestId(`photo-card-${targetId}`).click();
    await page.getByTestId("btn-remove-photo").click();

    // Confirmation dialog explicitly states original file on disk will NOT be deleted
    const dialog = page.locator('[role="dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/NOT\s+be\s+deleted/i);

    // Confirm removal
    await page.getByTestId("confirm-remove-photo").click();
    await expect(dialog).toHaveCount(0);

    // Photo removed from Grid & Filmstrip and photo-count decremented
    await expect(page.getByTestId(`photo-card-${targetId}`)).toHaveCount(0);
    await expect(page.getByTestId(`filmstrip-item-${targetId}`)).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(initialCount - 1);
    await expect(page.locator('[data-testid^="filmstrip-item-"]')).toHaveCount(initialCount - 1);
    await expect(page.getByTestId("photo-count")).toContainText(
      `Showing ${initialCount - 1} of ${initialCount - 1} photos`
    );

    // Reload and verify removal persisted
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${targetId}`)).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(initialCount - 1);
  });
});
