import {
  EditSettings,
  createDefaultEditSettings,
  createDefaultMaskLayer,
  normalizeEditSettings,
} from "../types/darkknight";
import { applyFullPipelineToRgba, clamp01, mapOutputUvToSourceUv } from "./colorPipeline";
import { WebglD13Pass1CacheReport, runD13Pass1CacheGpuCheck } from "./webglD13ParityCheck";
import { DevelopRenderer } from "./webglRenderer";

export { runD13Pass1CacheGpuCheck, type WebglD13Pass1CacheReport } from "./webglD13ParityCheck";

export interface GoldenParityVector {
  id: string;
  inputRgb: [number, number, number];
  edits: Partial<EditSettings>;
  uv?: [number, number];
  pixelCoords?: [number, number];
  expectedRgb: [number, number, number];
}

export interface WebglParityFailure {
  id: string;
  expectedRgb: [number, number, number];
  actualRgb: [number, number, number];
  delta: number;
  delta255: number;
}

export interface WebglParityReport {
  rendererMode: "webgl2" | "canvas2d";
  hdrFboMode: "rgba16f" | "rgba8";
  passedCount: number;
  totalCount: number;
  maxDelta: number;
  maxDelta255: number;
  durationMs: number;
  failures: WebglParityFailure[];
}

export interface WebglPerspectiveSpatialReport {
  rendererMode: "webgl2" | "canvas2d";
  checkedPoints: number;
  maxDelta255: number;
  minCornerBlue255: number;
  failures: string[];
}

export interface WebglD11SpatialReport {
  rendererMode: "webgl2" | "canvas2d";
  texturePlusMaxDelta255: number;
  textureMinusMaxDelta255: number;
  defringeMaxDelta255: number;
  flatPurpleRetention: number;
  flatGreenRetention: number;
  edgePurpleRemoval: number;
  edgeGreenRemoval: number;
  brushLazyBefore: boolean;
  brushLazyAfter: boolean;
  failures: string[];
}

export interface WebglD12DcpSpatialReport {
  rendererMode: "webgl2" | "canvas2d";
  dehazePlusMaxDelta255: number;
  mistMinusMaxDelta255: number;
  hazyLumDrop: number;
  shadowLumDrop: number;
  mistLumLift: number;
  dcpLazyBefore: boolean;
  dcpLazyAfterV1: boolean;
  dcpLazyAfterV2: boolean;
  failures: string[];
}

export interface DarkKnightWebglParityApi {
  runVectors: (vectors: readonly GoldenParityVector[], maxAllowedDelta?: number) => WebglParityReport;
  runPerspectiveSpatialCheck: () => WebglPerspectiveSpatialReport;
  runD11SpatialGpuParityCheck: () => WebglD11SpatialReport;
  runD12DcpSpatialGpuParityCheck: () => WebglD12DcpSpatialReport;
  runD13Pass1CacheGpuCheck: () => WebglD13Pass1CacheReport;
}

declare global {
  interface Window {
    __DK_WEBGL_PARITY__?: DarkKnightWebglParityApi;
  }
}

const clampInt = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const toU8 = (v: number): number => Math.round(clamp01(v) * 255);

function buildEditsFromPartial(partial: Partial<EditSettings>): EditSettings {
  const base = createDefaultEditSettings();
  return normalizeEditSettings({
    ...base,
    ...partial,
    hsl: { ...base.hsl, ...(partial.hsl ?? {}) },
    bwMix: { ...base.bwMix, ...(partial.bwMix ?? {}) },
  });
}

/**
 * Executes all canonical golden parity vectors directly through the compiled
 * WebGL2 GLSL shaders (`DevelopRenderer` -> `gl.readPixels`, zero Canvas2D fallback).
 */
export function runWebglGoldenParity(
  vectors: readonly GoldenParityVector[],
  maxAllowedDelta = 3 / 255
): WebglParityReport {
  const t0 = performance.now();
  const canvas = document.createElement("canvas");
  canvas.width = 32;
  canvas.height = 32;
  const renderer = new DevelopRenderer(canvas);
  const hdrFboMode = renderer.getHdrFboMode();
  const failures: WebglParityFailure[] = [];

  try {
    if (renderer.mode !== "webgl2") {
      return {
        rendererMode: renderer.mode,
        hdrFboMode,
        passedCount: 0,
        totalCount: vectors.length,
        maxDelta: 1,
        maxDelta255: 255,
        durationMs: Math.round(performance.now() - t0),
        failures: [{ id: "__webgl2_unavailable__", expectedRgb: [1, 1, 1], actualRgb: [0, 0, 0], delta: 1, delta255: 255 }],
      };
    }

    const gl = canvas.getContext("webgl2");
    const srcCanvas = document.createElement("canvas");
    const srcCtx = srcCanvas.getContext("2d");
    if (!gl || !srcCtx) throw new Error("Failed to acquire WebGL2 or 2D parity contexts");

    const pixel = new Uint8Array(4);
    let passedCount = 0;
    let maxDelta = 0;

    for (const vec of vectors) {
      const w = vec.pixelCoords ? Math.max(64, vec.pixelCoords[0] + 32) : vec.uv ? 201 : 16;
      const h = vec.pixelCoords ? Math.max(64, vec.pixelCoords[1] + 32) : vec.uv ? 201 : 16;
      if (srcCanvas.width !== w || srcCanvas.height !== h) {
        srcCanvas.width = w;
        srcCanvas.height = h;
      }

      srcCtx.fillStyle = `rgb(${toU8(vec.inputRgb[0])},${toU8(vec.inputRgb[1])},${toU8(vec.inputRgb[2])})`;
      srcCtx.fillRect(0, 0, w, h);

      const edits = buildEditsFromPartial(vec.edits);
      renderer.setImage(srcCanvas, Math.max(w, h), null);
      renderer.render(edits, false, -1, { applyCrop: false });

      const bw = Math.max(1, canvas.width);
      const bh = Math.max(1, canvas.height);
      const sampleX = vec.pixelCoords
        ? clampInt(Math.floor(((vec.pixelCoords[0] + 0.5) / w) * bw), 0, bw - 1)
        : vec.uv
          ? clampInt(Math.round(clamp01(vec.uv[0]) * bw - 0.5), 0, bw - 1)
          : Math.floor(bw / 2);
      const sampleY = vec.pixelCoords
        ? clampInt(Math.floor(((vec.pixelCoords[1] + 0.5) / h) * bh), 0, bh - 1)
        : vec.uv
          ? clampInt(Math.round(clamp01(vec.uv[1]) * bh - 0.5), 0, bh - 1)
          : Math.floor(bh / 2);

      // WebGL readPixels origin is bottom-left; top-down sampleY maps to bh - 1 - sampleY
      gl.readPixels(sampleX, bh - 1 - sampleY, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);

      const actualRgb: [number, number, number] = [pixel[0] / 255, pixel[1] / 255, pixel[2] / 255];
      const delta = Math.max(
        Math.abs(actualRgb[0] - vec.expectedRgb[0]),
        Math.abs(actualRgb[1] - vec.expectedRgb[1]),
        Math.abs(actualRgb[2] - vec.expectedRgb[2])
      );
      if (delta > maxDelta) maxDelta = delta;

      if (delta <= maxAllowedDelta + 1e-6) {
        passedCount += 1;
      } else {
        failures.push({ id: vec.id, expectedRgb: vec.expectedRgb, actualRgb, delta, delta255: Number((delta * 255).toFixed(2)) });
      }
    }

    return {
      rendererMode: renderer.mode,
      hdrFboMode,
      passedCount,
      totalCount: vectors.length,
      maxDelta,
      maxDelta255: Number((maxDelta * 255).toFixed(2)),
      durationMs: Math.round(performance.now() - t0),
      failures,
    };
  } finally {
    renderer.dispose(true);
  }
}

/**
 * Verifies real WebGL2 Perspective / Upright Keystone projective homography on a
 * non-uniform (R=u, G=v, B=180/255) gradient canvas — proves GPU UV warp matches
 * `mapOutputUvToSourceUv` within <= 3/255 with zero black corners at extreme -100/+100.
 */
export function runWebglPerspectiveSpatialCheck(): WebglPerspectiveSpatialReport {
  const w = 101;
  const h = 101;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const renderer = new DevelopRenderer(canvas);
  const failures: string[] = [];

  try {
    if (renderer.mode !== "webgl2") {
      return { rendererMode: renderer.mode, checkedPoints: 0, maxDelta255: 255, minCornerBlue255: 0, failures: ["WebGL2 unavailable"] };
    }
    const gl = canvas.getContext("webgl2");
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = w;
    srcCanvas.height = h;
    const ctx = srcCanvas.getContext("2d");
    if (!gl || !ctx) throw new Error("Missing WebGL2 or 2D context");

    const imgData = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        imgData.data[i] = Math.round(((x + 0.5) / w) * 255);
        imgData.data[i + 1] = Math.round(((y + 0.5) / h) * 255);
        imgData.data[i + 2] = 180;
        imgData.data[i + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    renderer.setImage(srcCanvas, w, null);

    const configs = [
      { label: "v-80", v: -80, h: 0 },
      { label: "h+60", v: 0, h: 60 },
      { label: "v-60_h+50", v: -60, h: 50 },
      { label: "extreme_-100_+100", v: -100, h: 100 },
    ];
    const uvPts: Array<[number, number]> = [[0, 0], [1, 0], [0, 1], [1, 1], [0.25, 0.75], [0.5, 0.5]];
    const pixel = new Uint8Array(4);
    let checkedPoints = 0;
    let maxDelta255 = 0;
    let minCornerBlue255 = 255;

    for (const cfg of configs) {
      const edits = buildEditsFromPartial({ processVersion: 2, perspectiveVertical: cfg.v, perspectiveHorizontal: cfg.h });
      renderer.render(edits, false, -1, { applyCrop: false });
      const bw = Math.max(1, canvas.width);
      const bh = Math.max(1, canvas.height);

      for (const [u, v] of uvPts) {
        const sx = clampInt(Math.round(u * bw - 0.5), 0, bw - 1);
        const sy = clampInt(Math.round(v * bh - 0.5), 0, bh - 1);
        const [expU, expV] = mapOutputUvToSourceUv((sx + 0.5) / bw, (sy + 0.5) / bh, w, h, edits, false);

        gl.readPixels(sx, bh - 1 - sy, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        const dMax = Math.max(Math.abs(pixel[0] - expU * 255), Math.abs(pixel[1] - expV * 255), Math.abs(pixel[2] - 180));
        if (dMax > maxDelta255) maxDelta255 = dMax;
        if (pixel[2] < minCornerBlue255) minCornerBlue255 = pixel[2];
        checkedPoints += 1;
        if (dMax > 3) failures.push(`${cfg.label}@(${u},${v}): delta=${dMax.toFixed(2)}/255`);
      }
    }

    return { rendererMode: renderer.mode, checkedPoints, maxDelta255: Number(maxDelta255.toFixed(2)), minCornerBlue255, failures };
  } finally {
    renderer.dispose(true);
  }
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

const pixelChroma = (buf: Uint8Array | Uint8ClampedArray, idx: number): number =>
  Math.max(buf[idx], buf[idx + 1], buf[idx + 2]) - Math.min(buf[idx], buf[idx + 1], buf[idx + 2]);

/**
 * Verifies real WebGL2 GPU spatial parity for Sprint D11:
 *  1. Patterned Band-Pass Edge-Stopped Texture (+80 & -80) vs TS CPU within <= 3/255
 *  2. Edge-Gated Purple/Green Axial Defringe (v2): >= 95% flat retention & >= 80% edge removal
 *  3. Lazy `#ifdef ENABLE_BRUSH_MASK` compilation (false before Brush mask, true after)
 */
export function runD11SpatialGpuParityCheck(): WebglD11SpatialReport {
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
        texturePlusMaxDelta255: 255, textureMinusMaxDelta255: 255, defringeMaxDelta255: 255,
        flatPurpleRetention: 0, flatGreenRetention: 0, edgePurpleRemoval: 0, edgeGreenRemoval: 0,
        brushLazyBefore: false, brushLazyAfter: false, failures: ["WebGL2 unavailable"],
      };
    }
    const gl = canvas.getContext("webgl2");
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = w;
    srcCanvas.height = h;
    const ctx = srcCanvas.getContext("2d");
    if (!gl || !ctx) throw new Error("Missing WebGL2 or 2D context");

    // 1. Patterned Texture DoG (+80 & -80)
    const texImg = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const val = x < 64
          ? clampInt(Math.round(128 + 28 * Math.sin((x * Math.PI) / 2.5) * Math.cos((y * Math.PI) / 2.5)), 0, 255)
          : x < 96 ? 40 : 215;
        texImg.data[i] = val;
        texImg.data[i + 1] = val;
        texImg.data[i + 2] = val;
        texImg.data[i + 3] = 255;
      }
    }
    ctx.putImageData(texImg, 0, 0);
    renderer.setImage(srcCanvas, w, null);

    const compareGpuVsCpu = (edits: EditSettings, label: string): { maxDelta: number; gpu: Uint8Array } => {
      renderer.render(edits, false, -1, { applyCrop: false });
      const gpu = readTopDownRgba(gl, canvas.width, canvas.height);
      const cpu = new Uint8ClampedArray(w * h * 4);
      applyFullPipelineToRgba(texImg.data, w, h, cpu, w, h, edits, { applyCrop: false });
      let maxD = 0;
      const bw = canvas.width, bh = canvas.height;
      for (let y = 4; y < h - 4; y += 2) {
        for (let x = 4; x < w - 4; x += 2) {
          const gi = (Math.min(bh - 1, Math.floor(((y + 0.5) / h) * bh)) * bw + Math.min(bw - 1, Math.floor(((x + 0.5) / w) * bw))) * 4;
          const ci = (y * w + x) * 4;
          const d = Math.max(Math.abs(gpu[gi] - cpu[ci]), Math.abs(gpu[gi + 1] - cpu[ci + 1]), Math.abs(gpu[gi + 2] - cpu[ci + 2]));
          if (d > maxD) maxD = d;
        }
      }
      if (maxD > 3) failures.push(`${label}: maxDelta=${maxD}/255`);
      return { maxDelta: maxD, gpu };
    };

    const brushLazyBefore = renderer.hasCompiledBrushMaskShader();
    if (brushLazyBefore) failures.push("Brush mask shader compiled eagerly before any Brush mask");

    const texPlus = compareGpuVsCpu(buildEditsFromPartial({ processVersion: 2, texture: 80 }), "texture+80");
    const texMinus = compareGpuVsCpu(buildEditsFromPartial({ processVersion: 2, texture: -80 }), "texture-80");

    // 2. Edge-Gated Purple & Green Axial Defringe (v2)
    const defImg = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let r = 120, g = 120, b = 120;
        if (x < 56 && y < 56) { r = 190; g = 42; b = 200; }
        else if (x < 56 && y >= 72) { r = 40; g = 195; b = 50; }
        else if (x >= 64 && y < 64) {
          if (x < 96) { r = 16; g = 16; b = 16; }
          else if (x === 96) { r = 215; g = 36; b = 225; }
          else { r = 245; g = 245; b = 245; }
        } else if (x >= 64 && y >= 64) {
          if (x < 96) { r = 16; g = 16; b = 16; }
          else if (x === 96) { r = 34; g = 220; b = 38; }
          else { r = 245; g = 245; b = 245; }
        }
        defImg.data[i] = r; defImg.data[i + 1] = g; defImg.data[i + 2] = b; defImg.data[i + 3] = 255;
      }
    }
    ctx.putImageData(defImg, 0, 0);
    renderer.setImage(srcCanvas, w, null);

    const defEdits = buildEditsFromPartial({ processVersion: 2, lensDefringe: 100 });
    renderer.render(defEdits, false, -1, { applyCrop: false });
    const defGpu = readTopDownRgba(gl, canvas.width, canvas.height);
    const defCpu = new Uint8ClampedArray(w * h * 4);
    applyFullPipelineToRgba(defImg.data, w, h, defCpu, w, h, defEdits, { applyCrop: false });

    const sampleIdx = (bw: number, bh: number, x: number, y: number): number =>
      (Math.min(bh - 1, Math.floor(((y + 0.5) / h) * bh)) * bw + Math.min(bw - 1, Math.floor(((x + 0.5) / w) * bw))) * 4;
    const probePts: Array<[number, number]> = [[28, 28], [28, 100], [96, 32], [96, 96], [80, 32], [112, 32]];
    let defringeMaxDelta = 0;
    for (const [px, py] of probePts) {
      const gi = sampleIdx(canvas.width, canvas.height, px, py);
      const ci = (py * w + px) * 4;
      const d = Math.max(Math.abs(defGpu[gi] - defCpu[ci]), Math.abs(defGpu[gi + 1] - defCpu[ci + 1]), Math.abs(defGpu[gi + 2] - defCpu[ci + 2]));
      if (d > defringeMaxDelta) defringeMaxDelta = d;
    }
    if (defringeMaxDelta > 3) failures.push(`defringe_v2: maxDelta=${defringeMaxDelta}/255`);

    const flatPurpleRetention = pixelChroma(defGpu, sampleIdx(canvas.width, canvas.height, 28, 28)) / pixelChroma(defImg.data, (28 * w + 28) * 4);
    const flatGreenRetention = pixelChroma(defGpu, sampleIdx(canvas.width, canvas.height, 28, 100)) / pixelChroma(defImg.data, (100 * w + 28) * 4);
    const edgePurpleRemoval = 1 - pixelChroma(defGpu, sampleIdx(canvas.width, canvas.height, 96, 32)) / pixelChroma(defImg.data, (32 * w + 96) * 4);
    const edgeGreenRemoval = 1 - pixelChroma(defGpu, sampleIdx(canvas.width, canvas.height, 96, 96)) / pixelChroma(defImg.data, (96 * w + 96) * 4);

    if (flatPurpleRetention < 0.95) failures.push(`flatPurpleRetention=${flatPurpleRetention.toFixed(3)}`);
    if (flatGreenRetention < 0.95) failures.push(`flatGreenRetention=${flatGreenRetention.toFixed(3)}`);
    if (edgePurpleRemoval < 0.80) failures.push(`edgePurpleRemoval=${edgePurpleRemoval.toFixed(3)}`);
    if (edgeGreenRemoval < 0.80) failures.push(`edgeGreenRemoval=${edgeGreenRemoval.toFixed(3)}`);

    // 3. Verify lazy Brush Mask shader compiles on first Brush mask render
    const brushMask = createDefaultMaskLayer("brush", 1, "gpu-brush-1");
    brushMask.brushStrokes = [{ x0: 0.2, y0: 0.5, x1: 0.8, y1: 0.5, radius: 0.1, feather: 50, flow: 100, erase: false }];
    brushMask.adjustments.exposure = -1.0;
    renderer.render(buildEditsFromPartial({ processVersion: 2, masks: [brushMask] }), false, -1, { applyCrop: false });
    const brushLazyAfter = renderer.hasCompiledBrushMaskShader();
    if (!brushLazyAfter) failures.push("Brush mask shader failed to compile on first Brush mask render");

    return {
      rendererMode: renderer.mode,
      texturePlusMaxDelta255: texPlus.maxDelta,
      textureMinusMaxDelta255: texMinus.maxDelta,
      defringeMaxDelta255: defringeMaxDelta,
      flatPurpleRetention: Number(flatPurpleRetention.toFixed(4)),
      flatGreenRetention: Number(flatGreenRetention.toFixed(4)),
      edgePurpleRemoval: Number(edgePurpleRemoval.toFixed(4)),
      edgeGreenRemoval: Number(edgeGreenRemoval.toFixed(4)),
      brushLazyBefore,
      brushLazyAfter,
      failures,
    };
  } finally {
    renderer.dispose(true);
  }
}

/**
 * Verifies real WebGL2 GPU Spatial Dark Channel Prior (DCP) Atmospheric Dehaze (Sprint D12):
 *  1. Lazy `#ifdef ENABLE_DCP_DEHAZE` compilation (false at startup & after v1 dehaze, true after v2 dehaze)
 *  2. `+80` hazy vs dark shadow spatial parity vs TS CPU within <= 3/255 & stronger haze clearing than shadow shift
 *  3. `-60` atmospheric mist spatial parity vs TS CPU within <= 3/255 & smooth mist luminance lift
 */
export function runD12DcpSpatialGpuParityCheck(): WebglD12DcpSpatialReport {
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
        dehazePlusMaxDelta255: 255, mistMinusMaxDelta255: 255,
        hazyLumDrop: 0, shadowLumDrop: 0, mistLumLift: 0,
        dcpLazyBefore: false, dcpLazyAfterV1: false, dcpLazyAfterV2: false,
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
        if (x < 64) {
          const wave = Math.round(6 * Math.sin((x * Math.PI) / 16) * Math.cos((y * Math.PI) / 16));
          img.data[i] = clampInt(158 + wave, 0, 255);
          img.data[i + 1] = clampInt(166 + wave, 0, 255);
          img.data[i + 2] = clampInt(184 + wave, 0, 255);
        } else {
          img.data[i] = 31;
          img.data[i + 1] = 36;
          img.data[i + 2] = 46;
        }
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    renderer.setImage(srcCanvas, w, null);

    const dcpLazyBefore = renderer.hasCompiledDcpDehazeShader();
    if (dcpLazyBefore) failures.push("DCP dehaze shader compiled eagerly at startup");

    // Legacy processVersion === 1 must NOT compile the v2 Pass 2 DCP shader
    renderer.render(buildEditsFromPartial({ processVersion: 1, dehaze: 80 }), false, -1, { applyCrop: false });
    const dcpLazyAfterV1 = renderer.hasCompiledDcpDehazeShader();
    if (dcpLazyAfterV1) failures.push("DCP dehaze shader compiled during legacy processVersion=1 render");

    const lumaAt = (buf: Uint8Array | Uint8ClampedArray, bw: number, bh: number, x: number, y: number): number => {
      const i = (Math.min(bh - 1, Math.floor(((y + 0.5) / h) * bh)) * bw + Math.min(bw - 1, Math.floor(((x + 0.5) / w) * bw))) * 4;
      return (0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]) / 255;
    };

    const runCompare = (edits: EditSettings, label: string): { maxDelta: number; gpu: Uint8Array } => {
      renderer.render(edits, false, -1, { applyCrop: false });
      const gpu = readTopDownRgba(gl, canvas.width, canvas.height);
      const cpu = new Uint8ClampedArray(w * h * 4);
      applyFullPipelineToRgba(img.data, w, h, cpu, w, h, edits, { applyCrop: false });
      let maxD = 0;
      const bw = canvas.width, bh = canvas.height;
      for (let y = 6; y < h - 6; y += 2) {
        for (let x = 6; x < w - 6; x += 2) {
          if (Math.abs(x - 64) <= 6) continue;
          const gi = (Math.min(bh - 1, Math.floor(((y + 0.5) / h) * bh)) * bw + Math.min(bw - 1, Math.floor(((x + 0.5) / w) * bw))) * 4;
          const ci = (y * w + x) * 4;
          const d = Math.max(Math.abs(gpu[gi] - cpu[ci]), Math.abs(gpu[gi + 1] - cpu[ci + 1]), Math.abs(gpu[gi + 2] - cpu[ci + 2]));
          if (d > maxD) maxD = d;
        }
      }
      if (maxD > 3) failures.push(`${label}: maxDelta=${maxD}/255`);
      return { maxDelta: maxD, gpu };
    };

    const plusRes = runCompare(buildEditsFromPartial({ processVersion: 2, dehaze: 80 }), "dcp_dehaze+80");
    const dcpLazyAfterV2 = renderer.hasCompiledDcpDehazeShader();
    if (!dcpLazyAfterV2) failures.push("DCP dehaze shader failed to compile on processVersion=2 dehaze render");

    const bw = canvas.width, bh = canvas.height;
    const origHazyL = lumaAt(img.data, w, h, 32, 64);
    const origShadowL = lumaAt(img.data, w, h, 96, 64);
    const hazyLumDrop = origHazyL - lumaAt(plusRes.gpu, bw, bh, 32, 64);
    const shadowLumDrop = origShadowL - lumaAt(plusRes.gpu, bw, bh, 96, 64);
    if (hazyLumDrop <= shadowLumDrop + 0.08) {
      failures.push(`Expected hazyLumDrop (${hazyLumDrop.toFixed(3)}) > shadowLumDrop (${shadowLumDrop.toFixed(3)}) + 0.08`);
    }

    const mistRes = runCompare(buildEditsFromPartial({ processVersion: 2, dehaze: -60 }), "dcp_mist-60");
    const mistLumLift = lumaAt(mistRes.gpu, bw, bh, 96, 64) - origShadowL;
    if (mistLumLift < 0.15) {
      failures.push(`Expected mistLumLift (${mistLumLift.toFixed(3)}) >= 0.15`);
    }

    return {
      rendererMode: renderer.mode,
      dehazePlusMaxDelta255: plusRes.maxDelta,
      mistMinusMaxDelta255: mistRes.maxDelta,
      hazyLumDrop: Number(hazyLumDrop.toFixed(4)),
      shadowLumDrop: Number(shadowLumDrop.toFixed(4)),
      mistLumLift: Number(mistLumLift.toFixed(4)),
      dcpLazyBefore,
      dcpLazyAfterV1,
      dcpLazyAfterV2,
      failures,
    };
  } finally {
    renderer.dispose(true);
  }
}

export function installWebglParityHook(): void {
  if (typeof window === "undefined") return;
  window.__DK_WEBGL_PARITY__ = {
    runVectors: runWebglGoldenParity,
    runPerspectiveSpatialCheck: runWebglPerspectiveSpatialCheck,
    runD11SpatialGpuParityCheck,
    runD12DcpSpatialGpuParityCheck,
    runD13Pass1CacheGpuCheck,
  };
}
