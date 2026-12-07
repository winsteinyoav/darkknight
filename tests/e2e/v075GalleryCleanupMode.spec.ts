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

  test("Zoomed image touch pinch & drag has zero jump, disables transition during pan, and zooms past 1:1", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByTestId("btn-gate-try-sample").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();
    await expect(page.getByTestId("inbox-canvas")).toBeVisible();

    const samples = await page.evaluate(async () => {
      const vp = document.querySelector('[data-testid="inbox-stage-viewport"]') as HTMLElement;
      const canvas = document.querySelector('[data-testid="inbox-canvas"]') as HTMLElement;
      const rect = vp.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;

      const sendTouch = (type: string, id: number, x: number, y: number, isPrimary: boolean) => {
        const ev = new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: id,
          pointerType: "touch",
          clientX: x,
          clientY: y,
          isPrimary,
        });
        vp.dispatchEvent(ev);
      };
      const tick = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const readState = () => {
        const m = canvas.style.transform.match(
          /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0px\)(?:\s*scale\(([-\d.]+)\))?/
        );
        const pill = document.querySelector('[data-testid="inbox-zoom-pill"]');
        const pillScale = pill ? Number(pill.getAttribute("data-zoom-scale") || "1") : 1;
        return {
          x: m ? Number(m[1]) : 0,
          y: m ? Number(m[2]) : 0,
          scale: m && m[3] ? Number(m[3]) : pillScale,
          hasCssScale: Boolean(m && m[3]),
          cssWidth: canvas.getBoundingClientRect().width,
          transition: canvas.style.transition,
        };
      };

      // 1. Two-finger pinch off-center from Fit -> scale ~4x
      sendTouch("pointerdown", 1, cx + 20, cy, true);
      sendTouch("pointerdown", 2, cx + 60, cy, false);
      sendTouch("pointermove", 2, cx + 180, cy, false);
      await tick();
      const afterPinch = readState();

      // 2. Lift finger 1 and pan with finger 2 (+30px X, +20px Y) -> must move smoothly by ~(+30, +20) with transition: none
      sendTouch("pointerup", 1, cx + 20, cy, true);
      sendTouch("pointermove", 2, cx + 210, cy + 20, false);
      await tick();
      const duringHandoffPan = readState();
      sendTouch("pointerup", 2, cx + 210, cy + 20, false);
      await tick();

      // 3. Fresh 1-finger drag (+4px threshold crossing, then +25px X, -15px Y) -> transition must be none and delta must match +25, -15
      sendTouch("pointerdown", 3, cx, cy, true);
      await tick();
      const onPanStart = readState();
      sendTouch("pointermove", 3, cx + 5, cy, true);
      await tick();
      const afterAnchor = readState();
      sendTouch("pointermove", 3, cx + 30, cy - 15, true);
      await tick();
      const afterPan = readState();
      sendTouch("pointerup", 3, cx + 30, cy - 15, true);
      await tick();

      return { afterPinch, duringHandoffPan, onPanStart, afterAnchor, afterPan };
    });

    // Zoomed well past old 2.6x cap using true CSS layout sizing (NO blurry CSS scale()!)
    expect(samples.afterPinch.scale).toBeGreaterThan(3.5);
    expect(samples.afterPinch.hasCssScale).toBe(false);
    expect(samples.afterPinch.cssWidth).toBeGreaterThan(1000);
    expect(samples.afterPinch.transition).toBe("none");
    // Off-center pinch kept focal point (non-zero pan, never wiped to 0 by stale Fit)
    expect(samples.afterPinch.x).not.toBe(0);

    // Pinch -> 1-finger handoff moved by exactly (+30, +20) with zero jump & transition: none
    expect(samples.duringHandoffPan.transition).toBe("none");
    expect(samples.duringHandoffPan.x).toBe(samples.afterPinch.x + 30);
    expect(samples.duringHandoffPan.y).toBe(samples.afterPinch.y + 20);

    // Fresh 1-finger drag disables transition immediately, 0px deadzone teleport, exact (+25, -15) travel
    expect(samples.onPanStart.transition).toBe("none");
    expect(samples.afterAnchor.x).toBe(samples.duringHandoffPan.x);
    expect(samples.afterAnchor.y).toBe(samples.duringHandoffPan.y);
    expect(samples.afterPan.transition).toBe("none");
    expect(samples.afterPan.x).toBe(samples.duringHandoffPan.x + 25);
    expect(samples.afterPan.y).toBe(samples.duringHandoffPan.y - 15);

    // Zoom pill visible and clicking it resets cleanly to Fit
    await expect(page.getByTestId("inbox-zoom-pill")).toBeVisible();
    await page.getByTestId("inbox-zoom-pill").click();
    await expect(page.getByTestId("inbox-zoom-pill")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("Blown highlight blinkies flash dark<->bright on blown pixels even after Auto-Polish, have no glowing HUD pill, and toggle in Pipeline or via J", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByTestId("pipeline-stage-polish").click();
    await expect(page.getByTestId("pipeline-switch-blinkies")).toBeChecked();
    await page.getByTestId("pipeline-stage-destination").click();
    await page.getByTestId("pipeline-dest-mobile_share").click();
    await page.getByTestId("btn-gate-start-pipeline").click();
    await expect(page.getByTestId("inbox-view")).toBeVisible();

    // No glowing HL pill in the Review HUD
    await expect(page.getByTestId("btn-inbox-blinkies")).toHaveCount(0);

    // Generate a 200x120 PNG whose left half is pure blown white (255,255,255) and right half is mid-gray (128,128,128)
    const pngBase64 = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 200;
      c.height = 120;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 100, 120);
      ctx.fillStyle = "#808080";
      ctx.fillRect(100, 0, 100, 120);
      return c.toDataURL("image/png").split(",")[1];
    });
    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "BLOWN_TEST.png", mimeType: "image/png", buffer: Buffer.from(pngBase64, "base64") },
    ]);

    const viewport = page.getByTestId("inbox-stage-viewport");
    const canvas = page.getByTestId("inbox-canvas");
    await expect(canvas).toBeVisible();
    await expect(viewport).toHaveAttribute("data-highlight-blinkies", "on");

    // Wait briefly so Auto-Polish on ingest finishes pulling highlights down, proving blinkies STILL fire!
    await page.waitForTimeout(450);

    const sampleCanvasHalves = async (targetPhase: "on" | "off") => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await expect(canvas).toHaveAttribute("data-highlight-blink-phase", targetPhase, {
          timeout: 2500,
        });
        const buf = await canvas.screenshot();
        const phaseAfter = await canvas.getAttribute("data-highlight-blink-phase");
        if (phaseAfter !== targetPhase) continue;
        return await page.evaluate(async (b64) => {
          const img = new Image();
          img.src = `data:image/png;base64,${b64}`;
          await img.decode();
          const c = document.createElement("canvas");
          c.width = img.width;
          c.height = img.height;
          const ctx = c.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          const left = ctx.getImageData(Math.floor(img.width * 0.25), Math.floor(img.height * 0.5), 1, 1).data;
          const right = ctx.getImageData(Math.floor(img.width * 0.75), Math.floor(img.height * 0.5), 1, 1).data;
          return {
            left: [left[0], left[1], left[2]],
            right: [right[0], right[1], right[2]],
          };
        }, buf.toString("base64"));
      }
      throw new Error(`Could not stably capture canvas in blink phase=${targetPhase}`);
    };

    const onPixels = await sampleCanvasHalves("on");
    const offPixels = await sampleCanvasHalves("off");

    // Blown left half MUST visibly flash dark charcoal (<35) during "on" and bright (>160) during "off"
    expect(Math.max(...onPixels.left)).toBeLessThan(35);
    expect(Math.min(...offPixels.left)).toBeGreaterThan(160);
    // Mid-gray right half MUST NOT blink dark
    expect(Math.min(...onPixels.right)).toBeGreaterThan(60);
    expect(Math.min(...offPixels.right)).toBeGreaterThan(60);

    // Toggle OFF in Pipeline -> Auto-Polish & Review
    await page.getByTestId("nav-pipeline").click();
    await page.getByTestId("pipeline-stage-polish").click();
    const blinkSwitch = page.getByTestId("pipeline-switch-blinkies");
    await expect(blinkSwitch).toBeChecked();
    await blinkSwitch.uncheck();
    await expect(blinkSwitch).not.toBeChecked();

    await page.getByTestId("nav-inbox").click();
    await expect(viewport).toHaveAttribute("data-highlight-blinkies", "off");
    await expect(canvas).toHaveAttribute("data-highlight-blink-phase", "off");
    const disabledPixels = await sampleCanvasHalves("off");
    expect(Math.min(...disabledPixels.left)).toBeGreaterThan(160);

    // Pressing J toggles blinkies back ON and syncs the Pipeline setting
    await page.keyboard.press("j");
    await expect(viewport).toHaveAttribute("data-highlight-blinkies", "on");
    await expect(canvas).toHaveAttribute("data-highlight-blink-phase", "on", { timeout: 2500 });

    expect(pageErrors).toEqual([]);
  });
});
