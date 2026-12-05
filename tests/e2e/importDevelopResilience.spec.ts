import { test, expect, Page } from "@playwright/test";
import { bootFreshDarkroom } from "./helpers/darkroomFixture";

// ============================================================================
// Pure-TS Binary Fixture Builders (Zero @types/node Dependency)
// ============================================================================

const CANON_META_UUID = new Uint8Array([
  0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46,
  0x2b, 0x6a, 0x48,
]);

const CANON_PRVW_UUID = new Uint8Array([
  0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40,
  0x6e, 0x4d, 0x16,
]);

function toPlaywrightBuffer(bytes: Uint8Array): never {
  return (
    globalThis as unknown as {
      Buffer: { from(input: Uint8Array): never };
    }
  ).Buffer.from(bytes);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i) & 0xff;
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function makeIsoBox(type4: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  const header = new Uint8Array(8);
  const view = new DataView(header.buffer);
  view.setUint32(0, size, false);
  header.set(asciiBytes(type4), 4);
  return concatBytes(header, payload);
}

function makeUuidBox(uuid16: Uint8Array, payload: Uint8Array): Uint8Array {
  return makeIsoBox("uuid", concatBytes(uuid16, payload));
}

function buildMinimalTiffIfdLE(make: string, model: string): Uint8Array {
  const entries = [
    { tag: 0x010f, value: `${make}\0` },
    { tag: 0x0110, value: `${model}\0` },
  ];
  const count = entries.length;
  const dataStart = 8 + 2 + count * 12 + 4;
  const ifd = new Uint8Array(2 + count * 12 + 4);
  const ifdView = new DataView(ifd.buffer);
  ifdView.setUint16(0, count, true);

  const dataChunks: Uint8Array[] = [];
  let cursor = dataStart;

  for (let i = 0; i < count; i++) {
    const base = 2 + i * 12;
    const raw = asciiBytes(entries[i].value);
    ifdView.setUint16(base, entries[i].tag, true);
    ifdView.setUint16(base + 2, 2, true); // ASCII
    ifdView.setUint32(base + 4, raw.length, true);
    if (raw.length <= 4) {
      ifd.set(raw, base + 8);
    } else {
      ifdView.setUint32(base + 8, cursor, true);
      const padded = new Uint8Array(raw.length + (raw.length % 2));
      padded.set(raw);
      dataChunks.push(padded);
      cursor += padded.length;
    }
  }

  ifdView.setUint32(2 + count * 12, 0, true);
  const tiffHeader = new Uint8Array([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
  ]);
  return concatBytes(tiffHeader, ifd, ...dataChunks);
}

/**
 * Generates a real Chrome-encoded binary JPEG, PNG, or WebP with a pure solid color center
 * (plus a subtle frame border) so canvas readback unambiguously proves the real user photo rendered.
 */
async function createRealColorImageBytes(
  page: Page,
  options: {
    width: number;
    height: number;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    fillHex: string;
    splitFillHex?: string;
    borderHex?: string;
  }
): Promise<Uint8Array> {
  const b64 = await page.evaluate(
    ({ width, height, mimeType, fillHex, splitFillHex, borderHex }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("2D canvas context unavailable");

      if (splitFillHex) {
        const halfW = Math.floor(width / 2);
        ctx.fillStyle = fillHex;
        ctx.fillRect(0, 0, halfW, height);
        ctx.fillStyle = splitFillHex;
        ctx.fillRect(halfW, 0, width - halfW, height);
      } else {
        ctx.fillStyle = fillHex;
        ctx.fillRect(0, 0, width, height);
      }

      if (borderHex) {
        ctx.strokeStyle = borderHex;
        ctx.lineWidth = Math.max(4, Math.round(Math.min(width, height) * 0.04));
        ctx.strokeRect(
          ctx.lineWidth,
          ctx.lineWidth,
          width - ctx.lineWidth * 2,
          height - ctx.lineWidth * 2
        );
      }

      const dataUrl = canvas.toDataURL(mimeType, 0.92);
      return dataUrl.slice(dataUrl.indexOf(",") + 1);
    },
    options
  );

  return base64ToUint8Array(b64);
}

/**
 * Generates a real Chrome-encoded bracketed JPEG (`dark` high-contrast sky frame or
 * `bright` shadow-detail foreground frame) for live end-to-end HDR Merge verification.
 */
async function createHdrBracketJpegBytes(
  page: Page,
  options: {
    width: number;
    height: number;
    exposure: "dark" | "bright";
  }
): Promise<Uint8Array> {
  const b64 = await page.evaluate(({ width, height, exposure }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas context unavailable");

    const halfH = Math.floor(height / 2);
    if (exposure === "dark") {
      // Dark high-contrast frame: rich cerulean sky + gold sun disc, deeply shadowed foreground
      const skyGrad = ctx.createLinearGradient(0, 0, 0, halfH);
      skyGrad.addColorStop(0, "#1d57b8");
      skyGrad.addColorStop(1, "#4c8ee0");
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, width, halfH);

      ctx.fillStyle = "#f4cb54";
      ctx.beginPath();
      ctx.arc(Math.floor(width * 0.28), Math.floor(halfH * 0.45), Math.floor(height * 0.12), 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#111510";
      ctx.fillRect(0, halfH, width, height - halfH);
      ctx.fillStyle = "#1d241c";
      ctx.fillRect(Math.floor(width * 0.15), halfH + 14, Math.floor(width * 0.25), Math.floor(halfH * 0.55));
    } else {
      // Bright shadow-detail frame: blown-white sky, rich sunlit green/terracotta foreground blocks
      ctx.fillStyle = "#f8faff";
      ctx.fillRect(0, 0, width, halfH);

      const fgGrad = ctx.createLinearGradient(0, halfH, 0, height);
      fgGrad.addColorStop(0, "#3b7d38");
      fgGrad.addColorStop(1, "#5c9e48");
      ctx.fillStyle = fgGrad;
      ctx.fillRect(0, halfH, width, height - halfH);

      ctx.fillStyle = "#c87838";
      ctx.fillRect(Math.floor(width * 0.15), halfH + 14, Math.floor(width * 0.25), Math.floor(halfH * 0.55));
      ctx.fillStyle = "#925224";
      ctx.fillRect(Math.floor(width * 0.58), halfH + 18, Math.floor(width * 0.28), Math.floor(halfH * 0.5));
    }

    const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
    return dataUrl.slice(dataUrl.indexOf(",") + 1);
  }, options);

  return base64ToUint8Array(b64);
}

/**
 * Builds a real-header Canon EOS R50 .CR3 ISOBMFF buffer where the top-level
 * CANON_PRVW_UUID box contains an 8-byte header prefix before the `PRVW` child box,
 * and `PRVW` carries the 16-byte Canon preview header before the embedded JPEG (no THMB fallback).
 */
function buildRealHeader8BytePrvwCr3(
  previewJpeg: Uint8Array,
  width: number,
  height: number,
  model = "Canon EOS R50"
): Uint8Array {
  const ftyp = makeIsoBox(
    "ftyp",
    concatBytes(
      asciiBytes("crx "),
      new Uint8Array([0x00, 0x00, 0x00, 0x01]),
      asciiBytes("crx "),
      asciiBytes("isom")
    )
  );

  const cmt1 = makeIsoBox("CMT1", buildMinimalTiffIfdLE("Canon", model));
  const moov = makeIsoBox("moov", makeUuidBox(CANON_META_UUID, cmt1));

  // Real Canon 16-byte PRVW header before JPEG payload
  const prvwMeta = new Uint8Array(16);
  const prvwView = new DataView(prvwMeta.buffer);
  prvwView.setUint16(4, 1, false);
  prvwView.setUint16(6, width, false);
  prvwView.setUint16(8, height, false);
  prvwView.setUint32(12, previewJpeg.byteLength, false);

  const prvwBox = makeIsoBox("PRVW", concatBytes(prvwMeta, previewJpeg));
  // Real Canon CR3 8-byte header prefix inside the CANON_PRVW_UUID box before PRVW
  const canonPrvwPrefix8 = new Uint8Array([
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
  ]);
  const prvwUuidBox = makeUuidBox(
    CANON_PRVW_UUID,
    concatBytes(canonPrvwPrefix8, prvwBox)
  );

  return concatBytes(ftyp, moov, prvwUuidBox);
}

/**
 * Builds a header-only .CR3 with NO embedded JPEG preview/thumbnail, forcing
 * DarkKnight's SVG RAW placeholder path (used to verify XML escaping of `&` filenames).
 */
function buildHeaderOnlyCr3(model = "Canon EOS R50"): Uint8Array {
  const ftyp = makeIsoBox(
    "ftyp",
    concatBytes(
      asciiBytes("crx "),
      new Uint8Array([0x00, 0x00, 0x00, 0x01]),
      asciiBytes("crx "),
      asciiBytes("isom")
    )
  );
  const cmt1 = makeIsoBox("CMT1", buildMinimalTiffIfdLE("Canon", model));
  const moov = makeIsoBox("moov", makeUuidBox(CANON_META_UUID, cmt1));
  return concatBytes(ftyp, moov);
}

/**
 * Builds a synthetic .DNG wrapping a valid embedded JPEG followed by deterministic
 * pseudo-RAW sensor noise and a FAKE trailing 0xFF 0xD9 marker to catch naive EOI scans.
 */
function buildDngWithTrailingFakeEoi(embeddedJpeg: Uint8Array): Uint8Array {
  const tiffPrefix = buildMinimalTiffIfdLE("Leica", "LEICA Q3");
  const trailingRaw = new Uint8Array(4096);
  for (let i = 0; i < trailingRaw.length; i++) {
    trailingRaw[i] = (i * 73 + 29) & 0xff;
  }
  // Inject a fake JPEG-like marker burst and a fake trailing FF D9 at EOF
  trailingRaw[128] = 0xff;
  trailingRaw[129] = 0xc0;
  trailingRaw[trailingRaw.length - 2] = 0xff;
  trailingRaw[trailingRaw.length - 1] = 0xd9;

  return concatBytes(tiffPrefix, embeddedJpeg, trailingRaw);
}

/**
 * Injects a valid EXIF APP1 (`Exif\0\0`) segment carrying IFD0 Orientation (`0x0112`)
 * immediately after the JPEG SOI (`0xFF 0xD8`) marker.
 */
function injectJpegApp1Orientation(
  jpeg: Uint8Array,
  orientation: number
): Uint8Array {
  if (jpeg.byteLength < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error("Expected valid JPEG bytes starting with 0xFF 0xD8");
  }
  const tiff = new Uint8Array(26);
  const dv = new DataView(tiff.buffer);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, 8, true);
  dv.setUint16(8, 1, true);
  dv.setUint16(10, 0x0112, true);
  dv.setUint16(12, 3, true);
  dv.setUint32(14, 1, true);
  dv.setUint16(18, orientation, true);
  dv.setUint32(22, 0, true);

  const exifHdr = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const segLen = 2 + exifHdr.byteLength + tiff.byteLength;
  const app1 = concatBytes(
    new Uint8Array([0xff, 0xe1, (segLen >> 8) & 0xff, segLen & 0xff]),
    exifHdr,
    tiff
  );
  return concatBytes(jpeg.subarray(0, 2), app1, jpeg.subarray(2));
}

/**
 * Builds a valid Fujifilm `.RAF` container (`"FUJIFILMCCD-RAW "` magic + BE u32
 * preview offset/length at bytes `84..92`) wrapping an embedded JPEG preview.
 */
function buildSyntheticRaf(
  embeddedJpeg: Uint8Array,
  trailingSensorBytes = 1024
): Uint8Array {
  const jpegOffset = 160;
  const out = new Uint8Array(jpegOffset + embeddedJpeg.byteLength + trailingSensorBytes);
  out.set(asciiBytes("FUJIFILMCCD-RAW "), 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(84, jpegOffset, false);
  dv.setUint32(88, embeddedJpeg.byteLength, false);
  out.set(embeddedJpeg, jpegOffset);
  for (let i = 0; i < trailingSensorBytes; i++) {
    out[jpegOffset + embeddedJpeg.byteLength + i] = (i * 53 + 11) & 0xff;
  }
  return out;
}

/**
 * Builds a valid Sony `.ARW` (Little-Endian TIFF `II\x2A\x00`) with IFD0
 * `Orientation` (`0x0112`) and `SubIFDs` (`0x014A`) pointing to a SubIFD carrying
 * `JPEGInterchangeFormat` (`0x0201`) and `JPEGInterchangeFormatLength` (`0x0202`).
 */
function buildSyntheticSonyArw(
  previewJpeg: Uint8Array,
  orientation = 6
): Uint8Array {
  const ifd0Off = 8;
  const subIfdOff = 40;
  const jpegOff = 72;
  const trailingSensorBytes = 512;
  const out = new Uint8Array(jpegOff + previewJpeg.byteLength + trailingSensorBytes);
  const dv = new DataView(out.buffer);

  out[0] = 0x49;
  out[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifd0Off, true);

  const writeEntry = (pos: number, tag: number, type: number, cnt: number, val: number) => {
    dv.setUint16(pos, tag, true);
    dv.setUint16(pos + 2, type, true);
    dv.setUint32(pos + 4, cnt, true);
    if (type === 3) {
      dv.setUint16(pos + 8, val, true);
    } else {
      dv.setUint32(pos + 8, val, true);
    }
  };

  // IFD0: Orientation (0x0112) + SubIFDs (0x014A) -> SubIFD at offset 40
  dv.setUint16(ifd0Off, 2, true);
  writeEntry(ifd0Off + 2, 0x0112, 3, 1, orientation);
  writeEntry(ifd0Off + 14, 0x014a, 4, 1, subIfdOff);
  dv.setUint32(ifd0Off + 26, 0, true);

  // SubIFD: JPEGInterchangeFormat (0x0201) + JPEGInterchangeFormatLength (0x0202)
  dv.setUint16(subIfdOff, 2, true);
  writeEntry(subIfdOff + 2, 0x0201, 4, 1, jpegOff);
  writeEntry(subIfdOff + 14, 0x0202, 4, 1, previewJpeg.byteLength);
  dv.setUint32(subIfdOff + 26, 0, true);

  out.set(previewJpeg, jpegOff);
  for (let i = 0; i < trailingSensorBytes; i++) {
    out[jpegOff + previewJpeg.byteLength + i] = (i * 41 + 7) & 0xff;
  }
  return out;
}

// ============================================================================
// Reusable QA Escapee-Proof DOM & Canvas Assertion Helpers
// ============================================================================

interface ImageAuditReport {
  totalVisible: number;
  broken: Array<{
    testId: string;
    alt: string;
    className: string;
    complete: boolean;
    naturalWidth: number;
    naturalHeight: number;
    srcPrefix: string;
  }>;
}

async function auditVisibleImages(page: Page): Promise<ImageAuditReport> {
  return page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll("img"));
    let totalVisible = 0;
    const broken: ImageAuditReport["broken"] = [];

    for (const img of imgs) {
      const style = window.getComputedStyle(img);
      const rect = img.getBoundingClientRect();
      const isVisible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        parseFloat(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
      if (!isVisible) continue;

      totalVisible++;
      if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        broken.push({
          testId: img.getAttribute("data-testid") ?? "",
          alt: img.alt ?? "",
          className: img.className ?? "",
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          srcPrefix: (img.currentSrc || img.src || "").slice(0, 64),
        });
      }
    }

    return { totalVisible, broken };
  });
}

/**
 * Reusable QA Gate Helper: asserts EVERY visible `<img>` in the DOM
 * (Grid, Filmstrip, NavigatorPanel, Loupe, etc.) is decoded cleanly
 * (`img.complete === true && img.naturalWidth > 0 && img.naturalHeight > 0`).
 */
export async function assertAllVisibleImagesDecoded(
  page: Page,
  minVisibleImages = 1,
  timeout = 12_000
): Promise<void> {
  await expect
    .poll(
      async () => {
        const report = await auditVisibleImages(page);
        if (report.totalVisible < minVisibleImages) {
          return `Only ${report.totalVisible} visible <img> elements found (expected >= ${minVisibleImages})`;
        }
        if (report.broken.length > 0) {
          return `Broken visible <img> elements: ${JSON.stringify(report.broken)}`;
        }
        return "OK";
      },
      {
        timeout,
        message: "Expected all visible <img> elements to decode with naturalWidth > 0",
      }
    )
    .toBe("OK");
}

interface CenterColorSample {
  width: number;
  height: number;
  r: number;
  g: number;
  b: number;
  nonZeroPixels: number;
}

async function sampleDevelopCanvasCenter(
  page: Page
): Promise<CenterColorSample> {
  return page.evaluate(() => {
    const canvas = document.querySelector(
      '[data-testid="develop-canvas"]'
    ) as HTMLCanvasElement | null;
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      throw new Error("develop-canvas is missing or has zero dimensions");
    }

    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const ctx = tmp.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Failed to acquire 2D context for readback");
    ctx.drawImage(canvas, 0, 0);

    const { data, width, height } = ctx.getImageData(0, 0, tmp.width, tmp.height);

    const cx = Math.floor(width / 2);
    const cy = Math.floor(height / 2);
    const half = Math.max(4, Math.min(20, Math.floor(Math.min(width, height) * 0.08)));

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let count = 0;
    let nonZeroPixels = 0;

    for (let y = Math.max(0, cy - half); y <= Math.min(height - 1, cy + half); y += 2) {
      for (let x = Math.max(0, cx - half); x <= Math.min(width - 1, cx + half); x += 2) {
        const i = (y * width + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        sumR += r;
        sumG += g;
        sumB += b;
        if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
        count++;
      }
    }

    const n = Math.max(1, count);
    return {
      width,
      height,
      r: sumR / n,
      g: sumG / n,
      b: sumB / n,
      nonZeroPixels,
    };
  });
}

interface PortraitVarianceSample {
  width: number;
  height: number;
  topR: number;
  topG: number;
  topB: number;
  botR: number;
  botG: number;
  botB: number;
  stdDev: number;
  nonZeroPixels: number;
}

async function sampleDevelopCanvasPortraitAndVariance(
  page: Page
): Promise<PortraitVarianceSample> {
  return page.evaluate(() => {
    const canvas = document.querySelector(
      '[data-testid="develop-canvas"]'
    ) as HTMLCanvasElement | null;
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      throw new Error("develop-canvas is missing or has zero dimensions");
    }

    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const ctx = tmp.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Failed to acquire 2D context for readback");
    ctx.drawImage(canvas, 0, 0);

    const { data, width, height } = ctx.getImageData(0, 0, tmp.width, tmp.height);

    const samplePatch = (cx: number, cy: number) => {
      const half = Math.max(3, Math.min(12, Math.floor(Math.min(width, height) * 0.1)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = Math.max(0, cy - half); y <= Math.min(height - 1, cy + half); y += 2) {
        for (let x = Math.max(0, cx - half); x <= Math.min(width - 1, cx + half); x += 2) {
          const idx = (y * width + x) * 4;
          r += data[idx];
          g += data[idx + 1];
          b += data[idx + 2];
          n++;
        }
      }
      const denom = Math.max(1, n);
      return { r: r / denom, g: g / denom, b: b / denom };
    };

    const top = samplePatch(Math.floor(width / 2), Math.floor(height * 0.25));
    const bot = samplePatch(Math.floor(width / 2), Math.floor(height * 0.75));

    const vals: number[] = [];
    let nonZeroPixels = 0;
    const stepX = Math.max(1, Math.floor(width / 20));
    const stepY = Math.max(1, Math.floor(height / 20));
    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const idx = (y * width + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
        vals.push(r, g, b);
      }
    }

    const mean = vals.reduce((acc, v) => acc + v, 0) / Math.max(1, vals.length);
    const variance =
      vals.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) /
      Math.max(1, vals.length);

    return {
      width,
      height,
      topR: top.r,
      topG: top.g,
      topB: top.b,
      botR: bot.r,
      botG: bot.g,
      botB: bot.b,
      stdDev: Math.sqrt(variance),
      nonZeroPixels,
    };
  });
}

async function waitFrames(page: Page, count = 3): Promise<void> {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, count);
}

function photoCardByFileName(page: Page, fileName: string) {
  return page
    .locator('[data-testid^="photo-card-"]')
    .filter({ hasText: fileName })
    .first();
}

async function enterDevelopForFileName(
  page: Page,
  fileName: string
): Promise<void> {
  const card = photoCardByFileName(page, fileName);
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible({ timeout: 10_000 });
  await card.click();
  await page.keyboard.press("d");
  await expect(page.getByTestId("develop-canvas")).toBeVisible({
    timeout: 15_000,
  });
  await waitFrames(page, 3);
}

async function clearBrowserPersistence(page: Page): Promise<void> {
  await page.evaluate(async () => {
    window.localStorage.clear();
    if (typeof indexedDB !== "undefined") {
      await new Promise<void>((resolve) => {
        try {
          const req = indexedDB.deleteDatabase("darkknight_browser_media_v1");
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        } catch {
          resolve();
        }
      });
    }
  });
}

// ============================================================================
// Permanent QA Escapee-Proof Import -> Develop Resilience Suite (v0.28.1)
// ============================================================================

test.describe("DarkKnight v0.28.1 QA Escapee Gate — Real Binary Import, Zero-Broken-Images Develop, IndexedDB Quota & Negative Edge Cases", () => {
  let consoleErrors: string[] = [];
  let pageErrors: string[] = [];
  let failedRequests: string[] = [];

  test.beforeEach(async ({ page }) => {
    consoleErrors = [];
    pageErrors = [];
    failedRequests = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const loc = msg.location()?.url;
        consoleErrors.push(loc ? `${msg.text()} (${loc})` : msg.text());
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message || String(err));
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        failedRequests.push(`${res.status()} ${res.url()}`);
      }
    });

    await bootFreshDarkroom(page);
  });

  test.afterEach(() => {
    expect(
      consoleErrors,
      `Unexpected console errors: ${consoleErrors.join(" | ")}`
    ).toEqual([]);
    expect(
      pageErrors,
      `Unexpected page errors: ${pageErrors.join(" | ")}`
    ).toEqual([]);
    expect(
      failedRequests,
      `Unexpected 4xx/5xx responses: ${failedRequests.join(" | ")}`
    ).toEqual([]);
  });

  test("Escapee-1: Multi-Format Binary Import (JPEG, PNG, WebP, 8-Byte-Header PRVW .CR3 & Trailing-FF-D9 .DNG) -> Library & Develop Zero Broken Images", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();

    // Generate genuine binary images inside Chromium with distinct center colors
    const cobaltJpeg = await createRealColorImageBytes(page, {
      width: 400,
      height: 300,
      mimeType: "image/jpeg",
      fillHex: "#1450e8",
      borderHex: "#0b2466",
    });
    const emeraldPng = await createRealColorImageBytes(page, {
      width: 400,
      height: 300,
      mimeType: "image/png",
      fillHex: "#16b84e",
      borderHex: "#0a4c21",
    });
    const amberWebp = await createRealColorImageBytes(page, {
      width: 400,
      height: 300,
      mimeType: "image/webp",
      fillHex: "#e8a014",
      borderHex: "#6e4904",
    });
    const magentaPreviewJpeg = await createRealColorImageBytes(page, {
      width: 360,
      height: 240,
      mimeType: "image/jpeg",
      fillHex: "#cc22cc",
      borderHex: "#550c55",
    });
    const cr3Bytes = buildRealHeader8BytePrvwCr3(
      magentaPreviewJpeg,
      360,
      240,
      "Canon EOS R50"
    );

    const crimsonDngPreview = await createRealColorImageBytes(page, {
      width: 360,
      height: 240,
      mimeType: "image/jpeg",
      fillHex: "#dc1c28",
      borderHex: "#5a090e",
    });
    const dngBytes = buildDngWithTrailingFakeEoi(crimsonDngPreview);

    // Upload all 5 real multi-format binary files via browser-file-input
    const fileInput = page.getByTestId("browser-file-input");
    await expect(fileInput).toBeAttached();
    await fileInput.setInputFiles([
      {
        name: "qa_cobalt.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(cobaltJpeg),
      },
      {
        name: "qa_emerald.png",
        mimeType: "image/png",
        buffer: toPlaywrightBuffer(emeraldPng),
      },
      {
        name: "qa_amber.webp",
        mimeType: "image/webp",
        buffer: toPlaywrightBuffer(amberWebp),
      },
      {
        name: "qa_r50_prvw8.CR3",
        mimeType: "application/octet-stream",
        buffer: toPlaywrightBuffer(cr3Bytes),
      },
      {
        name: "qa_trailing_eoi.DNG",
        mimeType: "image/x-adobe-dng",
        buffer: toPlaywrightBuffer(dngBytes),
      },
    ]);

    // 1. Assert all 5 imported cards appear in Library Grid & every visible <img> decodes cleanly
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 5,
      { timeout: 15_000 }
    );
    for (const fileName of [
      "qa_cobalt.jpg",
      "qa_emerald.png",
      "qa_amber.webp",
      "qa_r50_prvw8.CR3",
      "qa_trailing_eoi.DNG",
    ]) {
      await expect(photoCardByFileName(page, fileName)).toBeVisible();
    }
    await assertAllVisibleImagesDecoded(page, initialCount + 5);

    // 2. Enter Develop on imported JPEG (cobalt blue), CR3 (magenta), and DNG (crimson)
    const developChecks: ReadonlyArray<{
      fileName: string;
      label: string;
      checkColor: (c: CenterColorSample) => boolean;
    }> = [
      {
        fileName: "qa_cobalt.jpg",
        label: "cobalt blue (B > 170 && B > R + 80)",
        checkColor: (c) => c.b > 170 && c.b > c.r + 80,
      },
      {
        fileName: "qa_r50_prvw8.CR3",
        label: "magenta/violet CR3 PRVW (R > 150 && B > 150 && R > G + 70)",
        checkColor: (c) => c.r > 150 && c.b > 150 && c.r > c.g + 70,
      },
      {
        fileName: "qa_trailing_eoi.DNG",
        label: "crimson DNG embedded JPEG (R > 160 && R > B + 80)",
        checkColor: (c) => c.r > 160 && c.r > c.b + 80,
      },
    ];

    for (const item of developChecks) {
      await enterDevelopForFileName(page, item.fileName);

      // Zero preview error overlay
      await expect(page.getByTestId("preview-error-overlay")).toHaveCount(0);

      // Navigator preview image AND Filmstrip thumbnails ALL decode with naturalWidth > 0
      await expect(page.getByTestId("navigator-preview-img")).toBeVisible({
        timeout: 10_000,
      });
      await assertAllVisibleImagesDecoded(page, 2);

      const navIsDecodedImg = await page
        .getByTestId("navigator-preview-img")
        .evaluate((el) => {
          return (
            el instanceof HTMLImageElement &&
            el.complete &&
            el.naturalWidth > 0 &&
            el.naturalHeight > 0
          );
        });
      expect(
        navIsDecodedImg,
        `Expected navigator-preview-img for ${item.fileName} to be a decoded <img> with naturalWidth > 0`
      ).toBe(true);

      // develop-canvas renders the REAL imported photo color (not blank or Golden Alps fallback)
      await expect
        .poll(
          async () => {
            try {
              const sample = await sampleDevelopCanvasCenter(page);
              return (
                sample.width > 100 &&
                sample.height > 100 &&
                sample.nonZeroPixels > 10 &&
                item.checkColor(sample)
              );
            } catch {
              return false;
            }
          },
          {
            timeout: 12_000,
            message: `Expected develop-canvas for ${item.fileName} to render ${item.label}`,
          }
        )
        .toBe(true);

      // Return cleanly to Library Grid before opening next imported photo
      await page.getByTestId("nav-library").click();
      await expect(page.getByTestId("library-grid")).toBeVisible();
    }
  });

  test("Escapee-2: Post-Reload Develop, Export & Near-Quota localStorage (~3.5 MB Padding) IndexedDB Resilience", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();

    try {
      // 1. Pre-fill window.localStorage with ~3.5 MB of unrelated padding BEFORE import
      const paddedBytes = await page.evaluate(() => {
        const pad = "x".repeat(3_500_000);
        window.localStorage.setItem("dk_quota_test_pad", pad);
        return window.localStorage.getItem("dk_quota_test_pad")?.length ?? 0;
      });
      expect(paddedBytes).toBe(3_500_000);

      // 2. Import a real distinct solid-crimson 512x384 PNG via browser-file-input
      const crimsonPng = await createRealColorImageBytes(page, {
        width: 512,
        height: 384,
        mimeType: "image/png",
        fillHex: "#dc1828",
        borderHex: "#6a0810",
      });

      await page.getByTestId("browser-file-input").setInputFiles([
        {
          name: "qa_crimson_reload.png",
          mimeType: "image/png",
          buffer: toPlaywrightBuffer(crimsonPng),
        },
      ]);

      await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
        initialCount + 1,
        { timeout: 15_000 }
      );
      await expect(
        photoCardByFileName(page, "qa_crimson_reload.png")
      ).toBeVisible();
      await assertAllVisibleImagesDecoded(page, initialCount + 1);

      // Allow IndexedDB & catalog persistence to flush cleanly, then reload page
      await page.waitForTimeout(450);
      await page.reload();
      await page.getByTestId("nav-library").click();
      await expect(page.getByTestId("library-grid")).toBeVisible();
      await expect(
        photoCardByFileName(page, "qa_crimson_reload.png")
      ).toBeVisible({ timeout: 15_000 });
      await assertAllVisibleImagesDecoded(page, initialCount + 1);

      // 3. Enter Develop on the reloaded crimson photo -> verify decoded images & crimson canvas!
      await enterDevelopForFileName(page, "qa_crimson_reload.png");
      await expect(page.getByTestId("preview-error-overlay")).toHaveCount(0);
      await assertAllVisibleImagesDecoded(page, 2);

      await expect
        .poll(
          async () => {
            try {
              const sample = await sampleDevelopCanvasCenter(page);
              return (
                sample.width > 100 &&
                sample.height > 100 &&
                sample.r > 160 &&
                sample.r > sample.b + 60
              );
            } catch {
              return false;
            }
          },
          {
            timeout: 15_000,
            message:
              "Expected reloaded crimson photo from IndexedDB to render crimson on develop-canvas (R > 160 && R > B + 60)",
          }
        )
        .toBe(true);

      // 4. Export the reloaded user photo cleanly -> export-toast appears
      await page.getByTestId("btn-open-export").click();
      const exportModal = page.getByTestId("export-modal");
      await expect(exportModal).toBeVisible();
      await page.getByTestId("btn-confirm-export").click();
      await expect(exportModal).toHaveCount(0, { timeout: 15_000 });
      await expect(page.getByTestId("export-toast")).toBeVisible({
        timeout: 15_000,
      });
    } finally {
      await page
        .evaluate(() => window.localStorage.removeItem("dk_quota_test_pad"))
        .catch(() => {});
    }
  });

  test("Escapee-3: Negative Edge Cases — Ampersand Filename ('Mom & Dad.CR3') Placeholder & Corrupt '.jpg' Graceful Fallback", async ({
    page,
  }) => {
    test.setTimeout(60_000);

    const headerOnlyCr3 = buildHeaderOnlyCr3("Canon EOS R50");
    const corruptJpeg = new Uint8Array(256);
    corruptJpeg.set([0xde, 0xad, 0xbe, 0xef, 0x00, 0x13, 0x37, 0x42], 0);
    for (let i = 8; i < corruptJpeg.length; i++) {
      corruptJpeg[i] = (i * 31 + 17) & 0xff;
    }

    // Upload header-only "Mom & Dad.CR3" and corrupt "bad_file.jpg"
    await page.getByTestId("browser-file-input").setInputFiles([
      {
        name: "Mom & Dad.CR3",
        mimeType: "application/octet-stream",
        buffer: toPlaywrightBuffer(headerOnlyCr3),
      },
      {
        name: "bad_file.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(corruptJpeg),
      },
    ]);

    // 1. Assert "Mom & Dad.CR3" card appears & its SVG placeholder decodes cleanly (naturalWidth > 0)
    const momDadCard = photoCardByFileName(page, "Mom & Dad.CR3");
    await expect(momDadCard).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(
        async () => {
          return momDadCard.evaluate((card) => {
            const img = card.querySelector("img");
            if (!img) return false;
            return img.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
          });
        },
        {
          timeout: 10_000,
          message:
            'Expected "Mom & Dad.CR3" XML-escaped SVG placeholder <img> to decode with naturalWidth > 0',
        }
      )
      .toBe(true);

    // Zero raw broken <img> elements in Library Grid (even with bad_file.jpg present!)
    await assertAllVisibleImagesDecoded(page, 1);

    // 2. If bad_file.jpg was imported into catalog, enter Develop & verify graceful darkroom fallback
    const badFileCard = photoCardByFileName(page, "bad_file.jpg");
    if (await badFileCard.isVisible().catch(() => false)) {
      await badFileCard.scrollIntoViewIfNeeded();
      await badFileCard.click();
      await page.keyboard.press("d");

      // Wait for Develop view to mount either preview-error-overlay or develop-canvas fallback
      await expect(
        page
          .locator(
            '[data-testid="preview-error-overlay"], [data-testid="develop-canvas"], [data-testid="navigator-panel"]'
          )
          .first()
      ).toBeVisible({ timeout: 15_000 });

      await page.waitForTimeout(450);
      await waitFrames(page, 3);

      // Strict Zero-Broken-Images check: ZERO visible <img> elements may have naturalWidth === 0!
      const audit = await auditVisibleImages(page);
      expect(
        audit.broken,
        `Found raw broken <img> elements in Develop for corrupt bad_file.jpg: ${JSON.stringify(audit.broken)}`
      ).toEqual([]);
    }
  });

  test("Escapee-4: All Display Areas Zero-Broken-Images Sweep", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();

    const tealJpeg = await createRealColorImageBytes(page, {
      width: 400,
      height: 300,
      mimeType: "image/jpeg",
      fillHex: "#1498a8",
      borderHex: "#08444c",
    });
    const goldPng = await createRealColorImageBytes(page, {
      width: 400,
      height: 300,
      mimeType: "image/png",
      fillHex: "#d49b18",
      borderHex: "#5c4206",
    });

    await page.getByTestId("browser-file-input").setInputFiles([
      {
        name: "qa_sweep_teal.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(tealJpeg),
      },
      {
        name: "qa_sweep_teal_dup.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(tealJpeg),
      },
      {
        name: "qa_sweep_gold.png",
        mimeType: "image/png",
        buffer: toPlaywrightBuffer(goldPng),
      },
    ]);

    // 1. Library Grid + Filmstrip
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 3,
      { timeout: 15_000 }
    );
    const tealCard = photoCardByFileName(page, "qa_sweep_teal.jpg");
    await tealCard.scrollIntoViewIfNeeded();
    await expect(tealCard).toBeVisible();
    await assertAllVisibleImagesDecoded(page, initialCount + 3);
    await expect(page.getByTestId("filmstrip")).toBeVisible();

    // Select imported photo before cycling Library views
    await tealCard.click();

    // 2. Library Loupe
    await page.getByTestId("btn-view-loupe").click();
    await expect(page.getByTestId("library-loupe")).toBeVisible({ timeout: 10_000 });
    await waitFrames(page, 3);
    await expect(page.getByTestId("loupe-error-overlay")).toHaveCount(0);
    await assertAllVisibleImagesDecoded(page, 1);

    // 3. Compare View
    await page.getByTestId("btn-view-compare").click();
    await expect(page.getByTestId("library-compare")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("compare-select-pane")).toBeVisible();
    await expect(page.getByTestId("compare-candidate-pane")).toBeVisible();
    await waitFrames(page, 3);
    await expect(page.getByTestId("compare-error-overlay-select")).toHaveCount(0);
    await expect(page.getByTestId("compare-error-overlay-candidate")).toHaveCount(0);
    await assertAllVisibleImagesDecoded(page, 1);

    // 4. Survey View
    await page.getByTestId("btn-view-survey").click();
    await expect(page.getByTestId("library-survey")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid^="survey-card-"]').first()).toBeVisible();
    await waitFrames(page, 3);
    await assertAllVisibleImagesDecoded(page, 2);

    // 5. Develop View + Navigator + Filmstrip
    await page.getByTestId("nav-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("navigator-panel")).toBeVisible();
    await expect(page.getByTestId("navigator-preview-img")).toBeVisible();
    await expect(page.getByTestId("filmstrip")).toBeVisible();
    await waitFrames(page, 3);
    await expect(page.getByTestId("preview-error-overlay")).toHaveCount(0);
    await assertAllVisibleImagesDecoded(page, 2);

    // 6. Export Modal
    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible({ timeout: 10_000 });
    await waitFrames(page, 2);
    await assertAllVisibleImagesDecoded(page, 2);
    await page.getByLabel("Close export modal").click();
    await expect(page.getByTestId("export-modal")).toHaveCount(0);

    // 7. Contact Sheet Modal (via Command Palette)
    await page.getByTestId("btn-open-command-palette").click();
    await page.getByTestId("btn-open-contact-sheet").click();
    await expect(page.getByTestId("contact-sheet-modal")).toBeVisible({ timeout: 10_000 });
    await waitFrames(page, 3);
    await assertAllVisibleImagesDecoded(page, 2);
    await page.getByTestId("btn-close-contact-sheet").click();
    await expect(page.getByTestId("contact-sheet-modal")).toHaveCount(0);

    // 8. Duplicate Review Modal (via Command Palette)
    await page.getByTestId("btn-open-command-palette").click();
    await page.getByTestId("btn-open-duplicate-review").click();
    await expect(page.getByTestId("duplicate-review-modal")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("btn-run-duplicate-scan").click();
    await expect(page.getByTestId("duplicate-scan-summary")).toContainText("Scanned", {
      timeout: 15_000,
    });
    await waitFrames(page, 3);
    await assertAllVisibleImagesDecoded(page, 1);
    await page.getByTestId("btn-close-duplicate-review").click();
    await expect(page.getByTestId("duplicate-review-modal")).toHaveCount(0);
  });

  test("Escapee-5: Worldwide RAW Binary Import (Fujifilm .RAF + Sony .ARW with Portrait EXIF Orientation 6) -> Upright Pixels & Zero Broken Images", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();

    // Synthesize genuine 160x80 landscape JPEGs with vivid left/right asymmetric colors.
    // Under EXIF Orientation 6 (90° CW), left half maps to TOP and right half maps to BOTTOM,
    // turning the 160x80 landscape frame into an 80x160 upright portrait (height > width).
    const rafBaseJpeg = await createRealColorImageBytes(page, {
      width: 160,
      height: 80,
      mimeType: "image/jpeg",
      fillHex: "#e83018",
      splitFillHex: "#1470e8",
    });
    const rafBytes = buildSyntheticRaf(
      injectJpegApp1Orientation(rafBaseJpeg, 6),
      1024
    );

    const arwPreviewJpeg = await createRealColorImageBytes(page, {
      width: 160,
      height: 80,
      mimeType: "image/jpeg",
      fillHex: "#16c44c",
      splitFillHex: "#d820c8",
    });
    const arwBytes = buildSyntheticSonyArw(arwPreviewJpeg, 6);

    const fileInput = page.getByTestId("browser-file-input");
    await expect(fileInput).toBeAttached();
    await fileInput.setInputFiles([
      {
        name: "Fuji_XT5_Portrait.RAF",
        mimeType: "application/octet-stream",
        buffer: toPlaywrightBuffer(rafBytes),
      },
      {
        name: "Sony_A7IV_Portrait.ARW",
        mimeType: "application/octet-stream",
        buffer: toPlaywrightBuffer(arwBytes),
      },
    ]);

    // 1. Both worldwide RAW cards appear in Library Grid with zero broken <img> elements
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 2,
      { timeout: 15_000 }
    );
    for (const fileName of ["Fuji_XT5_Portrait.RAF", "Sony_A7IV_Portrait.ARW"]) {
      await expect(photoCardByFileName(page, fileName)).toBeVisible();
    }
    await assertAllVisibleImagesDecoded(page, initialCount + 2);

    // 2. Enter Develop for each RAW -> assert upright portrait aspect (height > width) + real pixel variance
    const rawChecks: ReadonlyArray<{
      fileName: string;
      label: string;
      checkColors: (s: PortraitVarianceSample) => boolean;
    }> = [
      {
        fileName: "Fuji_XT5_Portrait.RAF",
        label: "upright portrait (top crimson-orange, bottom cobalt-blue, stdDev > 20)",
        checkColors: (s) =>
          s.topR > 150 &&
          s.topR > s.topB + 70 &&
          s.botB > 150 &&
          s.botB > s.botR + 70,
      },
      {
        fileName: "Sony_A7IV_Portrait.ARW",
        label: "upright portrait (top emerald-green, bottom vivid-magenta, stdDev > 20)",
        checkColors: (s) =>
          s.topG > 140 &&
          s.topG > s.topR + 60 &&
          s.botR > 140 &&
          s.botB > 140 &&
          s.botR > s.botG + 60,
      },
    ];

    for (const item of rawChecks) {
      await enterDevelopForFileName(page, item.fileName);

      await expect(page.getByTestId("preview-error-overlay")).toHaveCount(0);
      await expect(page.getByTestId("navigator-preview-img")).toBeVisible({
        timeout: 10_000,
      });
      await assertAllVisibleImagesDecoded(page, 2);

      await expect
        .poll(
          async () => {
            try {
              const sample = await sampleDevelopCanvasPortraitAndVariance(page);
              return (
                sample.width >= 60 &&
                sample.height >= 120 &&
                sample.height > sample.width &&
                sample.height >= sample.width * 1.5 &&
                sample.nonZeroPixels > 10 &&
                sample.stdDev > 20 &&
                item.checkColors(sample)
              );
            } catch {
              return false;
            }
          },
          {
            timeout: 15_000,
            message: `Expected develop-canvas for ${item.fileName} to render ${item.label}`,
          }
        )
        .toBe(true);

      await page.getByTestId("nav-library").click();
      await expect(page.getByTestId("library-grid")).toBeVisible();
    }
  });

  test("Escapee-6: Merge HDR Bracket End-to-End (Import 2 Bracketed JPEGs -> Multi-Select -> Click Merge HDR -> Zero Broken Images & Non-Blank Fused Pixels in Library & Develop)", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const initialCount = await page
      .locator('[data-testid^="photo-card-"]')
      .count();

    // 1. Synthesize & import 2 genuine Chromium-encoded bracketed JPEGs
    const darkBracketJpeg = await createHdrBracketJpegBytes(page, {
      width: 320,
      height: 240,
      exposure: "dark",
    });
    const brightBracketJpeg = await createHdrBracketJpegBytes(page, {
      width: 320,
      height: 240,
      exposure: "bright",
    });

    const fileInput = page.getByTestId("browser-file-input");
    await expect(fileInput).toBeAttached();
    await fileInput.setInputFiles([
      {
        name: "qa_hdr_bracket_dark.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(darkBracketJpeg),
      },
      {
        name: "qa_hdr_bracket_bright.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(brightBracketJpeg),
      },
    ]);

    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 2,
      { timeout: 15_000 }
    );
    const darkCard = photoCardByFileName(page, "qa_hdr_bracket_dark.jpg");
    const brightCard = photoCardByFileName(page, "qa_hdr_bracket_bright.jpg");
    await expect(darkCard).toBeVisible();
    await expect(brightCard).toBeVisible();
    await assertAllVisibleImagesDecoded(page, initialCount + 2);

    // 2. Multi-select both bracket cards and click Merge HDR
    await darkCard.scrollIntoViewIfNeeded();
    await darkCard.click();
    await brightCard.scrollIntoViewIfNeeded();
    await brightCard.click({ modifiers: ["Control"] });

    await expect(page.getByTestId("selection-count")).toContainText("2 selected", {
      timeout: 5_000,
    });
    const mergeHdrBtn = page.getByTestId("btn-merge-hdr");
    await expect(mergeHdrBtn).toBeEnabled({ timeout: 5_000 });
    await mergeHdrBtn.click();

    // 3. Wait for newly created _HDR.png photo card & verify zero broken images across Library
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(
      initialCount + 3,
      { timeout: 20_000 }
    );
    const hdrCard = page
      .locator('[data-testid^="photo-card-"]')
      .filter({ hasText: /_HDR\.png/ })
      .first();
    await expect(hdrCard).toBeVisible({ timeout: 10_000 });
    await assertAllVisibleImagesDecoded(page, initialCount + 3);

    // 4. Enter Develop for the merged _HDR.png photo & verify decoded UI + non-blank fused pixels
    await hdrCard.scrollIntoViewIfNeeded();
    await hdrCard.click();
    await page.keyboard.press("d");
    await expect(page.getByTestId("develop-canvas")).toBeVisible({
      timeout: 15_000,
    });
    await waitFrames(page, 3);

    await expect(page.getByTestId("preview-error-overlay")).toHaveCount(0);
    await expect(page.getByTestId("navigator-preview-img")).toBeVisible({
      timeout: 10_000,
    });
    await assertAllVisibleImagesDecoded(page, 2);

    const navIsDecodedImg = await page
      .getByTestId("navigator-preview-img")
      .evaluate(
        (el) =>
          el instanceof HTMLImageElement &&
          el.complete &&
          el.naturalWidth > 0 &&
          el.naturalHeight > 0
      );
    expect(
      navIsDecodedImg,
      "Expected navigator-preview-img for merged _HDR.png to be a decoded <img> with naturalWidth > 0"
    ).toBe(true);

    await expect
      .poll(
        async () => {
          try {
            const sample = await sampleDevelopCanvasPortraitAndVariance(page);
            const topSum = sample.topR + sample.topG + sample.topB;
            const botSum = sample.botR + sample.botG + sample.botB;
            return (
              sample.width >= 160 &&
              sample.height >= 120 &&
              sample.nonZeroPixels > 20 &&
              sample.stdDev > 15 &&
              topSum > 80 &&
              botSum > 80
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 15_000,
          message:
            "Expected develop-canvas for merged _HDR.png to render non-blank fused HDR pixels with real variance",
        }
      )
      .toBe(true);
  });
});
