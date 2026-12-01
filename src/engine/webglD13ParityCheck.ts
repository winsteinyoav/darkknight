import {
  EditSettings,
  createDefaultEditSettings,
  createDefaultMaskLayer,
  normalizeEditSettings,
} from "../types/darkknight";
import { applyFullPipelineToRgba } from "./colorPipeline";
import { DevelopRenderer } from "./webglRenderer";

export interface WebglD13Pass1CacheReport {
  rendererMode: "webgl2" | "canvas2d";
  pass1RenderCount: number;
  pass2RenderCount: number;
  pass1AfterBwEdit: number;
  pass2AfterBwEdit: number;
  maxDelta255: number;
  horizontalSplitMaxDelta255: number;
  failures: string[];
}

function readTopDownRgba(gl: WebGL2RenderingContext, w: number, h: number): Uint8Array {
  const raw = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
  const out = new Uint8Array(w * h * 4);
  const rowBytes = w * 4;
  for (let y = 0; y < h; y++) {
    const srcOff = (h - 1 - y) * rowBytes;
    out.set(raw.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
  }
  return out;
}

function buildEdits(partial: Partial<EditSettings>): EditSettings {
  const base = createDefaultEditSettings();
  return normalizeEditSettings({
    ...base,
    ...partial,
    hsl: { ...base.hsl, ...(partial.hsl ?? {}) },
    bwMix: { ...base.bwMix, ...(partial.bwMix ?? {}) },
  });
}

/**
 * ARCH-056 / ARCH-054 / ARCH-055 / ARCH-057 Live WebGL2 GPU Verification:
 *  - Proves Pass-1 Dirty-Signature Cache skips Pass 1 (`pass1RenderCount === 1`,
 *    `pass2RenderCount === 4`) across Vignette, Clarity, Horizontal Split Position,
 *    and Mask Exposure (with Luminance Intersection) while matching CPU within <= 2/255.
 *  - Proves Pass-1 cache invalidates cleanly when a Pass-1 control (B&W Mix) changes
 *    (`pass1AfterBwEdit === 2`, `pass2AfterBwEdit === 5`) with <= 2/255 parity.
 */
export function runD13Pass1CacheGpuCheck(): WebglD13Pass1CacheReport {
  const w = 128;
  const h = 128;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const renderer = new DevelopRenderer(canvas);
  const failures: string[] = [];

  try {
    if (renderer.mode !== "webgl2") {
      return {
        rendererMode: renderer.mode,
        pass1RenderCount: 0,
        pass2RenderCount: 0,
        pass1AfterBwEdit: 0,
        pass2AfterBwEdit: 0,
        maxDelta255: 255,
        horizontalSplitMaxDelta255: 255,
        failures: ["WebGL2 unavailable"],
      };
    }

    const gl = canvas.getContext("webgl2");
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = w;
    srcCanvas.height = h;
    const ctx = srcCanvas.getContext("2d");
    if (!gl || !ctx) throw new Error("Missing WebGL2 or 2D context");

    const img = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const ripple = Math.round(8 * Math.sin((x * Math.PI) / 8) * Math.cos((y * Math.PI) / 8));
        if (y < 64) {
          img.data[i] = Math.max(0, Math.min(255, 58 + ripple));
          img.data[i + 1] = Math.max(0, Math.min(255, 138 + ripple));
          img.data[i + 2] = Math.max(0, Math.min(255, 212 + ripple));
        } else {
          img.data[i] = Math.max(0, Math.min(255, 118 + ripple));
          img.data[i + 1] = Math.max(0, Math.min(255, 76 + ripple));
          img.data[i + 2] = Math.max(0, Math.min(255, 52 + ripple));
        }
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    renderer.setImage(srcCanvas, w, null);

    let maxDelta255 = 0;
    const compareFrame = (
      edits: EditSettings,
      label: string,
      splitPos = -1,
      splitOrientation: "vertical" | "horizontal" = "vertical"
    ): number => {
      renderer.render(edits, false, splitPos, { applyCrop: false, splitOrientation });
      const gpu = readTopDownRgba(gl, canvas.width, canvas.height);
      const cpu = new Uint8ClampedArray(w * h * 4);
      applyFullPipelineToRgba(img.data, w, h, cpu, w, h, edits, {
        applyCrop: false,
        splitX: splitPos,
        splitOrientation,
      });
      const bw = canvas.width;
      const bh = canvas.height;
      let frameMax = 0;
      for (let y = 6; y < h - 6; y += 2) {
        if (Math.abs(y - 64) <= 6) continue;
        for (let x = 6; x < w - 6; x += 2) {
          const gi =
            (Math.min(bh - 1, Math.floor(((y + 0.5) / h) * bh)) * bw +
              Math.min(bw - 1, Math.floor(((x + 0.5) / w) * bw))) *
            4;
          const ci = (y * w + x) * 4;
          const d = Math.max(
            Math.abs(gpu[gi] - cpu[ci]),
            Math.abs(gpu[gi + 1] - cpu[ci + 1]),
            Math.abs(gpu[gi + 2] - cpu[ci + 2])
          );
          if (d > frameMax) frameMax = d;
        }
      }
      if (frameMax > maxDelta255) maxDelta255 = frameMax;
      if (frameMax > 2) failures.push(`${label}: maxDelta=${frameMax}/255`);
      return frameMax;
    };

    // Frame 1: Initial render (Pass 1 = 1, Pass 2 = 1)
    const baseEdits = buildEdits({ processVersion: 2, exposure: 0.45, vignette: -30 });
    compareFrame(baseEdits, "frame1_initial");

    // Frame 2: Pass-2-only Vignette + Clarity drag (Pass 1 MUST stay 1, Pass 2 = 2)
    const vigClarityEdits = buildEdits({ processVersion: 2, exposure: 0.45, vignette: -70, clarity: 45 });
    compareFrame(vigClarityEdits, "frame2_vignette_clarity");

    // Frame 3: Pass-2-only Horizontal Split Position (Pass 1 MUST stay 1, Pass 2 = 3)
    const horizontalSplitMaxDelta255 = compareFrame(
      vigClarityEdits,
      "frame3_horizontal_split",
      0.5,
      "horizontal"
    );

    // Frame 4: Pass-2-only Mask Exposure + Luminance Intersect (Pass 1 MUST stay 1, Pass 2 = 4)
    const mask = createDefaultMaskLayer("linear", 1, "d13-cache-mask");
    mask.startY = 0.0;
    mask.endY = 0.95;
    mask.intersect = {
      mode: "luminance",
      lumaMin: 0.45,
      lumaMax: 1.0,
      colorHue: 210,
      colorRange: 30,
      colorSatMin: 0.15,
      feather: 30,
    };
    mask.adjustments.exposure = -1.2;
    const maskEdits = buildEdits({
      processVersion: 2,
      exposure: 0.45,
      vignette: -70,
      clarity: 45,
      masks: [mask],
    });
    compareFrame(maskEdits, "frame4_mask_intersect");

    const pass1RenderCount = renderer.getPass1RenderCount();
    const pass2RenderCount = renderer.getPass2RenderCount();
    if (pass1RenderCount !== 1) failures.push(`Expected pass1RenderCount=1, got ${pass1RenderCount}`);
    if (pass2RenderCount !== 4) failures.push(`Expected pass2RenderCount=4, got ${pass2RenderCount}`);

    // Frame 5: Pass-1 edit (B&W Mix) MUST invalidate Pass-1 cache (Pass 1 = 2, Pass 2 = 5)
    const bwEdits = buildEdits({
      processVersion: 2,
      exposure: 0.45,
      bwEnabled: true,
      bwMix: { red: 20, orange: 15, yellow: 0, green: 0, aqua: -20, blue: -75, purple: 0, magenta: 0 },
      vignette: -40,
    });
    compareFrame(bwEdits, "frame5_bw_invalidate");

    const pass1AfterBwEdit = renderer.getPass1RenderCount();
    const pass2AfterBwEdit = renderer.getPass2RenderCount();
    if (pass1AfterBwEdit !== 2) failures.push(`Expected pass1AfterBwEdit=2, got ${pass1AfterBwEdit}`);
    if (pass2AfterBwEdit !== 5) failures.push(`Expected pass2AfterBwEdit=5, got ${pass2AfterBwEdit}`);

    return {
      rendererMode: renderer.mode,
      pass1RenderCount,
      pass2RenderCount,
      pass1AfterBwEdit,
      pass2AfterBwEdit,
      maxDelta255,
      horizontalSplitMaxDelta255,
      failures,
    };
  } finally {
    renderer.dispose(true);
  }
}
