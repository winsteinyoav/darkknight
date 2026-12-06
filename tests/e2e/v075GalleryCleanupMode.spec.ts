import { expect, test } from "@playwright/test";
import { emulateInstalledPwa } from "./helpers/darkroomFixture";

test.describe("v0.75.0 Dual-Mode Initial Setup & Gallery Cleanup Flow", () => {
  test("Uninstalled browser tab is gated strictly on Add to Home Screen until installed", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    // Only the Install Gate is visible — NO role cards, NO sample link, NO way to bypass!
    await expect(page.getByTestId("pwa-install-gate")).toBeVisible();
    await expect(page.getByTestId("role-welcome-gate")).toHaveCount(0);
    await expect(page.getByTestId("mode-card-cleanup")).toHaveCount(0);
    await expect(page.getByTestId("mode-card-pipeline")).toHaveCount(0);
    await expect(page.getByTestId("btn-gate-try-sample")).toHaveCount(0);

    // Once the browser fires appinstalled, the app unlocks Step 1 Role Welcome Gate cleanly
    await page.evaluate(() => window.dispatchEvent(new Event("appinstalled")));
    await expect(page.getByTestId("pwa-install-gate")).toHaveCount(0);
    await expect(page.getByTestId("role-welcome-gate")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("First-run Role Picker -> Gallery Cleanup Sample Flow -> Trash Queue -> Switch back to Photo Pipeline", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    // 1. Step 1 Role Welcome Gate shows both role cards (no cluttered stages yet)
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();
    await expect(page.getByTestId("role-welcome-gate")).toBeVisible();
    await expect(page.getByTestId("pwa-install-gate")).toHaveCount(0);
    await expect(page.getByTestId("mode-card-pipeline")).toBeVisible();
    await expect(page.getByTestId("mode-card-cleanup")).toBeVisible();
    await expect(page.getByTestId("pipeline-stage-polish")).toHaveCount(0);

    // 2. Select "Clean Up My Photos" -> toned-down setup with ZERO Google Drive, ZERO redundant checkbox
    await page.getByTestId("mode-card-cleanup").click();
    await expect(page.getByTestId("cleanup-setup-panel")).toBeVisible();
    await expect(page.getByTestId("pipeline-source-google_drive")).toHaveCount(0);
    await expect(page.locator('[data-testid="cleanup-setup-panel"] .pipeline-check')).toHaveCount(0);
    await expect(page.getByTestId("pipeline-stage-polish")).toHaveCount(0);
    await expect(page.getByTestId("cleanup-browser-notice")).toBeVisible();
    await expect(page.getByTestId("btn-gate-change-role")).toBeVisible();
    await expect(page.getByTestId("btn-gate-start-cleanup")).toBeVisible();

    // 3. Enter Sample Cleanup mode -> Clean / Trash / Setup tabs, NO Look or Edit buttons!
    await page.getByTestId("btn-gate-try-sample").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(page.getByTestId("nav-inbox")).toContainText("Clean");
    await expect(page.getByTestId("nav-library")).toContainText("Trash");
    await expect(page.getByTestId("nav-pipeline")).toContainText("Settings");
    await expect(page.getByTestId("btn-inbox-look-toggle")).toHaveCount(0);
    await expect(page.getByTestId("btn-inbox-edit")).toHaveCount(0);

    // 4. Swipe Left -> shows TRASH stamp, stages into Trash Queue & live MB pill appears
    const vp = page.getByTestId("inbox-stage-viewport");
    const canvas = page.getByTestId("inbox-canvas");
    const firstId = await canvas.getAttribute("data-photo-id");
    expect(firstId).toBeTruthy();

    await vp.dispatchEvent("pointerdown", {
      pointerId: 31,
      pointerType: "touch",
      isPrimary: true,
      clientX: 280,
      clientY: 280,
    });
    await vp.dispatchEvent("pointermove", {
      pointerId: 31,
      pointerType: "touch",
      isPrimary: true,
      clientX: 150,
      clientY: 290,
    });
    await expect(page.getByTestId("inbox-swipe-stamp-discard")).toContainText("DELETE");
    await vp.dispatchEvent("pointerup", {
      pointerId: 31,
      pointerType: "touch",
      isPrimary: true,
      clientX: 150,
      clientY: 290,
    });
    await expect(canvas).not.toHaveAttribute("data-photo-id", firstId!);

    // 5. Undo pill works & decrements Trash badge back to 0, then re-trash via Trash button
    await expect(page.getByTestId("btn-inbox-undo")).toBeVisible();
    await page.getByTestId("btn-inbox-undo").click();
    await expect(canvas).toHaveAttribute("data-photo-id", firstId!);
    await page.getByTestId("btn-inbox-discard").click();
    await expect(page.getByTestId("nav-library")).toContainText("1");

    // 6. Keep next photo (must stay out of Trash Queue)
    await page.getByTestId("btn-inbox-keep").click();

    // 7. Open Trash tab -> verify card, size counter, confirmation dialog & demo Trash execution
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("trash-queue-view")).toBeVisible();
    await expect(page.getByTestId("trash-total-size")).toContainText("1 photo");
    await page.getByTestId("btn-trash-execute").click();
    await expect(page.getByTestId("trash-confirm-modal")).toBeVisible();
    await page.getByTestId("btn-trash-confirm-ok").click();
    await expect(page.getByTestId("trash-celebration")).toBeVisible();
    await expect(page.getByTestId("trash-celebration")).toContainText("Cleaned up!");

    // 8. Switch back to Photo Pipeline via Setup -> Exit Sandbox -> Gate defaults cleanly
    await page.getByTestId("nav-pipeline").click();
    await page.getByTestId("btn-exit-sandbox").click();
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();
    await page.getByTestId("mode-card-pipeline").click();
    await expect(page.getByTestId("pipeline-stage-sources")).toBeVisible();
    await expect(page.getByTestId("pipeline-stage-polish")).toBeVisible();
    await expect(page.getByTestId("pipeline-stage-destination")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("Photographer Mode: Left Swipe Action switches dynamically between Delete Source and Skip Only", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    // Start in default Photo Pipeline (Delete Source default) using Sample photos
    await page.getByTestId("btn-gate-try-sample").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(page.getByTestId("btn-inbox-discard")).toContainText("Delete");

    // Swipe/click Delete on photo #1 & Keep photo #2 -> Outbox shows "To Delete" tab with safe delete button
    await page.getByTestId("btn-inbox-discard").click();
    await page.getByTestId("btn-inbox-keep").click();
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("outbox-tab-skipped")).toContainText("To Delete");
    await page.getByTestId("outbox-tab-skipped").click();
    await expect(page.getByTestId("btn-outbox-delete-sources")).toBeVisible();

    // Switch Pipeline Stage 2 Left Swipe Action to "Skip Only" -> wording updates to Skip / Skipped
    await page.getByTestId("nav-pipeline").click();
    await page.getByTestId("btn-exit-sandbox").click();
    await page.getByTestId("mode-card-pipeline").click();
    await page.getByTestId("pipeline-stage-polish").click();
    await page.getByTestId("pipeline-reject-action-skip").click();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("btn-gate-start-pipeline").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Load sample again or check Outbox tab wording directly -> "Skipped" with 0 delete button
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("outbox-tab-skipped")).toContainText("Skipped");
    await page.getByTestId("outbox-tab-skipped").click();
    await expect(page.getByTestId("btn-outbox-delete-sources")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });
});
