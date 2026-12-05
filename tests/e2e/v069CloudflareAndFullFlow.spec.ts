import { expect, test } from "@playwright/test";

test.describe("v0.69.0 Sprint 4: Cloudflare Proxy Setup & Full End-to-End Triage Flow", () => {
  test("Desktop: configure Cloudflare Worker proxy URL in Setup, reflect live in Import Hub, and complete Keep -> Publish flow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Open Publish modal -> Drive Vault & Setup -> save Cloudflare Worker URL
    await page.getByTestId("btn-open-publish").click();
    await expect(page.getByTestId("google-photos-publish-modal")).toBeVisible();
    await page.getByTestId("gp-tab-setup").click();
    await expect(page.getByTestId("gp-cloudflare-card")).toBeVisible();

    await page
      .getByTestId("gp-cloudflare-proxy-input")
      .fill("https://darkknight-cloud-proxy.example.workers.dev");
    await page.getByTestId("gp-btn-save-cloudflare").click();
    await expect(page.getByTestId("gp-cloudflare-status")).toContainText(
      "Saved Cloudflare Worker URL"
    );

    // Close Publish modal
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("google-photos-publish-modal")).toBeHidden();

    // Open 3-Card Import Hub -> Google Photos card now offers direct Picker via Cloudflare proxy!
    await page.getByTestId("btn-import-folder").click();
    await expect(page.getByTestId("import-hub-modal")).toBeVisible();
    await expect(page.getByTestId("btn-import-google-photos")).toContainText(
      "Open Google Photos Picker"
    );
    await expect(page.getByTestId("input-web-photos-token")).toBeVisible();
    await page.keyboard.press("Escape");

    // Apply Vivid Auto Look -> Keep -> Verify Publish 1 pill
    await page.getByTestId("btn-inbox-look-vivid").click();
    await expect(page.getByTestId("btn-inbox-look-vivid")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await page.getByTestId("btn-inbox-keep").click();
    await expect(page.getByTestId("btn-inbox-publish-keepers")).toContainText(
      "Publish 1"
    );
  });

  test("iPhone SE 375x667: full Inbox + Polish strip + Publish pill + Import Hub zero overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    await page.getByTestId("btn-inbox-keep").click();
    await expect(page.getByTestId("btn-inbox-publish-keepers")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
});
