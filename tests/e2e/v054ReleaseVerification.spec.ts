import { test, expect } from "@playwright/test";

test.describe("DarkKnight v0.49–v0.54 Feature Release Verification (Live Chrome)", () => {
  test("Global Undo/Redo in Library (rating & flag cull) works cleanly with Ctrl+Z / Ctrl+Shift+Z", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });

    await page.goto("/");
    await page.getByTestId("nav-library").click();
    const firstCard = page.locator(".photo-card").first();
    await expect(firstCard).toBeVisible();
    await firstCard.click();

    // Rate 5 stars ('5') and pick flag ('p')
    await page.keyboard.press("5");
    await expect(firstCard).toHaveAttribute("data-rating", "5");
    await page.keyboard.press("p");
    await expect(firstCard).toHaveAttribute("data-flag", "pick");

    // Global Undo (Ctrl+Z) reverts pick flag, then reverts 5-star rating
    await page.keyboard.press("Control+z");
    await expect(firstCard).toHaveAttribute("data-flag", "none");
    await page.keyboard.press("Control+z");
    await expect(firstCard).toHaveAttribute("data-rating", "0");

    // Global Redo (Ctrl+Shift+Z) restores both steps
    await page.keyboard.press("Control+Shift+Z");
    await expect(firstCard).toHaveAttribute("data-rating", "5");
    await page.keyboard.press("Control+Shift+Z");
    await expect(firstCard).toHaveAttribute("data-flag", "pick");

    // v0.55.0: Entering Develop & making an edit then pressing Ctrl+Z must undo the Develop edit,
    // NOT hijack and undo the Library pick flag!
    await page.keyboard.press("d");
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    const expSlider = page.getByTestId("slider-exposure");
    await expect(expSlider).toBeVisible();
    await expSlider.fill("1.5");
    await expSlider.dispatchEvent("change");
    await page.keyboard.press("Control+z");
    await page.keyboard.press("g");
    await expect(firstCard).toHaveAttribute("data-flag", "pick");
    await expect(firstCard).toHaveAttribute("data-rating", "5");

    expect(errors).toEqual([]);
  });

  test("5-Mode Retouch Bar (Remove/Heal/Clone/Red-Eye/Pet-Eye), [ / ] brush sizing & AVIF/HDR Export Formats", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });

    await page.goto("/");
    await page.getByTestId("nav-library").click();
    const firstCard = page.locator(".photo-card").first();
    await expect(firstCard).toBeVisible();
    await firstCard.click();

    // Enter Develop module ('d')
    await page.keyboard.press("d");
    const canvas = page.getByTestId("develop-canvas");
    await expect(canvas).toBeVisible();

    // Activate Spot Removal (Q) and verify all 5 v0.51.0 retouch modes
    await page.keyboard.press("q");
    await expect(page.getByTestId("spot-canvas-overlay")).toBeVisible();
    await expect(page.getByTestId("spot-mode-remove")).toBeVisible();
    await expect(page.getByTestId("spot-mode-heal")).toBeVisible();
    await expect(page.getByTestId("spot-mode-clone")).toBeVisible();
    await expect(page.getByTestId("spot-mode-redeye")).toBeVisible();
    await expect(page.getByTestId("spot-mode-peteye")).toBeVisible();

    await page.getByTestId("spot-mode-remove").click();
    await expect(page.getByTestId("spot-mode-remove")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // Bracket brush radius shortcuts ([ / ]) work cleanly
    await page.keyboard.press("]");
    await page.keyboard.press("[");

    // Place a content-aware Remove spot on the canvas — must NOT show a dead source ring!
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    }
    await expect(page.locator('[data-testid^="spot-source-"]')).toHaveCount(0);

    // Switch active spot to Red-Eye and Pet-Eye modes cleanly
    await page.getByTestId("spot-mode-redeye").click();
    await expect(page.getByTestId("spot-mode-redeye")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await page.getByTestId("spot-mode-peteye").click();
    await expect(page.getByTestId("spot-mode-peteye")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // Exit spot mode cleanly
    await page.keyboard.press("q");

    // Open Export Modal (Ctrl+Shift+E) and verify v0.49.0 AVIF + v0.52.0 HDR formats
    await page.keyboard.press("Control+Shift+E");
    await expect(page.getByTestId("export-format-avif")).toBeVisible();
    await expect(page.getByTestId("export-format-tiff32f")).toBeVisible();
    await expect(page.getByTestId("export-format-ultraHdrJpeg")).toBeVisible();
    await expect(page.getByTestId("export-format-hdrAvif")).toBeVisible();

    for (const fmt of ["avif", "tiff32f", "ultraHdrJpeg", "hdrAvif"]) {
      const btn = page.getByTestId(`export-format-${fmt}`);
      await btn.click();
      await expect(btn).toHaveClass(/is-active/);
    }
    await page.keyboard.press("Escape");

    // v0.56.0: Compare View synchronized 1:1 / 2:1 Zoom & Lock Pan
    await page.keyboard.press("c");
    await expect(page.getByTestId("library-compare")).toBeVisible();
    await page.getByTestId("btn-compare-zoom-100").click();
    await expect(page.locator('[data-testid="compare-select-pane"] .compare-canvas-stage')).toHaveAttribute("data-zoom", "1");
    await expect(page.locator('[data-testid="compare-candidate-pane"] .compare-canvas-stage')).toHaveAttribute("data-zoom", "1");
    await page.getByTestId("btn-compare-zoom-200").click();
    await expect(page.locator('[data-testid="compare-select-pane"] .compare-canvas-stage')).toHaveAttribute("data-zoom", "2");
    await page.getByTestId("btn-compare-lock-pan").click();
    await page.getByTestId("btn-compare-zoom-fit").click();

    expect(errors).toEqual([]);
  });
});
