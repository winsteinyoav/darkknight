import { expect, test } from "@playwright/test";

test.describe("Always-Delete Left-Swipe Source Deletion", () => {
  test("Left swipe always stages Delete Source with no Skip Only toggle in Settings", async ({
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

    // Stage 2 (Auto-Polish) has no Left Swipe Action (Skip Only / Delete Source) toggle
    await page.getByTestId("pipeline-stage-polish").click();
    await expect(page.getByTestId("pipeline-reject-action-skip")).toHaveCount(0);
    await expect(page.getByTestId("pipeline-reject-action-delete")).toHaveCount(0);

    // Start in Sample photos -> Left swipe button always reads Delete
    await page.getByTestId("btn-gate-try-sample").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(page.getByTestId("btn-inbox-discard")).toContainText("Delete");

    // Click Delete on photo #1 & Keep photo #2 -> Output always shows "To Delete" tab with safe delete button
    await page.getByTestId("btn-inbox-discard").click();
    await page.getByTestId("btn-inbox-keep").click();
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("outbox-tab-skipped")).toContainText("To Delete");
    await page.getByTestId("outbox-tab-skipped").click();
    await expect(page.getByTestId("btn-outbox-delete-sources")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });
});
