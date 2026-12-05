import { expect, test } from "@playwright/test";

test.describe("v0.68.0 Sprint 3: 3-Card Import Sources Hub & End-of-Triage Publish Bar", () => {
  test("Desktop TopBar opens 3-Card Import Hub (Google Photos, Drive/image.canon, Local) and Inbox shows Publish Keepers pill", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Open 3-Card Import Hub from TopBar
    await page.getByTestId("btn-import-folder").click();
    await expect(page.getByTestId("import-hub-modal")).toBeVisible();
    await expect(page.getByTestId("import-card-google-photos")).toBeVisible();
    await expect(page.getByTestId("import-card-google-drive")).toBeVisible();
    await expect(page.getByTestId("import-card-local")).toBeVisible();

    // Verify Escape closes the Import Hub cleanly
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("import-hub-modal")).toBeHidden();

    // Keep one photo -> Publish N -> Google Photos pill appears in Inbox top strip!
    await page.getByTestId("btn-inbox-keep").click();
    const publishPill = page.getByTestId("btn-inbox-publish-keepers");
    await expect(publishPill).toBeVisible();
    await expect(publishPill).toContainText("Publish 1");

    // Clicking Publish Keepers pill opens Google Photos Publish modal directly
    await publishPill.click();
    await expect(page.getByTestId("google-photos-publish-modal")).toBeVisible();
  });

  test("iPhone SE 375x667 Import Hub stacks 3 cards cleanly with zero horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    await page.getByTestId("btn-import-folder").click();
    await expect(page.getByTestId("import-hub-modal")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await expect(page.getByTestId("import-card-google-photos")).toBeVisible();
    await expect(page.getByTestId("import-card-google-drive")).toBeVisible();
    await expect(page.getByTestId("import-card-local")).toBeVisible();
  });
});
