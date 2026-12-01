import { test, expect, Locator, Page } from "@playwright/test";

const LENS_SLIDER_KEYS = [
  "lensDistortion",
  "lensChromaticAberration",
  "lensDefringe",
  "lensVignette",
] as const;

const WATERMARK_POSITIONS = [
  "top-left",
  "top-center",
  "top-right",
  "middle-left",
  "center",
  "middle-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
] as const;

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
  cornerMeanLuma: number;
  centerMeanLuma: number;
  nonZeroPixels: number;
  samples: CanvasSamplePoint[];
}

interface CapturedBlobSummary {
  size: number;
  type: string;
  text: string | null;
  dataUrl: string | null;
}

interface BlobRegionDiff {
  width: number;
  height: number;
  sameDimensions: boolean;
  topLeftChangedPixels: number;
  topLeftMaxDelta: number;
  bottomRightMeanDelta: number;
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
    let cornerSum = 0;
    let cornerCount = 0;
    let centerSum = 0;
    let centerCount = 0;
    let nonZeroPixels = 0;
    const samples: CanvasSamplePoint[] = [];

    for (let y = 0; y < height; y += stepY) {
      const ny = y / Math.max(1, height - 1);
      const isCornerY = ny <= 0.14 || ny >= 0.86;
      const isCenterY = ny >= 0.35 && ny <= 0.65;

      for (let x = 0; x < width; x += stepX) {
        const nx = x / Math.max(1, width - 1);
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

        if (isCornerY && (nx <= 0.14 || nx >= 0.86)) {
          cornerSum += luma;
          cornerCount++;
        }
        if (isCenterY && nx >= 0.35 && nx <= 0.65) {
          centerSum += luma;
          centerCount++;
        }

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
      cornerMeanLuma: cornerSum / Math.max(1, cornerCount),
      centerMeanLuma: centerSum / Math.max(1, centerCount),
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

async function ensurePanelExpanded(
  page: Page,
  panelTestId: string,
  childTestId: string
): Promise<void> {
  const panel = page.getByTestId(panelTestId);
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeVisible();
  const child = page.getByTestId(childTestId);
  if (!(await child.isVisible())) {
    const header = panel.locator('button, [role="button"]').first();
    await header.click();
  }
  await expect(child).toBeVisible();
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

async function getOrderedCardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="photo-card-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("photo-card-", "")
    )
  );
}

/**
 * Installs a non-intrusive spy on `URL.createObjectURL` so Browser-mode downloads
 * (exported PNG/JPEG images or `.xmp` sidecar XML blobs) can be inspected directly.
 */
async function installBlobCaptureSpy(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __dkCapturedBlobs?: Blob[];
      __dkOrigCreateObjectURL?: typeof URL.createObjectURL;
    };
    w.__dkCapturedBlobs = [];
    if (!w.__dkOrigCreateObjectURL) {
      w.__dkOrigCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = ((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) {
          w.__dkCapturedBlobs = w.__dkCapturedBlobs ?? [];
          w.__dkCapturedBlobs.push(obj);
        }
        return w.__dkOrigCreateObjectURL!(obj);
      }) as typeof URL.createObjectURL;
    }
  });
}

async function readLastCapturedBlob(
  page: Page,
  asMode: "text" | "dataUrl"
): Promise<CapturedBlobSummary | null> {
  return page.evaluate(async (mode) => {
    const w = window as unknown as { __dkCapturedBlobs?: Blob[] };
    const blobs = w.__dkCapturedBlobs ?? [];
    if (blobs.length === 0) return null;
    const blob = blobs[blobs.length - 1];
    if (mode === "text") {
      const text = await blob.text();
      return { size: blob.size, type: blob.type, text, dataUrl: null };
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(new Error("FileReader failed on blob"));
      reader.readAsDataURL(blob);
    });
    return { size: blob.size, type: blob.type, text: null, dataUrl };
  }, asMode);
}

/**
 * Decodes two exported image Data URLs (plain vs watermarked at top-left) onto
 * 2D canvases and verifies visible pixel stamping in top-left while bottom-right
 * stays unchanged.
 */
async function compareExportedBlobCorners(
  page: Page,
  plainDataUrl: string,
  watermarkedDataUrl: string
): Promise<BlobRegionDiff> {
  return page.evaluate(
    async ({ plainUrl, wmUrl }) => {
      const loadImg = (src: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("Failed to decode exported blob"));
          img.src = src;
        });

      const [imgPlain, imgWm] = await Promise.all([
        loadImg(plainUrl),
        loadImg(wmUrl),
      ]);

      const width = imgPlain.naturalWidth;
      const height = imgPlain.naturalHeight;
      const sameDimensions =
        width === imgWm.naturalWidth && height === imgWm.naturalHeight;

      const c1 = document.createElement("canvas");
      c1.width = width;
      c1.height = height;
      const ctx1 = c1.getContext("2d", { willReadFrequently: true })!;
      ctx1.drawImage(imgPlain, 0, 0);
      const d1 = ctx1.getImageData(0, 0, width, height).data;

      const c2 = document.createElement("canvas");
      c2.width = imgWm.naturalWidth;
      c2.height = imgWm.naturalHeight;
      const ctx2 = c2.getContext("2d", { willReadFrequently: true })!;
      ctx2.drawImage(imgWm, 0, 0);
      const d2 = ctx2.getImageData(0, 0, width, height).data;

      // Top-left watermark target region: x in [0..45%], y in [0..28%]
      let topLeftChangedPixels = 0;
      let topLeftMaxDelta = 0;
      const tlMaxX = Math.floor(width * 0.45);
      const tlMaxY = Math.floor(height * 0.28);
      for (let y = 0; y < tlMaxY; y += 2) {
        for (let x = 0; x < tlMaxX; x += 2) {
          const i = (y * width + x) * 4;
          const delta = Math.max(
            Math.abs(d1[i] - d2[i]),
            Math.abs(d1[i + 1] - d2[i + 1]),
            Math.abs(d1[i + 2] - d2[i + 2])
          );
          if (delta > topLeftMaxDelta) topLeftMaxDelta = delta;
          if (delta >= 15) topLeftChangedPixels++;
        }
      }

      // Opposite bottom-right region: x in [62..100%], y in [75..100%]
      let brSum = 0;
      let brCount = 0;
      const brMinX = Math.floor(width * 0.62);
      const brMinY = Math.floor(height * 0.75);
      for (let y = brMinY; y < height; y += 2) {
        for (let x = brMinX; x < width; x += 2) {
          const i = (y * width + x) * 4;
          brSum +=
            (Math.abs(d1[i] - d2[i]) +
              Math.abs(d1[i + 1] - d2[i + 1]) +
              Math.abs(d1[i + 2] - d2[i + 2])) /
            3;
          brCount++;
        }
      }

      return {
        width,
        height,
        sameDimensions,
        topLeftChangedPixels,
        topLeftMaxDelta,
        bottomRightMeanDelta: brSum / Math.max(1, brCount),
      };
    },
    { plainUrl: plainDataUrl, wmUrl: watermarkedDataUrl }
  );
}

test.describe("DarkKnight Sprint 06 — Pro Studio Organization & Finishing E2E Suite", () => {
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

  test("AC-6.4: Survey View (N & Button), Candidate Dismissal (×), Direct Rating/Flagging & Non-Destructive Catalog", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const totalCount = ids.length;
    expect(totalCount).toBeGreaterThanOrEqual(6);

    // Multi-select 3 finalist candidates (ids[0]..ids[2])
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page
      .getByTestId(`photo-card-${ids[2]}`)
      .click({ modifiers: ["Shift"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "3 selected"
    );

    // Press 'N' -> enters Survey View with 3 finalist cards
    await page.keyboard.press("n");
    const surveyStage = page.getByTestId("library-survey");
    await expect(surveyStage).toBeVisible();
    await expect(page.getByTestId("survey-count")).toContainText("3");
    await expect(page.locator('[data-testid^="survey-card-"]')).toHaveCount(3);
    await expect(page.getByTestId(`survey-card-${ids[0]}`)).toBeVisible();
    await expect(page.getByTestId(`survey-card-${ids[1]}`)).toBeVisible();
    await expect(page.getByTestId(`survey-card-${ids[2]}`)).toBeVisible();

    // Dismiss runner-up #1 (ids[1]) -> 2 finalists remain
    await page.getByTestId(`btn-survey-dismiss-${ids[1]}`).click();
    await expect(page.getByTestId(`survey-card-${ids[1]}`)).toHaveCount(0);
    await expect(page.locator('[data-testid^="survey-card-"]')).toHaveCount(2);
    await expect(page.getByTestId("survey-count")).toContainText("2");

    // Dismiss runner-up #2 (ids[2]) -> 1 sole winner (ids[0]) remains
    await page.getByTestId(`btn-survey-dismiss-${ids[2]}`).click();
    await expect(page.getByTestId(`survey-card-${ids[2]}`)).toHaveCount(0);
    await expect(page.locator('[data-testid^="survey-card-"]')).toHaveCount(1);
    await expect(page.getByTestId("survey-count")).toContainText("1");
    await expect(page.getByTestId(`survey-card-${ids[0]}`)).toBeVisible();

    // Rate (5) and Pick (P) the winning finalist directly inside Survey View
    await page.getByTestId(`survey-card-${ids[0]}`).click();
    await page.keyboard.press("5");
    await page.keyboard.press("p");

    // Return to Grid ('G') -> dismissed photos MUST still exist and remain unrejected
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalCount
    );
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-rating",
      "5"
    );
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-flag",
      "pick"
    );
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toHaveAttribute(
      "data-flag",
      "none"
    );
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute(
      "data-flag",
      "none"
    );

    // FilterBar button btn-view-survey also launches Survey View cleanly
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page
      .getByTestId(`photo-card-${ids[1]}`)
      .click({ modifiers: ["Control"] });
    await page.getByTestId("btn-view-survey").click();
    await expect(surveyStage).toBeVisible();
    await expect(page.locator('[data-testid^="survey-card-"]')).toHaveCount(2);
    await expect(page.getByTestId("survey-count")).toContainText("2");

    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
  });

  test("AC-6.5: Keywording Panel, Autocomplete Suggestions, Sidebar Tag Filtering, Removal & Reload Persistence", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const totalCount = ids.length;
    expect(totalCount).toBeGreaterThanOrEqual(6);

    // Select photo 0 and verify Keywording panel in Library Inspector
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await expect(page.getByTestId("panel-keywords")).toBeVisible();
    const keywordInput = page.getByTestId("keyword-input");
    await expect(keywordInput).toBeVisible();

    // Add comma-separated keywords via Enter
    await keywordInput.fill("portrait, studio");
    await keywordInput.press("Enter");

    await expect(page.getByTestId("keyword-pill-portrait")).toBeVisible();
    await expect(page.getByTestId("keyword-pill-studio")).toBeVisible();

    // Sidebar Keywords section displays both tags
    await expect(page.getByTestId("panel-sidebar-keywords")).toBeVisible();
    await expect(page.getByTestId("sidebar-keyword-portrait")).toBeVisible();
    await expect(page.getByTestId("sidebar-keyword-studio")).toBeVisible();

    // Reload page -> keywords persist cleanly on photo 0 & in sidebar
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await expect(page.getByTestId("keyword-pill-portrait")).toBeVisible();
    await expect(page.getByTestId("keyword-pill-studio")).toBeVisible();
    await expect(page.getByTestId("sidebar-keyword-portrait")).toBeVisible();

    // Autocomplete suggestion on a second photo (ids[1])
    await page.getByTestId(`photo-card-${ids[1]}`).click();
    await expect(page.getByTestId("keyword-pill-portrait")).toHaveCount(0);
    await page.getByTestId("keyword-input").fill("port");
    await expect(page.getByTestId("keyword-suggestion-portrait")).toBeVisible();
    await page.getByTestId("keyword-suggestion-portrait").click();
    await expect(page.getByTestId("keyword-pill-portrait")).toBeVisible();

    // Click-to-filter by sidebar keyword "portrait" -> filters Grid to 2 tagged photos
    await page.getByTestId("sidebar-keyword-portrait").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(2);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toBeVisible();
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toBeVisible();
    await expect(page.getByTestId("photo-count")).toContainText(
      `Showing 2 of ${totalCount} photos`
    );

    // Click-to-filter by "studio" -> filters Grid to 1 photo (ids[0])
    await page.getByTestId("sidebar-keyword-studio").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(1);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toBeVisible();

    // Clear keyword filter -> restores all catalog photos
    const clearBtn = page.getByTestId("filter-clear");
    if (await clearBtn.isVisible()) {
      await clearBtn.click();
    } else {
      await page.getByTestId("sidebar-keyword-studio").click();
    }
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalCount
    );

    // Remove "studio" tag from photo 0 -> removes pill & prunes unused sidebar chip
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.getByTestId("btn-remove-keyword-studio").click();
    await expect(page.getByTestId("keyword-pill-studio")).toHaveCount(0);
    await expect(page.getByTestId("keyword-pill-portrait")).toBeVisible();
    await expect(page.getByTestId("sidebar-keyword-studio")).toHaveCount(0);

    // Reload confirms removal persisted while "portrait" stayed intact
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await expect(page.getByTestId("keyword-pill-studio")).toHaveCount(0);
    await expect(page.getByTestId("keyword-pill-portrait")).toBeVisible();
  });

  test("AC-6.6: Smart Collections — Starter Built-Ins, Custom Multi-Rule Builder, Dynamic Updates, Reload & Delete", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const totalCount = ids.length;
    expect(totalCount).toBeGreaterThanOrEqual(6);

    // Starter Smart Collections present in Left Sidebar with no delete buttons
    const smartPanel = page.getByTestId("panel-smart-collections");
    await expect(smartPanel).toBeVisible();

    const fiveStarPicks = page.getByTestId(
      "smart-collection-item-smart-5-star-picks"
    );
    const editedKeepers = page.getByTestId(
      "smart-collection-item-smart-edited-keepers"
    );
    const uneditedRaws = page.getByTestId(
      "smart-collection-item-smart-unedited-raws"
    );

    await expect(fiveStarPicks).toBeVisible();
    await expect(editedKeepers).toBeVisible();
    await expect(uneditedRaws).toBeVisible();
    await expect(
      page.getByTestId("btn-delete-smart-collection-smart-5-star-picks")
    ).toHaveCount(0);
    await expect(fiveStarPicks).toContainText("0");

    // Rating photo 0 as 5-Star Pick dynamically updates "5-Star Picks" count to 1
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("5");
    await page.keyboard.press("p");
    await expect(fiveStarPicks).toContainText("1");

    // Clicking "5-Star Picks" filters Grid to exact 1 matching photo
    await fiveStarPicks.click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(1);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toBeVisible();

    // Clear filter back to full catalog
    const clearBtn = page.getByTestId("filter-clear");
    if (await clearBtn.isVisible()) {
      await clearBtn.click();
    } else {
      await fiveStarPicks.click();
    }
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalCount
    );

    // Apply Blue color label (9) to photo 0 so 1 photo already matches "4+ Star Blue"
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("9");
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-color",
      "blue"
    );

    // Create custom Smart Collection "4+ Star Blue" (rating >= 4 AND colorLabel == blue)
    await page.getByTestId("btn-create-smart-collection").click();
    const modal = page.getByTestId("smart-collection-modal");
    await expect(modal).toBeVisible();

    await page.getByTestId("smart-name-input").fill("4+ Star Blue");
    await setFormControlValue(page.getByTestId("smart-match-mode"), "all");
    await setFormControlValue(page.getByTestId("smart-rule-field-0"), "rating");
    await setFormControlValue(page.getByTestId("smart-rule-op-0"), "gte");
    await setFormControlValue(page.getByTestId("smart-rule-value-0"), "4");

    await page.getByTestId("btn-add-smart-rule").click();
    await setFormControlValue(
      page.getByTestId("smart-rule-field-1"),
      "colorLabel"
    );
    await setFormControlValue(page.getByTestId("smart-rule-op-1"), "eq");
    await setFormControlValue(page.getByTestId("smart-rule-value-1"), "blue");

    // Live match count preview inside modal confirms 1 matching photo
    await expect(modal).toContainText(/1/);

    await page.getByTestId("btn-save-smart-collection").click();
    await expect(modal).toHaveCount(0);

    const customRow = page
      .locator('[data-testid^="smart-collection-item-"]')
      .filter({ hasText: "4+ Star Blue" });
    await expect(customRow).toBeVisible();
    await expect(customRow).toContainText("1");
    const customId = (await customRow.getAttribute("data-testid"))!.replace(
      "smart-collection-item-",
      ""
    );

    // Rate photo 1 as 4-Star + Blue -> custom Smart Collection dynamically updates to 2!
    await page.getByTestId(`photo-card-${ids[1]}`).click();
    await page.keyboard.press("4");
    await page.keyboard.press("9");
    await expect(customRow).toContainText("2");

    // Clicking custom Smart Collection filters Grid to exact 2 photos
    await customRow.getByText("4+ Star Blue").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(2);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toBeVisible();
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toBeVisible();

    // Reload -> custom Smart Collection & dynamic count 2 persist cleanly
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    const reloadedRow = page.getByTestId(`smart-collection-item-${customId}`);
    await expect(reloadedRow).toBeVisible();
    await expect(reloadedRow).toContainText("2");

    // Delete custom Smart Collection -> removes rule without deleting catalog photos
    await reloadedRow.hover();
    await page.getByTestId(`btn-delete-smart-collection-${customId}`).click();
    await expect(
      page.getByTestId(`smart-collection-item-${customId}`)
    ).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalCount
    );

    // Built-ins remain intact after reload
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(
      page.getByTestId(`smart-collection-item-${customId}`)
    ).toHaveCount(0);
    await expect(
      page.getByTestId("smart-collection-item-smart-5-star-picks")
    ).toBeVisible();
  });

  test("AC-6.7: XMP Sidecar Export & Import Round-Trip Restores Edits, Rating & Keywords", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const targetId = ids[0];

    // Tag, rate (5 stars), and develop (Exposure +1.50) photo 0
    await page.getByTestId(`photo-card-${targetId}`).click();
    await page.keyboard.press("5");
    await page.getByTestId("keyword-input").fill("archival");
    await page.getByTestId("keyword-input").press("Enter");
    await expect(page.getByTestId("keyword-pill-archival")).toBeVisible();
    // Blur text input so global 'D' shortcut is active
    await page.keyboard.press("Escape");

    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await setSliderAndCommit(page, "exposure", 1.5);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.50");

    // Return to Library Grid and export XMP sidecar while capturing generated XML blob
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${targetId}`).click();

    await installBlobCaptureSpy(page);
    await expect(page.getByTestId("btn-export-xmp")).toBeVisible();
    await page.getByTestId("btn-export-xmp").click();

    // Verify toast feedback or valid captured XMP XML packet
    await expect
      .poll(
        async () => {
          const captured = await readLastCapturedBlob(page, "text");
          if (captured?.text && /x:xmpmeta|rdf:RDF/i.test(captured.text)) {
            return captured.text;
          }
          const winXml = await page.evaluate(() => {
            const w = window as unknown as {
              __DARKKNIGHT_LAST_XMP__?: { xml?: string } | string;
            };
            if (typeof w.__DARKKNIGHT_LAST_XMP__ === "string") {
              return w.__DARKKNIGHT_LAST_XMP__;
            }
            return w.__DARKKNIGHT_LAST_XMP__?.xml ?? "";
          });
          return winXml;
        },
        {
          timeout: 5_000,
          message: "Expected Export XMP to generate a valid XMP XML packet",
        }
      )
      .toMatch(/x:xmpmeta|rdf:RDF/i);

    const exportedBlob = await readLastCapturedBlob(page, "text");
    const exportedXml =
      exportedBlob?.text ||
      (await page.evaluate(() => {
        const w = window as unknown as {
          __DARKKNIGHT_LAST_XMP__?: { xml?: string } | string;
        };
        return typeof w.__DARKKNIGHT_LAST_XMP__ === "string"
          ? w.__DARKKNIGHT_LAST_XMP__
          : (w.__DARKKNIGHT_LAST_XMP__?.xml ?? "");
      }));
    expect(exportedXml).toContain("archival");

    // Now clear rating (0), remove keyword "archival", and reset Develop edits
    await page.keyboard.press("0");
    await expect(page.getByTestId(`photo-card-${targetId}`)).toHaveAttribute(
      "data-rating",
      "0"
    );
    await page.getByTestId("btn-remove-keyword-archival").click();
    await expect(page.getByTestId("keyword-pill-archival")).toHaveCount(0);

    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await page.getByTestId("btn-reset-edits").click();
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");

    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${targetId}`).click();
    await expect(page.getByTestId(`photo-card-${targetId}`)).toHaveAttribute(
      "data-edited",
      "false"
    );

    // Import XMP sidecar (supports direct Browser re-import, file chooser, prompt, or modal)
    const dialogHandler = (dialog: { accept: (text?: string) => Promise<void> }) => {
      void dialog.accept(exportedXml);
    };
    page.on("dialog", dialogHandler);

    const fileChooserPromise = page
      .waitForEvent("filechooser", { timeout: 1_500 })
      .catch(() => null);

    await page.getByTestId("btn-import-xmp").click();
    const chooser = await fileChooserPromise;
    if (chooser) {
      const xmpBuffer = (
        globalThis as unknown as {
          Buffer: { from(data: string, encoding: string): never };
        }
      ).Buffer.from(exportedXml, "utf8");
      await chooser.setFiles({
        name: "sidecar.xmp",
        mimeType: "application/xml",
        buffer: xmpBuffer,
      });
    } else {
      const xmpTextarea = page.locator('[role="dialog"] textarea').first();
      if (await xmpTextarea.isVisible().catch(() => false)) {
        await xmpTextarea.fill(exportedXml);
        const submitBtn = page
          .locator('[role="dialog"] button[type="submit"], [role="dialog"] button')
          .filter({ hasText: /import|apply|save/i })
          .first();
        if (await submitBtn.isVisible().catch(() => false)) {
          await submitBtn.click();
        }
      }
    }
    page.off("dialog", dialogHandler);

    // Verify Rating (5), Keyword ("archival"), and Develop Edit (Exposure +1.50) all restored!
    await expect(page.getByTestId(`photo-card-${targetId}`)).toHaveAttribute(
      "data-rating",
      "5"
    );
    await expect(page.getByTestId("keyword-pill-archival")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${targetId}`)).toHaveAttribute(
      "data-edited",
      "true"
    );

    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.50");
  });

  test("AC-6.8: Optical Lens Corrections Panel (Distortion, CA, Defringe, Vignette), Pixel Shifts, Reset, Undo & Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const ids = await getOrderedCardIds(page);
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    expect(
      await page.getByTestId("develop-canvas").getAttribute("data-renderer")
    ).toBe("webgl2");

    const baseline = await sampleDevelopCanvas(page);

    // Expand Lens Corrections accordion and verify all 4 sliders, labels, and value readouts
    await ensurePanelExpanded(
      page,
      "panel-lens-corrections",
      "slider-lensDistortion"
    );
    for (const key of LENS_SLIDER_KEYS) {
      await expect(page.getByTestId(`slider-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-label-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-value-${key}`)).toBeVisible();
    }

    // 1. Optical Lens Vignette (+100) brightens corners noticeably more than center
    await setSliderAndCommit(page, "lensVignette", 100);
    await expect(page.getByTestId("slider-value-lensVignette")).toContainText(
      "100"
    );
    const afterLensVig = await sampleDevelopCanvas(page);
    const cornerGain = afterLensVig.cornerMeanLuma - baseline.cornerMeanLuma;
    const centerShift = Math.abs(
      afterLensVig.centerMeanLuma - baseline.centerMeanLuma
    );
    expect(
      cornerGain,
      `Expected lensVignette=+100 to brighten corners (gain=${cornerGain.toFixed(2)})`
    ).toBeGreaterThan(8);
    expect(cornerGain).toBeGreaterThan(centerShift + 4);

    // Double-click slider-label-lensVignette resets ONLY lensVignette
    await page.getByTestId("slider-label-lensVignette").dblclick();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-lensVignette")).toHaveValue("0");

    // 2. Radial Lens Distortion (+80) visibly warps canvas pixels
    await setSliderAndCommit(page, "lensDistortion", 80);
    await expect(page.getByTestId("slider-value-lensDistortion")).toContainText(
      "80"
    );
    const afterDistortion = await sampleDevelopCanvas(page);
    expect(
      compareSnapshots(baseline, afterDistortion).meanAbsDelta
    ).toBeGreaterThan(1.5);

    // 3. Radial Chromatic Aberration (+80) shifts R/B channels around edges
    await setSliderAndCommit(page, "lensChromaticAberration", 80);
    await expect(
      page.getByTestId("slider-value-lensChromaticAberration")
    ).toContainText("80");
    const afterCA = await sampleDevelopCanvas(page);
    expect(
      compareSnapshots(afterDistortion, afterCA).maxPixelDelta
    ).toBeGreaterThanOrEqual(3);

    // 4. Undo / Redo on Lens slider commits
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(
      page.getByTestId("slider-lensChromaticAberration")
    ).toHaveValue("0");

    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    await expect(
      page.getByTestId("slider-lensChromaticAberration")
    ).toHaveValue("80");

    // 5. Persistence across full page reload
    await setSliderAndCommit(page, "lensVignette", 60);
    await page.waitForTimeout(300);

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await ensurePanelExpanded(
      page,
      "panel-lens-corrections",
      "slider-lensDistortion"
    );
    await expect(page.getByTestId("slider-lensDistortion")).toHaveValue("80");
    await expect(
      page.getByTestId("slider-lensChromaticAberration")
    ).toHaveValue("80");
    await expect(page.getByTestId("slider-lensVignette")).toHaveValue("60");

    // 6. Reset Lens button zeroes all 4 sliders & restores baseline canvas
    await page.getByTestId("btn-reset-lens").click();
    await waitFrames(page, 2);
    for (const key of LENS_SLIDER_KEYS) {
      await expect(page.getByTestId(`slider-${key}`)).toHaveValue("0");
    }
    const afterReset = await sampleDevelopCanvas(page);
    expect(compareSnapshots(baseline, afterReset).meanAbsDelta).toBeLessThan(2);

    // 7. Purple/Magenta Defringe (+100) measurably suppresses magenta pixels on Neon Shibuya (ids[1])
    await page.getByTestId(`filmstrip-item-${ids[1]}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      ids[1]
    );
    await waitFrames(page, 2);
    const neonBase = await sampleDevelopCanvas(page);

    await setSliderAndCommit(page, "lensDefringe", 100);
    await expect(page.getByTestId("slider-value-lensDefringe")).toContainText(
      "100"
    );
    const neonDefringed = await sampleDevelopCanvas(page);
    const defringeDiff = compareSnapshots(neonBase, neonDefringed);
    expect(defringeDiff.meanAbsDelta).toBeGreaterThan(0.2);
    expect(defringeDiff.maxPixelDelta).toBeGreaterThanOrEqual(4);

    await page.getByTestId("btn-reset-lens").click();
    await expect(page.getByTestId("slider-lensDefringe")).toHaveValue("0");
  });

  test("AC-6.9: Export Watermark Controls (Text, Opacity, Font Size, 3×3 Grid, Live Preview & Exported Blob Stamping)", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    await page.getByTestId(`photo-card-${ids[0]}`).click();

    await installBlobCaptureSpy(page);

    // 1. Export baseline UNWATERMARKED PNG blob for exact pixel comparison
    await page.getByTestId("btn-open-export").click();
    const modal = page.getByTestId("export-modal");
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("export-watermark-section")).toBeVisible();
    await expect(
      page.getByTestId("export-watermark-toggle")
    ).not.toBeChecked();

    await page.getByTestId("export-format-png").click();
    await page.getByTestId("btn-confirm-export").click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();

    const plainBlob = await readLastCapturedBlob(page, "dataUrl");
    expect(plainBlob, "Expected plain PNG export blob").not.toBeNull();
    expect(plainBlob!.size).toBeGreaterThan(1000);
    expect(plainBlob!.dataUrl).toBeTruthy();

    // 2. Re-open Export Modal, enable Watermark, configure Text/Opacity/FontSize & 9-Grid
    await page.getByTestId("btn-open-export").click();
    await expect(modal).toBeVisible();
    await page.getByTestId("export-format-png").click();

    await page.getByTestId("export-watermark-toggle").check();
    await expect(page.getByTestId("export-watermark-toggle")).toBeChecked();

    const textInput = page.getByTestId("export-watermark-text");
    const opacitySlider = page.getByTestId("export-watermark-opacity");
    const fontSizeSlider = page.getByTestId("export-watermark-fontsize");
    const previewBox = page.getByTestId("watermark-preview-box");

    await expect(textInput).toBeVisible();
    await expect(opacitySlider).toBeVisible();
    await expect(fontSizeSlider).toBeVisible();
    await expect(previewBox).toBeVisible();

    // Verify all 9 anchor buttons in the 3x3 position grid render
    for (const pos of WATERMARK_POSITIONS) {
      await expect(page.getByTestId(`watermark-pos-${pos}`)).toBeVisible();
    }

    await textInput.fill("© Studio Test");
    await opacitySlider.fill("100");
    await fontSizeSlider.fill("64");
    await page.getByTestId("watermark-pos-bottom-right").click();
    await page.getByTestId("watermark-pos-top-left").click();

    // Live preview box displays updated watermark text
    await expect(previewBox).toContainText("© Studio Test");

    // 3. Confirm watermarked PNG export and verify pixel stamping on real exported Blob
    await page.getByTestId("btn-confirm-export").click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();

    const wmBlob = await readLastCapturedBlob(page, "dataUrl");
    expect(wmBlob, "Expected watermarked PNG export blob").not.toBeNull();
    expect(wmBlob!.size).toBeGreaterThan(1000);
    expect(wmBlob!.dataUrl).toBeTruthy();

    const cornerDiff = await compareExportedBlobCorners(
      page,
      plainBlob!.dataUrl!,
      wmBlob!.dataUrl!
    );
    expect(cornerDiff.sameDimensions).toBe(true);
    expect(cornerDiff.width).toBeGreaterThan(100);
    expect(cornerDiff.height).toBeGreaterThan(100);
    expect(
      cornerDiff.topLeftChangedPixels,
      `Expected visible watermark pixels stamped into top-left corner (changed=${cornerDiff.topLeftChangedPixels}, maxDelta=${cornerDiff.topLeftMaxDelta})`
    ).toBeGreaterThanOrEqual(20);
    expect(cornerDiff.topLeftMaxDelta).toBeGreaterThanOrEqual(25);
    expect(
      cornerDiff.bottomRightMeanDelta,
      `Expected opposite bottom-right corner to remain untouched (delta=${cornerDiff.bottomRightMeanDelta.toFixed(2)})`
    ).toBeLessThan(1);
  });

  test("AC-6.10: Sprint 6 Keyboard Shortcut (N — Survey View) Documented in Shortcuts Modal (?)", async ({
    page,
  }) => {
    await page.keyboard.press("?");
    const modal = page.getByTestId("shortcuts-modal");
    await expect(modal).toBeVisible();

    await expect(modal).toContainText(/Survey/i);

    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  });
});
