import { test, expect, Page } from "@playwright/test";

function toPlaywrightBuffer(bytes: Uint8Array): never {
  return (
    globalThis as unknown as {
      Buffer: { from(input: Uint8Array): never };
    }
  ).Buffer.from(bytes);
}

function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

const VALID_CUSTOM_XCD_XML = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE lensdatabase SYSTEM "lensfun-database.dtd">
<lensdatabase version="2">
  <lens>
    <maker>XCD</maker>
    <model>XCD 2,5/55V</model>
    <mount>Hasselblad X</mount>
    <cropfactor>0.79</cropfactor>
    <calibration>
      <distortion model="ptlens" focal="55" a="0.015" b="-0.065" c="0.008"/>
      <vignetting model="pa" focal="55" aperture="2.5" distance="1000" k1="-0.58" k2="0.12" k3="-0.02"/>
      <tca model="poly3" focal="55" vr="1.0007" vb="0.9993" br="0.00004" bb="-0.00004"/>
    </calibration>
  </lens>
</lensdatabase>
`;

const MALFORMED_XML = `<<< this is not valid lensfun xml at all >>>`;

const UNCALIBRATED_LENS_XML = `<?xml version="1.0" encoding="utf-8"?>
<lensdatabase version="2">
  <lens>
    <maker>EmptyOptics</maker>
    <model>NoCalibration 50mm f/2</model>
    <mount>Unknown</mount>
    <cropfactor>1.0</cropfactor>
  </lens>
</lensdatabase>
`;

async function clearBrowserPersistence(page: Page): Promise<void> {
  await page.evaluate(async () => {
    window.localStorage.clear();
    if (typeof indexedDB !== "undefined") {
      await new Promise<void>((resolve) => {
        try {
          const req = indexedDB.deleteDatabase("darkknight_browser_media_v1");
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        } catch {
          resolve();
        }
      });
    }
  });
}

async function waitFrames(page: Page, count = 4): Promise<void> {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, count);
}

async function assertZeroBrokenImagesInDom(page: Page, timeout = 12_000): Promise<void> {
  await expect
    .poll(
      async () => {
        return page.evaluate(() => {
          const imgs = Array.from(document.querySelectorAll("img"));
          const broken: string[] = [];
          for (const img of imgs) {
            if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
              broken.push(
                `${img.getAttribute("data-testid") ?? img.alt ?? "img"} (complete=${img.complete}, ${img.naturalWidth}x${img.naturalHeight})`
              );
            }
          }
          return broken.length === 0 ? "OK" : broken.join("; ");
        });
      },
      {
        timeout,
        message: "Expected ZERO broken <img> elements (complete && naturalWidth > 0) in DOM",
      }
    )
    .toBe("OK");
}

function parseCatalogBadgeCount(text: string | null): number | null {
  if (!text) return null;
  const trimmed = text.trim();
  // Match loaded badge format like "1,511 lenses" (without "+" loading indicator)
  const m = /^([\d,]+)\s+lenses$/i.exec(trimmed);
  if (!m) return null;
  const n = Number.parseInt(m[1].replace(/,/g, ""), 10);
  return Number.isFinite(n) ? n : null;
}

async function waitForLoadedCatalogCount(page: Page, minCount = 1400): Promise<number> {
  let loadedCount = 0;
  await expect
    .poll(
      async () => {
        const text = await page.getByTestId("lens-catalog-count-badge").textContent();
        const parsed = parseCatalogBadgeCount(text);
        if (parsed !== null && parsed >= minCount) {
          loadedCount = parsed;
          return true;
        }
        return false;
      },
      {
        timeout: 15_000,
        message: `Expected lens-catalog-count-badge to lazy-load >= ${minCount} lenses`,
      }
    )
    .toBe(true);
  return loadedCount;
}

async function readDevelopCanvasSampleGrid(page: Page): Promise<{
  width: number;
  height: number;
  samples: number[];
}> {
  return page.evaluate(() => {
    const canvas = document.querySelector(
      '[data-testid="develop-canvas"]'
    ) as HTMLCanvasElement | null;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
      throw new Error("develop-canvas missing or zero-sized");
    }
    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const ctx = tmp.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("2D readback context unavailable");
    ctx.drawImage(canvas, 0, 0);
    const { data, width, height } = ctx.getImageData(0, 0, tmp.width, tmp.height);

    // Sample a 16x16 grid covering corners, edges, and center (sensitive to distortion + vignette)
    const samples: number[] = [];
    for (let gy = 0; gy < 16; gy++) {
      const y = Math.min(height - 1, Math.floor(((gy + 0.5) / 16) * height));
      for (let gx = 0; gx < 16; gx++) {
        const x = Math.min(width - 1, Math.floor(((gx + 0.5) / 16) * width));
        const idx = (y * width + x) * 4;
        samples.push(data[idx], data[idx + 1], data[idx + 2]);
      }
    }
    return { width, height, samples };
  });
}

function meanAbsDelta(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / len;
}

async function openDevelopAndExpandLensCorrections(page: Page, fileName?: string): Promise<void> {
  if (fileName) {
    const card = page
      .locator('[data-testid^="photo-card-"]')
      .filter({ hasText: fileName })
      .first();
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.click();
  }
  await page.getByTestId("nav-develop").click();
  await expect(page.getByTestId("develop-canvas")).toBeVisible({ timeout: 15_000 });
  await waitFrames(page, 4);

  const accordionHeader = page.getByTestId("accordion-header-lens-corrections");
  await accordionHeader.scrollIntoViewIfNeeded();
  await expect(accordionHeader).toBeVisible({ timeout: 10_000 });
  const expanded = await page.getByTestId("panel-lens-corrections").getAttribute("data-expanded");
  if (expanded !== "true") {
    await accordionHeader.click();
  }
  await expect(page.getByTestId("panel-lens-corrections")).toHaveAttribute(
    "data-expanded",
    "true"
  );
  await expect(page.getByTestId("lens-catalog-count-badge")).toBeVisible();
}

test.describe("DarkKnight v0.36.0 — Worldwide Lensfun Catalog & Custom XML Import (Real Chrome)", () => {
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
    await clearBrowserPersistence(page);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.locator('[data-testid^="photo-card-"]').first()).toBeVisible();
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

  test("1. Lazily loads worldwide Lensfun catalog (>= 1,400 lenses) in Develop -> Lens Corrections with zero broken images", async ({
    page,
  }) => {
    await openDevelopAndExpandLensCorrections(page, "DK_001_Golden_Alps.jpg");

    const catalogCount = await waitForLoadedCatalogCount(page, 1400);
    expect(catalogCount).toBeGreaterThanOrEqual(1400);

    await expect(page.getByTestId("lens-profile-badge")).toBeVisible();
    await expect(page.getByTestId("btn-auto-lens-profile")).toBeEnabled();
    await expect(page.getByTestId("btn-import-lensfun-xml")).toBeVisible();
    await expect(page.getByTestId("input-import-lensfun-xml")).toBeAttached();

    const rendererMode = await page.getByTestId("develop-canvas").getAttribute("data-renderer");
    expect(rendererMode).toBe("webgl2");

    await assertZeroBrokenImagesInDom(page);
  });

  test("2. Imports valid custom Lensfun .xml, bumps catalog count, matches & applies profile with live WebGL2 canvas update", async ({
    page,
  }) => {
    // DK_006_Studio_Botanicals.jpg uses EXIF lens "XCD 2,5/55V" (55mm), unmatched prior to custom XML import
    await openDevelopAndExpandLensCorrections(page, "DK_006_Studio_Botanicals.jpg");

    const initialCount = await waitForLoadedCatalogCount(page, 1400);
    await expect(page.getByTestId("lens-profile-badge")).toHaveCount(0);
    await expect(page.getByTestId("btn-auto-lens-profile")).toBeDisabled();

    // Ensure WebGL2 canvas has rendered non-blank pixels before capturing baseline
    await expect
      .poll(
        async () => {
          const grid = await readDevelopCanvasSampleGrid(page);
          return grid.width > 100 && grid.height > 100 && grid.samples.some((v) => v > 10);
        },
        { timeout: 10_000, message: "Expected develop-canvas to render Studio Botanicals baseline" }
      )
      .toBe(true);
    const baseline = await readDevelopCanvasSampleGrid(page);

    // Click visible "Import .xml" button and deliver synthetic valid Lensfun .xml via the file chooser
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByTestId("btn-import-lensfun-xml").click(),
    ]);
    await fileChooser.setFiles({
      name: "hasselblad-xcd-55v.xml",
      mimeType: "text/xml",
      buffer: toPlaywrightBuffer(utf8Bytes(VALID_CUSTOM_XCD_XML)),
    });

    // Verify clean import status, catalog count bump (+1), and immediate custom profile match
    await expect(page.getByTestId("lens-xml-import-status")).toBeVisible();
    await expect(page.getByTestId("lens-xml-import-status")).toContainText(
      "Imported 1 Lensfun profile"
    );

    await expect
      .poll(async () => {
        const text = await page.getByTestId("lens-catalog-count-badge").textContent();
        return parseCatalogBadgeCount(text);
      })
      .toBe(initialCount + 1);

    await expect(page.getByTestId("lens-profile-badge")).toBeVisible();
    await expect(page.getByTestId("lens-profile-badge")).toContainText("XCD 2,5/55V");
    await expect(page.getByTestId("btn-auto-lens-profile")).toBeEnabled();

    // Apply custom optical profile & assert slider updates + live WebGL2 canvas pixel change
    await page.getByTestId("btn-auto-lens-profile").click();
    await expect(page.getByTestId("lens-framing-scale-badge")).toBeVisible();

    const distortionVal = Number(
      await page.getByTestId("slider-lensDistortion").inputValue()
    );
    const vignetteVal = Number(await page.getByTestId("slider-lensVignette").inputValue());
    expect(Math.abs(distortionVal)).toBeGreaterThan(0);
    expect(Math.abs(vignetteVal)).toBeGreaterThan(0);

    await waitFrames(page, 6);
    await expect
      .poll(
        async () => {
          const after = await readDevelopCanvasSampleGrid(page);
          return meanAbsDelta(baseline.samples, after.samples);
        },
        {
          timeout: 10_000,
          message:
            "Expected applying imported custom Lensfun profile to update live WebGL2 develop-canvas pixels",
        }
      )
      .toBeGreaterThan(2.0);

    await assertZeroBrokenImagesInDom(page);
  });

  test("3. Invalid and empty XML imports show graceful non-crashing status with zero uncaught errors", async ({
    page,
  }) => {
    await openDevelopAndExpandLensCorrections(page, "DK_001_Golden_Alps.jpg");

    const initialCount = await waitForLoadedCatalogCount(page, 1400);

    // 1. Malformed garbage text uploaded via Import .xml button
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByTestId("btn-import-lensfun-xml").click(),
    ]);
    await fileChooser.setFiles({
      name: "corrupt-broken.xml",
      mimeType: "text/xml",
      buffer: toPlaywrightBuffer(utf8Bytes(MALFORMED_XML)),
    });

    await expect(page.getByTestId("lens-xml-import-status")).toBeVisible();
    await expect(page.getByTestId("lens-xml-import-status")).toContainText(
      "No calibrated lenses found in XML"
    );
    expect(
      parseCatalogBadgeCount(await page.getByTestId("lens-catalog-count-badge").textContent())
    ).toBe(initialCount);

    // 2. Valid XML structure with zero calibration tags uploaded directly via input-import-lensfun-xml
    await page.getByTestId("input-import-lensfun-xml").setInputFiles({
      name: "uncalibrated.xml",
      mimeType: "application/xml",
      buffer: toPlaywrightBuffer(utf8Bytes(UNCALIBRATED_LENS_XML)),
    });
    await expect(page.getByTestId("lens-xml-import-status")).toContainText(
      "No calibrated lenses found in XML"
    );
    expect(
      parseCatalogBadgeCount(await page.getByTestId("lens-catalog-count-badge").textContent())
    ).toBe(initialCount);

    // 3. Empty file upload remains graceful and stage stays healthy
    await page.getByTestId("input-import-lensfun-xml").setInputFiles({
      name: "empty.xml",
      mimeType: "text/xml",
      buffer: toPlaywrightBuffer(utf8Bytes("")),
    });
    await expect(page.getByTestId("lens-xml-import-status")).toContainText(
      "No calibrated lenses found in XML"
    );
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    await expect(page.getByTestId("preview-error-overlay")).toHaveCount(0);
    await assertZeroBrokenImagesInDom(page);
  });
});
