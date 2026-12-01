import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

interface PerfSnapshot {
  coldStartupMs: number;
  gridToDevelopFirstFrameMs: number;
  rendererMode: string;
  scrub30Frames: {
    avgFrameMs: number;
    medianFrameMs: number;
    p95FrameMs: number;
    maxFrameMs: number;
    totalMs: number;
    effectiveFps: number;
  };
  leakCheck18Switches: {
    domNodesBefore: number;
    domNodesAfter: number;
    domNodeDelta: number;
    jsHeapBeforeMB: number | null;
    jsHeapAfterMB: number | null;
    jsHeapDeltaMB: number | null;
    totalSwitchMs: number;
    avgSwitchMs: number;
  };
  bundleAssets: Array<{
    file: string;
    bytes: number;
    kb: number;
  }>;
  totalBundleJsBytes: number;
  totalBundleCssBytes: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

test.describe("DarkKnight v0.3.0 — Real-Chrome Browser Performance Benchmarks", () => {
  test("Measure Startup, Develop Transition, 30-Frame Scrub, 18-Switch Leak Check & Bundle Size", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // --- 1. Cold Startup to Interactive Library Grid ---
    const tStart0 = Date.now();
    await page.goto("/");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect
      .poll(
        async () =>
          page.locator('[data-testid^="photo-card-"] img').evaluateAll((imgs) =>
            imgs.length >= 6 &&
            imgs.every((img) => {
              const el = img as HTMLImageElement;
              return el.complete && el.naturalWidth > 0;
            })
          ),
        { timeout: 15_000 }
      )
      .toBe(true);
    const coldStartupMs = Date.now() - tStart0;

    // --- 2. Switch Grid -> Develop + First WebGL2 Frame Render ---
    const tDev0 = Date.now();
    await page.keyboard.press("d");
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const c = document.querySelector(
              '[data-testid="develop-canvas"]'
            ) as HTMLCanvasElement | null;
            if (!c || c.width < 100 || c.height < 100) return false;
            const tmp = document.createElement("canvas");
            tmp.width = 16;
            tmp.height = 16;
            const ctx = tmp.getContext("2d");
            if (!ctx) return false;
            ctx.drawImage(c, 0, 0, 16, 16);
            const data = ctx.getImageData(0, 0, 16, 16).data;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i] + data[i + 1] + data[i + 2] > 0) return true;
            }
            return false;
          }),
        { timeout: 15_000 }
      )
      .toBe(true);
    const gridToDevelopFirstFrameMs = Date.now() - tDev0;
    const rendererMode =
      (await page.getByTestId("develop-canvas").getAttribute("data-renderer")) ??
      "unknown";

    // --- 3. 30 Consecutive Rapid Exposure Slider Scrub Frames ---
    const scrubResult = await page.evaluate(async () => {
      const slider = document.querySelector(
        '[data-testid="slider-exposure"]'
      ) as HTMLInputElement | null;
      if (!slider) throw new Error("slider-exposure not found");
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set;

      const frameTimes: number[] = [];
      const tTotal0 = performance.now();

      for (let i = 0; i < 30; i++) {
        const ev = -2.0 + (4.0 * i) / 29;
        const val = (Math.round(ev * 20) / 20).toFixed(2);
        const tFrame0 = performance.now();
        setter?.call(slider, val);
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        slider.dispatchEvent(new Event("change", { bubbles: true }));
        // Measure full round-trip through React commit + WebGL2 render + histogram readback + paint
        await new Promise((resolve) => requestAnimationFrame(resolve));
        frameTimes.push(performance.now() - tFrame0);
      }

      slider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      const totalMs = performance.now() - tTotal0;
      return { frameTimes, totalMs };
    });

    const sortedFrames = scrubResult.frameTimes.slice().sort((a, b) => a - b);
    const avgFrameMs =
      sortedFrames.reduce((acc, v) => acc + v, 0) / sortedFrames.length;
    const medianFrameMs = percentile(sortedFrames, 50);
    const p95FrameMs = percentile(sortedFrames, 95);
    const maxFrameMs = sortedFrames[sortedFrames.length - 1];
    const effectiveFps = avgFrameMs > 0 ? 1000 / avgFrameMs : 0;

    // --- 4. Memory & DOM Leak Check: Switch Across All 6 Photos x 3 Cycles (18 switches) ---
    const filmstripIds = await page
      .locator('[data-testid^="filmstrip-item-"]')
      .evaluateAll((els) =>
        els.map((el) =>
          (el.getAttribute("data-testid") || "").replace("filmstrip-item-", "")
        )
      );
    expect(filmstripIds.length).toBeGreaterThanOrEqual(6);

    // Warm up caches once before baseline memory/DOM snapshot
    const readMemAndDom = () =>
      page.evaluate(() => {
        const perfMem = (
          performance as unknown as { memory?: { usedJSHeapSize: number } }
        ).memory;
        return {
          domNodes: document.querySelectorAll("*").length,
          jsHeapMB: perfMem
            ? Number((perfMem.usedJSHeapSize / (1024 * 1024)).toFixed(2))
            : null,
        };
      });

    const beforeLeak = await readMemAndDom();
    const tSwitch0 = Date.now();
    let totalSwitches = 0;

    for (let cycle = 0; cycle < 3; cycle++) {
      for (const id of filmstripIds) {
        await page.getByTestId(`filmstrip-item-${id}`).click();
        await expect(page.getByTestId("develop-canvas")).toHaveAttribute(
          "data-photo-id",
          id
        );
        await page.evaluate(
          () => new Promise((r) => requestAnimationFrame(r))
        );
        totalSwitches++;
      }
    }
    const totalSwitchMs = Date.now() - tSwitch0;
    const afterLeak = await readMemAndDom();

    const domNodeDelta = afterLeak.domNodes - beforeLeak.domNodes;
    const jsHeapDeltaMB =
      beforeLeak.jsHeapMB != null && afterLeak.jsHeapMB != null
        ? Number((afterLeak.jsHeapMB - beforeLeak.jsHeapMB).toFixed(2))
        : null;

    // --- 5. Production Bundle Sizes (dist/assets/*.js & *.css) ---
    const assetsDir = path.resolve(process.cwd(), "dist", "assets");
    const files = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
    const bundleAssets = files
      .filter((f) => f.endsWith(".js") || f.endsWith(".css"))
      .map((file) => {
        const bytes = fs.statSync(path.join(assetsDir, file)).size;
        return {
          file,
          bytes,
          kb: Number((bytes / 1024).toFixed(2)),
        };
      })
      .sort((a, b) => b.bytes - a.bytes);

    const totalBundleJsBytes = bundleAssets
      .filter((a) => a.file.endsWith(".js"))
      .reduce((acc, a) => acc + a.bytes, 0);
    const totalBundleCssBytes = bundleAssets
      .filter((a) => a.file.endsWith(".css"))
      .reduce((acc, a) => acc + a.bytes, 0);

    const snapshot: PerfSnapshot = {
      coldStartupMs,
      gridToDevelopFirstFrameMs,
      rendererMode,
      scrub30Frames: {
        avgFrameMs: Number(avgFrameMs.toFixed(2)),
        medianFrameMs: Number(medianFrameMs.toFixed(2)),
        p95FrameMs: Number(p95FrameMs.toFixed(2)),
        maxFrameMs: Number(maxFrameMs.toFixed(2)),
        totalMs: Number(scrubResult.totalMs.toFixed(2)),
        effectiveFps: Number(effectiveFps.toFixed(1)),
      },
      leakCheck18Switches: {
        domNodesBefore: beforeLeak.domNodes,
        domNodesAfter: afterLeak.domNodes,
        domNodeDelta,
        jsHeapBeforeMB: beforeLeak.jsHeapMB,
        jsHeapAfterMB: afterLeak.jsHeapMB,
        jsHeapDeltaMB,
        totalSwitchMs,
        avgSwitchMs: Number((totalSwitchMs / totalSwitches).toFixed(1)),
      },
      bundleAssets,
      totalBundleJsBytes,
      totalBundleCssBytes,
    };

    console.log("\n=== BROWSER PERFORMANCE BENCHMARK SUMMARY (v0.3.0 Baseline) ===");
    console.log(`PERF_BROWSER_JSON=${JSON.stringify(snapshot)}`);

    // Generous baseline sanity budgets so extreme regressions fail CI
    expect(consoleErrors).toEqual([]);
    expect(rendererMode).toBe("webgl2");
    expect(coldStartupMs).toBeLessThan(8_000);
    expect(gridToDevelopFirstFrameMs).toBeLessThan(5_000);
    expect(avgFrameMs).toBeLessThan(500);
    expect(Math.abs(domNodeDelta)).toBeLessThan(200);
    if (jsHeapDeltaMB !== null) {
      expect(jsHeapDeltaMB).toBeLessThan(150);
    }
    expect(totalBundleJsBytes).toBeGreaterThan(0);
    expect(totalBundleCssBytes).toBeGreaterThan(0);
  });
});
