import { expect, test } from "@playwright/test";

test.describe("v0.75.0 Photographer Left-Swipe Delete Source vs. Skip Only", () => {
  test("Photographer Mode: Left Swipe Action switches dynamically between Delete Source and Skip Only", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    // Fresh user goes directly to the Photographer Setup Gate (no role picker, no install block)
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();
    await expect(page.getByTestId("mode-card-cleanup")).toHaveCount(0);
    await expect(page.getByTestId("pwa-install-gate")).toHaveCount(0);

    // Start in default Photo Pipeline (Delete Source default) using Sample photos
    await page.getByTestId("btn-gate-try-sample").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(page.getByTestId("btn-inbox-discard")).toContainText("Delete");

    // Swipe/click Delete on photo #1 & Keep photo #2 -> Output shows "To Delete" tab with safe delete button
    await page.getByTestId("btn-inbox-discard").click();
    await page.getByTestId("btn-inbox-keep").click();
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("outbox-tab-skipped")).toContainText("To Delete");
    await page.getByTestId("outbox-tab-skipped").click();
    await expect(page.getByTestId("btn-outbox-delete-sources")).toBeVisible();

    // Switch Pipeline Stage 2 Left Swipe Action to "Skip Only" -> wording updates to Skip / Skipped
    await page.getByTestId("nav-pipeline").click();
    await page.getByTestId("btn-exit-sandbox").click();
    await page.getByTestId("pipeline-stage-polish").click();
    await page.getByTestId("pipeline-reject-action-skip").click();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("btn-gate-start-pipeline").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Check Output tab wording directly -> "Skipped" with 0 delete button
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("outbox-tab-skipped")).toContainText("Skipped");
    await page.getByTestId("outbox-tab-skipped").click();
    await expect(page.getByTestId("btn-outbox-delete-sources")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });
});
