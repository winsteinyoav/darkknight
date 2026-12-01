import { test, expect, Page } from "@playwright/test";

// ============================================================================
// Synthetic Canon EOS R50 .CR3 ISOBMFF Binary Builder (Section 3.2 Spec)
// ============================================================================

const CANON_META_UUID = new Uint8Array([
  0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46,
  0x2b, 0x6a, 0x48,
]);

const CANON_PRVW_UUID = new Uint8Array([
  0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40,
  0x6e, 0x4d, 0x16,
]);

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
  view.setUint32(0, size, false); // Big-Endian ISOBMFF size
  header.set(asciiBytes(type4), 4);
  return concatBytes(header, payload);
}

function makeUuidBox(uuid16: Uint8Array, payload: Uint8Array): Uint8Array {
  return makeIsoBox("uuid", concatBytes(uuid16, payload));
}

type TiffEntrySpec =
  | { tag: number; kind: "ascii"; value: string }
  | { tag: number; kind: "short"; value: number }
  | { tag: number; kind: "long"; value: number }
  | { tag: number; kind: "rational"; num: number; den: number };

/**
 * Builds a spec-compliant Little-Endian TIFF IFD0 ("II*\0") for Canon CMT1/CMT2 boxes.
 */
function buildTiffIfdLE(rawEntries: TiffEntrySpec[]): Uint8Array {
  const entries = [...rawEntries].sort((a, b) => a.tag - b.tag);
  const count = entries.length;
  // 8-byte TIFF header + 2-byte count + 12*count entries + 4-byte nextIFD(0)
  const dataStart = 8 + 2 + count * 12 + 4;

  const dataChunks: Uint8Array[] = [];
  let dataCursor = dataStart;

  const ifdBytes = new Uint8Array(2 + count * 12 + 4);
  const ifdView = new DataView(ifdBytes.buffer);
  ifdView.setUint16(0, count, true);

  for (let i = 0; i < count; i++) {
    const entry = entries[i];
    const base = 2 + i * 12;
    ifdView.setUint16(base, entry.tag, true);

    if (entry.kind === "ascii") {
      const bytes = asciiBytes(`${entry.value}\0`);
      ifdView.setUint16(base + 2, 2, true); // TIFF ASCII
      ifdView.setUint32(base + 4, bytes.length, true);
      if (bytes.length <= 4) {
        ifdBytes.set(bytes, base + 8);
      } else {
        ifdView.setUint32(base + 8, dataCursor, true);
        const paddedLen = bytes.length + (bytes.length % 2);
        const padded = new Uint8Array(paddedLen);
        padded.set(bytes);
        dataChunks.push(padded);
        dataCursor += paddedLen;
      }
    } else if (entry.kind === "short") {
      ifdView.setUint16(base + 2, 3, true); // TIFF SHORT
      ifdView.setUint32(base + 4, 1, true);
      ifdView.setUint16(base + 8, entry.value & 0xffff, true);
    } else if (entry.kind === "long") {
      ifdView.setUint16(base + 2, 4, true); // TIFF LONG
      ifdView.setUint32(base + 4, 1, true);
      ifdView.setUint32(base + 8, entry.value >>> 0, true);
    } else {
      ifdView.setUint16(base + 2, 5, true); // TIFF RATIONAL
      ifdView.setUint32(base + 4, 1, true);
      ifdView.setUint32(base + 8, dataCursor, true);
      const rat = new Uint8Array(8);
      const ratView = new DataView(rat.buffer);
      ratView.setUint32(0, entry.num >>> 0, true);
      ratView.setUint32(4, entry.den >>> 0, true);
      dataChunks.push(rat);
      dataCursor += 8;
    }
  }

  // Next IFD offset = 0
  ifdView.setUint32(2 + count * 12, 0, true);

  const tiffHeader = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  return concatBytes(tiffHeader, ifdBytes, ...dataChunks);
}

/**
 * Generates a real Chrome-encoded colorful JPEG inside the browser page for PRVW/THMB boxes.
 */
async function createRealColorfulJpeg(
  page: Page,
  width: number,
  height: number
): Promise<Uint8Array> {
  const b64 = await page.evaluate(
    ({ w, h }) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("2D context unavailable");

      // Vibrant sunset sky (warm amber -> crimson)
      const sky = ctx.createLinearGradient(0, 0, 0, h * 0.55);
      sky.addColorStop(0, "#e64a19");
      sky.addColorStop(0.55, "#ff9800");
      sky.addColorStop(1, "#ffe082");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h * 0.55);

      // Emerald alpine ridge
      ctx.fillStyle = "#1b8a4b";
      ctx.beginPath();
      ctx.moveTo(0, h * 0.62);
      ctx.lineTo(w * 0.35, h * 0.34);
      ctx.lineTo(w * 0.72, h * 0.52);
      ctx.lineTo(w, h * 0.36);
      ctx.lineTo(w, h * 0.65);
      ctx.lineTo(0, h * 0.65);
      ctx.closePath();
      ctx.fill();

      // Deep cobalt foreground lake
      const lake = ctx.createLinearGradient(0, h * 0.62, 0, h);
      lake.addColorStop(0, "#1565c0");
      lake.addColorStop(1, "#0d2b5c");
      ctx.fillStyle = lake;
      ctx.fillRect(0, h * 0.62, w, h * 0.38);

      // Crisp warm sun disk
      ctx.fillStyle = "#fff3b0";
      ctx.beginPath();
      ctx.arc(w * 0.68, h * 0.24, Math.min(w, h) * 0.1, 0, Math.PI * 2);
      ctx.fill();

      const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
      return dataUrl.slice(dataUrl.indexOf(",") + 1);
    },
    { w: width, h: height }
  );

  return new Uint8Array(Buffer.from(b64, "base64"));
}

/**
 * Builds a complete valid Canon EOS R50 .CR3 ISOBMFF binary buffer containing:
 *   ftyp ("crx ")
 *   moov -> uuid (Canon Meta) -> CMT1 + CMT2 + THMB
 *   uuid (Canon Preview) -> PRVW (embedded colorful JPEG)
 */
async function buildSyntheticCanonR50Cr3(
  page: Page,
  options?: { width?: number; height?: number; model?: string; lens?: string }
): Promise<Uint8Array> {
  const width = options?.width ?? 320;
  const height = options?.height ?? 240;
  const model = options?.model ?? "Canon EOS R50";
  const lens = options?.lens ?? "RF-S18-45mm F4.5-6.3 IS STM";

  const previewJpeg = await createRealColorfulJpeg(page, width, height);
  const thumbJpeg = await createRealColorfulJpeg(
    page,
    Math.max(80, Math.round(width / 2)),
    Math.max(60, Math.round(height / 2))
  );

  // 1. ftyp box: major brand "crx ", minor 1, compatible ["crx ", "isom"]
  const ftypPayload = concatBytes(
    asciiBytes("crx "),
    new Uint8Array([0x00, 0x00, 0x00, 0x01]),
    asciiBytes("crx "),
    asciiBytes("isom")
  );
  const ftypBox = makeIsoBox("ftyp", ftypPayload);

  // 2. CMT1 (IFD0: Make, Model, DateTime)
  const cmt1Box = makeIsoBox(
    "CMT1",
    buildTiffIfdLE([
      { tag: 0x010f, kind: "ascii", value: "Canon" },
      { tag: 0x0110, kind: "ascii", value: model },
      { tag: 0x0132, kind: "ascii", value: "2026:10:15 09:30:00" },
    ])
  );

  // 3. CMT2 (ExifIFD: ExposureTime, FNumber, ISO, DateTimeOriginal, FocalLength, Dims, LensModel)
  const cmt2Box = makeIsoBox(
    "CMT2",
    buildTiffIfdLE([
      { tag: 0x829a, kind: "rational", num: 1, den: 500 },
      { tag: 0x829d, kind: "rational", num: 56, den: 10 },
      { tag: 0x8827, kind: "short", value: 200 },
      { tag: 0x9003, kind: "ascii", value: "2026:10:15 09:30:00" },
      { tag: 0x920a, kind: "rational", num: 350, den: 10 },
      { tag: 0xa002, kind: "long", value: width },
      { tag: 0xa003, kind: "long", value: height },
      { tag: 0xa434, kind: "ascii", value: lens },
    ])
  );

  // 4. THMB box (16-byte Canon THMB header + valid JPEG SOI..EOI)
  const thmbHeader = new Uint8Array(16);
  const thmbView = new DataView(thmbHeader.buffer);
  thmbView.setUint16(6, Math.max(80, Math.round(width / 2)), false);
  thmbView.setUint16(8, Math.max(60, Math.round(height / 2)), false);
  thmbView.setUint32(10, thumbJpeg.length, false);
  const thmbBox = makeIsoBox("THMB", concatBytes(thmbHeader, thumbJpeg));

  // 5. moov -> Canon Metadata uuid box
  const canonMetaUuid = makeUuidBox(
    CANON_META_UUID,
    concatBytes(cmt1Box, cmt2Box, thmbBox)
  );
  const moovBox = makeIsoBox("moov", canonMetaUuid);

  // 6. Top-level Canon Preview uuid -> PRVW box (16-byte header + valid JPEG SOI..EOI)
  const prvwHeader = new Uint8Array(16);
  const prvwView = new DataView(prvwHeader.buffer);
  prvwView.setUint16(6, width, false);
  prvwView.setUint16(8, height, false);
  prvwView.setUint32(12, previewJpeg.length, false);
  const prvwBox = makeIsoBox("PRVW", concatBytes(prvwHeader, previewJpeg));
  const prvwUuidBox = makeUuidBox(CANON_PRVW_UUID, prvwBox);

  return concatBytes(ftypBox, moovBox, prvwUuidBox);
}

// ============================================================================
// Canvas Sampling, Export Blob Spy & UI Helpers
// ============================================================================

interface PatchStats {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  meanChroma: number;
  maxChannelDiff: number;
  stdLuma: number;
  nonZeroPixels: number;
  sampleCount: number;
}

async function sampleDevelopPatch(
  page: Page,
  x0Frac = 0,
  x1Frac = 1,
  y0Frac = 0,
  y1Frac = 1
): Promise<PatchStats> {
  return page.evaluate(
    ({ x0f, x1f, y0f, y1f }) => {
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
      if (!ctx) throw new Error("Failed to create 2D readback canvas");
      ctx.drawImage(canvas, 0, 0);

      const { data, width, height } = ctx.getImageData(
        0,
        0,
        tmp.width,
        tmp.height
      );
      const startX = Math.max(0, Math.floor(width * x0f));
      const endX = Math.min(width, Math.ceil(width * x1f));
      const startY = Math.max(0, Math.floor(height * y0f));
      const endY = Math.min(height, Math.ceil(height * y1f));

      const spanX = Math.max(1, endX - startX);
      const spanY = Math.max(1, endY - startY);
      const stepX = Math.max(1, Math.floor(spanX / 40));
      const stepY = Math.max(1, Math.floor(spanY / 40));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumLuma = 0;
      let sumLumaSq = 0;
      let sumChroma = 0;
      let maxChannelDiff = 0;
      let nonZeroPixels = 0;
      let sampleCount = 0;

      for (let y = startY; y < endY; y += stepY) {
        for (let x = startX; x < endX; x += stepX) {
          const i = (y * width + x) * 4;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const chroma = Math.max(r, g, b) - Math.min(r, g, b);
          sumR += r;
          sumG += g;
          sumB += b;
          sumLuma += luma;
          sumLumaSq += luma * luma;
          sumChroma += chroma;
          if (chroma > maxChannelDiff) maxChannelDiff = chroma;
          if (r > 0 || g > 0 || b > 0) nonZeroPixels++;
          sampleCount++;
        }
      }

      const denom = Math.max(1, sampleCount);
      const meanLuma = sumLuma / denom;
      const variance = Math.max(0, sumLumaSq / denom - meanLuma * meanLuma);

      return {
        width,
        height,
        meanR: sumR / denom,
        meanG: sumG / denom,
        meanB: sumB / denom,
        meanLuma,
        meanChroma: sumChroma / denom,
        maxChannelDiff,
        stdLuma: Math.sqrt(variance),
        nonZeroPixels,
        sampleCount,
      };
    },
    { x0f: x0Frac, x1f: x1Frac, y0f: y0Frac, y1f: y1Frac }
  );
}

async function waitFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, count);
}

async function waitForDevelopReady(page: Page): Promise<void> {
  await expect(page.getByTestId("develop-canvas")).toBeVisible();
  await expect
    .poll(
      async () => {
        try {
          const stats = await sampleDevelopPatch(page);
          return (
            stats.width > 100 &&
            stats.height > 100 &&
            stats.nonZeroPixels > 50
          );
        } catch {
          return false;
        }
      },
      {
        timeout: 10_000,
        message: "Waiting for develop-canvas to render non-blank pixels",
      }
    )
    .toBe(true);
}

async function setSliderAndCommit(
  page: Page,
  testId: string,
  value: number
): Promise<void> {
  const slider = page.getByTestId(testId);
  await slider.scrollIntoViewIfNeeded();
  await slider.fill(String(value));
  await slider.dispatchEvent("pointerup");
  await slider.dispatchEvent("mouseup");
  await waitFrames(page, 2);
}

async function getOrderedCardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="photo-card-"]').evaluateAll((els) =>
    els.map((el) =>
      (el.getAttribute("data-testid") || "").replace("photo-card-", "")
    )
  );
}

async function installBlobCaptureSpy(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __DK_CAPTURED_BLOBS__?: Blob[];
      __DK_SPY_INSTALLED__?: boolean;
    };
    w.__DK_CAPTURED_BLOBS__ = [];
    if (w.__DK_SPY_INSTALLED__) return;
    w.__DK_SPY_INSTALLED__ = true;
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) {
        w.__DK_CAPTURED_BLOBS__ = w.__DK_CAPTURED_BLOBS__ || [];
        w.__DK_CAPTURED_BLOBS__.push(obj);
      }
      return origCreateObjectURL(obj);
    };
  });
}

async function readLastCapturedBlob(
  page: Page,
  mode: "text" | "meta"
): Promise<{ size: number; type: string; text?: string } | null> {
  return page.evaluate(async (m) => {
    const w = window as unknown as { __DK_CAPTURED_BLOBS__?: Blob[] };
    const list = w.__DK_CAPTURED_BLOBS__ ?? [];
    if (list.length === 0) return null;
    const last = list[list.length - 1];
    if (m === "text") {
      return { size: last.size, type: last.type, text: await last.text() };
    }
    return { size: last.size, type: last.type };
  }, mode);
}

// ============================================================================
// Sprint 09 Acceptance Test Suite (AC-9.4 through AC-9.10)
// ============================================================================

test.describe("DarkKnight Sprint 09 — Canon CR3 & EOS R50 Native RAW E2E Suite", () => {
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

    await page.goto("/");
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(
      page.locator('[data-testid^="photo-card-"]').first()
    ).toBeVisible();
  });

  test.afterEach(() => {
    const detail = failedRequests.length
      ? ` (HTTP: ${failedRequests.join(", ")})`
      : "";
    expect(
      consoleErrors,
      `Unexpected console errors: ${consoleErrors.join(" | ")}${detail}`
    ).toEqual([]);
    expect(
      pageErrors,
      `Unexpected page errors: ${pageErrors.join(" | ")}`
    ).toEqual([]);
  });

  test("AC-9.4: Canon EOS R50 .CR3 Demo Sample, CR3 Badge, EXIF Inspector & Unedited RAWs Smart Collection", async ({
    page,
  }) => {
    // Demo gallery keeps exact 6-photo baseline count for zero Sprint 1-8 regressions
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(6);

    const r50Card = page.getByTestId("photo-card-demo-05-atrium-geometry");
    await expect(r50Card).toBeVisible();

    // Crisp CR3 badge renders on the Canon EOS R50 RAW demo card
    const rawBadge = page.getByTestId("raw-badge-demo-05-atrium-geometry");
    await expect(rawBadge).toBeVisible();
    await expect(rawBadge).toContainText(/CR3/i);

    // Selecting card populates Canon EOS R50 + RF-S18-45mm EXIF in right Inspector
    await r50Card.click();
    const rightInspector = page.locator("aside.side-panel-right");
    await expect(rightInspector).toContainText("DK_005_Atrium_R50.CR3");
    await expect(rightInspector).toContainText(/CR3/i);
    await expect(rightInspector).toContainText("Canon EOS R50");
    await expect(rightInspector).toContainText("RF-S18-45mm F4.5-6.3 IS STM");
    await expect(rightInspector).toContainText("200");
    await expect(rightInspector).toContainText("1/500");
    await expect(rightInspector).toContainText("f/5.6");
    await expect(rightInspector).toContainText("35 mm");

    // Built-in "Unedited RAWs" Smart Collection matches >= 1 photo (the EOS R50 .CR3)
    const uneditedRaws = page.getByTestId(
      "smart-collection-item-smart-unedited-raws"
    );
    await expect(uneditedRaws).toBeVisible();
    await expect(uneditedRaws).toContainText("1");

    // Clicking "Unedited RAWs" filters Library Grid to the exact 1 Canon EOS R50 CR3 photo
    await uneditedRaws.click();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(1);
    await expect(r50Card).toBeVisible();

    // Develop the .CR3 non-destructively -> "Unedited RAWs" Smart Collection drops to 0!
    await r50Card.click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    await setSliderAndCommit(page, "slider-exposure", 0.75);
    await expect(page.getByTestId("slider-value-exposure")).toHaveText("+0.75");

    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(uneditedRaws).toContainText("0");
  });

  test("AC-9.5: Browser Real Binary .CR3 Import via browser-file-input (ISOBMFF EXIF, CR3 Badge, Develop Render, Export & Reload)", async ({
    page,
  }) => {
    const initialIds = await getOrderedCardIds(page);
    expect(initialIds.length).toBe(6);

    // Build a real valid Canon EOS R50 ISOBMFF .CR3 buffer (ftyp crx + moov/uuid/CMT1/CMT2/THMB + uuid/PRVW)
    const cr3Bytes = await buildSyntheticCanonR50Cr3(page, {
      width: 320,
      height: 240,
      model: "Canon EOS R50",
      lens: "RF-S18-45mm F4.5-6.3 IS STM",
    });

    const fileInput = page.getByTestId("browser-file-input");
    await expect(fileInput).toBeAttached();
    await fileInput.setInputFiles({
      name: "IMG_0050_R50.CR3",
      mimeType: "image/x-canon-cr3",
      buffer: Buffer.from(cr3Bytes),
    });

    // Catalog grows from 6 to 7 cards with the imported .CR3
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(7, {
      timeout: 10_000,
    });

    const afterIds = await getOrderedCardIds(page);
    const importedId = afterIds.find((id) => !initialIds.includes(id));
    expect(importedId, "Expected newly imported CR3 photo card ID").toBeTruthy();

    // New card renders crisp CR3 badge
    const importedCard = page.getByTestId(`photo-card-${importedId!}`);
    await expect(importedCard).toBeVisible();
    const importedBadge = page.getByTestId(`raw-badge-${importedId!}`);
    await expect(importedBadge).toBeVisible();
    await expect(importedBadge).toContainText(/CR3/i);

    // Clicking card shows parsed ISOBMFF CMT1/CMT2 Canon EOS R50 EXIF in Inspector
    await importedCard.click();
    const rightInspector = page.locator("aside.side-panel-right");
    await expect(rightInspector).toContainText("IMG_0050_R50.CR3");
    await expect(rightInspector).toContainText(/CR3/i);
    await expect(rightInspector).toContainText("Canon EOS R50");
    await expect(rightInspector).toContainText("RF-S18-45mm F4.5-6.3 IS STM");
    await expect(rightInspector).toContainText("200");
    await expect(rightInspector).toContainText("1/500");
    await expect(rightInspector).toContainText("f/5.6");
    await expect(rightInspector).toContainText("35 mm");

    // Unedited RAWs Smart Collection dynamically reflects both demo CR3 + imported CR3 (= 2)
    await expect(
      page.getByTestId("smart-collection-item-smart-unedited-raws")
    ).toContainText("2");

    // Open Develop -> verify embedded PRVW JPEG renders vibrant color on WebGL2 develop-canvas
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    const renderedStats = await sampleDevelopPatch(page);
    expect(renderedStats.nonZeroPixels).toBeGreaterThan(50);
    expect(
      renderedStats.maxChannelDiff,
      "Expected imported CR3 PRVW preview to render real colorful pixels"
    ).toBeGreaterThan(20);

    // RAW & Camera Profile banner shows Canon EOS R50 readout
    await expect(page.getByTestId("panel-raw-profile")).toBeVisible();
    await expect(page.getByTestId("raw-camera-readout")).toContainText(
      /Canon EOS R50/i
    );

    // Export imported .CR3 to JPEG cleanly in Browser mode
    await installBlobCaptureSpy(page);
    await page.keyboard.press("Control+Shift+E");
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await page.getByTestId("btn-confirm-export").click();

    await expect
      .poll(
        async () => {
          const blob = await readLastCapturedBlob(page, "meta");
          return blob?.size ?? 0;
        },
        {
          timeout: 8_000,
          message: "Expected exported JPEG blob from imported .CR3",
        }
      )
      .toBeGreaterThan(500);

    await expect(page.getByTestId("export-modal")).toHaveCount(0);

    // Return to Library & reload -> imported .CR3 card & CR3 badge persist cleanly
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(7);
    await expect(page.getByTestId(`photo-card-${importedId!}`)).toBeVisible();
    await expect(page.getByTestId(`raw-badge-${importedId!}`)).toContainText(
      /CR3/i
    );
  });

  test("AC-9.6: Library Grid Drag-and-Drop Overlay (dropzone-overlay) & .CR3 File Drop Import", async ({
    page,
  }) => {
    const initialIds = await getOrderedCardIds(page);
    expect(initialIds.length).toBe(6);

    const cr3Bytes = await buildSyntheticCanonR50Cr3(page, {
      width: 320,
      height: 240,
      model: "Canon EOS R50",
      lens: "RF-S18-45mm F4.5-6.3 IS STM",
    });

    // Dispatch dragenter + dragover on library-grid with a real .CR3 File in DataTransfer
    await page.evaluate((rawArray) => {
      const grid = document.querySelector('[data-testid="library-grid"]');
      if (!grid) throw new Error("library-grid not found");
      const dt = new DataTransfer();
      const file = new File([new Uint8Array(rawArray)], "IMG_0051_DROP.CR3", {
        type: "image/x-canon-cr3",
      });
      dt.items.add(file);
      grid.dispatchEvent(
        new DragEvent("dragenter", {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        })
      );
      grid.dispatchEvent(
        new DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        })
      );
    }, Array.from(cr3Bytes));

    // Dropzone overlay becomes visible while dragging over Library Grid
    const overlay = page.getByTestId("dropzone-overlay");
    await expect(overlay).toBeVisible();

    // Drop the .CR3 file -> imports cleanly and dismisses dropzone overlay
    await page.evaluate((rawArray) => {
      const overlayEl = document.querySelector('[data-testid="dropzone-overlay"]');
      const gridEl = document.querySelector('[data-testid="library-grid"]');
      const target = overlayEl ?? gridEl;
      if (!target) throw new Error("Drop target not found");
      const dt = new DataTransfer();
      const file = new File([new Uint8Array(rawArray)], "IMG_0051_DROP.CR3", {
        type: "image/x-canon-cr3",
      });
      dt.items.add(file);
      target.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        })
      );
    }, Array.from(cr3Bytes));

    await expect(overlay).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(7, {
      timeout: 10_000,
    });

    const afterIds = await getOrderedCardIds(page);
    const droppedId = afterIds.find((id) => !initialIds.includes(id));
    expect(droppedId).toBeTruthy();
    await expect(page.getByTestId(`raw-badge-${droppedId!}`)).toContainText(
      /CR3/i
    );
  });

  test("AC-9.8: RAW Info Banner & Camera Color Profiles (Standard, Monochrome Grayscale, Landscape Boost, Undo/Redo, Reload & Reset All)", async ({
    page,
  }) => {
    // Select the Canon EOS R50 .CR3 demo sample and enter Develop
    await page.getByTestId("photo-card-demo-05-atrium-geometry").click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // RAW & Camera Profile banner displays Canon EOS R50 readout + profile selector at "standard"
    const rawPanel = page.getByTestId("panel-raw-profile");
    await expect(rawPanel).toBeVisible();
    await expect(page.getByTestId("raw-camera-readout")).toContainText(
      /Canon EOS R50/i
    );

    const profileSelect = page.getByTestId("select-camera-profile");
    await expect(profileSelect).toBeVisible();
    await expect(profileSelect).toHaveValue("standard");

    // Capture baseline ("standard") pixels on the Canon EOS R50 .CR3
    const standardStats = await sampleDevelopPatch(page);
    expect(
      standardStats.maxChannelDiff,
      "Expected baseline standard photo to contain color variance"
    ).toBeGreaterThan(15);

    const historyBefore = await page
      .locator('[data-testid^="history-item-"]')
      .count();

    // 1. Switch to Camera Monochrome -> grayscale R==G==B (maxChannelDiff <= 2) + History entry
    await profileSelect.selectOption("monochrome");
    await waitFrames(page, 2);
    await expect(profileSelect).toHaveValue("monochrome");

    const monoStats = await sampleDevelopPatch(page);
    expect(
      monoStats.maxChannelDiff,
      `Expected Camera Monochrome to render grayscale (R==G==B <= 2), got maxChannelDiff=${monoStats.maxChannelDiff}`
    ).toBeLessThanOrEqual(2);

    await expect(page.locator('[data-testid^="history-item-"]')).toHaveCount(
      historyBefore + 1
    );

    // 2. Undo (Ctrl+Z) restores "standard" color; Redo (Ctrl+Shift+Z) re-applies "monochrome"
    await page.keyboard.press("Control+z");
    await waitFrames(page, 2);
    await expect(profileSelect).toHaveValue("standard");
    const undoneStats = await sampleDevelopPatch(page);
    expect(undoneStats.maxChannelDiff).toBeGreaterThan(15);

    await page.keyboard.press("Control+Shift+Z");
    await waitFrames(page, 2);
    await expect(profileSelect).toHaveValue("monochrome");
    const redoneStats = await sampleDevelopPatch(page);
    expect(redoneStats.maxChannelDiff).toBeLessThanOrEqual(2);

    // 3. Switch to Camera Neutral (flat contrast -18) then Camera Landscape (contrast +12, vibrance +18, sat +8)
    await profileSelect.selectOption("neutral");
    await waitFrames(page, 2);
    const neutralStats = await sampleDevelopPatch(page);

    await profileSelect.selectOption("landscape");
    await waitFrames(page, 2);
    await expect(profileSelect).toHaveValue("landscape");

    const landscapeStats = await sampleDevelopPatch(page);
    expect(
      landscapeStats.meanChroma,
      `Expected Camera Landscape to boost chroma over standard (${standardStats.meanChroma.toFixed(2)}), got ${landscapeStats.meanChroma.toFixed(2)}`
    ).toBeGreaterThan(standardStats.meanChroma + 1.5);
    expect(
      landscapeStats.stdLuma,
      `Expected Camera Landscape (+12 contrast) to have higher luma contrast than Camera Neutral (${neutralStats.stdLuma.toFixed(2)}), got ${landscapeStats.stdLuma.toFixed(2)}`
    ).toBeGreaterThan(neutralStats.stdLuma + 5.0);

    // 4. Reload persistence: "landscape" cameraProfile persists across full page.reload()
    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId("photo-card-demo-05-atrium-geometry").click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);
    await expect(page.getByTestId("select-camera-profile")).toHaveValue(
      "landscape"
    );

    // 5. Reset All restores cameraProfile back to "standard" & baseline pixels
    await page.getByTestId("btn-reset-edits").click();
    await waitFrames(page, 2);
    await expect(page.getByTestId("select-camera-profile")).toHaveValue(
      "standard"
    );
    const resetStats = await sampleDevelopPatch(page);
    expect(Math.abs(resetStats.meanLuma - standardStats.meanLuma)).toBeLessThan(
      3
    );
    expect(
      Math.abs(resetStats.meanChroma - standardStats.meanChroma)
    ).toBeLessThan(3);
  });

  test("AC-9.9 & AC-9.10: Canon EOS R50 .CR3 End-to-End Develop (Portrait + Basic + Mask), XMP Sidecar & PNG Export", async ({
    page,
  }) => {
    const r50Id = "demo-05-atrium-geometry";
    await page.getByTestId(`photo-card-${r50Id}`).click();
    await page.keyboard.press("d");
    await waitForDevelopReady(page);

    // Apply Camera Portrait + Basic Exposure + Linear Gradient local mask on the .CR3
    await page.getByTestId("select-camera-profile").selectOption("portrait");
    await waitFrames(page, 2);
    await setSliderAndCommit(page, "slider-exposure", 0.6);

    const masksPanel = page.getByTestId("panel-masks");
    await masksPanel.scrollIntoViewIfNeeded();
    const addLinearBtn = page.getByTestId("btn-add-mask-linear");
    if (!(await addLinearBtn.isVisible())) {
      await masksPanel.locator('[role="button"], button').first().click();
    }
    await expect(addLinearBtn).toBeVisible();
    await addLinearBtn.click();
    await waitFrames(page, 2);
    await setSliderAndCommit(page, "slider-mask-exposure", 1.2);

    // Return to Library -> verify non-destructive CR3 badge + edited state remain intact
    await page.keyboard.press("g");
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await page.getByTestId(`photo-card-${r50Id}`).click();
    await expect(page.getByTestId(`raw-badge-${r50Id}`)).toContainText(/CR3/i);

    // Export XMP Sidecar for the edited .CR3 -> verify valid XMP XML packet
    await installBlobCaptureSpy(page);
    await expect(page.getByTestId("btn-export-xmp")).toBeVisible();
    await page.getByTestId("btn-export-xmp").click();

    await expect
      .poll(
        async () => {
          const captured = await readLastCapturedBlob(page, "text");
          if (captured?.text && /x:xmpmeta|rdf:RDF/i.test(captured.text)) {
            return captured.text;
          }
          return await page.evaluate(() => {
            const w = window as unknown as {
              __DARKKNIGHT_LAST_XMP__?: { xml?: string } | string;
            };
            return typeof w.__DARKKNIGHT_LAST_XMP__ === "string"
              ? w.__DARKKNIGHT_LAST_XMP__
              : (w.__DARKKNIGHT_LAST_XMP__?.xml ?? "");
          });
        },
        {
          timeout: 5_000,
          message: "Expected Export XMP on .CR3 photo to emit valid XMP XML",
        }
      )
      .toMatch(/x:xmpmeta|rdf:RDF/i);

    // Export edited .CR3 to PNG -> verify valid PNG Blob & clean completion
    await installBlobCaptureSpy(page);
    await page.keyboard.press("Control+Shift+E");
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await page.getByTestId("export-format-png").click();
    await page.getByTestId("btn-confirm-export").click();

    await expect
      .poll(
        async () => {
          const blob = await readLastCapturedBlob(page, "meta");
          return blob?.size ?? 0;
        },
        {
          timeout: 8_000,
          message: "Expected PNG export of edited Canon EOS R50 .CR3 to produce non-empty Blob",
        }
      )
      .toBeGreaterThan(1000);

    await expect(page.getByTestId("export-modal")).toHaveCount(0);
  });
});
