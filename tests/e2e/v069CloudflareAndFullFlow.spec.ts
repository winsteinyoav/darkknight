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

  test("iPhone SE 375x667: Tinder-style swipe Right=Keep, swipe Left=Discard, far-left/right edge taps browse & zero overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    const vp = page.getByTestId("inbox-stage-viewport");
    const canvas = page.getByTestId("inbox-canvas");
    const firstId = await canvas.getAttribute("data-photo-id");
    expect(firstId).toBeTruthy();

    // Tap far-right edge (x=350 of 375px) -> browses forward WITHOUT reviewing!
    await vp.dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 350, clientY: 260 });
    await vp.dispatchEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: 350, clientY: 260 });
    await expect(canvas).not.toHaveAttribute("data-photo-id", firstId!);
    const secondId = await canvas.getAttribute("data-photo-id");
    await expect(page.getByTestId("inbox-progress-text")).toContainText("0 /");

    // Tap far-left edge (x=24 of 375px) -> browses back to first photo!
    await vp.dispatchEvent("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 24, clientY: 260 });
    await vp.dispatchEvent("pointerup", { pointerId: 2, pointerType: "touch", clientX: 24, clientY: 260 });
    await expect(canvas).toHaveAttribute("data-photo-id", firstId!);

    // Swipe Right (+140px) -> shows KEEP stamp during drag and commits KEEP on release!
    await vp.dispatchEvent("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 90, clientY: 260 });
    await vp.dispatchEvent("pointermove", { pointerId: 3, pointerType: "touch", clientX: 230, clientY: 264 });
    await expect(page.getByTestId("inbox-swipe-stamp-keep")).toBeVisible();
    await vp.dispatchEvent("pointerup", { pointerId: 3, pointerType: "touch", clientX: 230, clientY: 264 });
    await expect(page.getByTestId("inbox-filter-kept")).toContainText("1");
    await expect(page.getByTestId("btn-inbox-publish-keepers")).toBeVisible();
    await expect(canvas).toHaveAttribute("data-photo-id", secondId!);

    // Swipe Left (-140px) -> shows DISCARD stamp during drag and commits DISCARD on release!
    await vp.dispatchEvent("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 280, clientY: 260 });
    await vp.dispatchEvent("pointermove", { pointerId: 4, pointerType: "touch", clientX: 130, clientY: 262 });
    await expect(page.getByTestId("inbox-swipe-stamp-discard")).toBeVisible();
    await vp.dispatchEvent("pointerup", { pointerId: 4, pointerType: "touch", clientX: 130, clientY: 262 });
    await expect(page.getByTestId("inbox-filter-discarded")).toContainText("1");

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
});
