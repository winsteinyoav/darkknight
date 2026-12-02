import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type {
  GoldenParityVector,
  WebglD11SpatialReport,
  WebglD12DcpSpatialReport,
  WebglD13Pass1CacheReport,
  WebglParityReport,
  WebglPerspectiveSpatialReport,
} from "../../src/engine/webglParityHarness";

interface GoldenSpecFile {
  version: string;
  maxChannelDelta: number;
  vectors: GoldenParityVector[];
}

function loadGoldenVectors(): GoldenSpecFile {
  const specPath = path.resolve(
    process.cwd(),
    "shared",
    "pipeline_golden_vectors.json"
  );
  return JSON.parse(fs.readFileSync(specPath, "utf-8")) as GoldenSpecFile;
}

test.describe("ARCH-038 / ARCH-040 / ARCH-042 / ARCH-046-074: Real-Chrome Live WebGL2 GPU 108-Vector Parity Gate", () => {
  test("AC-D18.1: executes all 108 canonical golden vectors on real compiled WebGL2 shaders within <= 3/255 in < 9s", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const spec = loadGoldenVectors();
    expect(spec.vectors.length).toBeGreaterThanOrEqual(108);
    expect(spec.vectors.length).toBe(108);

    await page.goto("/?dkParity=1", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15_000 });
    await page.waitForFunction(
      () => Boolean(window.__DK_WEBGL_PARITY__?.runVectors),
      { timeout: 10_000 }
    );

    const report = await page.evaluate(
      (vectors: GoldenParityVector[]): WebglParityReport => {
        return window.__DK_WEBGL_PARITY__!.runVectors(vectors, 3 / 255);
      },
      spec.vectors
    );

    expect(report.rendererMode, "Must execute on real WebGL2 GPU shaders, not Canvas2D").toBe(
      "webgl2"
    );
    expect(report.totalCount).toBe(108);
    expect(
      report.failures,
      `WebGL2 GPU parity failures: ${JSON.stringify(report.failures.slice(0, 5))}`
    ).toEqual([]);
    expect(report.passedCount).toBe(108);
    expect(report.maxDelta255).toBeLessThanOrEqual(3);
    expect(report.durationMs).toBeLessThan(process.env.CI ? 30_000 : 9_000);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("AC-D9.2b / ARCH-040: real WebGL2 GPU Perspective Keystone homography warps UV gradients within <= 3/255 with zero black corners", async ({
    page,
  }) => {
    await page.goto("/?dkParity=1", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15_000 });
    await page.waitForFunction(
      () => Boolean(window.__DK_WEBGL_PARITY__?.runPerspectiveSpatialCheck),
      { timeout: 10_000 }
    );

    const spatial = await page.evaluate((): WebglPerspectiveSpatialReport => {
      return window.__DK_WEBGL_PARITY__!.runPerspectiveSpatialCheck();
    });

    expect(spatial.rendererMode).toBe("webgl2");
    expect(spatial.checkedPoints).toBe(24);
    expect(spatial.failures).toEqual([]);
    expect(spatial.maxDelta255).toBeLessThanOrEqual(3);
    expect(spatial.minCornerBlue255).toBeGreaterThanOrEqual(177);
  });

  test("AC-D11.3 / ARCH-046/047/049: real WebGL2 GPU Texture DoG (+80/-80), Edge-Gated Defringe (>=95% flat / >=80% edge) & lazy Brush shader", async ({
    page,
  }) => {
    await page.goto("/?dkParity=1", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15_000 });
    await page.waitForFunction(
      () => Boolean(window.__DK_WEBGL_PARITY__?.runD11SpatialGpuParityCheck),
      { timeout: 10_000 }
    );

    const d11 = await page.evaluate((): WebglD11SpatialReport => {
      return window.__DK_WEBGL_PARITY__!.runD11SpatialGpuParityCheck();
    });

    expect(d11.rendererMode).toBe("webgl2");
    expect(d11.failures).toEqual([]);
    expect(d11.texturePlusMaxDelta255).toBeLessThanOrEqual(3);
    expect(d11.textureMinusMaxDelta255).toBeLessThanOrEqual(3);
    expect(d11.defringeMaxDelta255).toBeLessThanOrEqual(3);
    expect(d11.flatPurpleRetention).toBeGreaterThanOrEqual(0.95);
    expect(d11.flatGreenRetention).toBeGreaterThanOrEqual(0.95);
    expect(d11.edgePurpleRemoval).toBeGreaterThanOrEqual(0.8);
    expect(d11.edgeGreenRemoval).toBeGreaterThanOrEqual(0.8);
    expect(d11.brushLazyBefore).toBe(false);
    expect(d11.brushLazyAfter).toBe(true);
  });

  test("AC-D12.3 / ARCH-050: real WebGL2 GPU Spatial DCP Dehaze (+80 hazy vs shadow, -60 mist) & lazy #ifdef ENABLE_DCP_DEHAZE", async ({
    page,
  }) => {
    await page.goto("/?dkParity=1", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15_000 });
    await page.waitForFunction(
      () => Boolean(window.__DK_WEBGL_PARITY__?.runD12DcpSpatialGpuParityCheck),
      { timeout: 10_000 }
    );

    const d12 = await page.evaluate((): WebglD12DcpSpatialReport => {
      return window.__DK_WEBGL_PARITY__!.runD12DcpSpatialGpuParityCheck();
    });

    expect(d12.rendererMode).toBe("webgl2");
    expect(d12.failures).toEqual([]);
    expect(d12.dehazePlusMaxDelta255).toBeLessThanOrEqual(3);
    expect(d12.mistMinusMaxDelta255).toBeLessThanOrEqual(3);
    expect(d12.hazyLumDrop).toBeGreaterThan(d12.shadowLumDrop + 0.08);
    expect(d12.mistLumLift).toBeGreaterThanOrEqual(0.15);
    expect(d12.dcpLazyBefore).toBe(false);
    expect(d12.dcpLazyAfterV1).toBe(false);
    expect(d12.dcpLazyAfterV2).toBe(true);
  });

  test("AC-D13.3 / ARCH-056: real WebGL2 Pass-1 Dirty-Signature Cache skips Pass 1 across Vignette, Clarity, Horizontal Split & Mask Intersect within <= 2/255", async ({
    page,
  }) => {
    await page.goto("/?dkParity=1", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15_000 });
    await page.waitForFunction(
      () => Boolean(window.__DK_WEBGL_PARITY__?.runD13Pass1CacheGpuCheck),
      { timeout: 10_000 }
    );

    const d13 = await page.evaluate((): WebglD13Pass1CacheReport => {
      return window.__DK_WEBGL_PARITY__!.runD13Pass1CacheGpuCheck();
    });

    expect(d13.rendererMode).toBe("webgl2");
    expect(d13.failures).toEqual([]);
    expect(d13.pass1RenderCount).toBe(1);
    expect(d13.pass2RenderCount).toBe(4);
    expect(d13.pass1AfterBwEdit).toBe(2);
    expect(d13.pass2AfterBwEdit).toBe(5);
    expect(d13.maxDelta255).toBeLessThanOrEqual(2);
    expect(d13.horizontalSplitMaxDelta255).toBeLessThanOrEqual(2);
  });
});
