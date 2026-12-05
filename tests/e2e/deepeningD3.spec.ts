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

async function expectHistoryEntry(page: Page, pattern: RegExp): Promise<void> {
  const historyBody = page.locator(".history-list-body");
  if (!(await historyBody.isVisible().catch(() => false))) {
    const historyHeader = page
      .locator(".accordion-header")
      .filter({ hasText: "History" })
      .first();
    if (await historyHeader.isVisible().catch(() => false)) {
      await historyHeader.click();
    }
  }
  await expect(historyBody).toBeVisible();
  await expect(
    page
      .locator('[data-testid^="history-item-"]')
      .filter({ hasText: pattern })
      .first()
  ).toBeVisible();
}

function attachErrorCollectors(page: Page): {
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
} {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];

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

  return { consoleErrors, pageErrors, failedRequests };
}

test.describe("DarkKnight Deepening Sprint D3 — HiDPI, 1024x680 Layout, Collapsible Panels, Focus A11y & Precision Sliders E2E Suite", () => {
  let consoleErrors: string[] = [];
  let pageErrors: string[] = [];
  let failedRequests: string[] = [];

  test.beforeEach(async ({ page }) => {
    const collectors = attachErrorCollectors(page);
    consoleErrors = collectors.consoleErrors;
    pageErrors = collectors.pageErrors;
    failedRequests = collectors.failedRequests;

    await page.goto("/");
    await page.evaluate(() => {
      window.localStorage.clear();
      window.localStorage.setItem(
        "dk_triage_auto_enhanced_v1",
        JSON.stringify(["demo-01-golden-alps"])
      );
    });
    await page.reload();
    await page.getByTestId("nav-library").click();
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

  test("AC-D3.1: HiDPI (deviceScaleFactor: 2) Crisp Canvas Backing Store on Histogram & Develop Canvas", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext({
      baseURL,
      deviceScaleFactor: 2,
      viewport: { width: 1440, height: 900 },
    });

    const hiDpiPage = await context.newPage();
    const collectors = attachErrorCollectors(hiDpiPage);

    try {
      await hiDpiPage.goto("/");
      await hiDpiPage.evaluate(() => window.localStorage.clear());
      await hiDpiPage.reload();
      await hiDpiPage.getByTestId("nav-library").click();
      await expect(hiDpiPage.getByTestId("library-grid")).toBeVisible();
      await expect(
        hiDpiPage.locator('[data-testid^="photo-card-"]').first()
      ).toBeVisible();

      await openDevelopForPhoto(hiDpiPage, "demo-01-golden-alps");
      await waitFrames(hiDpiPage, 3);

      const histCanvas = hiDpiPage.getByTestId("develop-histogram");
      const devCanvas = hiDpiPage.getByTestId("develop-canvas");
      await expect(histCanvas).toBeVisible();
      await expect(devCanvas).toBeVisible();

      // Both canvases advertise DPR=2 via data-dpr="2"
      await expect(histCanvas).toHaveAttribute("data-dpr", "2");
      await expect(devCanvas).toHaveAttribute("data-dpr", "2");

      // Physical backing-store pixel dimensions scale crisply for 2x HiDPI
      const metrics = await hiDpiPage.evaluate(() => {
        const hist = document.querySelector(
          '[data-testid="develop-histogram"]'
        ) as HTMLCanvasElement | null;
        const dev = document.querySelector(
          '[data-testid="develop-canvas"]'
        ) as HTMLCanvasElement | null;
        if (!hist || !dev) {
          throw new Error("Missing develop-histogram or develop-canvas");
        }
        const hRect = hist.getBoundingClientRect();
        const dRect = dev.getBoundingClientRect();
        return {
          dpr: window.devicePixelRatio,
          histW: hist.width,
          histH: hist.height,
          histCssW: hRect.width,
          histCssH: hRect.height,
          devW: dev.width,
          devH: dev.height,
          devCssW: dRect.width,
          devCssH: dRect.height,
        };
      });

      expect(metrics.dpr).toBe(2);
      expect(metrics.histCssW).toBeGreaterThan(100);
      expect(metrics.devCssW).toBeGreaterThan(200);

      const histRatio = metrics.histW / metrics.histCssW;
      const devRatio = metrics.devW / metrics.devCssW;

      expect(
        histRatio,
        `Expected HiDPI histogram backing ratio >= 1.9, got ${histRatio.toFixed(2)} (${metrics.histW}px / ${metrics.histCssW.toFixed(1)}px)`
      ).toBeGreaterThanOrEqual(1.9);
      expect(
        devRatio,
        `Expected HiDPI develop-canvas backing ratio >= 1.5, got ${devRatio.toFixed(2)} (${metrics.devW}px / ${metrics.devCssW.toFixed(1)}px)`
      ).toBeGreaterThanOrEqual(1.5);

      const snap = await sampleCanvasByTestId(hiDpiPage, "develop-canvas");
      expect(snap.nonZeroPixels).toBeGreaterThan(50);

      expect(
        collectors.consoleErrors,
        `Unexpected HiDPI console errors: ${collectors.consoleErrors.join(" | ")}`
      ).toEqual([]);
      expect(
        collectors.pageErrors,
        `Unexpected HiDPI page errors: ${collectors.pageErrors.join(" | ")}`
      ).toEqual([]);
      expect(
        collectors.failedRequests,
        `Unexpected HiDPI 4xx/5xx responses: ${collectors.failedRequests.join(" | ")}`
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("AC-D3.3: Zero-Overflow 1024x680 Minimum Desktop Viewport With Both Sidebars Open", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1024, height: 680 });
    await waitFrames(page, 2);

    // Check Library module has 0 horizontal overflow at 1024x680
    const libOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(
      libOverflow,
      `Expected 0px horizontal overflow in Library at 1024x680, got ${libOverflow}px`
    ).toBeLessThanOrEqual(0);

    // Enter Develop with BOTH sidebars expanded
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await waitFrames(page, 2);

    const appShell = page.getByTestId("app-shell");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "false");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");

    // Zero horizontal overflow on document AND bottom stage toolbar
    const devOverflow = await page.evaluate(() => {
      const toolbar = document.querySelector(".stage-bottom-toolbar");
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        toolbarOverflow: toolbar
          ? toolbar.scrollWidth - toolbar.clientWidth
          : 0,
      };
    });
    expect(
      devOverflow.docOverflow,
      `Expected 0px document horizontal overflow in Develop at 1024x680, got ${devOverflow.docOverflow}px`
    ).toBeLessThanOrEqual(0);
    expect(
      devOverflow.toolbarOverflow,
      `Expected 0px stage-bottom-toolbar overflow at 1024x680, got ${devOverflow.toolbarOverflow}px`
    ).toBeLessThanOrEqual(1);

    // Both btn-toggle-clipping and btn-open-export are visible, enabled, strictly inside [0,1024]x[0,680], and clickable
    const clipBtn = page.getByTestId("btn-toggle-clipping");
    const exportBtn = page.getByTestId("btn-open-export");
    await expect(clipBtn).toBeVisible();
    await expect(clipBtn).toBeEnabled();
    await expect(exportBtn).toBeVisible();
    await expect(exportBtn).toBeEnabled();

    const clipBox = await clipBtn.boundingBox();
    const exportBox = await exportBtn.boundingBox();
    expect(clipBox).not.toBeNull();
    expect(exportBox).not.toBeNull();

    for (const [label, box] of [
      ["btn-toggle-clipping", clipBox!],
      ["btn-open-export", exportBox!],
    ] as const) {
      expect(box.x, `${label} x >= 0`).toBeGreaterThanOrEqual(0);
      expect(box.y, `${label} y >= 0`).toBeGreaterThanOrEqual(0);
      expect(
        box.x + box.width,
        `${label} right edge <= 1024`
      ).toBeLessThanOrEqual(1024.5);
      expect(
        box.y + box.height,
        `${label} bottom edge <= 680`
      ).toBeLessThanOrEqual(680.5);
    }

    // Verify clean click interaction on both controls at 1024x680
    await clipBtn.click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-clipping",
      "true"
    );
    await clipBtn.click();
    await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
      "data-clipping",
      "false"
    );

    await exportBtn.click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("export-modal")).toHaveCount(0);
  });

  test("AC-D3.4: Pro Darkroom F7 / F8 / Tab / Shift+Tab Collapsible Panels, Edge Chevrons & Reload Persistence", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const appShell = page.getByTestId("app-shell");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "false");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");

    // 1. F7 collapses Left Panel; F8 collapses Right Panel
    await page.keyboard.press("F7");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "true");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");

    await page.keyboard.press("F8");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "true");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "true");

    // 2. Reload persistence via localStorage
    await page.reload();
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("app-shell")).toHaveAttribute(
      "data-left-collapsed",
      "true"
    );
    await expect(page.getByTestId("app-shell")).toHaveAttribute(
      "data-right-collapsed",
      "true"
    );

    // Return to Develop & click stage canvas so activeElement is NOT a button/input
    await openDevelopForPhoto(page, "demo-01-golden-alps");
    await page.getByTestId("develop-canvas").click();
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });

    // 3. Pressing Tab restores BOTH sidebars; pressing Tab again collapses BOTH
    await page.keyboard.press("Tab");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "false");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");

    await page.keyboard.press("Tab");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "true");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "true");

    // 4. Click edge chevrons (btn-toggle-left-panel & btn-toggle-right-panel) to expand both
    await page.getByTestId("btn-toggle-left-panel").click();
    await expect(appShell).toHaveAttribute("data-left-collapsed", "false");

    await page.getByTestId("btn-toggle-right-panel").click();
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");

    // 5. Shift+Tab toggles Solo Stage mode (data-solo-stage="true") and exits cleanly
    await page.getByTestId("develop-canvas").click();
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await page.keyboard.press("Shift+Tab");
    await expect(appShell).toHaveAttribute("data-solo-stage", "true");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "true");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "true");

    await page.keyboard.press("Shift+Tab");
    await expect(appShell).toHaveAttribute("data-solo-stage", "false");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "false");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");
  });

  test("AC-D3.5: Global :focus-visible Keyboard Accessibility & Native Tab Focus Guardrail", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const appShell = page.getByTestId("app-shell");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "false");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");

    // Focus nav-library and press Tab repeatedly across interactive header controls
    await page.getByTestId("nav-library").focus();

    const visitedTestIds: string[] = [];
    for (let step = 0; step < 5; step++) {
      await page.keyboard.press("Tab");

      const focusInfo = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) {
          return {
            tag: "BODY",
            testId: "",
            outlineStyle: "none",
            outlineWidthPx: 0,
            matchesFocusVisible: false,
          };
        }
        const style = window.getComputedStyle(el);
        return {
          tag: el.tagName,
          testId: el.getAttribute("data-testid") ?? "",
          outlineStyle: style.outlineStyle,
          outlineWidthPx: parseFloat(style.outlineWidth || "0"),
          matchesFocusVisible: el.matches(":focus-visible"),
        };
      });

      expect(
        focusInfo.tag,
        `Expected Tab step ${step + 1} to focus an interactive element, got BODY`
      ).not.toBe("BODY");
      expect(
        focusInfo.outlineStyle,
        `Expected visible :focus-visible outlineStyle !== "none" on ${focusInfo.testId || focusInfo.tag}`
      ).not.toBe("none");
      expect(
        focusInfo.outlineWidthPx,
        `Expected :focus-visible outlineWidth >= 2px on ${focusInfo.testId || focusInfo.tag}, got ${focusInfo.outlineWidthPx}px`
      ).toBeGreaterThanOrEqual(2);

      if (focusInfo.testId) visitedTestIds.push(focusInfo.testId);
    }

    // Native Tab navigation advanced across distinct controls (incl. nav-develop) WITHOUT collapsing sidebars!
    expect(new Set(visitedTestIds).size).toBeGreaterThanOrEqual(3);
    expect(visitedTestIds).toContain("nav-develop");
    await expect(appShell).toHaveAttribute("data-left-collapsed", "false");
    await expect(appShell).toHaveAttribute("data-right-collapsed", "false");
  });

  test("AC-D3.6: Precision Pro Slider Click-to-Type, Escape Cancel, Shift+Arrow Fine Step & Panel A/B Bypass", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openDevelopForPhoto(page, "demo-01-golden-alps");

    const baseSnap = await sampleCanvasByTestId(page, "develop-canvas");
    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    const exposureReadout = page.getByTestId("slider-value-exposure");
    const exposureSlider = page.getByTestId("slider-exposure");

    // 1. Click-to-type numeric entry: "1.37" + Enter -> commits +1.37, logs History, updates canvas
    await exposureReadout.click();
    const exposureInput = page.getByTestId("slider-input-exposure");
    await expect(exposureInput).toBeVisible();
    await exposureInput.fill("1.37");
    await exposureInput.press("Enter");
    await waitFrames(page, 3);

    await expect(exposureInput).toHaveCount(0);
    await expect(exposureReadout).toHaveText("+1.37");
    expect(Number(await exposureSlider.inputValue())).toBeCloseTo(1.37, 2);

    await expectHistoryEntry(page, /Exposure/i);
    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    const typedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      typedSnap.meanLuma,
      `Expected Exposure +1.37 to brighten develop-canvas over baseline (${baseSnap.meanLuma.toFixed(1)})`
    ).toBeGreaterThan(baseSnap.meanLuma + 20);

    // 2. Escape cancels inline edit cleanly without changing value
    await exposureReadout.click();
    await expect(exposureInput).toBeVisible();
    await exposureInput.fill("-3.50");
    await exposureInput.press("Escape");
    await waitFrames(page, 2);

    await expect(exposureInput).toHaveCount(0);
    await expect(exposureReadout).toHaveText("+1.37");
    expect(Number(await exposureSlider.inputValue())).toBeCloseTo(1.37, 2);

    // 3. Shift+ArrowRight on focused slider-exposure steps by fine 0.01 EV (+1.37 -> +1.38)
    await exposureSlider.focus();
    await page.keyboard.press("Shift+ArrowRight");
    await waitFrames(page, 2);

    await expect(exposureReadout).toHaveText("+1.38");
    expect(Number(await exposureSlider.inputValue())).toBeCloseTo(1.38, 2);

    const activeBasicSnap = await sampleCanvasByTestId(page, "develop-canvas");

    // 4. Panel A/B Bypass switch toggles Basic off visually while preserving slider value (1.38)
    const bypassBasicBtn = page
      .locator(
        '[data-testid="btn-bypass-basic"], [data-testid="btn-panel-bypass-basic"]'
      )
      .first();
    await bypassBasicBtn.scrollIntoViewIfNeeded();
    await expect(bypassBasicBtn).toBeVisible();

    await bypassBasicBtn.click();
    await waitFrames(page, 3);

    // Slider still retains 1.38 (non-destructive bypass!), while canvas reverts to baseline brightness
    expect(Number(await exposureSlider.inputValue())).toBeCloseTo(1.38, 2);
    const bypassedSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(baseSnap, bypassedSnap).meanAbsDelta,
      "Expected bypassing Basic panel to visually revert develop-canvas back to baseline"
    ).toBeLessThan(2.5);

    // Clicking bypass switch again re-enables Basic edits visually
    await bypassBasicBtn.click();
    await waitFrames(page, 3);
    const reenabledSnap = await sampleCanvasByTestId(page, "develop-canvas");
    expect(
      compareSnapshots(activeBasicSnap, reenabledSnap).meanAbsDelta,
      "Expected re-enabling Basic panel to restore +1.38 EV pixels"
    ).toBeLessThan(2.5);
  });
});
