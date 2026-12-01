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
  maxChannelDiff: number;
  meanChannelDiff: number;
  meanNeighborDiff: number;
  nonZeroPixels: number;
  samples: CanvasSamplePoint[];
}

interface BandStats {
  meanR: number;
  meanG: number;
  meanB: number;
  meanRB: number;
  count: number;
}

/**
 * Samples a deterministic 64x64 grid of RGB pixels plus adjacent-pixel luminance variance
 * from `develop-canvas`. Because coordinates are deterministic for a given canvas size,
 * two snapshots can be compared pixel-for-pixel across shadow/highlight masks or deltas.
 */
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
    let sumChannelDiff = 0;
    let maxChannelDiff = 0;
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

        const diff = Math.max(
          Math.abs(r - g),
          Math.abs(g - b),
          Math.abs(r - b)
        );
        sumChannelDiff += diff;
        if (diff > maxChannelDiff) maxChannelDiff = diff;
        if (r > 0 || g > 0 || b > 0) nonZeroPixels++;

        // Adjacent 1px right & down luminance delta measures high-frequency texture/grain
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
      maxChannelDiff,
      meanChannelDiff: sumChannelDiff / n,
      meanNeighborDiff: sumNeighborDiff / Math.max(1, neighborPairs),
      nonZeroPixels,
      samples,
    };
  });
}

/**
 * Evaluates RGB channel averages on `target` using pixel indices whose `baseline` luma
 * falls inside [minLuma, maxLuma]. Locking indices to the baseline guarantees we compare
 * the exact same image regions before and after split-toning.
 */
function measureLumaBand(
  baseline: DevelopCanvasSnapshot,
  target: DevelopCanvasSnapshot,
  minLuma: number,
  maxLuma: number
): BandStats {
  const len = Math.min(baseline.samples.length, target.samples.length);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (let i = 0; i < len; i++) {
    const baseLuma = baseline.samples[i].luma;
    if (baseLuma >= minLuma && baseLuma <= maxLuma) {
      const p = target.samples[i];
      sumR += p.r;
      sumG += p.g;
      sumB += p.b;
      count++;
    }
  }

  const denom = Math.max(1, count);
  const meanR = sumR / denom;
  const meanG = sumG / denom;
  const meanB = sumB / denom;
  return {
    meanR,
    meanG,
    meanB,
    meanRB: meanR - meanB,
    count,
  };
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

async function getCardNameById(page: Page, photoId: string): Promise<string> {
  const raw = await page
    .getByTestId(`photo-card-${photoId}`)
    .locator(".photo-card-name")
    .textContent();
  return (raw ?? "").trim();
}

test.describe("DarkKnight Sprint 04 — Studio & RAW Workflow E2E Suite", () => {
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

  test("AC-4.4: Collections CRUD, Adding Selected Photos, Filtering, Badge Counts, Reload Persistence & Safe Delete", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    const totalCount = ids.length;
    expect(totalCount).toBeGreaterThanOrEqual(6);

    // Collections panel visible in Library Left Sidebar
    const collectionsPanel = page.getByTestId("panel-collections");
    await expect(collectionsPanel).toBeVisible();

    // Create a new collection "Portfolio Selects"
    await page.getByTestId("btn-create-collection").click();
    await expect(page.getByTestId("collection-name-input")).toBeVisible();
    await page.getByTestId("collection-name-input").fill("Portfolio Selects");
    await page.getByTestId("btn-save-collection").click();

    const collectionRow = page
      .locator('[data-testid^="collection-item-"]')
      .filter({ hasText: "Portfolio Selects" });
    await expect(collectionRow).toBeVisible();
    await expect(collectionRow).toContainText("0");

    const rowTestId = (await collectionRow.getAttribute("data-testid"))!;
    const collectionId = rowTestId.replace("collection-item-", "");
    expect(collectionId.length).toBeGreaterThan(0);

    // Persists across full page reload with count 0
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    const persistedRow = page.getByTestId(`collection-item-${collectionId}`);
    await expect(persistedRow).toBeVisible();
    await expect(persistedRow).toContainText("Portfolio Selects");
    await expect(persistedRow).toContainText("0");

    // Multi-select 2 photos and add them to "Portfolio Selects"
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page
      .getByTestId(`photo-card-${ids[1]}`)
      .click({ modifiers: ["Control"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "2 selected"
    );

    await persistedRow.hover();
    await page.getByTestId(`btn-add-to-collection-${collectionId}`).click();
    await expect(persistedRow).toContainText("2");

    // Clicking the collection filters Library Grid & Filmstrip to only those 2 photos
    await persistedRow.getByText("Portfolio Selects").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(2);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toBeVisible();
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toBeVisible();
    await expect(page.locator('[data-testid^="filmstrip-item-"]')).toHaveCount(
      2
    );
    await expect(page.getByTestId("photo-count")).toContainText(
      `Showing 2 of ${totalCount} photos`
    );

    // Reload and confirm collection membership count & filtering persist
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    const reloadedRow = page.getByTestId(`collection-item-${collectionId}`);
    await expect(reloadedRow).toBeVisible();
    await expect(reloadedRow).toContainText("2");

    await reloadedRow.getByText("Portfolio Selects").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(2);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toBeVisible();
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toBeVisible();

    // Clicking the active collection again clears the filter and restores all catalog photos
    await reloadedRow.getByText("Portfolio Selects").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalCount
    );
    await expect(page.getByTestId("photo-count")).toContainText(
      `Showing ${totalCount} of ${totalCount} photos`
    );

    // Delete collection -> removes collection ONLY without deleting any photos from catalog
    await reloadedRow.hover();
    await page.getByTestId(`btn-delete-collection-${collectionId}`).click();
    await expect(
      page.getByTestId(`collection-item-${collectionId}`)
    ).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalCount
    );

    // Reload confirms collection stays deleted and all photos remain intact
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(
      page.getByTestId(`collection-item-${collectionId}`)
    ).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      totalCount
    );
  });

  test("AC-4.5: Virtual Copies (Ctrl+' & Inspector Button), VC Badge, Independent B&W Edits & Reload Persistence", async ({
    page,
  }) => {
    const initialIds = await getOrderedCardIds(page);
    const initialCount = initialIds.length;
    expect(initialCount).toBeGreaterThanOrEqual(6);

    const masterId = initialIds[0];
    await page.getByTestId(`photo-card-${masterId}`).click();
    await expect(page.getByTestId(`photo-card-${masterId}`)).toHaveAttribute(
      "data-selected",
      "true"
    );

    // Create Virtual Copy #1 via Ctrl+' keyboard shortcut
    await page.keyboard.press("Control+'");
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 1
    );
    await expect(page.getByTestId("photo-count")).toContainText(
      `Showing ${initialCount + 1} of ${initialCount + 1} photos`
    );

    const afterVc1Ids = await getOrderedCardIds(page);
    const vc1Id = afterVc1Ids.find((id) => !initialIds.includes(id));
    expect(vc1Id, "Expected a newly created Virtual Copy ID").toBeTruthy();

    // Virtual Copy displays folded-corner VC badge; master photo does NOT
    await expect(page.getByTestId(`virtual-copy-badge-${vc1Id!}`)).toBeVisible();
    await expect(
      page.getByTestId(`virtual-copy-badge-${masterId}`)
    ).toHaveCount(0);

    // Open Virtual Copy #1 in Develop and apply independent B&W + Exposure edits
    await page.getByTestId(`photo-card-${vc1Id!}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      vc1Id!
    );

    const vcBaseline = await sampleDevelopCanvas(page);
    expect(vcBaseline.maxChannelDiff).toBeGreaterThan(15);

    await setSliderAndCommit(page, "saturation", -100);
    await setSliderAndCommit(page, "exposure", 1.25);
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-100");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.25");

    const vcGrayscale = await sampleDevelopCanvas(page);
    expect(vcGrayscale.maxChannelDiff).toBeLessThanOrEqual(2);

    // Switch to Master photo via Filmstrip -> master MUST remain untouched & full color
    await page.getByTestId(`filmstrip-item-${masterId}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      masterId
    );
    await waitFrames(page, 2);

    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("0.00");
    const masterCanvas = await sampleDevelopCanvas(page);
    expect(masterCanvas.maxChannelDiff).toBeGreaterThan(15);

    // Return to Library Grid and verify edit badges + second Virtual Copy via Inspector button
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${vc1Id!}`)).toHaveAttribute(
      "data-edited",
      "true"
    );
    await expect(page.getByTestId(`photo-card-${masterId}`)).toHaveAttribute(
      "data-edited",
      "false"
    );

    // Create Virtual Copy #2 using Inspector button
    await page.getByTestId(`photo-card-${masterId}`).click();
    await expect(page.getByTestId("btn-create-virtual-copy")).toBeVisible();
    await page.getByTestId("btn-create-virtual-copy").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 2
    );

    const afterVc2Ids = await getOrderedCardIds(page);
    const vc2Id = afterVc2Ids.find((id) => !afterVc1Ids.includes(id));
    expect(vc2Id, "Expected a second Virtual Copy ID").toBeTruthy();
    await expect(page.getByTestId(`virtual-copy-badge-${vc2Id!}`)).toBeVisible();

    // Flush & reload -> Virtual Copies and their independent edits persist cleanly
    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 2
    );
    await expect(page.getByTestId(`virtual-copy-badge-${vc1Id!}`)).toBeVisible();
    await expect(page.getByTestId(`virtual-copy-badge-${vc2Id!}`)).toBeVisible();
    await expect(page.getByTestId(`photo-card-${vc1Id!}`)).toHaveAttribute(
      "data-edited",
      "true"
    );
    await expect(page.getByTestId(`photo-card-${masterId}`)).toHaveAttribute(
      "data-edited",
      "false"
    );

    // Confirm persisted B&W on VC1 and full color on Master inside Develop after reload
    await page.getByTestId(`photo-card-${vc1Id!}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("-100");
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+1.25");
    const vcReloaded = await sampleDevelopCanvas(page);
    expect(vcReloaded.maxChannelDiff).toBeLessThanOrEqual(2);

    await page.getByTestId(`filmstrip-item-${masterId}`).click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-photo-id",
      masterId
    );
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-value-saturation")).toHaveText("0");
    const masterReloaded = await sampleDevelopCanvas(page);
    expect(masterReloaded.maxChannelDiff).toBeGreaterThan(15);
  });

  test("AC-4.6: Multi-Select in Library Grid (Ctrl+Click, Shift+Click, Ctrl+A) & Batch Operations", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    expect(ids.length).toBeGreaterThanOrEqual(6);

    // Single selection hides selection-count pill
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await expect(page.getByTestId("selection-count")).toHaveCount(0);

    // Ctrl+Click adds second non-contiguous photo
    await page
      .getByTestId(`photo-card-${ids[2]}`)
      .click({ modifiers: ["Control"] });
    await expect(page.getByTestId("selection-count")).toBeVisible();
    await expect(page.getByTestId("selection-count")).toContainText(
      "2 selected"
    );
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toHaveAttribute(
      "data-selected",
      "false"
    );
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );

    // Ctrl+Click again toggles card OFF back to single selection
    await page
      .getByTestId(`photo-card-${ids[2]}`)
      .click({ modifiers: ["Control"] });
    await expect(page.getByTestId("selection-count")).toHaveCount(0);
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute(
      "data-selected",
      "false"
    );

    // Shift+Click selects contiguous range [ids[1]..ids[4]] (4 photos)
    await page.getByTestId(`photo-card-${ids[1]}`).click();
    await page
      .getByTestId(`photo-card-${ids[4]}`)
      .click({ modifiers: ["Shift"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "4 selected"
    );
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-selected",
      "false"
    );
    for (const idx of [1, 2, 3, 4]) {
      await expect(page.getByTestId(`photo-card-${ids[idx]}`)).toHaveAttribute(
        "data-selected",
        "true"
      );
    }
    await expect(page.getByTestId(`photo-card-${ids[5]}`)).toHaveAttribute(
      "data-selected",
      "false"
    );

    // Batch operation: add all 4 multi-selected photos to a collection in one click
    await page.getByTestId("btn-create-collection").click();
    await page.getByTestId("collection-name-input").fill("Batch Burst");
    await page.getByTestId("btn-save-collection").click();

    const burstRow = page
      .locator('[data-testid^="collection-item-"]')
      .filter({ hasText: "Batch Burst" });
    await expect(burstRow).toBeVisible();
    const burstId = (await burstRow.getAttribute("data-testid"))!.replace(
      "collection-item-",
      ""
    );
    await burstRow.hover();
    await page.getByTestId(`btn-add-to-collection-${burstId}`).click();
    await expect(burstRow).toContainText("4");

    // Ctrl+A selects all currently visible photos in Grid
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("Control+a");
    await expect(page.getByTestId("selection-count")).toContainText(
      `${ids.length} selected`
    );
    for (const id of ids) {
      await expect(page.getByTestId(`photo-card-${id}`)).toHaveAttribute(
        "data-selected",
        "true"
      );
    }

    // Ctrl+A respects active filters: filter to 2 Picked photos -> Ctrl+A selects 2
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("p");
    await page.getByTestId(`photo-card-${ids[1]}`).click();
    await page.keyboard.press("p");
    await page.getByTestId("filter-flag-pick").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(2);

    await page.keyboard.press("Control+a");
    await expect(page.getByTestId("selection-count")).toContainText(
      "2 selected"
    );

    // Clear filter and click a single card without modifiers -> returns to single selection
    await page.getByTestId("filter-clear").click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      ids.length
    );
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await expect(page.getByTestId("selection-count")).toHaveCount(0);
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-selected",
      "true"
    );
    await expect(page.getByTestId(`photo-card-${ids[1]}`)).toHaveAttribute(
      "data-selected",
      "false"
    );
  });

  test("AC-4.7: Side-by-Side Compare View (C), Locked Select vs Candidate Cycling, Swap, Make Select & Direct Culling", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    expect(ids.length).toBeGreaterThanOrEqual(6);

    const names: string[] = [];
    for (const id of ids) {
      names.push(await getCardNameById(page, id));
    }

    // Select photo 0 and press 'C' to open Compare View
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("c");

    const compareStage = page.getByTestId("library-compare");
    const selectPane = page.getByTestId("compare-select-pane");
    const candidatePane = page.getByTestId("compare-candidate-pane");

    await expect(compareStage).toBeVisible();
    await expect(selectPane).toBeVisible();
    await expect(candidatePane).toBeVisible();

    // Left Select pane = photo 0, Right Candidate pane = photo 1
    await expect(selectPane).toContainText(names[0]);
    await expect(selectPane).toContainText(/select/i);
    await expect(candidatePane).toContainText(names[1]);
    await expect(candidatePane).toContainText(/candidate/i);

    // ArrowRight advances ONLY Candidate while Select remains locked on photo 0
    await page.keyboard.press("ArrowRight");
    await expect(selectPane).toContainText(names[0]);
    await expect(candidatePane).toContainText(names[2]);

    // Prev/Next toolbar buttons cycle Candidate while Select stays locked
    await page.getByTestId("btn-compare-prev").click();
    await expect(selectPane).toContainText(names[0]);
    await expect(candidatePane).toContainText(names[1]);

    await page.getByTestId("btn-compare-next").click();
    await expect(selectPane).toContainText(names[0]);
    await expect(candidatePane).toContainText(names[2]);

    // Swap button swaps Select (photo 0) <-> Candidate (photo 2)
    await page.getByTestId("btn-compare-swap").click();
    await expect(selectPane).toContainText(names[2]);
    await expect(candidatePane).toContainText(names[0]);

    // Pressing 'P' in Compare View flags ONLY the Candidate (photo 0) as Pick
    await page.keyboard.press("p");

    // Advance Candidate to another photo and press 'X' to Reject it
    await page.keyboard.press("ArrowRight");
    const candidatePaneText = (await candidatePane.textContent()) ?? "";
    const rejectedIdx = names.findIndex((n) => candidatePaneText.includes(n));
    expect(rejectedIdx).toBeGreaterThanOrEqual(0);
    expect(rejectedIdx).not.toBe(0);
    expect(rejectedIdx).not.toBe(2);
    const rejectedId = ids[rejectedIdx];

    await page.keyboard.press("x");

    // Make Candidate Select promotes the active Candidate to the Select pane
    const promotedName = names[rejectedIdx];
    await page.getByTestId("btn-compare-make-select").click();
    await expect(selectPane).toContainText(promotedName);

    // Return to Grid ('G') and verify direct culling updated exact Candidate photos only
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${ids[0]}`)).toHaveAttribute(
      "data-flag",
      "pick"
    );
    await expect(page.getByTestId(`photo-card-${rejectedId}`)).toHaveAttribute(
      "data-flag",
      "reject"
    );
    // Photo 2 was locked as Select during culling and must remain unflagged
    await expect(page.getByTestId(`photo-card-${ids[2]}`)).toHaveAttribute(
      "data-flag",
      "none"
    );

    // Opening Compare View via FilterBar button also works cleanly
    await page.getByTestId("btn-view-compare").click();
    await expect(compareStage).toBeVisible();
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
  });

  test("AC-4.8: Batch Export Modal (Multi-Select Count, WebP/JPEG/PNG, Resize, Templates & Single-Photo Compatibility)", async ({
    page,
  }) => {
    const ids = await getOrderedCardIds(page);
    expect(ids.length).toBeGreaterThanOrEqual(6);

    const firstName = await getCardNameById(page, ids[0]);
    const firstStem = firstName.replace(/\.[^.]+$/, "");

    // Multi-select 3 photos (ids[0]..ids[2])
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page
      .getByTestId(`photo-card-${ids[2]}`)
      .click({ modifiers: ["Shift"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "3 selected"
    );

    // Open Batch Export Modal via Ctrl+Shift+E
    await page.keyboard.press("Control+Shift+E");
    const modal = page.getByTestId("export-modal");
    await expect(modal).toBeVisible();

    // Photo count badge reflects 3 selected photos
    await expect(page.getByTestId("export-photo-count")).toContainText(
      /3\s+(selected\s+)?photos?/i
    );

    // Format toggle: JPEG, PNG (disables quality), WebP (enables quality)
    const qualitySlider = page.getByTestId("export-quality-slider");
    await expect(page.getByTestId("export-format-jpeg")).toBeVisible();
    await expect(page.getByTestId("export-format-png")).toBeVisible();
    await expect(page.getByTestId("export-format-webp")).toBeVisible();

    await page.getByTestId("export-format-png").click();
    await expect(qualitySlider).toBeDisabled();
    await expect(page.getByTestId("export-filename-preview")).toContainText(
      /\.png$/i
    );

    await page.getByTestId("export-format-webp").click();
    await expect(qualitySlider).toBeEnabled();
    await qualitySlider.fill("85");
    await expect(qualitySlider).toHaveValue("85");
    await expect(page.getByTestId("export-filename-preview")).toContainText(
      /\.webp$/i
    );

    // Resize Longest Edge toggle + 1920px setting
    const resizeToggle = page.getByTestId("export-resize-toggle");
    await expect(resizeToggle).toBeVisible();
    await resizeToggle.check();
    await expect(resizeToggle).toBeChecked();

    const maxEdgeInput = page.getByTestId("export-max-edge-input");
    await expect(maxEdgeInput).toBeVisible();
    await expect(maxEdgeInput).toBeEnabled();
    await setFormControlValue(maxEdgeInput, "1920");
    await expect(maxEdgeInput).toHaveValue("1920");

    // Naming template live preview: {original}_{seq} -> <stem>_001.webp
    const templateInput = page.getByTestId("export-template-input");
    await expect(templateInput).toBeVisible();
    await templateInput.fill("{original}_{seq}");
    await expect(page.getByTestId("export-filename-preview")).toContainText(
      `${firstStem}_001.webp`
    );

    // Naming template with {date}_{seq}_{original} -> YYYYMMDD_001_<stem>.webp
    await templateInput.fill("{date}_{seq}_{original}");
    await expect(page.getByTestId("export-filename-preview")).toContainText(
      new RegExp(`\\d{8}_001_${firstStem}\\.webp`, "i")
    );

    // Confirm Batch Export -> modal closes and summary toast confirms 3 exported photos
    await page.getByTestId("btn-confirm-export").click();
    await expect(modal).toHaveCount(0);

    const toast = page.getByTestId("export-toast");
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(/3/);

    // Verify Single-Photo Sprint 1 AC-11 compatibility remains intact
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await expect(page.getByTestId("selection-count")).toHaveCount(0);

    await page.getByTestId("btn-open-export").click();
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("export-photo-count")).toContainText(
      /1\s+photo/i
    );
    await page.getByTestId("export-format-jpeg").click();
    await expect(page.getByTestId("export-filename-input")).toHaveValue(
      /\.jpg$/i
    );
    await page.getByTestId("btn-confirm-export").click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();
  });

  test("AC-4.9: Color Grading (Split Toning) & Detail/Grain Pixel Shifts, Reset, Undo/Redo & Persistence", async ({
    page,
  }) => {
    // 10+ SwiftShader software WebGL2 readbacks + full reload take ~32s
    test.setTimeout(60_000);
    const ids = await getOrderedCardIds(page);
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    expect(
      await page.getByTestId("develop-canvas").getAttribute("data-renderer")
    ).toBe("webgl2");

    // Capture baseline Develop canvas snapshot & confirm shadow/highlight regions exist
    const baseline = await sampleDevelopCanvas(page);
    const baseShadows = measureLumaBand(baseline, baseline, 15, 105);
    const baseHighlights = measureLumaBand(baseline, baseline, 150, 245);
    expect(
      baseShadows.count,
      "Expected measurable shadow pixels in baseline demo photo"
    ).toBeGreaterThanOrEqual(20);
    expect(
      baseHighlights.count,
      "Expected measurable highlight pixels in baseline demo photo"
    ).toBeGreaterThanOrEqual(20);

    // 1. Expand Color Grading panel and verify all 5 sliders & readouts
    await ensurePanelExpanded(
      page,
      "panel-color-grading",
      "slider-splitHighlightHue"
    );
    const gradingKeys = [
      "splitHighlightHue",
      "splitHighlightSat",
      "splitShadowHue",
      "splitShadowSat",
      "splitBalance",
    ] as const;
    for (const key of gradingKeys) {
      await expect(page.getByTestId(`slider-${key}`)).toBeVisible();
      await expect(page.getByTestId(`slider-value-${key}`)).toBeVisible();
    }

    // Apply warm amber Highlights (Hue 40, Sat 85) & cool blue Shadows (Hue 220, Sat 85)
    await setSliderAndCommit(page, "splitHighlightHue", 40);
    await setSliderAndCommit(page, "splitHighlightSat", 85);
    await setSliderAndCommit(page, "splitShadowHue", 220);
    await setSliderAndCommit(page, "splitShadowSat", 85);

    await expect(
      page.getByTestId("slider-value-splitHighlightHue")
    ).toContainText("40");
    await expect(
      page.getByTestId("slider-value-splitHighlightSat")
    ).toContainText("85");
    await expect(
      page.getByTestId("slider-value-splitShadowHue")
    ).toContainText("220");
    await expect(
      page.getByTestId("slider-value-splitShadowSat")
    ).toContainText("85");

    const afterGrading = await sampleDevelopCanvas(page);
    const gradedShadows = measureLumaBand(baseline, afterGrading, 15, 105);
    const gradedHighlights = measureLumaBand(baseline, afterGrading, 150, 245);

    // Bright regions must shift noticeably warmer (R - B increases)
    expect(
      gradedHighlights.meanRB,
      `Expected warm highlight tint (R-B > baseline ${baseHighlights.meanRB.toFixed(2)}, got ${gradedHighlights.meanRB.toFixed(2)})`
    ).toBeGreaterThan(baseHighlights.meanRB + 4);

    // Dark regions must shift noticeably cooler (R - B decreases / blue rises)
    expect(
      gradedShadows.meanRB,
      `Expected cool shadow tint (R-B < baseline ${baseShadows.meanRB.toFixed(2)}, got ${gradedShadows.meanRB.toFixed(2)})`
    ).toBeLessThan(baseShadows.meanRB - 4);

    // Split Balance shifts tonal balance between warm highlights and cool shadows
    await setSliderAndCommit(page, "splitBalance", 80);
    const warmBalanced = await sampleDevelopCanvas(page);
    await setSliderAndCommit(page, "splitBalance", -80);
    const coolBalanced = await sampleDevelopCanvas(page);
    expect(warmBalanced.meanR - warmBalanced.meanB).toBeGreaterThan(
      coolBalanced.meanR - coolBalanced.meanB + 2
    );

    // Undo / Redo on Color Grading slider commits
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-splitBalance")).toHaveValue("80");

    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-splitBalance")).toHaveValue("-80");

    // Reset Color Grading restores all 5 sliders & baseline pixels
    await page.getByTestId("btn-reset-grading").click();
    await waitFrames(page, 2);
    for (const key of gradingKeys) {
      await expect(page.getByTestId(`slider-${key}`)).toHaveValue("0");
    }
    const afterGradingReset = await sampleDevelopCanvas(page);
    expect(
      compareSnapshots(baseline, afterGradingReset).meanAbsDelta
    ).toBeLessThan(2);

    // 2. Expand Detail & Grain panel
    await ensurePanelExpanded(page, "panel-detail", "slider-sharpness");
    await expect(page.getByTestId("slider-sharpness")).toBeVisible();
    await expect(page.getByTestId("slider-value-sharpness")).toBeVisible();
    await expect(page.getByTestId("slider-grainAmount")).toBeVisible();
    await expect(page.getByTestId("slider-value-grainAmount")).toBeVisible();

    // Sharpness = 80 measurably alters canvas pixels
    await setSliderAndCommit(page, "sharpness", 80);
    await expect(page.getByTestId("slider-value-sharpness")).toContainText(
      "80"
    );
    const afterSharpness = await sampleDevelopCanvas(page);
    const sharpDiff = compareSnapshots(baseline, afterSharpness);
    expect(sharpDiff.meanAbsDelta).toBeGreaterThan(0.25);
    expect(sharpDiff.maxPixelDelta).toBeGreaterThanOrEqual(2);

    // Film Grain = 90 adds measurable high-frequency pixel variance
    await setSliderAndCommit(page, "grainAmount", 90);
    await expect(page.getByTestId("slider-value-grainAmount")).toContainText(
      "90"
    );
    const afterGrain = await sampleDevelopCanvas(page);
    expect(
      afterGrain.meanNeighborDiff,
      `Expected film grain to raise adjacent-pixel luminance variance (before=${afterSharpness.meanNeighborDiff.toFixed(2)}, after=${afterGrain.meanNeighborDiff.toFixed(2)})`
    ).toBeGreaterThan(afterSharpness.meanNeighborDiff + 3);
    expect(compareSnapshots(afterSharpness, afterGrain).meanAbsDelta).toBeGreaterThan(
      3
    );

    // Re-apply a shadow tint so BOTH Color Grading & Detail persist across reload
    await setSliderAndCommit(page, "splitShadowHue", 220);
    await setSliderAndCommit(page, "splitShadowSat", 70);
    await page.waitForTimeout(300);

    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${ids[0]}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await ensurePanelExpanded(
      page,
      "panel-color-grading",
      "slider-splitShadowHue"
    );
    await ensurePanelExpanded(page, "panel-detail", "slider-sharpness");
    await expect(page.getByTestId("slider-splitShadowHue")).toHaveValue("220");
    await expect(page.getByTestId("slider-splitShadowSat")).toHaveValue("70");
    await expect(page.getByTestId("slider-sharpness")).toHaveValue("80");
    await expect(page.getByTestId("slider-grainAmount")).toHaveValue("90");

    // Reset Detail & Reset Grading cleanly restore zeroed state and baseline canvas
    await page.getByTestId("btn-reset-detail").click();
    await expect(page.getByTestId("slider-sharpness")).toHaveValue("0");
    await expect(page.getByTestId("slider-grainAmount")).toHaveValue("0");

    await page.getByTestId("btn-reset-grading").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("slider-splitShadowHue")).toHaveValue("0");
    await expect(page.getByTestId("slider-splitShadowSat")).toHaveValue("0");

    const afterFullReset = await sampleDevelopCanvas(page);
    expect(
      compareSnapshots(baseline, afterFullReset).meanAbsDelta
    ).toBeLessThan(2);
    expect(
      Math.abs(afterFullReset.meanNeighborDiff - baseline.meanNeighborDiff)
    ).toBeLessThan(1.5);
  });

  test("AC-4.10: Sprint 4 Keyboard Shortcuts Documented in Shortcuts Modal (?)", async ({
    page,
  }) => {
    await page.keyboard.press("?");
    const modal = page.getByTestId("shortcuts-modal");
    await expect(modal).toBeVisible();

    await expect(modal).toContainText(/Compare/i);
    await expect(modal).toContainText(/Virtual Copy/i);
    await expect(modal).toContainText(/Select All/i);

    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  });
});
