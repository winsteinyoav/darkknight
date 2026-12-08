import { describe, expect, it, vi } from "vitest";
import { DEFAULT_EDIT_SETTINGS } from "../../types/darkknight";
import { renderEditedBlobTiled, shouldUseTiledExport } from "../blobExporter";
import { applyExportColorSpaceRgba } from "../colorSpaceExport";
import { mapOutputUvToSourceUv } from "../colorPipeline";
import { SPATIAL_PASS_HELPER_FUNCTIONS_GLSL } from "../shaders/spatialPassHelpers.glsl";
import { StreamingJpegEncoder } from "../streamingJpegEncoder";
import {
  DevelopRenderer,
  canSliceSourceTextureForTile,
  computeTileHaloPx,
  computeTileSourceSubRect,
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
    expect(canSliceSourceTextureForTile({ ...DEFAULT_EDIT_SETTINGS, straighten: 2.5 })).toBe(false);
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
});
