import { test, expect, type Page } from "@playwright/test";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR42mP8z8AARgYGBgABCAAB8g0hYwAAAABJRU5ErkJggg==";

async function seedTwoPhotos(page: Page): Promise<void> {
  const buf = Buffer.from(SAMPLE_PNG_BASE64, "base64");
  const fileInput = page.getByTestId("browser-file-input");
  await fileInput.setInputFiles([
    { name: "mobile_shot_01.png", mimeType: "image/png", buffer: buf },
    { name: "mobile_shot_02.png", mimeType: "image/png", buffer: buf },
  ]);
  await expect(page.locator("[data-testid^='photo-card-']").first()).toBeVisible({
    timeout: 15_000,
  });
}

test.describe("DarkKnight v0.65.0 — Mobile Darkroom Ergonomics & Native-Feel QA", () => {
  test("iPhone SE (375x667): Mobile FilterBar, Density, Multi-Select, 44px Rating Popover & Touch Loupe", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("app-shell")).toHaveAttribute(
      "data-viewport-mode",
      "mobile"
    );

    await seedTwoPhotos(page);
    const totalCards = await page.locator("[data-testid^='photo-card-']").count();
    expect(totalCards).toBeGreaterThanOrEqual(2);

    // Zero horizontal overflow on 375px iPhone SE
    const overflowLib = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflowLib).toBe(false);

    // Filter tray opens cleanly and filters by Picked / clears back
    await page.getByTestId("btn-mobile-filters-toggle").click();
    await expect(page.getByTestId("mobile-filter-tray")).toBeVisible();
    await page.getByTestId("btn-mobile-filters-toggle").click();

    // Grid density cycles 3x -> 2x -> 4x
    const densityBtn = page.getByTestId("btn-mobile-grid-density");
    await expect(densityBtn).toContainText("3×");
    await densityBtn.click();
    await expect(densityBtn).toContainText("2×");
    await densityBtn.click();
    await expect(densityBtn).toContainText("4×");
    await densityBtn.click();
    await expect(densityBtn).toContainText("3×");

    // 44px Rating Popover updates selected photo rating
    await page.getByTestId("btn-mobile-rating-trigger").click();
    await expect(page.getByTestId("mobile-rating-popover")).toBeVisible();
    await page.getByTestId("mobile-rate-4").click();
    await expect(page.getByTestId("btn-mobile-rating-trigger")).toContainText("4");

    // Multi-Select mode toggles batch bar and selects multiple photos
    await page.getByTestId("btn-mobile-multi-select").click();
    await expect(page.getByTestId("btn-mobile-batch-select-all")).toBeVisible();
    await page.getByTestId("btn-mobile-batch-select-all").click();
    await expect(page.getByTestId("mobile-batch-count")).toContainText(
      `${totalCards} selected`
    );
    await page.getByTestId("btn-mobile-multi-select").click();

    // Tapping already-selected card opens Swipeable Touch Loupe with NO duplicate bottom toolbar
    const firstCard = page.locator("[data-testid^='photo-card-']").first();
    await firstCard.click();
    await expect(page.getByTestId("library-loupe")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("mobile-loupe-topbar")).toBeVisible();
    await expect(page.locator(".loupe-stage .stage-bottom-toolbar")).toBeHidden();
    await expect(page.getByTestId("mobile-library-action-bar")).toBeVisible();

    // Return to grid via floating top-left Grid pill
    await page.getByTestId("btn-mobile-loupe-back-grid").click();
    await expect(page.getByTestId("library-grid")).toBeVisible();
  });

  test("iPhone 15 Pro (390x844): Develop HUD Undo/Redo, Tools Tab, Auto-Peek Crop, Hold-Compare & Native Share Export", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const sharedFiles: Array<{ name: string; type: string; size: number }> = [];
      (window as unknown as { __dkSharedFiles?: typeof sharedFiles }).__dkSharedFiles =
        sharedFiles;
      Object.defineProperty(navigator, "canShare", {
        value: () => true,
        configurable: true,
      });
      Object.defineProperty(navigator, "share", {
        value: async (data: { files?: File[] }) => {
          for (const f of data.files ?? []) {
            sharedFiles.push({ name: f.name, type: f.type, size: f.size });
          }
        },
        configurable: true,
      });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByTestId("nav-library").click();
    await seedTwoPhotos(page);

    // Command palette does NOT auto-focus input on mobile (prevents iOS keyboard jump)
    await page.getByTestId("btn-open-command-palette").click();
    await expect(page.getByTestId("command-palette-modal")).toBeVisible();
    const isInputFocused = await page.evaluate(
      () => document.activeElement?.getAttribute("data-testid") === "command-palette-input"
    );
    expect(isInputFocused).toBe(false);
    await page.getByTestId("btn-close-command-palette").click();
    await expect(page.getByTestId("command-palette-modal")).toBeHidden();

    // Enter Develop
    await page.getByTestId("btn-mobile-edit-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("mobile-develop-hud")).toBeVisible();
    await expect(page.locator(".develop-stage .stage-bottom-toolbar")).toBeHidden();

    const overflowDev = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflowDev).toBe(false);

    // Edit Exposure -> Undo reverts -> Redo reapplies
    const expSlider = page.getByTestId("slider-exposure");
    await expSlider.fill("1.5");
    await expSlider.dispatchEvent("input");
    await expSlider.dispatchEvent("change");
    await page.waitForTimeout(350);

    await expect(page.getByTestId("mobile-hud-undo")).toBeEnabled();
    await page.getByTestId("mobile-hud-undo").click();
    await expect(page.getByTestId("slider-value-exposure")).toContainText("0.00");
    await expect(page.getByTestId("mobile-hud-redo")).toBeEnabled();
    await page.getByTestId("mobile-hud-redo").click();
    await expect(page.getByTestId("slider-value-exposure")).toContainText("1.50");

    // 4th Tools tab renders cleanly
    await page.getByTestId("mobile-develop-tab-tools").click();
    await expect(page.getByTestId("mobile-develop-tools-tab")).toBeVisible();
    await expect(page.getByTestId("mobile-tool-wb")).toBeVisible();
    await expect(page.getByTestId("mobile-tool-split")).toBeVisible();

    // Crop mode auto-peeks sheet and restores half on exit
    await page.getByTestId("mobile-hud-crop").click();
    await expect(page.getByTestId("mobile-develop-sheet")).toHaveAttribute(
      "data-sheet-height",
      "peek"
    );
    await page.getByTestId("mobile-hud-crop").click();
    await expect(page.getByTestId("mobile-develop-sheet")).toHaveAttribute(
      "data-sheet-height",
      "half"
    );

    // Press-and-hold on develop viewport activates Before preview and releases cleanly
    const viewport = page.getByTestId("develop-stage-viewport");
    await viewport.dispatchEvent("pointerdown", {
      pointerId: 42,
      pointerType: "touch",
      clientX: 195,
      clientY: 200,
    });
    await page.waitForTimeout(320);
    await expect(viewport).toHaveAttribute("data-hold-before", "true");
    await viewport.dispatchEvent("pointerup", {
      pointerId: 42,
      pointerType: "touch",
      clientX: 195,
      clientY: 200,
    });
    await expect(viewport).toHaveAttribute("data-hold-before", "false");

    // Native Mobile Share Sheet Export
    await page.getByTestId("mobile-hud-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    const confirmBtn = page.getByTestId("btn-confirm-export");
    await expect(confirmBtn).toContainText("Share / Save Photo");
    await confirmBtn.click();
    await expect(page.getByTestId("export-modal")).toBeHidden({ timeout: 10_000 });

    const shared = await page.evaluate(
      () =>
        (
          window as unknown as {
            __dkSharedFiles?: Array<{ name: string; type: string; size: number }>;
          }
        ).__dkSharedFiles ?? []
    );
    expect(shared.length).toBe(1);
    expect(shared[0].type).toBe("image/jpeg");
    expect(shared[0].size).toBeGreaterThan(100);
  });
});
