import { deflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { emulateInstalledPwa } from "./helpers/darkroomFixture";

function makePngBuffer(width: number, height: number, pixelFn: (x: number, y: number) => [number, number, number]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelFn(x, y);
      raw[rowStart + 1 + x * 3] = r;
      raw[rowStart + 2 + x * 3] = g;
      raw[rowStart + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Two visually distinct 24x16 PNGs with opposite horizontal gradients (maximally distant dHash)
const IMG_SUNRISE = makePngBuffer(24, 16, (x, y) => [
  Math.round((x / 23) * 255),
  Math.round((y / 15) * 180),
  40,
]);
const IMG_NIGHT_CHECK = makePngBuffer(24, 16, (x, y) => {
  const bright = ((Math.floor(x / 3) + Math.floor(y / 3)) % 2) === 0 ? 235 : 20;
  return [255 - Math.round((x / 23) * 255), bright, 220];
});

test.describe("v0.70.0 Photo Pipeline Gate, Clean Swipe Deck & Swipe-to-Deliver Outbox", () => {
  test("Desktop 1280x800: Mandatory 2-step Gate -> Sample Sandbox -> Swipe Approve/Undo -> Outbox -> Edit Done -> Real Pipeline", async ({
    page,
  }) => {
    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    // 1. Installed PWA user sees Step 1 Role Welcome Gate first, then chooses Photographer Workflow
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();
    await expect(page.getByTestId("role-welcome-gate")).toBeVisible();
    await expect(page.getByTestId("pwa-install-gate")).toHaveCount(0);
    await page.getByTestId("mode-card-pipeline").click();
    await expect(page.getByTestId("pipeline-stage-sources")).toBeVisible();
    await expect(page.getByTestId("pipeline-stage-polish")).toBeVisible();
    await expect(page.getByTestId("pipeline-stage-destination")).toBeVisible();
    await expect(page.getByTestId("btn-gate-next-polish")).toBeVisible();

    // Try sample sandbox from the gate
    await page.getByTestId("btn-gate-try-sample").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // 2. Slim 3-tab shell: Review / Output / Settings — zero workstation clutter & no header brand icon
    await expect(page.getByTestId("nav-inbox")).toContainText("Review");
    await expect(page.getByTestId("nav-library")).toContainText("Output");
    await expect(page.getByTestId("nav-pipeline")).toContainText("Settings");
    await expect(page.locator(".top-bar .brand-icon")).toHaveCount(0);
    await expect(page.getByTestId("filter-bar")).toHaveCount(0);
    await expect(page.getByTestId("left-panel")).toHaveCount(0);

    // 3. Collapsed Look popover opens on demand -> apply Vivid look
    await expect(page.getByTestId("inbox-polish-strip")).toHaveCount(0);
    await page.getByTestId("btn-inbox-look-toggle").click();
    await expect(page.getByTestId("inbox-polish-strip")).toBeVisible();
    await page.getByTestId("btn-inbox-look-vivid").click();
    await expect(page.getByTestId("btn-inbox-look-vivid")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // 4. Approve -> 5s Undo pill appears -> Undo cancels Outbox entity cleanly
    const canvas = page.getByTestId("inbox-canvas");
    const firstId = await canvas.getAttribute("data-photo-id");
    expect(firstId).toBeTruthy();

    await page.getByTestId("btn-inbox-keep").click();
    await expect(page.getByTestId("btn-inbox-undo")).toBeVisible();
    await page.getByTestId("btn-inbox-undo").click();
    await expect(canvas).toHaveAttribute("data-photo-id", firstId!);

    // 5. Approve again -> becomes Outbox uploadable entity & delivers in Sandbox
    await page.getByTestId("btn-inbox-keep").click();
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("outbox-view")).toBeVisible();
    await expect(page.getByTestId(`outbox-card-${firstId}`)).toBeVisible();

    // 6. Drill down into Edit from Outbox -> contextual "<- Done" returns to Outbox!
    await page.getByTestId(`btn-outbox-edit-${firstId}`).click();
    await expect(page.getByTestId("btn-edit-done")).toBeVisible();
    await page.getByTestId("btn-edit-done").click();
    await expect(page.getByTestId("outbox-view")).toBeVisible();

    // 7. Interactive 3-stage Pipeline Rail + Maintenance drawer + Exit sandbox -> Real Pipeline
    await page.getByTestId("nav-pipeline").click();
    await expect(page.getByTestId("pipeline-view")).toBeVisible();
    await expect(page.getByTestId("pipeline-panel-sources")).toBeVisible();
    await page.getByTestId("pipeline-stage-polish").click();
    await expect(page.getByTestId("pipeline-panel-polish")).toBeVisible();
    await page.getByTestId("pipeline-look-filmic").click();
    await page.getByTestId("pipeline-stage-destination").click();
    await expect(page.getByTestId("pipeline-panel-destination")).toBeVisible();
    await page.getByTestId("btn-toggle-maintenance").click();
    await expect(page.getByTestId("btn-reset-pipeline-memory")).toBeVisible();
    await page.getByTestId("btn-exit-sandbox").click();
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();
    await page.getByTestId("mode-card-pipeline").click();

    await page.getByTestId("btn-gate-next-polish").click();
    await expect(page.getByTestId("pipeline-panel-polish")).toBeVisible();
    await page.getByTestId("btn-gate-next-dest").click();
    await page.getByTestId("pipeline-dest-google_photos").click();
    await page.getByTestId("input-pipeline-album").fill("Iceland 2026");
    await page.getByTestId("btn-gate-start-pipeline").click();

    await expect(page.getByTestId("inbox-view")).toBeVisible();
    // Real pipeline purges demo stock photos cleanly
    await expect(page.getByTestId("btn-inbox-import")).toBeVisible();
  });

  test("iPhone SE 375x667: Complete 2-step Gate -> Pull Photos -> High Photo Viewport Share -> Swipe Right/Left -> Outbox & Zero Overflow", async ({
    page,
  }) => {
    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");

    // Complete 2-step Gate (Choose Photographer -> Device Photos -> Auto-Polish -> Save to Device)
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();
    await page.getByTestId("mode-card-pipeline").click();
    await page.getByTestId("btn-gate-next-polish").click();
    await expect(page.getByTestId("pipeline-panel-polish")).toBeVisible();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("pipeline-dest-mobile_share").click();
    await page.getByTestId("btn-gate-start-pipeline").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Import 2 visually distinct photos via hidden file input
    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "TRIP_0001.png", mimeType: "image/png", buffer: IMG_SUNRISE },
      { name: "TRIP_0002.png", mimeType: "image/png", buffer: IMG_NIGHT_CHECK },
    ]);

    const vp = page.getByTestId("inbox-stage-viewport");
    const canvas = page.getByTestId("inbox-canvas");
    await expect(canvas).toBeVisible();
    const firstId = await canvas.getAttribute("data-photo-id");
    expect(firstId).toBeTruthy();

    // Verify clean mobile chrome leaves >= 70% of 667px viewport for the photo stage!
    const stageHeight = await vp.evaluate((el) => el.getBoundingClientRect().height);
    expect(stageHeight / 667).toBeGreaterThanOrEqual(0.7);

    // Far-right edge tap browses forward without reviewing
    await vp.dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 350, clientY: 260 });
    await vp.dispatchEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: 350, clientY: 260 });
    await expect(canvas).not.toHaveAttribute("data-photo-id", firstId!);
    const secondId = await canvas.getAttribute("data-photo-id");

    // Far-left edge tap browses back
    await vp.dispatchEvent("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 24, clientY: 260 });
    await vp.dispatchEvent("pointerup", { pointerId: 2, pointerType: "touch", clientX: 24, clientY: 260 });
    await expect(canvas).toHaveAttribute("data-photo-id", firstId!);

    // Swipe Right (+140px) -> Approve -> immediately enters Outbox
    await vp.dispatchEvent("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 90, clientY: 260 });
    await vp.dispatchEvent("pointermove", { pointerId: 3, pointerType: "touch", clientX: 230, clientY: 264 });
    await expect(page.getByTestId("inbox-swipe-stamp-keep")).toBeVisible();
    await vp.dispatchEvent("pointerup", { pointerId: 3, pointerType: "touch", clientX: 230, clientY: 264 });
    await expect(canvas).toHaveAttribute("data-photo-id", secondId!);

    // Swipe Left (-140px) -> Skip -> queue hits "All caught up!"
    await vp.dispatchEvent("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 280, clientY: 260 });
    await vp.dispatchEvent("pointermove", { pointerId: 4, pointerType: "touch", clientX: 130, clientY: 262 });
    await expect(page.getByTestId("inbox-swipe-stamp-discard")).toBeVisible();
    await vp.dispatchEvent("pointerup", { pointerId: 4, pointerType: "touch", clientX: 130, clientY: 262 });
    await expect(page.getByTestId("inbox-filtered-empty")).toBeVisible();

    // Open Outbox -> verify Ready photo & Skipped photo
    await page.getByTestId("btn-inbox-go-picks").click();
    await expect(page.getByTestId("outbox-view")).toBeVisible();
    await expect(page.getByTestId(`outbox-card-${firstId}`)).toBeVisible();
    await page.getByTestId("outbox-tab-skipped").click();
    await expect(page.getByTestId(`outbox-card-${secondId}`)).toBeVisible();

    // Zero horizontal overflow on iPhone SE
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test("Burst Left/Right navigation steps through every similar shot inside a burst without skipping", async ({
    page,
  }) => {
    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");

    await page.getByTestId("mode-card-pipeline").click();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("pipeline-dest-mobile_share").click();
    await page.getByTestId("btn-gate-start-pipeline").click();

    // Import 2 visually near-identical photos (different filenames & slightly different pixel) so they group into 1 burst
    const BURST_A = makePngBuffer(24, 16, (x, y) => [
      Math.round((x / 23) * 200),
      Math.round((y / 15) * 180),
      80,
    ]);
    const BURST_B = makePngBuffer(24, 16, (x, y) => [
      Math.round((x / 23) * 200),
      Math.round((y / 15) * 180),
      x === 0 && y === 0 ? 84 : 80,
    ]);
    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "BURST_0001.png", mimeType: "image/png", buffer: BURST_A },
      { name: "BURST_0002.png", mimeType: "image/png", buffer: BURST_B },
    ]);

    const vp = page.getByTestId("inbox-stage-viewport");
    const canvas = page.getByTestId("inbox-canvas");
    await expect(page.getByTestId("inbox-burst-strip")).toBeVisible();
    const firstBurstPhotoId = await canvas.getAttribute("data-photo-id");
    expect(firstBurstPhotoId).toBeTruthy();

    // Step across burst siblings using far-edge taps (handles starting at 1/2 or pinned 2/2)
    const counterText = (await page.getByTestId("inbox-progress-text").textContent()) ?? "";
    const startAtSecond = counterText.includes("2/2");
    const firstTapX = startAtSecond ? 24 : 350;
    const secondTapX = startAtSecond ? 350 : 24;

    await vp.dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: firstTapX, clientY: 260 });
    await vp.dispatchEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: firstTapX, clientY: 260 });
    await expect(canvas).not.toHaveAttribute("data-photo-id", firstBurstPhotoId!);

    await vp.dispatchEvent("pointerdown", { pointerId: 2, pointerType: "touch", clientX: secondTapX, clientY: 260 });
    await vp.dispatchEvent("pointerup", { pointerId: 2, pointerType: "touch", clientX: secondTapX, clientY: 260 });
    await expect(canvas).toHaveAttribute("data-photo-id", firstBurstPhotoId!);
  });
});
