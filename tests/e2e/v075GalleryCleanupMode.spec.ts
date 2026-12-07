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
});
