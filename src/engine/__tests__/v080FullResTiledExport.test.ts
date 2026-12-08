import { describe, expect, it } from "vitest";
import { DEFAULT_EDIT_SETTINGS } from "../../types/darkknight";
import { shouldUseTiledExport } from "../blobExporter";
import { mapOutputUvToSourceUv } from "../colorPipeline";
import { StreamingJpegEncoder } from "../streamingJpegEncoder";
import {
  canSliceSourceTextureForTile,
  computeTileHaloPx,
  computeTileSourceSubRect,
} from "../webglRenderer";

interface ParsedJpegInfo {
  width: number;
  height: number;
  precision: number;
  components: number;
  dqtCount: number;
  dhtCount: number;
  maxYQuant: number;
  scanByteLength: number;
  unstuffedFfCount: number;
  hasValidEoi: boolean;
}

/**
 * Strictly validates ITU-T T.81 baseline JPEG framing:
 * SOI -> markers (APP0/DQT/SOF0/DHT/SOS) -> byte-stuffed entropy scan -> EOI.
 */
function parseAndValidateJpeg(bytes: Uint8Array): ParsedJpegInfo {
  expect(bytes.length).toBeGreaterThan(20);
  expect(bytes[0]).toBe(0xff);
  expect(bytes[1]).toBe(0xd8); // SOI

  let pos = 2;
  let width = 0;
  let height = 0;
  let precision = 0;
  let components = 0;
  let dqtCount = 0;
  let dhtCount = 0;
  let maxYQuant = 0;
  let scanStart = -1;

  while (pos < bytes.length - 1) {
    expect(bytes[pos]).toBe(0xff);
    const marker = bytes[pos + 1];
    pos += 2;
    if (marker === 0xd9) break; // EOI
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    expect(segLen).toBeGreaterThanOrEqual(2);
    const segEnd = pos + segLen;
    expect(segEnd).toBeLessThanOrEqual(bytes.length);

    if (marker === 0xdb) {
      dqtCount++;
      const pqTq = bytes[pos + 2];
      if ((pqTq & 0x0f) === 0) {
        for (let i = 0; i < 64; i++) {
          maxYQuant = Math.max(maxYQuant, bytes[pos + 3 + i]);
        }
      }
    } else if (marker === 0xc0) {
      precision = bytes[pos + 2];
      height = (bytes[pos + 3] << 8) | bytes[pos + 4];
      width = (bytes[pos + 5] << 8) | bytes[pos + 6];
      components = bytes[pos + 7];
    } else if (marker === 0xc4) {
      dhtCount++;
    } else if (marker === 0xda) {
      scanStart = segEnd;
      break;
    }
    pos = segEnd;
  }

  expect(scanStart).toBeGreaterThan(0);
  const eoiOffset = bytes.length - 2;
  const hasValidEoi = bytes[eoiOffset] === 0xff && bytes[eoiOffset + 1] === 0xd9;

  // Verify zero unstuffed 0xFF bytes anywhere inside the entropy-coded scan
  let unstuffedFfCount = 0;
  for (let i = scanStart; i < eoiOffset; i++) {
    if (bytes[i] === 0xff) {
      if (i + 1 >= eoiOffset || bytes[i + 1] !== 0x00) {
        unstuffedFfCount++;
      } else {
        i++; // skip legal 0xFF 0x00 byte-stuffing pair
      }
    }
  }

  return {
    width,
    height,
    precision,
    components,
    dqtCount,
    dhtCount,
    maxYQuant,
    scanByteLength: eoiOffset - scanStart,
    unstuffedFfCount,
    hasValidEoi,
  };
}

function fillGradientRgbaBand(
  buf: Uint8Array,
  width: number,
  stripHeight: number,
  bandY: number,
  fullHeight: number
): void {
  let off = 0;
  for (let y = 0; y < stripHeight; y++) {
    const gy = bandY + y;
    const gVal = Math.floor((gy * 255) / Math.max(1, fullHeight - 1));
    for (let x = 0; x < width; x++) {
      const rVal = Math.floor((x * 255) / Math.max(1, width - 1));
      const bVal = ((x * 3 + gy * 5) & 0xff);
      buf[off++] = rVal;
      buf[off++] = gVal;
      buf[off++] = bVal;
      buf[off++] = 255;
    }
  }
}

describe("v0.80.0 Full-Resolution Tiled WebGL2 Export & StreamingJpegEncoder", () => {
  it("Test 1: encodes multi-band 320x240 identically regardless of strip splitting and writes exact SOF0 for odd 333x227 dimensions", () => {
    const w = 320;
    const h = 240;
    const fullRgba = new Uint8Array(w * h * 4);
    fillGradientRgbaBand(fullRgba, w, h, 0, h);

    // Single-shot encode
    const encSingle = new StreamingJpegEncoder(w, h, 95);
    encSingle.appendRgbaBand(fullRgba, h);
    const singleBytes = encSingle.finish();

    const info320 = parseAndValidateJpeg(singleBytes);
    expect(info320.width).toBe(320);
    expect(info320.height).toBe(240);
    expect(info320.precision).toBe(8);
    expect(info320.components).toBe(3);
    expect(info320.dqtCount).toBe(2);
    expect(info320.dhtCount).toBe(4);
    expect(info320.unstuffedFfCount).toBe(0);
    expect(info320.hasValidEoi).toBe(true);
    expect(info320.scanByteLength).toBeGreaterThan(500);

    // Multi-band encode with irregular non-multiple-of-16 strip heights (17 + 43 + 64 + 116 = 240)
    const encBanded = new StreamingJpegEncoder(w, h, 95);
    const strips = [17, 43, 64, 116];
    let yCursor = 0;
    for (const sh of strips) {
      const slice = fullRgba.subarray(yCursor * w * 4, (yCursor + sh) * w * 4);
      encBanded.appendRgbaBand(slice, sh);
      yCursor += sh;
    }
    const bandedBytes = encBanded.finish();
    // Banding MUST produce bit-for-bit identical JPEG output!
    expect(bandedBytes.length).toBe(singleBytes.length);
    expect(bandedBytes).toEqual(singleBytes);

    // Odd non-multiple-of-16 dimensions: 333x227
    const oddW = 333;
    const oddH = 227;
    const encOdd = new StreamingJpegEncoder(oddW, oddH, 98);
    const oddBand = new Uint8Array(oddW * 64 * 4);
    for (let y = 0; y < oddH; y += 64) {
      const sh = Math.min(64, oddH - y);
      fillGradientRgbaBand(oddBand, oddW, sh, y, oddH);
      encOdd.appendRgbaBand(oddBand, sh);
    }
    const oddBytes = encOdd.finish();
    const oddInfo = parseAndValidateJpeg(oddBytes);
    expect(oddInfo.width).toBe(333);
    expect(oddInfo.height).toBe(227);
    expect(oddInfo.unstuffedFfCount).toBe(0);
    expect(oddInfo.hasValidEoi).toBe(true);
    expect(oddInfo.maxYQuant).toBeLessThanOrEqual(5);
  });

  it("Test 2: streams full 54 MP 9000x6000 (landscape) and 6000x9000 (portrait) across 256px horizontal bands with exact SOF0 headers", () => {
    const bandH = 256;

    // 1. 9000x6000 Landscape (54 MP)
    const t0 = performance.now();
    const encLand = new StreamingJpegEncoder(9000, 6000, 98);
    const landBand = new Uint8Array(9000 * bandH * 4);
    // Pre-populate a realistic multi-frequency stripe pattern once (avoids JS test-gen dominating encode timing)
    for (let y = 0; y < bandH; y++) {
      const rowOff = y * 9000 * 4;
      for (let x = 0; x < 9000; x++) {
        const i = rowOff + (x << 2);
        landBand[i] = (x >> 5) & 0xff;
        landBand[i + 1] = ((x + y) >> 3) & 0xff;
        landBand[i + 2] = (y * 3 + (x & 31)) & 0xff;
        landBand[i + 3] = 255;
      }
    }
    for (let y = 0; y < 6000; y += bandH) {
      const sh = Math.min(bandH, 6000 - y);
      encLand.appendRgbaBand(landBand, sh);
    }
    const landBytes = encLand.finish();
    const landMs = performance.now() - t0;

    const landInfo = parseAndValidateJpeg(landBytes);
    expect(landInfo.width).toBe(9000);
    expect(landInfo.height).toBe(6000);
    expect(landInfo.unstuffedFfCount).toBe(0);
    expect(landInfo.hasValidEoi).toBe(true);
    expect(landInfo.scanByteLength).toBeGreaterThan(100_000);
    expect(landMs).toBeLessThan(15_000);

    // 2. 6000x9000 Portrait (54 MP)
    const t1 = performance.now();
    const encPort = new StreamingJpegEncoder(6000, 9000, 98);
    const portBand = new Uint8Array(6000 * bandH * 4);
    for (let y = 0; y < bandH; y++) {
      const rowOff = y * 6000 * 4;
      for (let x = 0; x < 6000; x++) {
        const i = rowOff + (x << 2);
        portBand[i] = ((x * 2 + y) >> 4) & 0xff;
        portBand[i + 1] = (x >> 4) & 0xff;
        portBand[i + 2] = (255 - ((y + (x & 63)) & 0xff)) & 0xff;
        portBand[i + 3] = 255;
      }
    }
    for (let y = 0; y < 9000; y += bandH) {
      const sh = Math.min(bandH, 9000 - y);
      encPort.appendRgbaBand(portBand, sh);
    }
    const portBlob = encPort.finishBlob();
    const portBytes = encPort.finish();
    const portMs = performance.now() - t1;

    expect(portBlob.type).toBe("image/jpeg");
    expect(portBlob.size).toBe(portBytes.byteLength);
    const portInfo = parseAndValidateJpeg(portBytes);
    expect(portInfo.width).toBe(6000);
    expect(portInfo.height).toBe(9000);
    expect(portInfo.unstuffedFfCount).toBe(0);
    expect(portInfo.hasValidEoi).toBe(true);
    expect(portMs).toBeLessThan(15_000);

    console.info(
      `[v0.80.0 benchmark] 54 MP JPEG encode: 9000x6000=${landMs.toFixed(0)}ms (${(landBytes.byteLength / 1e6).toFixed(2)} MB), 6000x9000=${portMs.toFixed(0)}ms (${(portBytes.byteLength / 1e6).toFixed(2)} MB)`
    );
  });

  it("Test 3: quality 98 vs 50 produces higher detail/size, smaller quantization tables, and zero unstuffed 0xFF markers", () => {
    const w = 512;
    const h = 384;
    const rgba = new Uint8Array(w * h * 4);
    // High-frequency textured color field to exercise all AC Huffman symbols + byte stuffing
    let seed = 0x12345678;
    for (let i = 0; i < rgba.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      rgba[i] = (seed >>> 24) & 0xff;
      rgba[i + 1] = (seed >>> 16) & 0xff;
      rgba[i + 2] = (seed >>> 8) & 0xff;
      rgba[i + 3] = 255;
    }

    const enc50 = new StreamingJpegEncoder(w, h, 50);
    enc50.appendRgbaBand(rgba, h);
    const bytes50 = enc50.finish();
    const info50 = parseAndValidateJpeg(bytes50);

    const enc98 = new StreamingJpegEncoder(w, h, 98);
    enc98.appendRgbaBand(rgba, h);
    const bytes98 = enc98.finish();
    const info98 = parseAndValidateJpeg(bytes98);

    expect(info50.unstuffedFfCount).toBe(0);
    expect(info50.hasValidEoi).toBe(true);
    expect(info98.unstuffedFfCount).toBe(0);
    expect(info98.hasValidEoi).toBe(true);
    expect(info98.maxYQuant).toBeLessThanOrEqual(5);
    expect(info50.maxYQuant).toBeGreaterThan(info98.maxYQuant * 10);
    expect(bytes98.byteLength).toBeGreaterThan(bytes50.byteLength * 2);
  });

  it("Test 4: shouldUseTiledExport routes Mobile >15.9 MP and 8192-capped Desktop 54 MP to tiled export while keeping native fast path otherwise", () => {
    // Mobile 54 MP landscape & portrait -> tiled
    expect(shouldUseTiledExport(9000, 6000, 9000, 6000, true, 16384, "jpeg")).toBe(true);
    expect(shouldUseTiledExport(6000, 9000, 6000, 9000, true, 16384, "jpeg")).toBe(true);
    // Mobile 24 MP -> tiled (avoids 15.9 MP downscale to 4883x3255!)
    expect(shouldUseTiledExport(6000, 4000, 6000, 4000, true, 16384, "jpeg")).toBe(true);
    // Mobile 12 MP (4032x3024 = 12.2 MP <= 15.9 MP) -> fast single-canvas
    expect(shouldUseTiledExport(4032, 3024, 4032, 3024, true, 16384, "jpeg")).toBe(false);
    // Desktop 24 MP (6000x4000 = 24 MP <= 32 MP) on 16384 GPU -> fast single-canvas
    expect(shouldUseTiledExport(6000, 4000, 6000, 4000, false, 16384, "jpeg")).toBe(false);
    // Desktop 54 MP on 16384 GPU -> tiled (avoids Chromium 33.17 MP DrawingBuffer::Resize clamp!)
    expect(shouldUseTiledExport(9000, 6000, 9000, 6000, false, 16384, "jpeg")).toBe(true);
    // Desktop 54 MP on 8192 GPU -> tiled (avoids 8192x5461 clamp!)
    expect(shouldUseTiledExport(9000, 6000, 9000, 6000, false, 8192, "jpeg")).toBe(true);
    // Non-JPEG formats stay on single-canvas path
    expect(shouldUseTiledExport(9000, 6000, 9000, 6000, true, 16384, "png")).toBe(false);
  });

  it("Test 5: computeTileSourceSubRect matches mapOutputUvToSourceUv across all 16 rotation x flip combinations and crops", () => {
    const srcW = 9000;
    const srcH = 6000;
    const rotations: Array<0 | 90 | 180 | 270> = [0, 90, 180, 270];

    for (const rotation of rotations) {
      for (const flipH of [false, true]) {
        for (const flipV of [false, true]) {
          const edits = {
            ...DEFAULT_EDIT_SETTINGS,
            rotation,
            flipH,
            flipV,
            cropX: 0.12,
            cropY: 0.18,
            cropW: 0.65,
            cropH: 0.55,
          };
          expect(canSliceSourceTextureForTile(edits)).toBe(true);

          const rotW = rotation === 90 || rotation === 270 ? srcH : srcW;
          const rotH = rotation === 90 || rotation === 270 ? srcW : srcH;
          const fullOutW = Math.round(rotW * edits.cropW);
          const fullOutH = Math.round(rotH * edits.cropH);

          const p1X = 1024;
          const p1Y = 512;
          const p1W = 1088;
          const p1H = 320;
          const sub = computeTileSourceSubRect(
            srcW,
            srcH,
            fullOutW,
            fullOutH,
            p1X,
            p1Y,
            p1W,
            p1H,
            edits
          );

          expect(sub.subCropW).toBeGreaterThan(0);
          expect(sub.subCropH).toBeGreaterThan(0);
          expect(sub.sw).toBeLessThanOrEqual(2048);
          expect(sub.sh).toBeLessThanOrEqual(2048);

          // Sample 5 points inside the tile and verify Pass 1 sub-texture lookup hits the exact same source pixel!
          for (const [tx, ty] of [
            [0.0, 0.0],
            [1.0, 0.0],
            [0.0, 1.0],
            [1.0, 1.0],
            [0.37, 0.61],
          ]) {
            const fullOutU = (p1X + tx * p1W) / fullOutW;
            const fullOutV = (p1Y + ty * p1H) / fullOutH;
            const [expectedSrcU, expectedSrcV] = mapOutputUvToSourceUv(
              fullOutU,
              fullOutV,
              srcW,
              srcH,
              edits,
              true
            );

            // Replicate Pass 1 shader lookup on the sub-texture
            const subEdits = {
              ...edits,
              cropX: sub.subCropX,
              cropY: sub.subCropY,
              cropW: sub.subCropW,
              cropH: sub.subCropH,
            };
            const [subSrcU, subSrcV] = mapOutputUvToSourceUv(
              tx,
              ty,
              sub.sw,
              sub.sh,
              subEdits,
              true
            );
            const actualSrcPxX = sub.sx + subSrcU * sub.sw;
            const actualSrcPxY = sub.sy + subSrcV * sub.sh;
            expect(actualSrcPxX).toBeCloseTo(expectedSrcU * srcW, 4);
            expect(actualSrcPxY).toBeCloseTo(expectedSrcV * srcH, 4);
          }
        }
      }
    }

    // Verify halo calculation: 0 for pure tone edits, >= 34 for texture at 9000x6000
    expect(computeTileHaloPx({ ...DEFAULT_EDIT_SETTINGS, exposure: 0.5 }, 9000, 6000)).toBe(0);
    expect(computeTileHaloPx({ ...DEFAULT_EDIT_SETTINGS, texture: 25 }, 9000, 6000)).toBeGreaterThanOrEqual(34);
    expect(canSliceSourceTextureForTile({ ...DEFAULT_EDIT_SETTINGS, straighten: 2.5 })).toBe(false);
  });
});
