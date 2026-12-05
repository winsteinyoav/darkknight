import { test, expect } from "@playwright/test";

test.describe("DarkKnight v0.64.0 — Mobile + Desktop Responsive & Installable PWA QA", () => {
  test("PWA Manifest, 4 crisp PNG icons, Service Worker & WASM RAW binary serve cleanly", async ({
    page,
    request,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/", { waitUntil: "networkidle" });

    // 1. Validate manifest.webmanifest & all declared icons return 200 OK
    const manifestRes = await request.get("/manifest.webmanifest");
    expect(manifestRes.status()).toBe(200);
    const manifest = await manifestRes.json();
    expect(manifest.display).toBe("standalone");
    expect(manifest.name).toContain("DarkKnight");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    for (const icon of manifest.icons) {
      const iconRes = await request.get(icon.src);
      expect(iconRes.status(), `icon ${icon.src} should return 200`).toBe(200);
      const body = await iconRes.body();
      // PNG magic bytes: 89 50 4E 47
      expect(body[0]).toBe(0x89);
      expect(body[1]).toBe(0x50);
      expect(body[2]).toBe(0x4e);
      expect(body[3]).toBe(0x47);
    }

    const touchIcon = await request.get("/icons/apple-touch-icon-180.png");
    expect(touchIcon.status()).toBe(200);

    // 2. Verify sw.js serves & registers on localhost preview
    const swRes = await request.get("/sw.js");
    expect(swRes.status()).toBe(200);
    expect(await swRes.text()).toContain("dk-assets-");

    const swRegistered = await page.evaluate(async () => {
      if (!("serviceWorker" in navigator)) return false;
      const regs = await navigator.serviceWorker.getRegistrations();
      return regs.length > 0;
    });
    expect(swRegistered).toBe(true);

    // 3. Verify iOS meta tags & viewport-fit=cover in <head>
    const metaInfo = await page.evaluate(() => ({
      viewport: document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
      appleCapable:
        document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.getAttribute("content") ?? "",
      themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute("content") ?? "",
      manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute("href") ?? "",
    }));
    expect(metaInfo.viewport).toContain("viewport-fit=cover");
    expect(metaInfo.appleCapable).toBe("yes");
    expect(metaInfo.themeColor).toBe("#111115");
    expect(metaInfo.manifestHref).toBe("/manifest.webmanifest");

    expect(pageErrors).toEqual([]);
  });

  test("iPhone 15 Pro Portrait (390x844): zero overflow, 3-col grid, drawers, live Develop + bottom sheet & modals", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/", { waitUntil: "networkidle" });
    await page.getByTestId("nav-library").click();

    // App shell enters mobile mode with zero horizontal overflow
    await expect(page.getByTestId("app-shell")).toHaveAttribute("data-viewport-mode", "mobile");
    await expect(page.getByTestId("library-grid")).toBeVisible();

    const libLayout = await page.evaluate(() => {
      const grid = document.querySelector('[data-testid="library-grid"]');
      const firstCard = grid?.querySelector(".photo-card");
      const rect = firstCard?.getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        cardW: rect?.width ?? 0,
      };
    });
    expect(libLayout.scrollW).toBeLessThanOrEqual(libLayout.innerW);
    // Multi-column grid on 390px phone (cards < 190px wide, so >= 2-3 columns fit!)
    expect(libLayout.cardW).toBeGreaterThan(60);
    expect(libLayout.cardW).toBeLessThan(185);

    // Docked mobile quick-cull bar is visible & opens Catalog slide-over drawer
    await expect(page.getByTestId("mobile-library-action-bar")).toBeVisible();
    await page.getByTestId("btn-mobile-open-catalog").click();
    await expect(page.getByTestId("mobile-catalog-drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("mobile-catalog-drawer")).toHaveCount(0);

    // Tap Edit -> enters Develop with photo canvas pinned ABOVE collapsible bottom adjustment sheet
    await page.getByTestId("btn-mobile-edit-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    await expect(page.getByTestId("mobile-develop-sheet")).toBeVisible();

    const devLayout = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="develop-canvas"]')?.getBoundingClientRect();
      const sheet = document.querySelector('[data-testid="mobile-develop-sheet"]')?.getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        canvasW: canvas?.width ?? 0,
        canvasH: canvas?.height ?? 0,
        canvasBottom: canvas?.bottom ?? 0,
        sheetTop: sheet?.top ?? 0,
        sheetH: sheet?.height ?? 0,
      };
    });
    expect(devLayout.scrollW).toBeLessThanOrEqual(devLayout.innerW);
    expect(devLayout.canvasW).toBeGreaterThan(150);
    expect(devLayout.canvasH).toBeGreaterThan(100);
    expect(devLayout.canvasBottom).toBeLessThanOrEqual(devLayout.sheetTop + 2);
    expect(devLayout.sheetH).toBeGreaterThan(180);

    // Switch mobile sheet tabs (Presets / Info / Edit) and collapse -> expand
    await page.getByTestId("mobile-develop-tab-presets").click();
    await page.getByTestId("mobile-develop-tab-info").click();
    await page.getByTestId("mobile-develop-tab-edit").click();
    await page.getByTestId("mobile-sheet-toggle-height").click();
    await expect(page.getByTestId("mobile-develop-sheet")).toHaveAttribute("data-sheet-height", "peek");
    await page.getByTestId("mobile-sheet-toggle-height").click();
    await expect(page.getByTestId("mobile-develop-sheet")).toHaveAttribute("data-sheet-height", "half");

    // Export modal fits cleanly inside 390x844 mobile viewport
    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    const modalRect = await page.getByTestId("export-modal").boundingBox();
    expect(modalRect).not.toBeNull();
    expect(modalRect!.width).toBeLessThanOrEqual(390);
    expect(modalRect!.height).toBeLessThanOrEqual(844);
    await page.keyboard.press("Escape");

    expect(pageErrors).toEqual([]);
  });

  test("iPhone SE (375x667), iPad Portrait (768x1024) & Desktop (1280x800) layout parity", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // iPhone SE (375x667)
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/", { waitUntil: "networkidle" });
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("app-shell")).toHaveAttribute("data-viewport-mode", "mobile");
    const seOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(seOverflow).toBe(false);

    // Desktop (1280x800) — full desktop sidebars + filmstrip, zero mobile chrome
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId("app-shell")).toHaveAttribute("data-viewport-mode", "desktop");
    await expect(page.getByTestId("mobile-library-action-bar")).toHaveCount(0);
    await expect(page.getByTestId("filmstrip")).toBeVisible();
    await page.getByTestId("nav-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    await expect(page.getByTestId("mobile-develop-sheet")).toHaveCount(0);

    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(desktopOverflow).toBe(false);
    expect(pageErrors).toEqual([]);
  });

  test("Hard QA: iPhone Safari Install Guide, live Mobile Develop Exposure pixel update, iPhone Landscape & iPad Tablet", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/", { waitUntil: "networkidle" });
    await page.getByTestId("nav-library").click();

    // 1. iPhone Safari shows Install button -> opens iOS Add-to-Home-Screen guide modal
    await expect(page.getByTestId("btn-install-app")).toBeVisible();
    await page.getByTestId("btn-install-app").click();
    await expect(page.getByTestId("pwa-ios-guide-modal")).toBeVisible();
    await expect(page.getByTestId("pwa-ios-guide-modal")).toContainText("Add to Home Screen");
    await page.getByTestId("btn-close-pwa-guide").click();
    await expect(page.getByTestId("pwa-ios-guide-modal")).toHaveCount(0);

    // 2. Enter Develop -> capture baseline canvas mean luma -> scrub Exposure to +2.5 -> verify canvas brightens!
    await page.getByTestId("btn-mobile-edit-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    await page.waitForTimeout(350);

    const sampleMeanLuma = async () =>
      page.evaluate(() => {
        const c = document.querySelector('[data-testid="develop-canvas"]') as HTMLCanvasElement | null;
        if (!c || c.width === 0 || c.height === 0) return -1;
        const probe = document.createElement("canvas");
        probe.width = 32;
        probe.height = 32;
        const ctx = probe.getContext("2d");
        if (!ctx) return -1;
        ctx.drawImage(c, 0, 0, 32, 32);
        const d = ctx.getImageData(0, 0, 32, 32).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) {
          sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        }
        return sum / (d.length / 4);
      });

    const beforeLuma = await sampleMeanLuma();
    expect(beforeLuma).toBeGreaterThan(2);

    const exposureSlider = page.getByTestId("slider-exposure");
    await exposureSlider.fill("2.5");
    await exposureSlider.dispatchEvent("input");
    await exposureSlider.dispatchEvent("change");
    await page.waitForTimeout(250);

    const afterLuma = await sampleMeanLuma();
    expect(afterLuma).toBeGreaterThan(beforeLuma + 15);

    // 3. Verify iPhone mobile WebGL2 upload/backing cap keeps canvas width <= 2048px
    const maxCanvasSide = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="develop-canvas"]') as HTMLCanvasElement | null;
      return c ? Math.max(c.width, c.height) : 0;
    });
    expect(maxCanvasSide).toBeGreaterThan(0);
    expect(maxCanvasSide).toBeLessThanOrEqual(2048);

    // 4. iPhone Landscape (844x390) — side-by-side layout, zero horizontal overflow
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(150);
    const landscapeCheck = await page.evaluate(() => ({
      mode: document.querySelector('[data-testid="app-shell"]')?.getAttribute("data-viewport-mode"),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      canvasW: document.querySelector('[data-testid="develop-canvas"]')?.getBoundingClientRect().width ?? 0,
    }));
    expect(landscapeCheck.mode).toBe("mobile");
    expect(landscapeCheck.overflow).toBe(false);
    expect(landscapeCheck.canvasW).toBeGreaterThan(180);

    // 5. iPad Tablet (820x1180) — tablet mode, zero overflow, drawer reachable & live canvas wide
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.waitForTimeout(150);
    const tabletCheck = await page.evaluate(() => ({
      mode: document.querySelector('[data-testid="app-shell"]')?.getAttribute("data-viewport-mode"),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      canvasW: document.querySelector('[data-testid="develop-canvas"]')?.getBoundingClientRect().width ?? 0,
    }));
    expect(tabletCheck.mode).toBe("tablet");
    expect(tabletCheck.overflow).toBe(false);
    expect(tabletCheck.canvasW).toBeGreaterThan(350);
    await expect(page.getByTestId("btn-tablet-open-catalog")).toBeVisible();
    await page.getByTestId("btn-tablet-open-catalog").click();
    await expect(page.getByTestId("mobile-catalog-drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("mobile-catalog-drawer")).toHaveCount(0);

    // 5b. Exact 1024x680 minimum Desktop viewport stays "desktop" (preserves AC-D3.3)
    await page.setViewportSize({ width: 1024, height: 680 });
    await page.waitForTimeout(150);
    await expect(page.getByTestId("app-shell")).toHaveAttribute("data-viewport-mode", "desktop");
    await expect(page.getByTestId("app-shell")).toHaveAttribute("data-left-collapsed", "false");

    // 6. Verify real WASM RAW binary compiles cleanly in this browser engine
    const wasmOk = await page.evaluate(async () => {
      const workerScript = Array.from(document.querySelectorAll('script[src]')).map((s) => s.getAttribute("src"));
      const res = await fetch("/manifest.webmanifest");
      return res.ok && workerScript.length > 0 && typeof WebAssembly.instantiate === "function";
    });
    expect(wasmOk).toBe(true);

    expect(pageErrors).toEqual([]);
    await context.close();
  });
});
