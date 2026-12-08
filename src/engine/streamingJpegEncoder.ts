/**
 * Pure-TypeScript, zero-dependency streaming Baseline JPEG (SOF0, 4:4:4 & 4:2:0 YCbCr) encoder.
 *
 * Designed for true full-resolution (54 MP: 9000x6000 / 6000x9000) tiled exports on
 * Mobile iOS Safari and texture-capped GPUs without allocating a full-frame canvas or
 * monolithic RGBA framebuffer:
 * - Automatic 4:4:4 full-resolution chroma at quality >= 90 (zero chroma subsampling loss),
 *   and 4:2:0 chroma subsampling at quality < 90 (overridable via `subsampling` option)
 * - Standard ITU-T T.81 Annex K quantization & Huffman tables
 * - Fast separable 1D AAN (Arai-Agui-Nakajima) 8x8 FDCT with pre-baked scale/quant reciprocals
 * - Streaming horizontal RGBA8 band ingestion (`appendRgbaBand`) with automatic partial-MCU carry
 * - 256 KB chunked bitstream output to eliminate giant reallocations
 */

const CHUNK_SIZE = 262_144; // 256 KB
const CHUNK_FLUSH_THRESHOLD = CHUNK_SIZE - 16;

// ITU-T T.81 Annex K Luminance & Chrominance quantization tables (natural row-major 8x8 order)
const STD_QUANT_LUMINANCE = new Uint8Array([
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
]);

const STD_QUANT_CHROMINANCE = new Uint8Array([
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
]);

// Zigzag index -> natural row-major 8x8 index
const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// AAN FDCT scale factors: cos(k * pi / 16) * sqrt(2) for k=1..7, 1.0 for k=0
const AASF = new Float64Array([
  1.0,
  1.3870398453221475,
  1.3065629648763766,
  1.1758756024193588,
  1.0,
  0.7856949583871022,
  0.541196100146197,
  0.2758993792829431,
]);

// ITU-T T.81 Annex K Huffman tables
const STD_DC_LUMINANCE_NRCODES = new Uint8Array([
  0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0,
]);
const STD_DC_LUMINANCE_VALUES = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
]);

const STD_DC_CHROMINANCE_NRCODES = new Uint8Array([
  0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0,
]);
const STD_DC_CHROMINANCE_VALUES = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
]);

const STD_AC_LUMINANCE_NRCODES = new Uint8Array([
  0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125,
]);
const STD_AC_LUMINANCE_VALUES = new Uint8Array([
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
  0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
  0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
  0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
  0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

const STD_AC_CHROMINANCE_NRCODES = new Uint8Array([
  0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119,
]);
const STD_AC_CHROMINANCE_VALUES = new Uint8Array([
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
  0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
  0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
  0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
  0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
  0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
  0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

interface HuffmanLut {
  codes: Uint32Array;
  sizes: Uint8Array;
}

function buildHuffmanLut(nrCodes: Uint8Array, values: Uint8Array): HuffmanLut {
  const codes = new Uint32Array(256);
  const sizes = new Uint8Array(256);
  let code = 0;
  let pos = 0;
  for (let bitLen = 1; bitLen <= 16; bitLen++) {
    const count = nrCodes[bitLen - 1];
    for (let j = 0; j < count; j++) {
      const sym = values[pos++];
      codes[sym] = code;
      sizes[sym] = bitLen;
      code++;
    }
    code <<= 1;
  }
  return { codes, sizes };
}

// Precomputed O(1) Huffman tables shared across all StreamingJpegEncoder instances
const Y_DC_HUF = buildHuffmanLut(STD_DC_LUMINANCE_NRCODES, STD_DC_LUMINANCE_VALUES);
const UV_DC_HUF = buildHuffmanLut(STD_DC_CHROMINANCE_NRCODES, STD_DC_CHROMINANCE_VALUES);
const Y_AC_HUF = buildHuffmanLut(STD_AC_LUMINANCE_NRCODES, STD_AC_LUMINANCE_VALUES);
const UV_AC_HUF = buildHuffmanLut(STD_AC_CHROMINANCE_NRCODES, STD_AC_CHROMINANCE_VALUES);

// Precomputed category & magnitude bit-code LUTs for signed deltas in [-2047..+2047]
const MAG_OFFSET = 2047;
const MAG_CAT = new Uint8Array(4095);
const MAG_BITS = new Uint16Array(4095);
{
  let lower = 1;
  let upper = 2;
  for (let cat = 1; cat <= 11; cat++) {
    for (let v = lower; v < upper; v++) {
      MAG_CAT[MAG_OFFSET + v] = cat;
      MAG_BITS[MAG_OFFSET + v] = v;
      MAG_CAT[MAG_OFFSET - v] = cat;
      MAG_BITS[MAG_OFFSET - v] = upper - 1 - v;
    }
    lower <<= 1;
    upper <<= 1;
  }
}

export type JpegSubsampling = "444" | "420";

export interface StreamingJpegEncoderOptions {
  subsampling?: JpegSubsampling;
}

export class StreamingJpegEncoder {
  public readonly width: number;
  public readonly height: number;
  public readonly quality: number;
  public readonly subsampling: JpegSubsampling;

  private readonly mcuHeight: number;
  private readonly yQuantZz = new Uint8Array(64);
  private readonly uvQuantZz = new Uint8Array(64);
  private readonly yFdctScale = new Float64Array(64);
  private readonly uvFdctScale = new Float64Array(64);

  // Reusable per-MCU scratch buffers (zero heap allocations in the hot loop!)
  private readonly yBlock00 = new Float64Array(64);
  private readonly yBlock01 = new Float64Array(64);
  private readonly yBlock10 = new Float64Array(64);
  private readonly yBlock11 = new Float64Array(64);
  private readonly cbBlock = new Float64Array(64);
  private readonly crBlock = new Float64Array(64);
  private readonly zzCoeffs = new Int32Array(64);

  // Partial MCU row carry buffer (max (mcuHeight - 1) rows * width * 4 bytes)
  private readonly carryBuf: Uint8Array;
  private carryRows = 0;
  private rowsReceived = 0;

  // Running DC predictors for Y, Cb, Cr
  private dcY = 0;
  private dcCb = 0;
  private dcCr = 0;

  // Chunked bitstream writer state
  private readonly chunks: Uint8Array[] = [];
  private chunk = new Uint8Array(CHUNK_SIZE);
  private chunkPos = 0;
  private bitBuf = 0;
  private bitCount = 0;
  private finished = false;

  constructor(
    width: number,
    height: number,
    quality = 98,
    subsampling?: JpegSubsampling | StreamingJpegEncoderOptions
  ) {
    const w = Math.round(width);
    const h = Math.round(height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1 || w > 65535 || h > 65535) {
      throw new RangeError(`Invalid JPEG dimensions: ${width}x${height} (must be 1..65535)`);
    }
    this.width = w;
    this.height = h;
    this.quality = Math.max(1, Math.min(100, Math.round(Number.isFinite(quality) ? quality : 98)));
    const requestedSubsampling =
      typeof subsampling === "string" ? subsampling : subsampling?.subsampling;
    this.subsampling = requestedSubsampling ?? (this.quality >= 90 ? "444" : "420");
    this.mcuHeight = this.subsampling === "444" ? 8 : 16;
    this.carryBuf = new Uint8Array(w * this.mcuHeight * 4);

    this.initQuantTables();
    this.writeHeaders();
  }

  private initQuantTables(): void {
    const q = this.quality;
    const scale = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;

    const yNatural = new Uint8Array(64);
    const uvNatural = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      let yv = Math.floor((STD_QUANT_LUMINANCE[i] * scale + 50) / 100);
      if (yv < 1) yv = 1;
      else if (yv > 255) yv = 255;
      yNatural[i] = yv;

      let uvv = Math.floor((STD_QUANT_CHROMINANCE[i] * scale + 50) / 100);
      if (uvv < 1) uvv = 1;
      else if (uvv > 255) uvv = 255;
      uvNatural[i] = uvv;
    }

    for (let k = 0; k < 64; k++) {
      const idx = ZIGZAG[k];
      this.yQuantZz[k] = yNatural[idx];
      this.uvQuantZz[k] = uvNatural[idx];
    }

    for (let row = 0; row < 8; row++) {
      const aRow = AASF[row];
      for (let col = 0; col < 8; col++) {
        const idx = (row << 3) | col;
        const aanFactor = 8.0 * aRow * AASF[col];
        this.yFdctScale[idx] = 1.0 / (aanFactor * yNatural[idx]);
        this.uvFdctScale[idx] = 1.0 / (aanFactor * uvNatural[idx]);
      }
    }
  }

  private flushChunk(): void {
    if (this.chunkPos === 0) return;
    this.chunks.push(this.chunk.subarray(0, this.chunkPos));
    this.chunk = new Uint8Array(CHUNK_SIZE);
    this.chunkPos = 0;
  }

  private writeRawByte(b: number): void {
    this.chunk[this.chunkPos++] = b & 0xff;
    if (this.chunkPos >= CHUNK_FLUSH_THRESHOLD) {
      this.flushChunk();
    }
  }

  private writeRawBytes(arr: ArrayLike<number>): void {
    for (let i = 0; i < arr.length; i++) {
      this.writeRawByte(arr[i]);
    }
  }

  private writeWord(w: number): void {
    this.writeRawByte((w >>> 8) & 0xff);
    this.writeRawByte(w & 0xff);
  }

  private writeDhtTable(tcTh: number, nrCodes: Uint8Array, values: Uint8Array): void {
    this.writeWord(0xffc4);
    this.writeWord(2 + 1 + 16 + values.length);
    this.writeRawByte(tcTh);
    this.writeRawBytes(nrCodes);
    this.writeRawBytes(values);
  }

  private writeHeaders(): void {
    // SOI
    this.writeWord(0xffd8);

    // APP0 (JFIF 1.01)
    this.writeWord(0xffe0);
    this.writeWord(16);
    this.writeRawBytes([0x4a, 0x46, 0x49, 0x46, 0x00]); // "JFIF\0"
    this.writeRawByte(1); // major version
    this.writeRawByte(1); // minor version
    this.writeRawByte(0); // aspect ratio units = none
    this.writeWord(1); // X density
    this.writeWord(1); // Y density
    this.writeRawByte(0); // thumbnail width
    this.writeRawByte(0); // thumbnail height

    // DQT table 0 (Luminance)
    this.writeWord(0xffdb);
    this.writeWord(67);
    this.writeRawByte(0x00);
    this.writeRawBytes(this.yQuantZz);

    // DQT table 1 (Chrominance)
    this.writeWord(0xffdb);
    this.writeWord(67);
    this.writeRawByte(0x01);
    this.writeRawBytes(this.uvQuantZz);

    // SOF0 (Baseline DCT, 8-bit, 4:4:4 or 4:2:0)
    const ySamplingFactor = this.subsampling === "444" ? 0x11 : 0x22;
    this.writeWord(0xffc0);
    this.writeWord(17);
    this.writeRawByte(8);
    this.writeWord(this.height);
    this.writeWord(this.width);
    this.writeRawByte(3); // 3 components: Y, Cb, Cr
    this.writeRawByte(1); // Y id
    this.writeRawByte(ySamplingFactor); // 4:4:4 -> H=1,V=1 (0x11); 4:2:0 -> H=2,V=2 (0x22)
    this.writeRawByte(0); // quant table 0
    this.writeRawByte(2); // Cb id
    this.writeRawByte(0x11); // H=1, V=1
    this.writeRawByte(1); // quant table 1
    this.writeRawByte(3); // Cr id
    this.writeRawByte(0x11); // H=1, V=1
    this.writeRawByte(1); // quant table 1

    // DHT (4 standard tables)
    this.writeDhtTable(0x00, STD_DC_LUMINANCE_NRCODES, STD_DC_LUMINANCE_VALUES);
    this.writeDhtTable(0x10, STD_AC_LUMINANCE_NRCODES, STD_AC_LUMINANCE_VALUES);
    this.writeDhtTable(0x01, STD_DC_CHROMINANCE_NRCODES, STD_DC_CHROMINANCE_VALUES);
    this.writeDhtTable(0x11, STD_AC_CHROMINANCE_NRCODES, STD_AC_CHROMINANCE_VALUES);

    // SOS (Start of Scan)
    this.writeWord(0xffda);
    this.writeWord(12);
    this.writeRawByte(3);
    this.writeRawByte(1);
    this.writeRawByte(0x00); // Y: DC 0, AC 0
    this.writeRawByte(2);
    this.writeRawByte(0x11); // Cb: DC 1, AC 1
    this.writeRawByte(3);
    this.writeRawByte(0x11); // Cr: DC 1, AC 1
    this.writeRawByte(0); // Ss
    this.writeRawByte(63); // Se
    this.writeRawByte(0); // Ah/Al
  }

  private writeBits(code: number, size: number): void {
    let buf = (this.bitBuf << size) | code;
    let cnt = this.bitCount + size;
    let chunk = this.chunk;
    let pos = this.chunkPos;
    while (cnt >= 8) {
      cnt -= 8;
      const b = (buf >>> cnt) & 0xff;
      chunk[pos++] = b;
      if (b === 0xff) {
        chunk[pos++] = 0x00;
      }
      if (pos >= CHUNK_FLUSH_THRESHOLD) {
        this.chunkPos = pos;
        this.flushChunk();
        chunk = this.chunk;
        pos = 0;
      }
    }
    this.chunkPos = pos;
    this.bitBuf = buf & ((1 << cnt) - 1);
    this.bitCount = cnt;
  }

  /**
   * In-place separable 1D AAN 8x8 FDCT + quantization + zigzag + Huffman entropy encode.
   * Returns updated DC predictor.
   */
  private encodeBlock(
    data: Float64Array,
    fdctScale: Float64Array,
    prevDc: number,
    dcHuf: HuffmanLut,
    acHuf: HuffmanLut
  ): number {
    // Pass 1: 8 rows (AAN 1D FDCT)
    for (let r = 0; r < 64; r += 8) {
      const d0 = data[r];
      const d1 = data[r + 1];
      const d2 = data[r + 2];
      const d3 = data[r + 3];
      const d4 = data[r + 4];
      const d5 = data[r + 5];
      const d6 = data[r + 6];
      const d7 = data[r + 7];

      const tmp0 = d0 + d7;
      const tmp7 = d0 - d7;
      const tmp1 = d1 + d6;
      const tmp6 = d1 - d6;
      const tmp2 = d2 + d5;
      const tmp5 = d2 - d5;
      const tmp3 = d3 + d4;
      const tmp4 = d3 - d4;

      const tmp10 = tmp0 + tmp3;
      const tmp13 = tmp0 - tmp3;
      const tmp11 = tmp1 + tmp2;
      const tmp12 = tmp1 - tmp2;

      data[r] = tmp10 + tmp11;
      data[r + 4] = tmp10 - tmp11;

      const z1 = (tmp12 + tmp13) * 0.707106781;
      data[r + 2] = tmp13 + z1;
      data[r + 6] = tmp13 - z1;

      const t10 = tmp4 + tmp5;
      const t11 = tmp5 + tmp6;
      const t12 = tmp6 + tmp7;

      const z5 = (t10 - t12) * 0.382683433;
      const z2 = 0.541196100 * t10 + z5;
      const z4 = 1.306562965 * t12 + z5;
      const z3 = t11 * 0.707106781;

      const z11 = tmp7 + z3;
      const z13 = tmp7 - z3;

      data[r + 5] = z13 + z2;
      data[r + 3] = z13 - z2;
      data[r + 1] = z11 + z4;
      data[r + 7] = z11 - z4;
    }

    // Pass 2: 8 columns (AAN 1D FDCT)
    for (let c = 0; c < 8; c++) {
      const d0 = data[c];
      const d1 = data[c + 8];
      const d2 = data[c + 16];
      const d3 = data[c + 24];
      const d4 = data[c + 32];
      const d5 = data[c + 40];
      const d6 = data[c + 48];
      const d7 = data[c + 56];

      const tmp0 = d0 + d7;
      const tmp7 = d0 - d7;
      const tmp1 = d1 + d6;
      const tmp6 = d1 - d6;
      const tmp2 = d2 + d5;
      const tmp5 = d2 - d5;
      const tmp3 = d3 + d4;
      const tmp4 = d3 - d4;

      const tmp10 = tmp0 + tmp3;
      const tmp13 = tmp0 - tmp3;
      const tmp11 = tmp1 + tmp2;
      const tmp12 = tmp1 - tmp2;

      data[c] = tmp10 + tmp11;
      data[c + 32] = tmp10 - tmp11;

      const z1 = (tmp12 + tmp13) * 0.707106781;
      data[c + 16] = tmp13 + z1;
      data[c + 48] = tmp13 - z1;

      const t10 = tmp4 + tmp5;
      const t11 = tmp5 + tmp6;
      const t12 = tmp6 + tmp7;

      const z5 = (t10 - t12) * 0.382683433;
      const z2 = 0.541196100 * t10 + z5;
      const z4 = 1.306562965 * t12 + z5;
      const z3 = t11 * 0.707106781;

      const z11 = tmp7 + z3;
      const z13 = tmp7 - z3;

      data[c + 40] = z13 + z2;
      data[c + 24] = z13 - z2;
      data[c + 8] = z11 + z4;
      data[c + 56] = z11 - z4;
    }

    // Quantize + zigzag reorder + track last non-zero AC index
    const zz = this.zzCoeffs;
    let dcRaw = data[0] * fdctScale[0];
    let dcVal = dcRaw >= 0 ? (dcRaw + 0.5) | 0 : (dcRaw - 0.5) | 0;
    if (dcVal < -1024) dcVal = -1024;
    else if (dcVal > 1023) dcVal = 1023;
    zz[0] = dcVal;

    let endPos = 0;
    for (let k = 1; k < 64; k++) {
      const idx = ZIGZAG[k];
      const v = data[idx] * fdctScale[idx];
      let q = v >= 0 ? (v + 0.5) | 0 : (v - 0.5) | 0;
      if (q !== 0) {
        if (q < -1023) q = -1023;
        else if (q > 1023) q = 1023;
        zz[k] = q;
        endPos = k;
      } else {
        zz[k] = 0;
      }
    }

    // Encode DC difference
    const dcDiff = dcVal - prevDc;
    if (dcDiff === 0) {
      this.writeBits(dcHuf.codes[0], dcHuf.sizes[0]);
    } else {
      const mIdx = MAG_OFFSET + dcDiff;
      const cat = MAG_CAT[mIdx];
      this.writeBits(dcHuf.codes[cat], dcHuf.sizes[cat]);
      this.writeBits(MAG_BITS[mIdx], cat);
    }

    // Encode AC coefficients (RLE + Huffman)
    if (endPos === 0) {
      this.writeBits(acHuf.codes[0x00], acHuf.sizes[0x00]); // EOB
      return dcVal;
    }

    const acCodes = acHuf.codes;
    const acSizes = acHuf.sizes;
    let zeroRun = 0;
    for (let k = 1; k <= endPos; k++) {
      const val = zz[k];
      if (val === 0) {
        zeroRun++;
        continue;
      }
      while (zeroRun >= 16) {
        this.writeBits(acCodes[0xf0], acSizes[0xf0]); // ZRL
        zeroRun -= 16;
      }
      const mIdx = MAG_OFFSET + val;
      const cat = MAG_CAT[mIdx];
      const sym = (zeroRun << 4) | cat;
      this.writeBits(acCodes[sym], acSizes[sym]);
      this.writeBits(MAG_BITS[mIdx], cat);
      zeroRun = 0;
    }

    if (endPos < 63) {
      this.writeBits(acCodes[0x00], acSizes[0x00]); // EOB
    }

    return dcVal;
  }

  /**
   * Dispatches a single MCU row (`8` rows in 4:4:4 mode, `16` rows in 4:2:0 mode).
   */
  private encodeMcuRow(
    rgba: Uint8Array | Uint8ClampedArray,
    startRow: number,
    availRows: number
  ): void {
    if (this.subsampling === "444") {
      this.encodeMcuRow444(rgba, startRow, availRows);
    } else {
      this.encodeMcuRow420(rgba, startRow, availRows);
    }
  }

  /**
   * Encodes a single 8-pixel-tall MCU row in 4:4:4 full-resolution chroma mode
   * from `rgba` starting at `startRow`, with `availRows` valid rows (1..8;
   * rows beyond `availRows` replicate the last row).
   */
  private encodeMcuRow444(
    rgba: Uint8Array | Uint8ClampedArray,
    startRow: number,
    availRows: number
  ): void {
    const w = this.width;
    const rowStride = w * 4;
    const fullBlocksX = w >> 3;
    const hasPartialX = (w & 7) !== 0;
    const fullHeight = availRows >= 8;

    const yBlk = this.yBlock00;
    const cb = this.cbBlock;
    const cr = this.crBlock;
    const yScale = this.yFdctScale;
    const uvScale = this.uvFdctScale;

    // Fast path for full interior 8x8 MCUs (zero per-pixel bounds clamping!)
    if (fullHeight) {
      const baseOff = startRow * rowStride;
      for (let bx = 0; bx < fullBlocksX; bx++) {
        let rowOff = baseOff + (bx << 5); // bx * 8 * 4
        for (let py = 0; py < 8; py++) {
          const bOff = py << 3;
          let p = rowOff;
          for (let px = 0; px < 8; px++) {
            const r = rgba[p];
            const g = rgba[p + 1];
            const b = rgba[p + 2];
            p += 4;
            const idx = bOff + px;
            yBlk[idx] = 0.299 * r + 0.587 * g + 0.114 * b - 128.0;
            cb[idx] = -0.168736 * r - 0.331264 * g + 0.5 * b;
            cr[idx] = 0.5 * r - 0.418688 * g - 0.081312 * b;
          }
          rowOff += rowStride;
        }

        this.dcY = this.encodeBlock(yBlk, yScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
        this.dcCb = this.encodeBlock(cb, uvScale, this.dcCb, UV_DC_HUF, UV_AC_HUF);
        this.dcCr = this.encodeBlock(cr, uvScale, this.dcCr, UV_DC_HUF, UV_AC_HUF);
      }
      if (!hasPartialX) return;
    }

    // General edge-replicated path (handles rightmost partial-width MCU and/or bottom partial-height strip)
    const startBx = fullHeight ? fullBlocksX : 0;
    const totalBlocksX = fullBlocksX + (hasPartialX ? 1 : 0);
    const maxY = availRows - 1;
    const maxX = w - 1;

    for (let bx = startBx; bx < totalBlocksX; bx++) {
      const mcuX0 = bx << 3;
      for (let py = 0; py < 8; py++) {
        const sy = py < maxY ? py : maxY;
        const rowOff = (startRow + sy) * rowStride;
        const bOff = py << 3;
        for (let px = 0; px < 8; px++) {
          const sx = mcuX0 + px;
          const p = rowOff + ((sx < maxX ? sx : maxX) << 2);
          const r = rgba[p];
          const g = rgba[p + 1];
          const b = rgba[p + 2];
          const idx = bOff + px;
          yBlk[idx] = 0.299 * r + 0.587 * g + 0.114 * b - 128.0;
          cb[idx] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          cr[idx] = 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }

      this.dcY = this.encodeBlock(yBlk, yScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
      this.dcCb = this.encodeBlock(cb, uvScale, this.dcCb, UV_DC_HUF, UV_AC_HUF);
      this.dcCr = this.encodeBlock(cr, uvScale, this.dcCr, UV_DC_HUF, UV_AC_HUF);
    }
  }

  /**
   * Encodes a single 16-pixel-tall MCU row in 4:2:0 subsampled chroma mode
   * from `rgba` starting at `startRow`, with `availRows` valid rows (1..16;
   * rows beyond `availRows` replicate the last row).
   */
  private encodeMcuRow420(
    rgba: Uint8Array | Uint8ClampedArray,
    startRow: number,
    availRows: number
  ): void {
    const w = this.width;
    const rowStride = w * 4;
    const fullMcusX = w >> 4;
    const hasPartialX = (w & 15) !== 0;
    const fullHeight = availRows >= 16;

    const y00 = this.yBlock00;
    const y01 = this.yBlock01;
    const y10 = this.yBlock10;
    const y11 = this.yBlock11;
    const cb = this.cbBlock;
    const cr = this.crBlock;

    // Fast path for full interior 16x16 MCUs (zero per-pixel bounds clamping!)
    if (fullHeight) {
      const baseOff = startRow * rowStride;
      for (let mx = 0; mx < fullMcusX; mx++) {
        const xOff = baseOff + (mx << 6); // mx * 16 * 4
        for (let py = 0; py < 8; py++) {
          const rA = xOff + (py << 1) * rowStride;
          const rB = rA + rowStride;
          const topY = py < 4 ? y00 : y10;
          const topYRight = py < 4 ? y01 : y11;
          const yRowA = ((py & 3) << 4); // (2 * (py % 4)) * 8
          const yRowB = yRowA + 8;
          const cRow = py << 3;

          // Left 8 pixels -> y00/y10 + cb/cr cols 0..3
          for (let px = 0; px < 4; px++) {
            const p0 = rA + (px << 3);
            const p1 = rB + (px << 3);
            const r00 = rgba[p0], g00 = rgba[p0 + 1], b00 = rgba[p0 + 2];
            const r01 = rgba[p0 + 4], g01 = rgba[p0 + 5], b01 = rgba[p0 + 6];
            const r10 = rgba[p1], g10 = rgba[p1 + 1], b10 = rgba[p1 + 2];
            const r11 = rgba[p1 + 4], g11 = rgba[p1 + 5], b11 = rgba[p1 + 6];

            const col2 = px << 1;
            topY[yRowA + col2] = 0.299 * r00 + 0.587 * g00 + 0.114 * b00 - 128.0;
            topY[yRowA + col2 + 1] = 0.299 * r01 + 0.587 * g01 + 0.114 * b01 - 128.0;
            topY[yRowB + col2] = 0.299 * r10 + 0.587 * g10 + 0.114 * b10 - 128.0;
            topY[yRowB + col2 + 1] = 0.299 * r11 + 0.587 * g11 + 0.114 * b11 - 128.0;

            const rSum = r00 + r01 + r10 + r11;
            const gSum = g00 + g01 + g10 + g11;
            const bSum = b00 + b01 + b10 + b11;
            cb[cRow + px] = -0.042184 * rSum - 0.082816 * gSum + 0.125 * bSum;
            cr[cRow + px] = 0.125 * rSum - 0.104672 * gSum - 0.020328 * bSum;
          }

          // Right 8 pixels -> y01/y11 + cb/cr cols 4..7
          for (let px = 0; px < 4; px++) {
            const p0 = rA + 32 + (px << 3);
            const p1 = rB + 32 + (px << 3);
            const r00 = rgba[p0], g00 = rgba[p0 + 1], b00 = rgba[p0 + 2];
            const r01 = rgba[p0 + 4], g01 = rgba[p0 + 5], b01 = rgba[p0 + 6];
            const r10 = rgba[p1], g10 = rgba[p1 + 1], b10 = rgba[p1 + 2];
            const r11 = rgba[p1 + 4], g11 = rgba[p1 + 5], b11 = rgba[p1 + 6];

            const col2 = px << 1;
            topYRight[yRowA + col2] = 0.299 * r00 + 0.587 * g00 + 0.114 * b00 - 128.0;
            topYRight[yRowA + col2 + 1] = 0.299 * r01 + 0.587 * g01 + 0.114 * b01 - 128.0;
            topYRight[yRowB + col2] = 0.299 * r10 + 0.587 * g10 + 0.114 * b10 - 128.0;
            topYRight[yRowB + col2 + 1] = 0.299 * r11 + 0.587 * g11 + 0.114 * b11 - 128.0;

            const rSum = r00 + r01 + r10 + r11;
            const gSum = g00 + g01 + g10 + g11;
            const bSum = b00 + b01 + b10 + b11;
            cb[cRow + 4 + px] = -0.042184 * rSum - 0.082816 * gSum + 0.125 * bSum;
            cr[cRow + 4 + px] = 0.125 * rSum - 0.104672 * gSum - 0.020328 * bSum;
          }
        }

        this.dcY = this.encodeBlock(y00, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
        this.dcY = this.encodeBlock(y01, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
        this.dcY = this.encodeBlock(y10, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
        this.dcY = this.encodeBlock(y11, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
        this.dcCb = this.encodeBlock(cb, this.uvFdctScale, this.dcCb, UV_DC_HUF, UV_AC_HUF);
        this.dcCr = this.encodeBlock(cr, this.uvFdctScale, this.dcCr, UV_DC_HUF, UV_AC_HUF);
      }
      if (!hasPartialX) return;
    }

    // General edge-replicated path (handles rightmost partial-width MCU and/or bottom partial-height strip)
    const startMx = fullHeight ? fullMcusX : 0;
    const totalMcusX = fullMcusX + (hasPartialX ? 1 : 0);
    const maxY = availRows - 1;
    const maxX = w - 1;

    for (let mx = startMx; mx < totalMcusX; mx++) {
      const mcuX0 = mx << 4;
      for (let py = 0; py < 8; py++) {
        const sy0 = py << 1;
        const sy1 = sy0 + 1;
        const rowA = (startRow + (sy0 < maxY ? sy0 : maxY)) * rowStride;
        const rowB = (startRow + (sy1 < maxY ? sy1 : maxY)) * rowStride;
        const yRowA = (py & 3) << 4;
        const yRowB = yRowA + 8;
        const cRow = py << 3;

        for (let px = 0; px < 8; px++) {
          const sx0 = mcuX0 + (px << 1);
          const sx1 = sx0 + 1;
          const cx0 = (sx0 < maxX ? sx0 : maxX) << 2;
          const cx1 = (sx1 < maxX ? sx1 : maxX) << 2;

          const p00 = rowA + cx0;
          const p01 = rowA + cx1;
          const p10 = rowB + cx0;
          const p11 = rowB + cx1;

          const r00 = rgba[p00], g00 = rgba[p00 + 1], b00 = rgba[p00 + 2];
          const r01 = rgba[p01], g01 = rgba[p01 + 1], b01 = rgba[p01 + 2];
          const r10 = rgba[p10], g10 = rgba[p10 + 1], b10 = rgba[p10 + 2];
          const r11 = rgba[p11], g11 = rgba[p11 + 1], b11 = rgba[p11 + 2];

          const targetY =
            py < 4 ? (px < 4 ? y00 : y01) : px < 4 ? y10 : y11;
          const col2 = (px & 3) << 1;
          targetY[yRowA + col2] = 0.299 * r00 + 0.587 * g00 + 0.114 * b00 - 128.0;
          targetY[yRowA + col2 + 1] = 0.299 * r01 + 0.587 * g01 + 0.114 * b01 - 128.0;
          targetY[yRowB + col2] = 0.299 * r10 + 0.587 * g10 + 0.114 * b10 - 128.0;
          targetY[yRowB + col2 + 1] = 0.299 * r11 + 0.587 * g11 + 0.114 * b11 - 128.0;

          const rSum = r00 + r01 + r10 + r11;
          const gSum = g00 + g01 + g10 + g11;
          const bSum = b00 + b01 + b10 + b11;
          cb[cRow + px] = -0.042184 * rSum - 0.082816 * gSum + 0.125 * bSum;
          cr[cRow + px] = 0.125 * rSum - 0.104672 * gSum - 0.020328 * bSum;
        }
      }

      this.dcY = this.encodeBlock(y00, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
      this.dcY = this.encodeBlock(y01, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
      this.dcY = this.encodeBlock(y10, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
      this.dcY = this.encodeBlock(y11, this.yFdctScale, this.dcY, Y_DC_HUF, Y_AC_HUF);
      this.dcCb = this.encodeBlock(cb, this.uvFdctScale, this.dcCb, UV_DC_HUF, UV_AC_HUF);
      this.dcCr = this.encodeBlock(cr, this.uvFdctScale, this.dcCr, UV_DC_HUF, UV_AC_HUF);
    }
  }

  /**
   * Appends a full-width RGBA8 horizontal band (`width * stripHeight * 4` bytes;
   * `stripHeight` may be any positive integer — multiples of MCU height (8 in 4:4:4,
   * 16 in 4:2:0) hit the zero-copy fast path).
   */
  public appendRgbaBand(
    rgba: Uint8Array | Uint8ClampedArray,
    stripHeight: number
  ): void {
    if (this.finished) {
      throw new Error("StreamingJpegEncoder: cannot append after finish()");
    }
    const rows = Math.round(stripHeight);
    if (rows <= 0) return;
    const remainingAllowed = this.height - this.rowsReceived;
    const effectiveRows = Math.min(rows, remainingAllowed);
    if (effectiveRows <= 0) return;

    const rowStride = this.width * 4;
    if (rgba.length < effectiveRows * rowStride) {
      throw new RangeError(
        `StreamingJpegEncoder: band buffer too small (${rgba.length} < ${effectiveRows * rowStride})`
      );
    }

    const mcuH = this.mcuHeight;
    let rowCursor = 0;

    // 1. Complete any carried partial MCU strip first
    if (this.carryRows > 0) {
      const need = mcuH - this.carryRows;
      const take = Math.min(need, effectiveRows);
      this.carryBuf.set(
        rgba.subarray(0, take * rowStride),
        this.carryRows * rowStride
      );
      this.carryRows += take;
      rowCursor += take;
      if (this.carryRows === mcuH) {
        this.encodeMcuRow(this.carryBuf, 0, mcuH);
        this.carryRows = 0;
      }
    }

    // 2. Encode full MCU-height strips directly from `rgba` (zero copy!)
    while (effectiveRows - rowCursor >= mcuH) {
      this.encodeMcuRow(rgba, rowCursor, mcuH);
      rowCursor += mcuH;
    }

    // 3. Carry over any trailing 1..(mcuH - 1) rows until next band or finish()
    const tail = effectiveRows - rowCursor;
    if (tail > 0) {
      this.carryBuf.set(
        rgba.subarray(rowCursor * rowStride, effectiveRows * rowStride),
        this.carryRows * rowStride
      );
      this.carryRows += tail;
    }

    this.rowsReceived += effectiveRows;
  }

  private finalizeBitstream(): void {
    if (this.finished) return;
    if (this.carryRows > 0) {
      this.encodeMcuRow(this.carryBuf, 0, this.carryRows);
      this.carryRows = 0;
    }
    // Pad final partial byte with 1-bits (ITU-T T.81 §F.1.2.3)
    if (this.bitCount > 0) {
      const pad = 8 - this.bitCount;
      this.writeBits((1 << pad) - 1, pad);
    }
    // EOI marker (0xFF 0xD9, never byte-stuffed)
    this.writeRawByte(0xff);
    this.writeRawByte(0xd9);
    this.flushChunk();
    this.finished = true;
  }

  /** Finalizes bitstream (byte-align + EOI FF D9) and returns complete JPEG bytes. */
  public finish(): Uint8Array {
    this.finalizeBitstream();
    let total = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      total += this.chunks[i].byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      const c = this.chunks[i];
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  /** Finalizes bitstream and returns an `image/jpeg` Blob directly from chunk slices (zero full-copy). */
  public finishBlob(): Blob {
    this.finalizeBitstream();
    const parts: BlobPart[] = this.chunks.map((c) => c as unknown as BlobPart);
    return new Blob(parts, { type: "image/jpeg" });
  }
}
