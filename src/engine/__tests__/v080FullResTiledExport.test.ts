import { describe, expect, it, vi } from "vitest";
import { DEFAULT_EDIT_SETTINGS } from "../../types/darkknight";
import {
  bandIntersectsWatermark,
  canvasToBlob,
  renderEditedBlobTiled,
  shouldUseTiledExport,
} from "../blobExporter";
import {
  ADOBE_RGB_INV_GAMMA,
  LINEAR_SRGB_TO_ADOBE_RGB,
  LINEAR_SRGB_TO_DISPLAY_P3,
  applyExportColorSpaceRgba,
  convertSrgbPixelToExportColorSpace,
  linearToSrgbExact,
  srgbToLinearExact,
} from "../colorSpaceExport";
import {
  buildCanonicalAdobeRgbIccProfile,
  buildCanonicalDisplayP3IccProfile,
  buildCanonicalSrgbIccProfile,
} from "../metadataPreservation";
import { mapOutputUvToSourceUv } from "../colorPipeline";
import { SPATIAL_PASS_HELPER_FUNCTIONS_GLSL } from "../shaders/spatialPassHelpers.glsl";
import { StreamingJpegEncoder } from "../streamingJpegEncoder";
import {
  DevelopRenderer,
  canSliceSourceTextureForTile,
  computeTileHaloPx,
  computeTileSourceSubRect,
  isPureAffineTilePass1,
} from "../webglRenderer";

interface ParsedJpegInfo {
  width: number;
  height: number;
  precision: number;
  components: number;
  samplingFactors: number[];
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
  const samplingFactors: number[] = [];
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
      samplingFactors.length = 0;
      for (let c = 0; c < components; c++) {
        samplingFactors.push(bytes[pos + 8 + c * 3 + 1]);
      }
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
    samplingFactors,
    dqtCount,
    dhtCount,
    maxYQuant,
    scanByteLength: eoiOffset - scanStart,
    unstuffedFfCount,
    hasValidEoi,
  };
}

const DEC_ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

const IDCT_COS = Array.from({ length: 8 }, (_, u) => {
  const alpha = u === 0 ? Math.SQRT1_2 : 1.0;
  return Float64Array.from(
    { length: 8 },
    (_, x) => alpha * Math.cos(((2 * x + 1) * u * Math.PI) / 16)
  );
});

interface DecHuffTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valPtr: Int32Array;
  values: Uint8Array;
}

function buildDecHuffTable(nrCodes: Uint8Array, values: Uint8Array): DecHuffTable {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17).fill(-1);
  const valPtr = new Int32Array(17);
  let code = 0;
  let ptr = 0;
  for (let len = 1; len <= 16; len++) {
    const count = nrCodes[len - 1];
    if (count > 0) {
      minCode[len] = code;
      valPtr[len] = ptr;
      ptr += count;
      code += count;
      maxCode[len] = code - 1;
    }
    code <<= 1;
  }
  return { minCode, maxCode, valPtr, values };
}

/**
 * Pure-TypeScript reference ITU-T T.81 Baseline JPEG (SOF0, 4:4:4 & 4:2:0) + T.871 decoder
 * for end-to-end chroma fidelity, PSNR, MaxErr, and neutral gray drift verification.
 */
function decodeBaselineJpeg(bytes: Uint8Array): {
  width: number;
  height: number;
  rgba: Uint8Array;
  samplingFactors: number[];
} {
  const quantTables: Array<Uint8Array | undefined> = [];
  const dcTables: Array<DecHuffTable | undefined> = [];
  const acTables: Array<DecHuffTable | undefined> = [];
  const comps: Array<{ id: number; h: number; v: number; tq: number; td: number; ta: number }> = [];
  let width = 0;
  let height = 0;
  let scanStart = -1;

  let pos = 2;
  while (pos < bytes.length - 1) {
    if (bytes[pos] !== 0xff) throw new Error(`Expected 0xFF marker at ${pos}`);
    const marker = bytes[pos + 1];
    pos += 2;
    if (marker === 0xd9) break;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    const segEnd = pos + segLen;

    if (marker === 0xdb) {
      const tq = bytes[pos + 2] & 0x0f;
      const qt = new Uint8Array(64);
      for (let k = 0; k < 64; k++) qt[DEC_ZIGZAG[k]] = bytes[pos + 3 + k];
      quantTables[tq] = qt;
    } else if (marker === 0xc0) {
      height = (bytes[pos + 3] << 8) | bytes[pos + 4];
      width = (bytes[pos + 5] << 8) | bytes[pos + 6];
      const nComp = bytes[pos + 7];
      for (let c = 0; c < nComp; c++) {
        const off = pos + 8 + c * 3;
        const hv = bytes[off + 1];
        comps.push({
          id: bytes[off],
          h: hv >> 4,
          v: hv & 0x0f,
          tq: bytes[off + 2],
          td: 0,
          ta: 0,
        });
      }
    } else if (marker === 0xc4) {
      const tcTh = bytes[pos + 2];
      const tc = tcTh >> 4;
      const th = tcTh & 0x0f;
      const nrCodes = bytes.subarray(pos + 3, pos + 19);
      let totalSyms = 0;
      for (let i = 0; i < 16; i++) totalSyms += nrCodes[i];
      const values = bytes.subarray(pos + 19, pos + 19 + totalSyms);
      const table = buildDecHuffTable(nrCodes, values);
      if (tc === 0) dcTables[th] = table;
      else acTables[th] = table;
    } else if (marker === 0xda) {
      const nScan = bytes[pos + 2];
      for (let c = 0; c < nScan; c++) {
        const id = bytes[pos + 3 + c * 2];
        const tdTa = bytes[pos + 4 + c * 2];
        const comp = comps.find((item) => item.id === id)!;
        comp.td = tdTa >> 4;
        comp.ta = tdTa & 0x0f;
      }
      scanStart = segEnd;
      break;
    }
    pos = segEnd;
  }

  let scanPos = scanStart;
  let bitBuf = 0;
  let bitCnt = 0;
  const readBit = (): number => {
    if (bitCnt === 0) {
      const b = bytes[scanPos++];
      if (b === 0xff) {
        const next = bytes[scanPos++];
        if (next !== 0x00) throw new Error(`Unexpected marker 0xFF${next.toString(16)} in scan`);
      }
      bitBuf = b;
      bitCnt = 8;
    }
    bitCnt--;
    return (bitBuf >>> bitCnt) & 1;
  };
  const readBits = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | readBit();
    return v;
  };
  const decodeHuff = (tbl: DecHuffTable): number => {
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | readBit();
      if (code <= tbl.maxCode[len]) {
        return tbl.values[tbl.valPtr[len] + (code - tbl.minCode[len])];
      }
    }
    throw new Error("Invalid Huffman code");
  };
  const extend = (bits: number, cat: number): number =>
    cat === 0 ? 0 : bits < 1 << (cat - 1) ? bits - ((1 << cat) - 1) : bits;

  const coeff = new Float64Array(64);
  const tmp = new Float64Array(64);
  const decodeBlock = (
    qt: Uint8Array,
    dcTbl: DecHuffTable,
    acTbl: DecHuffTable,
    prevDc: number,
    out: Float64Array
  ): number => {
    coeff.fill(0);
    const dcCat = decodeHuff(dcTbl);
    const dc = prevDc + extend(readBits(dcCat), dcCat);
    coeff[0] = dc * qt[0];

    let k = 1;
    while (k < 64) {
      const sym = decodeHuff(acTbl);
      if (sym === 0x00) break;
      if (sym === 0xf0) {
        k += 16;
        continue;
      }
      const run = sym >> 4;
      const cat = sym & 0x0f;
      k += run;
      const val = extend(readBits(cat), cat);
      const natIdx = DEC_ZIGZAG[k];
      coeff[natIdx] = val * qt[natIdx];
      k++;
    }

    // Separable reference 2D IDCT
    for (let y = 0; y < 8; y++) {
      const rowOff = y << 3;
      for (let x = 0; x < 8; x++) {
        let sum = 0;
        for (let u = 0; u < 8; u++) sum += coeff[rowOff + u] * IDCT_COS[u][x];
        tmp[rowOff + x] = sum;
      }
    }
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 8; y++) {
        let sum = 0;
        for (let v = 0; v < 8; v++) sum += tmp[(v << 3) + x] * IDCT_COS[v][y];
        out[(y << 3) + x] = sum * 0.25 + 128.0;
      }
    }
    return dc;
  };

  const hMax = Math.max(...comps.map((c) => c.h));
  const vMax = Math.max(...comps.map((c) => c.v));
  const mcuW = hMax * 8;
  const mcuH = vMax * 8;
  const mcusX = Math.ceil(width / mcuW);
  const mcusY = Math.ceil(height / mcuH);
  const rgba = new Uint8Array(width * height * 4);
  const prevDc = [0, 0, 0];
  const yBlocks = Array.from({ length: comps[0].h * comps[0].v }, () => new Float64Array(64));
  const cbBlock = new Float64Array(64);
  const crBlock = new Float64Array(64);

  for (let my = 0; my < mcusY; my++) {
    for (let mx = 0; mx < mcusX; mx++) {
      for (let yb = 0; yb < yBlocks.length; yb++) {
        prevDc[0] = decodeBlock(
          quantTables[comps[0].tq]!,
          dcTables[comps[0].td]!,
          acTables[comps[0].ta]!,
          prevDc[0],
          yBlocks[yb]
        );
      }
      prevDc[1] = decodeBlock(
        quantTables[comps[1].tq]!,
        dcTables[comps[1].td]!,
        acTables[comps[1].ta]!,
        prevDc[1],
        cbBlock
      );
      prevDc[2] = decodeBlock(
        quantTables[comps[2].tq]!,
        dcTables[comps[2].td]!,
        acTables[comps[2].ta]!,
        prevDc[2],
        crBlock
      );

      for (let py = 0; py < mcuH; py++) {
        const gy = my * mcuH + py;
        if (gy >= height) continue;
        const yBlkRow = py >> 3;
        const cy = vMax === 2 ? py >> 1 : py;
        for (let px = 0; px < mcuW; px++) {
          const gx = mx * mcuW + px;
          if (gx >= width) continue;
          const yBlkCol = px >> 3;
          const cx = hMax === 2 ? px >> 1 : px;
          const yVal = yBlocks[yBlkRow * comps[0].h + yBlkCol][((py & 7) << 3) | (px & 7)];
          const cbVal = cbBlock[(cy << 3) | cx];
          const crVal = crBlock[(cy << 3) | cx];

          const r = Math.max(0, Math.min(255, Math.round(yVal + 1.402 * (crVal - 128.0))));
          const g = Math.max(
            0,
            Math.min(
              255,
              Math.round(yVal - 0.344136 * (cbVal - 128.0) - 0.714136 * (crVal - 128.0))
            )
          );
          const b = Math.max(0, Math.min(255, Math.round(yVal + 1.772 * (cbVal - 128.0))));

          const dst = (gy * width + gx) * 4;
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] = 255;
        }
      }
    }
  }

  return {
    width,
    height,
    rgba,
    samplingFactors: comps.map((c) => (c.h << 4) | c.v),
  };
}

function computeRgbPsnrAndMaxErr(
  expected: Uint8Array,
  actual: Uint8Array
): { psnrDb: number; maxErr: number } {
  let mseSum = 0;
  let maxErr = 0;
  let channels = 0;
  for (let i = 0; i < expected.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const diff = Math.abs(expected[i + c] - actual[i + c]);
      if (diff > maxErr) maxErr = diff;
      mseSum += diff * diff;
      channels++;
    }
  }
  const mse = mseSum / Math.max(1, channels);
  const psnrDb = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
  return { psnrDb, maxErr };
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
    expect(landInfo.samplingFactors).toEqual([0x11, 0x11, 0x11]);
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
    expect(portInfo.samplingFactors).toEqual([0x11, 0x11, 0x11]);
    expect(portInfo.unstuffedFfCount).toBe(0);
    expect(portInfo.hasValidEoi).toBe(true);
    expect(portMs).toBeLessThan(15_000);

    console.info(
      `[v0.80.1 benchmark] 54 MP 4:4:4 JPEG encode: 9000x6000=${landMs.toFixed(0)}ms (${(landBytes.byteLength / 1e6).toFixed(2)} MB), 6000x9000=${portMs.toFixed(0)}ms (${(portBytes.byteLength / 1e6).toFixed(2)} MB)`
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
    expect(canSliceSourceTextureForTile({ ...DEFAULT_EDIT_SETTINGS, straighten: 2.5 })).toBe(true);
    expect(isPureAffineTilePass1({ ...DEFAULT_EDIT_SETTINGS, straighten: 2.5 })).toBe(false);
  });

  it("Test 6 (v0.80.1): writes SOF0 4:4:4 (0x11, 0x11, 0x11) at Q90+ and 4:2:0 (0x22, 0x11, 0x11) at Q<90 with explicit override and bit-identical strip carry", () => {
    const w = 80;
    const h = 64;
    const rgba = new Uint8Array(w * h * 4);
    fillGradientRgbaBand(rgba, w, h, 0, h);

    // Default Q98 -> 4:4:4
    const enc98 = new StreamingJpegEncoder(w, h, 98);
    expect(enc98.subsampling).toBe("444");
    enc98.appendRgbaBand(rgba, h);
    const info98 = parseAndValidateJpeg(enc98.finish());
    expect(info98.samplingFactors).toEqual([0x11, 0x11, 0x11]);
    expect(info98.unstuffedFfCount).toBe(0);

    // Boundary Q90 -> 4:4:4
    const enc90 = new StreamingJpegEncoder(w, h, 90);
    expect(enc90.subsampling).toBe("444");
    enc90.appendRgbaBand(rgba, h);
    expect(parseAndValidateJpeg(enc90.finish()).samplingFactors).toEqual([0x11, 0x11, 0x11]);

    // Boundary Q89 -> 4:2:0
    const enc89 = new StreamingJpegEncoder(w, h, 89);
    expect(enc89.subsampling).toBe("420");
    enc89.appendRgbaBand(rgba, h);
    expect(parseAndValidateJpeg(enc89.finish()).samplingFactors).toEqual([0x22, 0x11, 0x11]);

    // Default Q80 -> 4:2:0
    const enc80 = new StreamingJpegEncoder(w, h, 80);
    expect(enc80.subsampling).toBe("420");
    enc80.appendRgbaBand(rgba, h);
    const bytes80Single = enc80.finish();
    const info80 = parseAndValidateJpeg(bytes80Single);
    expect(info80.samplingFactors).toEqual([0x22, 0x11, 0x11]);
    expect(info80.unstuffedFfCount).toBe(0);

    // Explicit overrides (string and options object)
    const enc98Force420 = new StreamingJpegEncoder(w, h, 98, "420");
    expect(enc98Force420.subsampling).toBe("420");
    enc98Force420.appendRgbaBand(rgba, h);
    expect(parseAndValidateJpeg(enc98Force420.finish()).samplingFactors).toEqual([0x22, 0x11, 0x11]);

    const enc98Opt420 = new StreamingJpegEncoder(w, h, 98, { subsampling: "420" });
    expect(enc98Opt420.subsampling).toBe("420");
    enc98Opt420.appendRgbaBand(rgba, h);
    expect(parseAndValidateJpeg(enc98Opt420.finish()).samplingFactors).toEqual([0x22, 0x11, 0x11]);

    const enc80Force444 = new StreamingJpegEncoder(w, h, 80, "444");
    expect(enc80Force444.subsampling).toBe("444");
    enc80Force444.appendRgbaBand(rgba, h);
    expect(parseAndValidateJpeg(enc80Force444.finish()).samplingFactors).toEqual([0x11, 0x11, 0x11]);

    // Irregular non-multiple-of-8/16 strips MUST match single-shot bit-for-bit in 4:2:0 as well
    const enc80Banded = new StreamingJpegEncoder(w, h, 80);
    let yOff = 0;
    for (const sh of [5, 11, 19, 13, 16]) {
      enc80Banded.appendRgbaBand(rgba.subarray(yOff * w * 4, (yOff + sh) * w * 4), sh);
      yOff += sh;
    }
    expect(enc80Banded.finish()).toEqual(bytes80Single);
  });

  it("Test 7 (v0.80.1): 1px Red/Green & Magenta/Cyan Chroma Fidelity (4:4:4 Q98 vs 4:2:0 Q98), Zero Neutral Gray Drift, and Odd 37x29 Decode", () => {
    // 1. 1px alternating Red/Green & Magenta/Cyan edge stress pattern
    const w = 64;
    const h = 64;
    const chromaPattern = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        const alt = y < 16 ? x & 1 : y < 32 ? (x + y) & 1 : y < 48 ? y & 1 : (x + y) & 1;
        if (y < 32) {
          // 1px Red (255,0,0) / Green (0,255,0)
          chromaPattern[off] = alt === 0 ? 255 : 0;
          chromaPattern[off + 1] = alt === 0 ? 0 : 255;
          chromaPattern[off + 2] = 0;
        } else {
          // 1px Magenta (255,0,255) / Cyan (0,255,255)
          chromaPattern[off] = alt === 0 ? 255 : 0;
          chromaPattern[off + 1] = alt === 0 ? 0 : 255;
          chromaPattern[off + 2] = 255;
        }
        chromaPattern[off + 3] = 255;
      }
    }

    // Encode with 4:4:4 Q98 (default) vs 4:2:0 Q98 (subsampled)
    const enc444 = new StreamingJpegEncoder(w, h, 98);
    enc444.appendRgbaBand(chromaPattern, h);
    const bytes444 = enc444.finish();
    const info444 = parseAndValidateJpeg(bytes444);
    expect(info444.samplingFactors).toEqual([0x11, 0x11, 0x11]);
    expect(info444.unstuffedFfCount).toBe(0);

    const enc420 = new StreamingJpegEncoder(w, h, 98, "420");
    enc420.appendRgbaBand(chromaPattern, h);
    const bytes420 = enc420.finish();
    const info420 = parseAndValidateJpeg(bytes420);
    expect(info420.samplingFactors).toEqual([0x22, 0x11, 0x11]);
    expect(info420.unstuffedFfCount).toBe(0);

    const dec444 = decodeBaselineJpeg(bytes444);
    const dec420 = decodeBaselineJpeg(bytes420);
    const metrics444 = computeRgbPsnrAndMaxErr(chromaPattern, dec444.rgba);
    const metrics420 = computeRgbPsnrAndMaxErr(chromaPattern, dec420.rgba);

    console.info(
      `[v0.80.1 chroma fidelity] 1px R/G & M/C @ Q98: 4:4:4 PSNR=${metrics444.psnrDb.toFixed(2)} dB (MaxErr=${metrics444.maxErr}) vs 4:2:0 PSNR=${metrics420.psnrDb.toFixed(2)} dB (MaxErr=${metrics420.maxErr})`
    );

    // 4:2:0 destroys 75% of chroma resolution (low PSNR, huge MaxErr > 100)
    expect(metrics420.psnrDb).toBeLessThan(15);
    expect(metrics420.maxErr).toBeGreaterThan(100);
    // 4:4:4 Q98 preserves full-resolution 1px chroma edges!
    expect(metrics444.psnrDb).toBeGreaterThan(42);
    expect(metrics444.maxErr).toBeLessThanOrEqual(6);

    // 2. Neutral gray 0..255 ramp: must have EXACT 0.0000 chroma drift (R === G === B)
    const grayRgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = ((y * 4 + x * 4) & 0xff);
        const off = (y * w + x) * 4;
        grayRgba[off] = v;
        grayRgba[off + 1] = v;
        grayRgba[off + 2] = v;
        grayRgba[off + 3] = 255;
      }
    }
    const encGray = new StreamingJpegEncoder(w, h, 98);
    encGray.appendRgbaBand(grayRgba, h);
    const decGray = decodeBaselineJpeg(encGray.finish());
    let maxChromaDrift = 0;
    for (let i = 0; i < decGray.rgba.length; i += 4) {
      const r = decGray.rgba[i];
      const g = decGray.rgba[i + 1];
      const b = decGray.rgba[i + 2];
      maxChromaDrift = Math.max(maxChromaDrift, Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
    }
    expect(maxChromaDrift).toBe(0);

    // 3. Odd non-multiple-of-8 dimensions (37x29) with irregular strip heights [5, 7, 11, 6]
    const oddW = 37;
    const oddH = 29;
    const oddRgba = new Uint8Array(oddW * oddH * 4);
    for (let y = 0; y < oddH; y++) {
      for (let x = 0; x < oddW; x++) {
        const off = (y * oddW + x) * 4;
        oddRgba[off] = (x & 1) === 0 ? 255 : 0;
        oddRgba[off + 1] = (y & 1) === 0 ? 0 : 255;
        oddRgba[off + 2] = ((x + y) & 1) === 0 ? 255 : 0;
        oddRgba[off + 3] = 255;
      }
    }
    const encOdd444 = new StreamingJpegEncoder(oddW, oddH, 98);
    let oddY = 0;
    for (const sh of [5, 7, 11, 6]) {
      encOdd444.appendRgbaBand(oddRgba.subarray(oddY * oddW * 4, (oddY + sh) * oddW * 4), sh);
      oddY += sh;
    }
    const oddBytes = encOdd444.finish();
    const oddInfo = parseAndValidateJpeg(oddBytes);
    expect(oddInfo.samplingFactors).toEqual([0x11, 0x11, 0x11]);
    expect(oddInfo.unstuffedFfCount).toBe(0);
    const decOdd = decodeBaselineJpeg(oddBytes);
    expect(decOdd.width).toBe(oddW);
    expect(decOdd.height).toBe(oddH);
    const oddMetrics = computeRgbPsnrAndMaxErr(oddRgba, decOdd.rgba);
    expect(oddMetrics.psnrDb).toBeGreaterThan(42);
    expect(oddMetrics.maxErr).toBeLessThanOrEqual(6);
  });

  it("Test 8 (v0.80.2): computeTileHaloPx covers exact Night Denoise reach at 9000x6000 and Pass-2 GLSL uses u_outputSize for Halation & Star-Protect", () => {
    // 1. Night Denoise halo reach at 54 MP (9000x6000 -> nrRad = 14)
    const nightMid = computeTileHaloPx(
      {
        ...DEFAULT_EDIT_SETTINGS,
        nrNightMode: true,
        nrLuminance: 60,
        nrColor: 60,
        nrSmoothness: 50,
      },
      9000,
      6000
    );
    expect(nightMid).toBeGreaterThanOrEqual(58);

    const nightMaxSmooth = computeTileHaloPx(
      {
        ...DEFAULT_EDIT_SETTINGS,
        nrNightMode: true,
        nrLuminance: 60,
        nrColor: 60,
        nrSmoothness: 100,
      },
      9000,
      6000
    );
    expect(nightMaxSmooth).toBeGreaterThanOrEqual(83);
    expect(nightMaxSmooth).toBeLessThanOrEqual(128);

    // Night Luminance-only Patch-NLM reach (3 * nrRad = 42 -> >= 44)
    const nightLumaOnly = computeTileHaloPx(
      {
        ...DEFAULT_EDIT_SETTINGS,
        nrNightMode: true,
        nrLuminance: 60,
        nrColor: 0,
        nrSmoothness: 50,
      },
      9000,
      6000
    );
    expect(nightLumaOnly).toBeGreaterThanOrEqual(44);

    // 2. Verify Pass-2 GLSL helpers compute resolution-scaled radii from u_outputSize
    //    (NOT from 1.0 / texelSize which collapses to tile FBO dimensions in tiled export!)
    const starFnMatch = /float computeStarEdgeProtect\([\s\S]*?\n\}/.exec(
      SPATIAL_PASS_HELPER_FUNCTIONS_GLSL
    );
    expect(starFnMatch).not.toBeNull();
    expect(starFnMatch![0]).toContain("u_outputSize");
    expect(starFnMatch![0]).not.toContain("fboSize");
    expect(starFnMatch![0]).not.toMatch(/vec2\(1\.0\)\s*\/\s*max\(/);

    const halationFnMatch = /vec3 applyHalationStage\([\s\S]*?\n\}/.exec(
      SPATIAL_PASS_HELPER_FUNCTIONS_GLSL
    );
    expect(halationFnMatch).not.toBeNull();
    expect(halationFnMatch![0]).toContain("u_outputSize");
    expect(halationFnMatch![0]).not.toContain("fboSize");
    expect(halationFnMatch![0]).not.toMatch(/vec2\(1\.0\)\s*\/\s*max\(/);
  });

  it("Test 9 (v0.80.2): renderEditedBlobTiled invokes bandTransform per band before JPEG encoding (wide-gamut Display P3 / Adobe RGB tiled path)", async () => {
    const w = 64;
    const h = 32;
    const bandCalls: Array<{ width: number; height: number; byteLength: number }> = [];

    // Mock DevelopRenderer whose renderTile fills pure sRGB red (255, 0, 0, 255)
    const mockRenderer = {
      setImage: vi.fn(),
      renderTile: vi.fn(
        (
          _edits: unknown,
          _fullW: number,
          _fullH: number,
          _tileX: number,
          _tileY: number,
          tw: number,
          th: number,
          opts?: {
            destTopDownRgba?: Uint8Array | Uint8ClampedArray;
            destRowStrideBytes?: number;
            destByteOffset?: number;
          }
        ) => {
          const dst = opts?.destTopDownRgba;
          if (!dst) return false;
          const stride = opts?.destRowStrideBytes ?? tw * 4;
          const base = opts?.destByteOffset ?? 0;
          for (let y = 0; y < th; y++) {
            const rowOff = base + y * stride;
            for (let x = 0; x < tw; x++) {
              dst[rowOff + x * 4] = 255;
              dst[rowOff + x * 4 + 1] = 0;
              dst[rowOff + x * 4 + 2] = 0;
              dst[rowOff + x * 4 + 3] = 255;
            }
          }
          return true;
        }
      ),
    } as unknown as DevelopRenderer;

    const fakeImg = { naturalWidth: w, naturalHeight: h } as HTMLImageElement;
    const res = await renderEditedBlobTiled(
      mockRenderer,
      fakeImg,
      w,
      h,
      { ...DEFAULT_EDIT_SETTINGS },
      w,
      h,
      98,
      false,
      null,
      (rgba, bw, bh) => {
        bandCalls.push({ width: bw, height: bh, byteLength: rgba.byteLength });
        return applyExportColorSpaceRgba(rgba, "displayP3");
      }
    );

    expect(res.width).toBe(w);
    expect(res.height).toBe(h);
    expect(bandCalls).toEqual([{ width: w, height: h, byteLength: w * h * 4 }]);

    // Decode the resulting JPEG and verify sRGB red (255,0,0) was converted to Display P3 red (~234, 51, 35)
    const bytes = new Uint8Array(await res.blob.arrayBuffer());
    const decoded = decodeBaselineJpeg(bytes);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    const centerOff = (16 * w + 32) * 4;
    expect(decoded.rgba[centerOff]).toBeGreaterThanOrEqual(230);
    expect(decoded.rgba[centerOff]).toBeLessThanOrEqual(238);
    expect(decoded.rgba[centerOff + 1]).toBeGreaterThanOrEqual(46);
    expect(decoded.rgba[centerOff + 1]).toBeLessThanOrEqual(56);
    expect(decoded.rgba[centerOff + 2]).toBeGreaterThanOrEqual(30);
    expect(decoded.rgba[centerOff + 2]).toBeLessThanOrEqual(42);
  });

  it("Test 10 (v0.80.3): single-canvas canvasToBlob encodes Q90+ JPEG as 4:4:4 via 256px strips (2D & WebGL2), keeps Q82/PNG/WebP on native toBlob, and falls back cleanly on SecurityError", async () => {
    // 1. 2D canvas with 1px alternating Red/Green bars @ Q98 (0.98 and 98 scale) -> 4:4:4 SOF0
    const w = 64;
    const h = 600; // > 256px to verify multi-strip 256px streaming (256 + 256 + 88)
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        const isRed = (x & 1) === 0;
        rgba[off] = isRed ? 255 : 0;
        rgba[off + 1] = isRed ? 0 : 255;
        rgba[off + 2] = 0;
        rgba[off + 3] = 255;
      }
    }

    const stripReads: Array<{ y: number; rows: number }> = [];
    const nativeToBlobSpy = vi.fn(
      (cb: BlobCallback, mime?: string, q?: number) => {
        cb(
          new Blob([new Uint8Array([0x01, Math.round((q ?? 0.92) * 100)])], {
            type: mime ?? "image/jpeg",
          })
        );
      }
    );

    const mock2dCanvas = {
      width: w,
      height: h,
      getContext: vi.fn((type: string) => {
        if (type !== "2d") return null;
        return {
          getImageData: vi.fn((_sx: number, sy: number, sw: number, sh: number) => {
            stripReads.push({ y: sy, rows: sh });
            return {
              width: sw,
              height: sh,
              data: rgba.subarray(sy * w * 4, (sy + sh) * w * 4),
            };
          }),
        };
      }),
      toBlob: nativeToBlobSpy,
    } as unknown as HTMLCanvasElement;

    const blob98 = await canvasToBlob(mock2dCanvas, "image/jpeg", 0.98);
    expect(blob98).not.toBeNull();
    expect(blob98!.type).toBe("image/jpeg");
    expect(nativeToBlobSpy).not.toHaveBeenCalled();
    // Verified strip-by-strip 256px reads (never one monolithic 600px ImageData!)
    expect(stripReads).toEqual([
      { y: 0, rows: 256 },
      { y: 256, rows: 256 },
      { y: 512, rows: 88 },
    ]);

    const bytes98 = new Uint8Array(await blob98!.arrayBuffer());
    const info98 = parseAndValidateJpeg(bytes98);
    expect(info98.width).toBe(w);
    expect(info98.height).toBe(h);
    expect(info98.samplingFactors).toEqual([0x11, 0x11, 0x11]);
    expect(info98.unstuffedFfCount).toBe(0);
    expect(info98.hasValidEoi).toBe(true);

    const dec98 = decodeBaselineJpeg(bytes98);
    const metrics98 = computeRgbPsnrAndMaxErr(
      new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength),
      dec98.rgba
    );
    expect(metrics98.psnrDb).toBeGreaterThan(45);
    expect(metrics98.maxErr).toBeLessThanOrEqual(4);

    // 2. 0..100 quality scale normalization (98 -> 0.98 -> 4:4:4; 90 -> 0.9 -> 4:4:4)
    const blobScale100 = await canvasToBlob(mock2dCanvas, "image/jpeg", 98);
    expect(blobScale100).not.toBeNull();
    expect(
      parseAndValidateJpeg(new Uint8Array(await blobScale100!.arrayBuffer()))
        .samplingFactors
    ).toEqual([0x11, 0x11, 0x11]);
    expect(nativeToBlobSpy).not.toHaveBeenCalled();

    const blobBoundary90 = await canvasToBlob(mock2dCanvas, "image/jpeg", 0.9);
    expect(
      parseAndValidateJpeg(new Uint8Array(await blobBoundary90!.arrayBuffer()))
        .samplingFactors
    ).toEqual([0x11, 0x11, 0x11]);

    // 3. Q82 thumbnail (both 0.82 and 82) and PNG/WebP MUST stay on fast native canvas.toBlob
    await canvasToBlob(mock2dCanvas, "image/jpeg", 0.82);
    expect(nativeToBlobSpy).toHaveBeenCalledTimes(1);
    expect(nativeToBlobSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      "image/jpeg",
      0.82
    );

    await canvasToBlob(mock2dCanvas, "image/jpeg", 82);
    expect(nativeToBlobSpy).toHaveBeenCalledTimes(2);
    expect(nativeToBlobSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      "image/jpeg",
      0.82
    );

    await canvasToBlob(mock2dCanvas, "image/png");
    expect(nativeToBlobSpy).toHaveBeenCalledTimes(3);
    expect(nativeToBlobSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      "image/png",
      undefined
    );

    await canvasToBlob(mock2dCanvas, "image/webp", 0.98);
    expect(nativeToBlobSpy).toHaveBeenCalledTimes(4);
    expect(nativeToBlobSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      "image/webp",
      0.98
    );

    // 4. WebGL2 canvas (getContext("2d") === null): reads bottom-up strips via gl.readPixels and flips top-down!
    const glW = 32;
    const glH = 48;
    // Top half (y < 24): pure Red (255,0,0); Bottom half (y >= 24): pure Green (0,255,0)
    const expectedTopDown = new Uint8Array(glW * glH * 4);
    for (let y = 0; y < glH; y++) {
      for (let x = 0; x < glW; x++) {
        const off = (y * glW + x) * 4;
        expectedTopDown[off] = y < 24 ? 255 : 0;
        expectedTopDown[off + 1] = y < 24 ? 0 : 255;
        expectedTopDown[off + 2] = 0;
        expectedTopDown[off + 3] = 255;
      }
    }
    const glNativeSpy = vi.fn((cb: BlobCallback) => cb(null));
    const mockGlCanvas = {
      width: glW,
      height: glH,
      getContext: vi.fn((type: string) => {
        if (type !== "webgl2") return null;
        return {
          FRAMEBUFFER: 0x8d40,
          PACK_ALIGNMENT: 0x0d05,
          RGBA: 0x1908,
          UNSIGNED_BYTE: 0x1401,
          drawingBufferWidth: glW,
          drawingBufferHeight: glH,
          isContextLost: () => false,
          getContextAttributes: () => ({ preserveDrawingBuffer: true }),
          bindFramebuffer: vi.fn(),
          pixelStorei: vi.fn(),
          readPixels: vi.fn(
            (
              _x: number,
              glY: number,
              rw: number,
              rh: number,
              _fmt: number,
              _type: number,
              dst: Uint8Array
            ) => {
              // WebGL framebuffer row `r` from bottom corresponds to top-down row `glH - 1 - (glY + r)`
              for (let r = 0; r < rh; r++) {
                const topDownRow = glH - 1 - (glY + r);
                const srcOff = topDownRow * glW * 4;
                dst.set(
                  expectedTopDown.subarray(srcOff, srcOff + rw * 4),
                  r * rw * 4
                );
              }
            }
          ),
        };
      }),
      toBlob: glNativeSpy,
    } as unknown as HTMLCanvasElement;

    const glBlob = await canvasToBlob(mockGlCanvas, "image/jpeg", 0.98);
    expect(glBlob).not.toBeNull();
    expect(glNativeSpy).not.toHaveBeenCalled();
    const glDec = decodeBaselineJpeg(new Uint8Array(await glBlob!.arrayBuffer()));
    expect(glDec.samplingFactors).toEqual([0x11, 0x11, 0x11]);
    // Verify top row is Red and bottom row is Green (exact top-down orientation!)
    const topPx = (4 * glW + 16) * 4;
    const botPx = (40 * glW + 16) * 4;
    expect(glDec.rgba[topPx]).toBeGreaterThanOrEqual(250);
    expect(glDec.rgba[topPx + 1]).toBeLessThanOrEqual(5);
    expect(glDec.rgba[botPx]).toBeLessThanOrEqual(5);
    expect(glDec.rgba[botPx + 1]).toBeGreaterThanOrEqual(250);

    // 5. SecurityError tainted canvas falls back cleanly to native canvas.toBlob
    const fallbackSentinel = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
      type: "image/jpeg",
    });
    const taintedToBlob = vi.fn((cb: BlobCallback) => cb(fallbackSentinel));
    const taintedCanvas = {
      width: 32,
      height: 32,
      getContext: vi.fn(() => ({
        getImageData: () => {
          throw new Error("SecurityError: The canvas has been tainted by cross-origin data.");
        },
      })),
      toBlob: taintedToBlob,
    } as unknown as HTMLCanvasElement;

    const taintedRes = await canvasToBlob(taintedCanvas, "image/jpeg", 0.98);
    expect(taintedRes).toBe(fallbackSentinel);
    expect(taintedToBlob).toHaveBeenCalledTimes(1);
  });

  it("Test 11 (v0.80.3): applyExportColorSpaceRgba Display P3 & Adobe RGB matrices and TRCs match canonical ICC profiles in metadataPreservation.ts", () => {
    const parseIccMatrixAndTrc = (icc: Uint8Array) => {
      const dv = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
      const tagCount = dv.getUint32(128, false);
      const tags = new Map<string, { offset: number; size: number }>();
      for (let i = 0; i < tagCount; i++) {
        const base = 132 + i * 12;
        const sig = String.fromCharCode(
          icc[base],
          icc[base + 1],
          icc[base + 2],
          icc[base + 3]
        );
        tags.set(sig, {
          offset: dv.getUint32(base + 4, false),
          size: dv.getUint32(base + 8, false),
        });
      }
      const readXyz = (sig: string): [number, number, number] => {
        const t = tags.get(sig)!;
        return [
          dv.getInt32(t.offset + 8, false) / 65536,
          dv.getInt32(t.offset + 12, false) / 65536,
          dv.getInt32(t.offset + 16, false) / 65536,
        ];
      };
      const r = readXyz("rXYZ");
      const g = readXyz("gXYZ");
      const b = readXyz("bXYZ");
      const matrix = [
        r[0], g[0], b[0],
        r[1], g[1], b[1],
        r[2], g[2], b[2],
      ];
      const trc = tags.get("rTRC")!;
      const trcCount = dv.getUint32(trc.offset + 8, false);
      let trcEval: (x: number) => number;
      let gammaValue: number | null = null;
      if (trcCount === 1) {
        gammaValue = dv.getUint16(trc.offset + 12, false) / 256;
        const gExp = gammaValue;
        trcEval = (x: number) => Math.pow(Math.max(0, Math.min(1, x)), gExp);
      } else {
        const lut = new Float64Array(trcCount);
        for (let i = 0; i < trcCount; i++) {
          lut[i] = dv.getUint16(trc.offset + 12 + i * 2, false) / 65535;
        }
        trcEval = (x: number) => {
          const idx = Math.max(0, Math.min(1, x)) * (trcCount - 1);
          const lo = Math.floor(idx);
          const hi = Math.min(trcCount - 1, lo + 1);
          const f = idx - lo;
          return lut[lo] * (1 - f) + lut[hi] * f;
        };
      }
      return { matrix, trcCount, gammaValue, trcEval };
    };

    const inv3 = (m: number[]): number[] => {
      const [a, b, c, d, e, f, g, h, i] = m;
      const A = e * i - f * h;
      const B = -(d * i - f * g);
      const C = d * h - e * g;
      const D = -(b * i - c * h);
      const E = a * i - c * g;
      const F = -(a * h - b * g);
      const G = b * f - c * e;
      const H = -(a * f - c * d);
      const I = a * e - b * d;
      const det = a * A + b * B + c * C;
      return [
        A / det, D / det, G / det,
        B / det, E / det, H / det,
        C / det, F / det, I / det,
      ];
    };
    const mul3 = (a: number[], b: number[]): number[] => {
      const out = new Array<number>(9).fill(0);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          for (let k = 0; k < 3; k++) out[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
        }
      }
      return out;
    };

    const srgbIcc = parseIccMatrixAndTrc(buildCanonicalSrgbIccProfile());
    const p3Icc = parseIccMatrixAndTrc(buildCanonicalDisplayP3IccProfile());
    const adobeIcc = parseIccMatrixAndTrc(buildCanonicalAdobeRgbIccProfile());

    // 1. Verify ICC-derived matrices match LINEAR_SRGB_TO_DISPLAY_P3 & LINEAR_SRGB_TO_ADOBE_RGB within s15Fixed16 quantization (< 1e-4)
    const iccSrgbToP3 = mul3(inv3(p3Icc.matrix), srgbIcc.matrix);
    const iccSrgbToAdobe = mul3(inv3(adobeIcc.matrix), srgbIcc.matrix);
    for (let i = 0; i < 9; i++) {
      expect(Math.abs(iccSrgbToP3[i] - LINEAR_SRGB_TO_DISPLAY_P3[i])).toBeLessThan(1e-4);
      expect(Math.abs(iccSrgbToAdobe[i] - LINEAR_SRGB_TO_ADOBE_RGB[i])).toBeLessThan(1e-4);
    }

    // 2. Verify TRC transfer functions match exactly
    expect(p3Icc.trcCount).toBe(256);
    for (const x of [0, 0.02, 0.04045, 0.25, 0.5, 0.85, 1]) {
      expect(Math.abs(p3Icc.trcEval(x) - srgbToLinearExact(x))).toBeLessThan(1e-4);
    }
    expect(adobeIcc.trcCount).toBe(1);
    expect(adobeIcc.gammaValue).toBeCloseTo(1 / ADOBE_RGB_INV_GAMMA, 6); // 563/256 = 2.19921875

    // 3. End-to-end round-trip: sRGB -> colorSpaceExport -> ICC PCS XYZ -> sRGB
    const testColors = new Uint8ClampedArray([
      255, 0, 0, 255,       // pure sRGB red
      0, 255, 0, 255,       // pure sRGB green
      0, 0, 255, 255,       // pure sRGB blue
      224, 168, 132, 255,   // skin tone
      128, 128, 128, 255,   // mid neutral gray
      255, 255, 255, 255,   // D65 white
      0, 0, 0, 255,         // black
    ]);
    const invSrgb = inv3(srgbIcc.matrix);

    for (const [space, icc] of [
      ["displayP3", p3Icc],
      ["adobeRgb", adobeIcc],
    ] as const) {
      // 3a. Exact floating-point round-trip matches ICC primaries + TRC to < 1e-3 in linear light
      for (let i = 0; i < testColors.length; i += 4) {
        const [er, eg, eb] = convertSrgbPixelToExportColorSpace(
          testColors[i] / 255,
          testColors[i + 1] / 255,
          testColors[i + 2] / 255,
          space
        );
        const lr = icc.trcEval(er);
        const lg = icc.trcEval(eg);
        const lb = icc.trcEval(eb);
        const X = icc.matrix[0] * lr + icc.matrix[1] * lg + icc.matrix[2] * lb;
        const Y = icc.matrix[3] * lr + icc.matrix[4] * lg + icc.matrix[5] * lb;
        const Z = icc.matrix[6] * lr + icc.matrix[7] * lg + icc.matrix[8] * lb;
        const backLinR = invSrgb[0] * X + invSrgb[1] * Y + invSrgb[2] * Z;
        const backLinG = invSrgb[3] * X + invSrgb[4] * Y + invSrgb[5] * Z;
        const backLinB = invSrgb[6] * X + invSrgb[7] * Y + invSrgb[8] * Z;
        expect(Math.abs(backLinR - srgbToLinearExact(testColors[i] / 255))).toBeLessThan(1e-3);
        expect(Math.abs(backLinG - srgbToLinearExact(testColors[i + 1] / 255))).toBeLessThan(1e-3);
        expect(Math.abs(backLinB - srgbToLinearExact(testColors[i + 2] / 255))).toBeLessThan(1e-3);
      }

      // 3b. 8-bit RGBA round-trip: <= 1 LSB on midtones/neutrals, <= 3 LSB max at 12.92x sRGB toe slope
      const encoded = applyExportColorSpaceRgba(testColors, space);
      for (let i = 0; i < testColors.length; i += 4) {
        const lr = icc.trcEval(encoded[i] / 255);
        const lg = icc.trcEval(encoded[i + 1] / 255);
        const lb = icc.trcEval(encoded[i + 2] / 255);
        const X = icc.matrix[0] * lr + icc.matrix[1] * lg + icc.matrix[2] * lb;
        const Y = icc.matrix[3] * lr + icc.matrix[4] * lg + icc.matrix[5] * lb;
        const Z = icc.matrix[6] * lr + icc.matrix[7] * lg + icc.matrix[8] * lb;
        const sr = Math.round(linearToSrgbExact(invSrgb[0] * X + invSrgb[1] * Y + invSrgb[2] * Z) * 255);
        const sg = Math.round(linearToSrgbExact(invSrgb[3] * X + invSrgb[4] * Y + invSrgb[5] * Z) * 255);
        const sb = Math.round(linearToSrgbExact(invSrgb[6] * X + invSrgb[7] * Y + invSrgb[8] * Z) * 255);
        const tol = i >= 12 ? 1 : 3; // skin/gray/white/black <= 1 LSB; 0-channel saturated primary toe <= 3 LSB
        expect(Math.abs(sr - testColors[i])).toBeLessThanOrEqual(tol);
        expect(Math.abs(sg - testColors[i + 1])).toBeLessThanOrEqual(tol);
        expect(Math.abs(sb - testColors[i + 2])).toBeLessThanOrEqual(tol);
      }
      // Neutral gray (128,128,128) MUST preserve exact R===G===B neutrality
      const grayOff = 4 * 4;
      expect(encoded[grayOff]).toBe(encoded[grayOff + 1]);
      expect(encoded[grayOff + 1]).toBe(encoded[grayOff + 2]);
    }
  });

  it("Test 12 (v0.80.3): tiled JPEG export stamps watermarks cleanly across intersecting 256px bands without clipping or seams", async () => {
    // 1. Verify bandIntersectsWatermark covers top, center, and bottom positions on 54 MP (9000x6000) even at max 96pt font
    const largeWm = {
      enabled: true,
      text: "© DarkKnight Studio gypq",
      opacity: 75,
      fontSize: 96,
      position: "bottom-right" as const,
    };
    // Bottom watermark at 9000x6000: margin=210, y=5790, scaledFontPx=450 -> intersects last bands (5120..6000), skips top band (0..256)
    expect(bandIntersectsWatermark(0, 256, 9000, 6000, largeWm)).toBe(false);
    expect(bandIntersectsWatermark(5632, 256, 9000, 6000, largeWm)).toBe(true);
    expect(bandIntersectsWatermark(5888, 112, 9000, 6000, largeWm)).toBe(true);

    expect(
      bandIntersectsWatermark(0, 256, 9000, 6000, { ...largeWm, position: "top-left" })
    ).toBe(true);
    expect(
      bandIntersectsWatermark(5632, 256, 9000, 6000, { ...largeWm, position: "top-left" })
    ).toBe(false);

    expect(
      bandIntersectsWatermark(2816, 256, 9000, 6000, { ...largeWm, position: "center" })
    ).toBe(true);
    expect(
      bandIntersectsWatermark(0, 256, 9000, 6000, { ...largeWm, position: "center" })
    ).toBe(false);

    // 2. End-to-end renderEditedBlobTiled with watermark across 2 bands (height = 320 -> bands [0..256) and [256..320))
    const w = 128;
    const h = 320;
    const translatedYs: number[] = [];
    const filledTexts: string[] = [];

    const mockWmCanvas = (() => {
      let curW = 0;
      let curH = 0;
      let buf = new Uint8ClampedArray(0);
      const ctx = {
        createImageData: (cw: number, ch: number) => ({
          width: cw,
          height: ch,
          data: new Uint8ClampedArray(cw * ch * 4),
        }),
        putImageData: (imgData: { data: Uint8ClampedArray }) => {
          buf = new Uint8ClampedArray(imgData.data);
        },
        save: vi.fn(),
        restore: vi.fn(),
        translate: vi.fn((_tx: number, ty: number) => {
          translatedYs.push(ty);
        }),
        fillText: vi.fn((txt: string) => {
          filledTexts.push(txt);
          // Paint white watermark signature into the first 4 pixels of the band so we can verify it reaches the JPEG!
          for (let i = 0; i < Math.min(16, buf.length); i += 4) {
            buf[i] = 255;
            buf[i + 1] = 255;
            buf[i + 2] = 255;
            buf[i + 3] = 255;
          }
        }),
        getImageData: (_sx: number, _sy: number, sw: number, sh: number) => ({
          width: sw,
          height: sh,
          data: buf.subarray(0, sw * sh * 4),
        }),
      };
      return {
        get width() {
          return curW;
        },
        set width(v: number) {
          curW = v;
        },
        get height() {
          return curH;
        },
        set height(v: number) {
          curH = v;
        },
        getContext: () => ctx,
      } as unknown as HTMLCanvasElement;
    })();

    const origDocument = globalThis.document;
    (globalThis as unknown as { document: { createElement: (tag: string) => HTMLCanvasElement } }).document = {
      createElement: () => mockWmCanvas,
    };

    try {
      const mockRenderer = {
        setImage: vi.fn(),
        renderTile: vi.fn(
          (
            _edits: unknown,
            _fullW: number,
            _fullH: number,
            _tileX: number,
            _tileY: number,
            tw: number,
            th: number,
            opts?: {
              destTopDownRgba?: Uint8Array | Uint8ClampedArray;
              destRowStrideBytes?: number;
              destByteOffset?: number;
            }
          ) => {
            const dst = opts?.destTopDownRgba;
            if (!dst) return false;
            const stride = opts?.destRowStrideBytes ?? tw * 4;
            const base = opts?.destByteOffset ?? 0;
            for (let y = 0; y < th; y++) {
              const rowOff = base + y * stride;
              for (let x = 0; x < tw; x++) {
                dst[rowOff + x * 4] = 20;
                dst[rowOff + x * 4 + 1] = 30;
                dst[rowOff + x * 4 + 2] = 40;
                dst[rowOff + x * 4 + 3] = 255;
              }
            }
            return true;
          }
        ),
      } as unknown as DevelopRenderer;

      const fakeImg = { naturalWidth: w, naturalHeight: h } as HTMLImageElement;
      const res = await renderEditedBlobTiled(
        mockRenderer,
        fakeImg,
        w,
        h,
        { ...DEFAULT_EDIT_SETTINGS },
        w,
        h,
        98,
        false,
        {
          enabled: true,
          text: "© DarkKnight",
          opacity: 80,
          fontSize: 28,
          position: "bottom-right",
        }
      );

      // Only the bottom band (bandY = 256) intersects the bottom-right watermark; top band (0..256) is skipped!
      expect(translatedYs).toEqual([-256]);
      expect(filledTexts).toEqual(["© DarkKnight", "© DarkKnight"]); // drop shadow + foreground text

      const decoded = decodeBaselineJpeg(new Uint8Array(await res.blob.arrayBuffer()));
      expect(decoded.samplingFactors).toEqual([0x11, 0x11, 0x11]);
      // Band 0 pixel (0,0) remains dark background (20,30,40), while Band 1 pixel (0,256) received white watermark!
      expect(decoded.rgba[0]).toBeLessThan(30);
      const band1Px0 = 256 * w * 4;
      expect(decoded.rgba[band1Px0]).toBeGreaterThan(245);
      expect(decoded.rgba[band1Px0 + 1]).toBeGreaterThan(245);
      expect(decoded.rgba[band1Px0 + 2]).toBeGreaterThan(245);
    } finally {
      (globalThis as unknown as { document: Document }).document = origDocument;
    }
  });
});
