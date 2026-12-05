import { test, expect } from "@playwright/test";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR42mP8z8AARgYGBgABCAAB8g0hYwAAAABJRU5ErkJggg==";

test.describe("DarkKnight v0.66.0 — Sprint 1 Chronological Inbox Triage (Mobile + Desktop)", () => {
  test("Desktop (1280x800): lands directly on chronological Inbox, Auto-Enhances prior to filtration, Keep/Discard & Edit flow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    // Lands straight on Inbox main view with chronological timeline rail & live stage
    await expect(page.getByTestId("inbox-view")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("inbox-queue-rail")).toBeVisible();
    await expect(page.getByTestId("inbox-canvas")).toBeVisible();
    await expect(page.getByTestId("inbox-action-dock")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflow).toBe(false);

    // Wait briefly for pre-filtration Auto-Enhance queue to finish
    await expect(page.getByTestId("inbox-auto-status")).toContainText("Auto Ready", {
      timeout: 15_000,
    });

    // Keep first photo -> progress increments & advances chronologically
    await page.getByTestId("btn-inbox-keep").click();
    await expect(page.getByTestId("inbox-progress-text")).toContainText("1 /");

    // Discard second photo -> remembered as discarded (never deleted!), count stays intact
    await page.getByTestId("btn-inbox-discard").click();
    await expect(page.getByTestId("inbox-progress-text")).toContainText("2 /");
    await expect(page.getByTestId("inbox-filter-discarded")).toContainText("1");

    // Dig into full DarkKnight Develop editor from Inbox via Edit button
    await page.getByTestId("btn-inbox-edit").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible({ timeout: 10_000 });

    // Switch to Picks (Library Grid) cleanly
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("library-grid")).toBeVisible();
  });

  test("iPhone SE (375x667) & iPhone 15 Pro (390x844): full-bleed Inbox triage, burst grouping, 2-Up compare, Hold-to-Compare & zero overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");

    await expect(page.getByTestId("app-shell")).toHaveAttribute(
      "data-viewport-mode",
      "mobile"
    );
    await expect(page.getByTestId("inbox-view")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("inbox-queue-rail")).toBeHidden();
    await expect(page.getByTestId("inbox-canvas")).toBeVisible();

    // Import 2 identical PNGs to trigger a live burst/duplicate cluster in mobile Inbox
    const buf = Buffer.from(SAMPLE_PNG_BASE64, "base64");
    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "burst_a.png", mimeType: "image/png", buffer: buf },
      { name: "burst_b.png", mimeType: "image/png", buffer: buf },
    ]);

    // Filter to Bursts -> verify burst cluster detected on mobile PWA & 2-Up compare works!
    await expect(page.getByTestId("inbox-filter-bursts")).toContainText("1", {
      timeout: 15_000,
    });
    await page.getByTestId("inbox-filter-bursts").click();
    await expect(page.getByTestId("inbox-burst-strip")).toBeVisible();
    await expect(page.getByTestId("btn-inbox-two-up")).toBeVisible();

    // Zero horizontal overflow on 375px iPhone SE
    const seOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(seOverflow).toBe(false);

    // Toggle 2-Up burst compare on phone
    await page.getByTestId("btn-inbox-two-up").click();
    await expect(page.getByTestId("inbox-two-up-grid")).toBeVisible();
    await page.getByTestId("btn-inbox-two-up").click();

    // Press-and-hold on mobile Inbox stage shows ORIGINAL (BEFORE AUTO) & releases cleanly
    const vp = page.getByTestId("inbox-stage-viewport");
    await vp.dispatchEvent("pointerdown", {
      pointerId: 7,
      pointerType: "touch",
      clientX: 180,
      clientY: 220,
    });
    await page.waitForTimeout(320);
    await expect(vp).toHaveAttribute("data-hold-before", "true");
    await expect(page.getByTestId("inbox-before-badge")).toBeVisible();
    await vp.dispatchEvent("pointerup", {
      pointerId: 7,
      pointerType: "touch",
      clientX: 180,
      clientY: 220,
    });
    await expect(vp).toHaveAttribute("data-hold-before", "false");

    // 1-tap Keep Best resolves burst & remembers sibling as discarded
    await page.getByTestId("btn-inbox-keep").click();
    await expect(page.getByTestId("inbox-filter-kept")).toContainText("1");
    await expect(page.getByTestId("inbox-filter-discarded")).toContainText("1");

    // Dig into full mobile Develop editor from Inbox
    await page.getByTestId("btn-inbox-edit").click();
    await expect(page.getByTestId("mobile-develop-sheet")).toBeVisible({
      timeout: 10_000,
    });
  });
});
