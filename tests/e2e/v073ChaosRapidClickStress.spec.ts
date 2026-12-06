import { test, expect } from "@playwright/test";
import zlib from "zlib";
import { emulateInstalledPwa } from "./helpers/darkroomFixture";

function buildPng(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number]
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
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
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const off = y * (1 + width * 3);
    rows[off] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelFn(x, y);
      rows[off + 1 + x * 3] = r;
      rows[off + 2 + x * 3] = g;
      rows[off + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// 4 structurally distinct patterns (large dHash Hamming distance > 20) so they never cluster as bursts
const IMG_1 = buildPng(24, 24, (_x, y) => (y < 12 ? [245, 240, 220] : [15, 20, 35]));
const IMG_2 = buildPng(24, 24, (x, _y) => (x < 12 ? [15, 25, 40] : [250, 235, 210]));
const IMG_3 = buildPng(24, 24, (x, y) => ((Math.floor(x / 6) + Math.floor(y / 6)) % 2 === 0 ? [240, 240, 240] : [15, 15, 15]));
const IMG_4 = buildPng(24, 24, (x, y) => (Math.hypot(x - 12, y - 12) < 7 ? [250, 250, 245] : [20, 20, 30]));

test.describe("v0.73.0 Chaos Rapid-Click & DDoS Stress Suite", () => {
  test("Desktop: Triple-clicking Sample Preview, spamming Pipeline stage tabs & Looks produces 0 duplicates and 0 errors", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();

    // DDoS: rapid triple-click "Preview with sample photos"
    const sampleBtn = page.getByTestId("btn-gate-try-sample");
    await sampleBtn.click({ clickCount: 3, delay: 10 }).catch(() => {});
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // Must have exact demo count (6) — NEVER 12 or 18 duplicated IDs!
    await expect(page.getByTestId("inbox-progress-text")).toContainText("6 left");

    // Rapidly hammer Pipeline stage tabs and Look pills
    await page.getByTestId("nav-pipeline").click();
    await expect(page.getByTestId("pipeline-view")).toBeVisible();
    for (let i = 0; i < 3; i += 1) {
      await page.getByTestId("pipeline-stage-polish").click();
      await page.getByTestId("pipeline-look-vivid").click();
      await page.getByTestId("pipeline-look-filmic").click();
      await page.getByTestId("pipeline-look-bw").click();
      await page.getByTestId("pipeline-stage-destination").click();
      await page.getByTestId("pipeline-stage-sources").click();
    }

    // Exit sandbox -> choose Photographer -> triple-click Start Pipeline
    await page.getByTestId("btn-exit-sandbox").click();
    await expect(page.getByTestId("pipeline-setup-gate")).toBeVisible();
    await page.getByTestId("mode-card-pipeline").click();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("btn-gate-start-pipeline").click({ clickCount: 3, delay: 10 }).catch(() => {});
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("iPhone SE: Duplicate file re-import, Edit->Done card retention, mid-deck approve/undo spam & Look thrash", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");
    await page.getByTestId("mode-card-pipeline").click();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("pipeline-dest-mobile_share").click();
    await page.getByTestId("btn-gate-start-pipeline").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    const files = [
      { name: "TRIP_A.png", mimeType: "image/png", buffer: IMG_1 },
      { name: "TRIP_B.png", mimeType: "image/png", buffer: IMG_2 },
      { name: "TRIP_C.png", mimeType: "image/png", buffer: IMG_3 },
      { name: "TRIP_D.png", mimeType: "image/png", buffer: IMG_4 },
    ];

    // Import batch twice back-to-back -> dedupe MUST keep exactly 4 cards!
    await page.getByTestId("browser-file-input").setInputFiles(files);
    await expect(page.getByTestId("inbox-progress-text")).toContainText("4 left");
    await page.getByTestId("browser-file-input").setInputFiles(files);
    await page.waitForTimeout(200);
    await expect(page.getByTestId("inbox-progress-text")).toContainText("4 left");

    const canvas = page.getByTestId("inbox-canvas");
    const firstId = await canvas.getAttribute("data-photo-id");
    expect(firstId).toBeTruthy();

    // Navigate forward to Card #2
    await page.keyboard.press("ArrowRight");
    await expect(canvas).not.toHaveAttribute("data-photo-id", firstId!);
    const secondId = await canvas.getAttribute("data-photo-id");
    expect(secondId).toBeTruthy();

    // Full app reload (reopen PWA): MUST resume right on Card #2 (NEVER jump to the newest/last Card #4!)
    await page.reload();
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(canvas).toHaveAttribute("data-photo-id", secondId!);

    // Edit -> double-click Done MUST stay on Card #2 (NEVER teleport back to Card #0!)
    await page.getByTestId("btn-inbox-edit").click();
    await expect(page.getByTestId("btn-edit-done")).toBeVisible();
    await page.getByTestId("btn-edit-done").click({ clickCount: 2, delay: 10 }).catch(() => {});
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(canvas).toHaveAttribute("data-photo-id", secondId!);

    // Mid-deck Approve on Card #2 -> must advance to Card #3 (NOT Card #0!), then Undo returns to Card #2
    await page.getByTestId("btn-inbox-keep").click();
    await expect(canvas).not.toHaveAttribute("data-photo-id", secondId!);
    await expect(canvas).not.toHaveAttribute("data-photo-id", firstId!);
    await expect(page.getByTestId("btn-inbox-undo")).toBeVisible();
    await page.getByTestId("btn-inbox-undo").click();
    await expect(canvas).toHaveAttribute("data-photo-id", secondId!);

    // Rapidly thrash Look buttons then rapidly approve/skip all 4 cards
    await page.getByTestId("btn-inbox-look-toggle").click();
    await page.getByTestId("btn-inbox-look-vivid").click();
    await page.getByTestId("btn-inbox-look-filmic").click();
    await page.getByTestId("btn-inbox-look-bw").click();
    await page.getByTestId("btn-inbox-look-toggle").click();

    // Curved diagonal thumb swipes (starting mostly vertical then sweeping diagonally!)
    // Down-right arc on Card #2 -> Approve
    const vp = page.getByTestId("inbox-stage-viewport");
    await vp.dispatchEvent("pointerdown", { pointerId: 21, pointerType: "touch", isPrimary: true, clientX: 110, clientY: 220 });
    await vp.dispatchEvent("pointermove", { pointerId: 21, pointerType: "touch", isPrimary: true, clientX: 114, clientY: 230 }); // initial vertical start!
    await vp.dispatchEvent("pointermove", { pointerId: 21, pointerType: "touch", isPrimary: true, clientX: 220, clientY: 295 }); // diagonal down-right!
    await expect(page.getByTestId("inbox-swipe-stamp-keep")).toBeVisible();
    await vp.dispatchEvent("pointerup", { pointerId: 21, pointerType: "touch", isPrimary: true, clientX: 220, clientY: 295 });
    await expect(canvas).not.toHaveAttribute("data-photo-id", secondId!);
    const afterDiagApproveId = await canvas.getAttribute("data-photo-id");

    // Up-left arc -> Skip
    await vp.dispatchEvent("pointerdown", { pointerId: 22, pointerType: "touch", isPrimary: true, clientX: 260, clientY: 320 });
    await vp.dispatchEvent("pointermove", { pointerId: 22, pointerType: "touch", isPrimary: true, clientX: 256, clientY: 308 }); // initial upward start!
    await vp.dispatchEvent("pointermove", { pointerId: 22, pointerType: "touch", isPrimary: true, clientX: 150, clientY: 245 }); // diagonal up-left!
    await expect(page.getByTestId("inbox-swipe-stamp-discard")).toBeVisible();
    await vp.dispatchEvent("pointerup", { pointerId: 22, pointerType: "touch", isPrimary: true, clientX: 150, clientY: 245 });
    await expect(canvas).not.toHaveAttribute("data-photo-id", afterDiagApproveId!);

    for (let i = 0; i < 4; i += 1) {
      if (await page.getByTestId("btn-inbox-keep").isVisible().catch(() => false)) {
        await page.getByTestId(i % 2 === 0 ? "btn-inbox-keep" : "btn-inbox-discard").click();
      }
    }
    await expect(page.getByTestId("inbox-filtered-empty")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("Desktop: Offline/Online flapping + Outbox tab & Restore/Undo spam produces 0 failures and 0 errors", async ({
    page,
    context,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await emulateInstalledPwa(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.getByTestId("mode-card-pipeline").click();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("pipeline-dest-google_photos").click();
    await page.getByTestId("btn-gate-start-pipeline").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "OFF_1.png", mimeType: "image/png", buffer: IMG_1 },
      { name: "OFF_2.png", mimeType: "image/png", buffer: IMG_2 },
    ]);
    await expect(page.getByTestId("inbox-progress-text")).toContainText("2 left");

    // Go offline, approve 1 & skip 1 -> Outbox MUST show calm "Waiting for Wi-Fi" (0 red Failed badges!)
    await context.setOffline(true);
    await page.getByTestId("btn-inbox-keep").click();
    await page.getByTestId("btn-inbox-discard").click();

    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("outbox-view")).toBeVisible();
    await expect(page.getByTestId("outbox-view")).toContainText("Waiting for Wi-Fi");
    await expect(page.getByTestId("outbox-view")).not.toContainText("Failed");

    // Rapid offline <-> online flapping while spamming Outbox tabs
    for (let i = 0; i < 3; i += 1) {
      await context.setOffline(i % 2 === 0);
      await page.getByTestId("outbox-tab-skipped").click();
      await page.getByTestId("outbox-tab-delivered").click();
      await page.getByTestId("outbox-tab-ready").click();
    }
    await context.setOffline(false);

    // Double-click Restore & Approve on Skipped tab -> zero duplicate cards
    await page.getByTestId("outbox-tab-skipped").click();
    const restoreBtn = page.locator("[data-testid^='btn-outbox-restore-']").first();
    await expect(restoreBtn).toBeVisible();
    await restoreBtn.click({ clickCount: 2, delay: 10 }).catch(() => {});

    await page.getByTestId("outbox-tab-ready").click();
    const cards = page.locator("[data-testid^='outbox-card-']");
    await expect(cards).toHaveCount(2);
    expect(pageErrors).toEqual([]);
  });
});
