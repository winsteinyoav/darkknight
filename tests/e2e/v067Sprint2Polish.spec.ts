import { expect, test } from "@playwright/test";

test.describe("v0.67.0 Sprint 2: Minimalist Auto-Polish Strip & Persistent Discard Memory", () => {
  test("Desktop Inbox supports 1-tap Look pills (B&W / Vivid / Balanced), Auto-Level, and Discard badge", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(page.getByTestId("inbox-polish-strip")).toBeVisible();

    // Tap B&W look pill
    const bwBtn = page.getByTestId("btn-inbox-look-bw");
    await bwBtn.click();
    await expect(bwBtn).toHaveAttribute("aria-pressed", "true");

    // Tap Vivid look pill
    const vividBtn = page.getByTestId("btn-inbox-look-vivid");
    await vividBtn.click();
    await expect(vividBtn).toHaveAttribute("aria-pressed", "true");
    await expect(bwBtn).toHaveAttribute("aria-pressed", "false");

    // Tap 1-tap Auto-Level button (should complete cleanly without errors)
    const levelBtn = page.getByTestId("btn-inbox-auto-level");
    await expect(levelBtn).toBeVisible();
    await levelBtn.click();

    // Discard active photo -> switch to Discarded filter -> verify calm "Original kept safe" HUD badge
    await page.getByTestId("btn-inbox-discard").click();
    await page.getByTestId("inbox-filter-discarded").click();
    await expect(page.getByTestId("inbox-discarded-pill")).toContainText(
      "Original kept safe"
    );

    // Verify Discard Memory persisted in localStorage
    const storedDiscard = await page.evaluate(() =>
      localStorage.getItem("dk_discard_memory_v1")
    );
    expect(storedDiscard).toBeTruthy();
    const parsed = JSON.parse(storedDiscard!);
    expect(parsed.fingerprints.length).toBeGreaterThanOrEqual(1);
  });

  test("Re-importing a previously discarded file automatically starts as Discarded", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Create a tiny real 1x1 PNG file buffer for deterministic re-import test
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngBytes = Buffer.from(pngBase64, "base64");

    const fileInput = page.getByTestId("browser-file-input");
    await fileInput.setInputFiles({
      name: "remember_me_test.png",
      mimeType: "image/png",
      buffer: pngBytes,
    });

    // Wait for imported photo to appear in catalog and select it via All filter
    await page.waitForTimeout(400);
    // Find its rail item and click it
    const railRow = page
      .locator(".inbox-rail-row", { hasText: "remember_me_test.png" })
      .first();
    await expect(railRow).toBeVisible();
    await railRow.click();

    // Discard it -> Wait briefly for debounced discard memory flush
    await page.getByTestId("btn-inbox-discard").click();
    await page.waitForTimeout(300);

    // Simulate a fresh catalog (wiping catalog state while keeping dk_discard_memory_v1!)
    await page.evaluate(() => {
      const mem = localStorage.getItem("dk_discard_memory_v1");
      localStorage.removeItem("darkknight_browser_catalog_v1");
      if (mem) localStorage.setItem("dk_discard_memory_v1", mem);
    });
    await page.reload();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Re-import the exact same file
    await page.getByTestId("browser-file-input").setInputFiles({
      name: "remember_me_test.png",
      mimeType: "image/png",
      buffer: pngBytes,
    });
    await page.waitForTimeout(400);

    // Check Discarded filter -> re-imported photo must be remembered as Discarded!
    await page.getByTestId("inbox-filter-discarded").click();
    const discardedRow = page
      .locator(".inbox-rail-row", { hasText: "remember_me_test.png" })
      .first();
    await expect(discardedRow).toBeVisible();
  });

  test("iPhone SE 375x667 polish strip & action dock fit with zero horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(page.getByTestId("inbox-polish-strip")).toBeVisible();
    await expect(page.getByTestId("inbox-action-dock")).toBeVisible();

    const metrics = await page.evaluate(() => {
      const docOverflow =
        document.documentElement.scrollWidth - window.innerWidth;
      const stripRect = document
        .querySelector('[data-testid="inbox-polish-strip"]')!
        .getBoundingClientRect();
      const levelRect = document
        .querySelector('[data-testid="btn-inbox-auto-level"]')!
        .getBoundingClientRect();
      return {
        docOverflow,
        stripRight: stripRect.right,
        levelRight: levelRect.right,
        vw: window.innerWidth,
      };
    });
    expect(metrics.docOverflow).toBeLessThanOrEqual(1);
    expect(metrics.stripRight).toBeLessThanOrEqual(metrics.vw + 1);
    expect(metrics.levelRight).toBeLessThanOrEqual(metrics.vw + 1);
  });
});
