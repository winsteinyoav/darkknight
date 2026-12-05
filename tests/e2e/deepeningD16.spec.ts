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

function toNodeBuffer(text: string): never {
  return (
    globalThis as unknown as {
      Buffer: { from(input: string, encoding: string): never };
    }
  ).Buffer.from(text, "utf-8");
}

/**
 * Generates a valid Adobe .cube 3D LUT (17^3 Red-fastest) applying a distinct warm amber film tint.
 */
function buildSyntheticWarmCubeLut(size = 17): string {
  const lines: string[] = [
    `TITLE "DarkKnight QA Warm ${size}"`,
    `LUT_3D_SIZE ${size}`,
    "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0",
  ];
  const denom = Math.max(1, size - 1);
  for (let bi = 0; bi < size; bi++) {
    const b = bi / denom;
    for (let gi = 0; gi < size; gi++) {
      const g = gi / denom;
      for (let ri = 0; ri < size; ri++) {
        const r = ri / denom;
        const rOut = Math.min(1, r * 1.12 + 0.04);
        const gOut = Math.min(1, g * 1.02);
        const bOut = Math.max(0, b * 0.78);
        lines.push(
          `${rOut.toFixed(6)} ${gOut.toFixed(6)} ${bOut.toFixed(6)}`
        );
      }
    }
  }
  return `${lines.join("\n")}\n`;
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

async function installBlobCaptureSpy(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __DK_D16_BLOBS__?: Blob[];
      __DK_D16_SPY__?: boolean;
    };
    w.__DK_D16_BLOBS__ = [];
    if (w.__DK_D16_SPY__) return;
    w.__DK_D16_SPY__ = true;
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) {
        w.__DK_D16_BLOBS__ = w.__DK_D16_BLOBS__ || [];
        w.__DK_D16_BLOBS__.push(obj);
      }
      return origCreateObjectURL(obj);
    };
  });
}

async function readLastCapturedBlobText(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const w = window as unknown as { __DK_D16_BLOBS__?: Blob[] };
    const list = w.__DK_D16_BLOBS__ ?? [];
    if (list.length === 0) return null;
    return await list[list.length - 1].text();
  });
}

test.describe("DarkKnight Deepening Sprint D16 (v0.26.0) — 3D LUT Engine, IPTC Batch Metadata, Gallery Borders & Lights Out E2E Suite", () => {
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

  test("AC-D16.1: True 3D LUT Engine (TEXTURE_3D), Built-Ins, 0% Identity, .cube Export/Import & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    await ensureAccordionOpen(page, "panel-lut3d", "select-lut3d-builtin");

    const lutSelect = page.getByTestId("select-lut3d-builtin");
    const intensitySlider = page.getByTestId("slider-lut3d-intensity");

    // 1. Select Kodak 2383 built-in 3D LUT -> measurable canvas color transform
    await lutSelect.selectOption("lut-kodak-2383");
    await waitFrames(page, 3);

    const kodakSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, kodakSnap).meanAbsDelta,
      "Expected Kodak 2383 3D LUT to visibly transform develop-canvas (> 1.0)"
    ).toBeGreaterThan(1.0);

    // 2. Intensity = 0% restores exact identity (< 0.5 delta)
    await setSliderAndCommit(page, "slider-lut3d-intensity", 0);
    const zeroSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, zeroSnap).meanAbsDelta,
      "Expected 3D LUT at 0% intensity to match unmodified baseline (< 0.5)"
    ).toBeLessThan(0.5);

    // 3. Set intensity back to 100%, switch to Silver Oxide & verify reload persistence
    await setSliderAndCommit(page, "slider-lut3d-intensity", 100);
    await lutSelect.selectOption("lut-silver-oxide");
    await waitFrames(page, 3);

    const silverSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, silverSnap).meanAbsDelta
    ).toBeGreaterThan(2.0);

    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await ensureAccordionOpen(page, "panel-lut3d", "select-lut3d-builtin");
    await expect(page.getByTestId("select-lut3d-builtin")).toHaveValue(
      "lut-silver-oxide"
    );
    await expect(intensitySlider).toHaveValue("100");

    // 4. Export current grade as genuine LUT_3D_SIZE 17 .cube file
    await installBlobCaptureSpy(page);
    await page.getByTestId("btn-export-cube-lut").click();
    await expect
      .poll(
        async () => {
          const cubeText = await readLastCapturedBlobText(page);
          return (
            cubeText !== null &&
            /LUT_3D_SIZE\s+17/i.test(cubeText) &&
            cubeText.split(/\r?\n/).length > 4900
          );
        },
        {
          timeout: 8_000,
          message: "Expected btn-export-cube-lut to generate a valid 17^3 .cube file",
        }
      )
      .toBe(true);

    // 5. Import a custom synthetic 17^3 .cube file cleanly via input-import-cube-lut
    const syntheticCube = buildSyntheticWarmCubeLut(17);
    const cubeInput = page.getByTestId("input-import-cube-lut");
    await expect(cubeInput).toBeAttached();
    await cubeInput.setInputFiles({
      name: "qa-warm-17.cube",
      mimeType: "text/plain",
      buffer: toNodeBuffer(syntheticCube),
    });
    await waitFrames(page, 3);

    const customLutSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, customLutSnap).meanAbsDelta,
      "Expected imported custom 17^3 .cube LUT to transform develop-canvas"
    ).toBeGreaterThan(1.0);

    // Reset 3D LUT restores baseline cleanly
    await page.getByTestId("btn-reset-lut3d").click();
    await waitFrames(page, 3);
    const resetSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(compareSnapshots(baseSnap, resetSnap).meanAbsDelta).toBeLessThan(
      1.5
    );
  });

  test("AC-D16.2: IPTC Metadata Single-Photo Save, Reload Persistence & Multi-Photo Batch Apply", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Select demo-01-golden-alps, fill all 4 IPTC fields & save
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await ensureAccordionOpen(page, "panel-iptc-metadata", "input-iptc-title");

    await page.getByTestId("input-iptc-title").fill("Golden Pacific Cliffs");
    await page
      .getByTestId("input-iptc-caption")
      .fill("Shot on EOS R50 at sunset");
    await page.getByTestId("input-iptc-creator").fill("DarkKnight Studio");
    await page.getByTestId("input-iptc-copyright").fill("© 2026 DarkKnight");
    await page.getByTestId("btn-save-iptc").click();
    await page.waitForTimeout(350);

    // 2. Reload -> verify all 4 IPTC fields persisted cleanly
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await ensureAccordionOpen(page, "panel-iptc-metadata", "input-iptc-title");

    await expect(page.getByTestId("input-iptc-title")).toHaveValue(
      "Golden Pacific Cliffs"
    );
    await expect(page.getByTestId("input-iptc-caption")).toHaveValue(
      "Shot on EOS R50 at sunset"
    );
    await expect(page.getByTestId("input-iptc-creator")).toHaveValue(
      "DarkKnight Studio"
    );
    await expect(page.getByTestId("input-iptc-copyright")).toHaveValue(
      "© 2026 DarkKnight"
    );

    // 3. Multi-select photo 1 + photo 2, update Copyright & batch-apply
    await page.getByTestId("photo-card-demo-01-golden-alps").click();
    await page
      .getByTestId("photo-card-demo-02-neon-shibuya")
      .click({ modifiers: ["Control"] });
    await expect(page.getByTestId("selection-count")).toContainText(
      "2 selected"
    );

    await page.getByTestId("input-iptc-copyright").fill("© 2026 Batch Rights");
    const batchBtn = page.getByTestId("btn-apply-iptc-batch");
    await expect(batchBtn).toBeVisible();
    await expect(batchBtn).toBeEnabled();
    await batchBtn.click();
    await page.waitForTimeout(300);

    // 4. Select photo 2 alone -> verify batch-applied Copyright persisted on photo 2!
    await page.getByTestId("photo-card-demo-02-neon-shibuya").click();
    await ensureAccordionOpen(
      page,
      "panel-iptc-metadata",
      "input-iptc-copyright"
    );
    await expect(page.getByTestId("input-iptc-copyright")).toHaveValue(
      "© 2026 Batch Rights"
    );
  });

  test("AC-D16.3: Fine-Art Gallery Border & EXIF Mat Frame Export", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    await page.getByTestId("photo-card-demo-05-atrium-geometry").click();
    await page.getByTestId("btn-open-export").click();

    const modal = page.getByTestId("export-modal");
    await expect(modal).toBeVisible();

    const borderSection = page.getByTestId("export-border-section");
    await borderSection.scrollIntoViewIfNeeded();
    await expect(borderSection).toBeVisible();

    const styleSelect = page.getByTestId("select-export-border-style");
    await styleSelect.selectOption("exifMat");
    await expect(styleSelect).toHaveValue("exifMat");

    const widthSlider = page.getByTestId("slider-export-border-width");
    await expect(widthSlider).toBeVisible();
    await widthSlider.fill("8");
    await expect(
      page.getByTestId("slider-value-export-border-width")
    ).toContainText("8");

    const submitBtn = page
      .locator(
        '[data-testid="btn-confirm-export"], [data-testid="btn-export-submit"]'
      )
      .first();
    await submitBtn.click();

    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId("export-toast")).toBeVisible();
  });

  test("AC-D16.4: Pro Darkroom Lights Out Mode (L / Shift+L / Escape / Button) & Live Develop Scrubbing", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const appShell = page.getByTestId("app-shell");
    await expect(appShell).toHaveAttribute("data-lights-out", "normal");

    // 1. Press 'l' cycles normal -> dimmed -> black -> normal
    await page.keyboard.press("l");
    await expect(appShell).toHaveAttribute("data-lights-out", "dimmed");

    await page.keyboard.press("l");
    await expect(appShell).toHaveAttribute("data-lights-out", "black");

    await page.keyboard.press("l");
    await expect(appShell).toHaveAttribute("data-lights-out", "normal");

    // 2. Shift+L cycles backward to "black"; Escape returns cleanly to "normal"
    await page.keyboard.press("Shift+L");
    await expect(appShell).toHaveAttribute("data-lights-out", "black");

    await page.keyboard.press("Escape");
    await expect(appShell).toHaveAttribute("data-lights-out", "normal");

    // 3. Click btn-lights-out -> "dimmed", scrub exposure while dimmed & navigate with ArrowRight
    const lightsOutBtn = page.getByTestId("btn-lights-out");
    await expect(lightsOutBtn).toBeVisible();
    await lightsOutBtn.click();
    await expect(appShell).toHaveAttribute("data-lights-out", "dimmed");

    const beforeScrubSnap = await sampleCanvasByTestId(page, "develop-canvas");
    await setSliderAndCommit(page, "slider-exposure", 1.2);
    const afterScrubSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      afterScrubSnap.meanLuma,
      "Expected Develop exposure scrub to brighten canvas while in Lights Out dimmed mode"
    ).toBeGreaterThan(beforeScrubSnap.meanLuma + 15);

    // Blur slider input so ArrowRight navigates cleanly to the next photo while dimmed
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await page.keyboard.press("ArrowRight");
    await waitForDevelopReady(page);
    await expect(
      page.getByTestId("filmstrip-item-demo-02-neon-shibuya")
    ).toHaveAttribute("data-selected", "true");
    await expect(appShell).toHaveAttribute("data-lights-out", "dimmed");
  });
});
