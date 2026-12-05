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
    ifdView.setUint16(base + 2, 2, true);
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
  const tiffHeader = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  return concatBytes(tiffHeader, ifd, ...dataChunks);
}

function buildPrvwCr3(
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

  const prvwMeta = new Uint8Array(16);
  const prvwView = new DataView(prvwMeta.buffer);
  prvwView.setUint16(4, 1, false);
  prvwView.setUint16(6, width, false);
  prvwView.setUint16(8, height, false);
  prvwView.setUint32(12, previewJpeg.byteLength, false);

  const prvwBox = makeIsoBox("PRVW", concatBytes(prvwMeta, previewJpeg));
  const canonPrvwPrefix8 = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]);
  const prvwUuidBox = makeUuidBox(CANON_PRVW_UUID, concatBytes(canonPrvwPrefix8, prvwBox));
  return concatBytes(ftyp, moov, prvwUuidBox);
}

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

async function createPatternedImageBytes(
  page: Page,
  options: {
    width: number;
    height: number;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    primaryHex: string;
    accentHex: string;
    stripeHex?: string;
  }
): Promise<Uint8Array> {
  const b64 = await page.evaluate(
    ({ width, height, mimeType, primaryHex, accentHex, stripeHex }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("2D context unavailable");

      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, primaryHex);
      grad.addColorStop(1, accentHex);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Draw crisp center block + diagonal bars so center sampling & variance are unmistakable
      ctx.fillStyle = primaryHex;
      ctx.fillRect(
        Math.round(width * 0.28),
        Math.round(height * 0.28),
        Math.round(width * 0.44),
        Math.round(height * 0.44)
      );

      ctx.fillStyle = stripeHex ?? accentHex;
      for (let i = 0; i < 6; i++) {
        ctx.fillRect(
          Math.round((width * (i * 2 + 1)) / 14),
          Math.round(height * 0.08),
          Math.round(width * 0.06),
          Math.round(height * 0.16)
        );
        ctx.fillRect(
          Math.round((width * (i * 2 + 1)) / 14),
          Math.round(height * 0.76),
          Math.round(width * 0.06),
          Math.round(height * 0.16)
        );
      }

      const dataUrl = canvas.toDataURL(mimeType, 0.92);
      return dataUrl.slice(dataUrl.indexOf(",") + 1);
    },
    options
  );
  return base64ToUint8Array(b64);
}

// ============================================================================
// Universal DOM Image & Canvas Pixel Variance Audit Helpers
// ============================================================================

interface BrokenImgInfo {
  testId: string;
  alt: string;
  className: string;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  srcPrefix: string;
}

async function assertZeroBrokenImagesInDom(page: Page, timeout = 12_000): Promise<number> {
  let lastCount = 0;
  await expect
    .poll(
      async () => {
        const result = await page.evaluate(() => {
          const imgs = Array.from(document.querySelectorAll("img"));
          const broken: BrokenImgInfo[] = [];
          for (const img of imgs) {
            if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
              broken.push({
                testId: img.getAttribute("data-testid") ?? "",
                alt: img.alt ?? "",
                className: img.className ?? "",
                complete: img.complete,
                naturalWidth: img.naturalWidth,
                naturalHeight: img.naturalHeight,
                srcPrefix: (img.currentSrc || img.src || "").slice(0, 72),
              });
            }
          }
          return { total: imgs.length, broken };
        });
        lastCount = result.total;
        return result.broken.length === 0 ? "OK" : JSON.stringify(result.broken);
      },
      {
        timeout,
        message: "Expected ZERO broken <img> elements (complete && naturalWidth > 0) across entire DOM",
      }
    )
    .toBe("OK");
  return lastCount;
}

interface CanvasPixelAudit {
  width: number;
  height: number;
  meanR: number;
  meanG: number;
  meanB: number;
  centerR: number;
  centerG: number;
  centerB: number;
  stdDevSum: number;
  opaqueRatio: number;
  nonWhiteRatio: number;
  nonBlackRatio: number;
}

async function auditCanvasPixels(page: Page, selector: string): Promise<CanvasPixelAudit> {
  return page.evaluate((sel) => {
    const canvas = document.querySelector(sel) as HTMLCanvasElement | null;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
      throw new Error(`Canvas "${sel}" missing or has zero dimensions`);
    }

    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const ctx = tmp.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("2D readback context unavailable");
    ctx.drawImage(canvas, 0, 0);

    const { data, width, height } = ctx.getImageData(0, 0, tmp.width, tmp.height);
    const stepX = Math.max(1, Math.floor(width / 48));
    const stepY = Math.max(1, Math.floor(height / 48));

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumR2 = 0;
    let sumG2 = 0;
    let sumB2 = 0;
    let opaque = 0;
    let nonWhite = 0;
    let nonBlack = 0;
    let count = 0;

    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const i = (y * width + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const a = data[i + 3];
        sumR += r;
        sumG += g;
        sumB += b;
        sumR2 += r * r;
        sumG2 += g * g;
        sumB2 += b * b;
        if (a > 200) opaque++;
        if (r < 245 || g < 245 || b < 245) nonWhite++;
        if (r > 10 || g > 10 || b > 10) nonBlack++;
        count++;
      }
    }

    const n = Math.max(1, count);
    const meanR = sumR / n;
    const meanG = sumG / n;
    const meanB = sumB / n;
    const varR = Math.max(0, sumR2 / n - meanR * meanR);
    const varG = Math.max(0, sumG2 / n - meanG * meanG);
    const varB = Math.max(0, sumB2 / n - meanB * meanB);

    const cx = Math.floor(width / 2);
    const cy = Math.floor(height / 2);
    const half = Math.max(3, Math.min(16, Math.floor(Math.min(width, height) * 0.07)));
    let cR = 0;
    let cG = 0;
    let cB = 0;
    let cN = 0;
    for (let y = Math.max(0, cy - half); y <= Math.min(height - 1, cy + half); y += 2) {
      for (let x = Math.max(0, cx - half); x <= Math.min(width - 1, cx + half); x += 2) {
        const i = (y * width + x) * 4;
        cR += data[i];
        cG += data[i + 1];
        cB += data[i + 2];
        cN++;
      }
    }
    const cn = Math.max(1, cN);

    return {
      width,
      height,
      meanR,
      meanG,
      meanB,
      centerR: cR / cn,
      centerG: cG / cn,
      centerB: cB / cn,
      stdDevSum: Math.sqrt(varR) + Math.sqrt(varG) + Math.sqrt(varB),
      opaqueRatio: opaque / n,
      nonWhiteRatio: nonWhite / n,
      nonBlackRatio: nonBlack / n,
    };
  }, selector);
}

async function waitFrames(page: Page, count = 4): Promise<void> {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, count);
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

function photoCardByFileName(page: Page, fileName: string) {
  return page.locator('[data-testid^="photo-card-"]').filter({ hasText: fileName }).first();
}

// ============================================================================
// Adversarial Real-Chrome Sad-Face Blind-Spot Shield (5 Attacks)
// ============================================================================

test.describe("DarkKnight v0.35.0 Adversarial Sad-Face Blind-Spot Shield (Real Chrome)", () => {
  let consoleErrors: string[] = [];
  let pageErrors: string[] = [];
  let failedRequests: string[] = [];
  let allowInjectedFailures = false;

  test.beforeEach(async ({ page }) => {
    consoleErrors = [];
    pageErrors = [];
    failedRequests = [];
    allowInjectedFailures = false;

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
    expect(pageErrors, `Uncaught page errors: ${pageErrors.join(" | ")}`).toEqual([]);
    if (!allowInjectedFailures) {
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join(" | ")}`).toEqual([]);
      expect(failedRequests, `Unexpected 4xx/5xx responses: ${failedRequests.join(" | ")}`).toEqual(
        []
      );
    }
  });

  test("Attack 1 — Forced Image Load Failure / Network Abort Injection Across All 7 Display Surfaces (Dark & Light Contact Sheet)", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    allowInjectedFailures = true;

    // Intercept synthetic asset URLs: abort one prefix, 404 another
    await page.route("**/__qa_broken_asset__/abort_*", (route) => route.abort("failed"));
    await page.route("**/__qa_broken_asset__/notfound_*", (route) =>
      route.fulfill({ status: 404, contentType: "text/plain", body: "Not Found" })
    );

    const seedBytes = await createPatternedImageBytes(page, {
      width: 320,
      height: 240,
      mimeType: "image/jpeg",
      primaryHex: "#2060d8",
      accentHex: "#f0b429",
    });

    // Import 3 photos (2 identical so Duplicate Review finds a cluster too)
    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "attack1_abort.jpg", mimeType: "image/jpeg", buffer: toPlaywrightBuffer(seedBytes) },
      {
        name: "attack1_corrupt_b64.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(seedBytes),
      },
      {
        name: "attack1_404_dup.jpg",
        mimeType: "image/jpeg",
        buffer: toPlaywrightBuffer(seedBytes),
      },
    ]);

    await expect(photoCardByFileName(page, "attack1_abort.jpg")).toBeVisible({ timeout: 15_000 });
    await expect(photoCardByFileName(page, "attack1_corrupt_b64.jpg")).toBeVisible();
    await expect(photoCardByFileName(page, "attack1_404_dup.jpg")).toBeVisible();

    const getPhotoId = async (fileName: string): Promise<string> => {
      const tid = await photoCardByFileName(page, fileName).getAttribute("data-testid");
      if (!tid || !tid.startsWith("photo-card-")) {
        throw new Error(`Missing photo-card testid for ${fileName}`);
      }
      return tid.slice("photo-card-".length);
    };
    const poisonedIds = {
      idAbort: await getPhotoId("attack1_abort.jpg"),
      idCorrupt: await getPhotoId("attack1_corrupt_b64.jpg"),
      id404: await getPhotoId("attack1_404_dup.jpg"),
    };

    // Poison IndexedDB media entries with failing network URLs & corrupt data:image/jpeg base64
    await page.evaluate(async ({ idAbort, idCorrupt, id404 }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("darkknight_browser_media_v1");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      const storeName = db.objectStoreNames.contains("media")
        ? "media"
        : db.objectStoreNames[0];
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        store.put(
          {
            previewDataUrl: "http://127.0.0.1:1420/__qa_broken_asset__/abort_prev.jpg",
            thumbnailDataUrl: "http://127.0.0.1:1420/__qa_broken_asset__/abort_thumb.jpg",
            width: 320,
            height: 240,
            mimeType: "image/jpeg",
          },
          idAbort
        );
        store.put(
          {
            previewDataUrl: "data:image/jpeg;base64,CORRUPT_NOT_A_REAL_JPEG_PREVIEW_BYTES",
            thumbnailDataUrl: "data:image/jpeg;base64,CORRUPT_NOT_A_REAL_JPEG_THUMB_BYTES",
            width: 320,
            height: 240,
            mimeType: "image/jpeg",
          },
          idCorrupt
        );
        store.put(
          {
            previewDataUrl: "   ",
            thumbnailDataUrl: "http://127.0.0.1:1420/__qa_broken_asset__/notfound_thumb.jpg",
            width: 320,
            height: 240,
            mimeType: "image/jpeg",
          },
          id404
        );
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, poisonedIds);

    // Reload so RAM cache is cold and poisoned URLs flow through every component
    await page.reload();
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.getByTestId(`photo-card-${poisonedIds.idAbort}`)).toBeVisible();

    // 1. Library Grid + 2. Filmstrip: failed slots become clean placeholders, ZERO broken <img>
    await expect(
      page.getByTestId(`photo-card-${poisonedIds.idAbort}`).locator(".photo-card-placeholder")
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      page.getByTestId(`photo-card-${poisonedIds.idCorrupt}`).locator(".photo-card-placeholder")
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      page.getByTestId(`photo-card-${poisonedIds.id404}`).locator(".photo-card-placeholder")
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      page.getByTestId(`filmstrip-item-${poisonedIds.idAbort}`).locator(".filmstrip-placeholder")
    ).toBeVisible({ timeout: 10_000 });
    await assertZeroBrokenImagesInDom(page);

    // 3. Contact Sheet Modal — BOTH Light (white sheet) AND Dark themes! (via Command Palette)
    await page.getByTestId("btn-open-command-palette").click();
    await page.getByTestId("btn-open-contact-sheet").click();
    await expect(page.getByTestId("contact-sheet-modal")).toBeVisible();
    await expect(page.locator(".cs-sheet-preview.is-light")).toBeVisible();
    await expect(
      page.locator(".cs-sheet-preview.is-light .cs-preview-empty-slot").first()
    ).toBeVisible({ timeout: 10_000 });
    await assertZeroBrokenImagesInDom(page);

    await page.getByTestId("select-contact-theme").selectOption("dark");
    await expect(page.locator(".cs-sheet-preview.is-dark")).toBeVisible();
    await expect(
      page.locator(".cs-sheet-preview.is-dark .cs-preview-empty-slot").first()
    ).toBeVisible({ timeout: 10_000 });
    await assertZeroBrokenImagesInDom(page);
    await page.getByTestId("btn-close-contact-sheet").click();
    await expect(page.getByTestId("contact-sheet-modal")).toBeHidden();

    // 4. Duplicate Review Modal (via Command Palette)
    await page.getByTestId("btn-open-command-palette").click();
    await page.getByTestId("btn-open-duplicate-review").click();
    await expect(page.getByTestId("duplicate-review-modal")).toBeVisible();
    await page.getByTestId("btn-run-duplicate-scan").click();
    await expect(page.getByTestId("duplicate-scan-summary")).toContainText(/Scanned \d+ photos/i, {
      timeout: 10_000,
    });
    await assertZeroBrokenImagesInDom(page);
    await page.getByTestId("btn-close-duplicate-review").click();
    await expect(page.getByTestId("duplicate-review-modal")).toBeHidden();

    // 5. Export Modal on poisoned photo
    await page.getByTestId(`photo-card-${poisonedIds.idCorrupt}`).click();
    await page.getByTestId("btn-open-export").click();
    await expect(page.getByTestId("export-modal")).toBeVisible();
    await expect(page.getByTestId("export-modal").locator(".photo-card-placeholder")).toBeVisible({
      timeout: 10_000,
    });
    await assertZeroBrokenImagesInDom(page);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("export-modal")).toBeHidden();

    // 6. Survey View on multi-selected poisoned photos
    await page.getByTestId(`photo-card-${poisonedIds.idAbort}`).click();
    await page
      .getByTestId(`photo-card-${poisonedIds.idCorrupt}`)
      .click({ modifiers: ["Control"] });
    await page.getByTestId("btn-view-survey").click();
    await expect(page.getByTestId("library-survey")).toBeVisible();
    await expect(
      page.getByTestId(`survey-card-${poisonedIds.idAbort}`).locator(".survey-media-placeholder")
    ).toBeVisible({ timeout: 10_000 });
    await assertZeroBrokenImagesInDom(page);

    // 7. Navigator Panel + Develop Error Overlay on poisoned photo
    await page.getByTestId(`filmstrip-item-${poisonedIds.idAbort}`).click();
    await page.getByTestId("nav-develop").click();
    await expect(page.getByTestId("navigator-panel")).toBeVisible();
    await expect(page.locator(".navigator-preview-placeholder")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("preview-error-overlay")).toBeVisible({ timeout: 10_000 });
    await assertZeroBrokenImagesInDom(page);
  });

  test("Attack 2 — 10-Photo Multi-Format Import, >8-Slot RAM LRU Eviction, Rapid Switching & Reload Stress", async ({
    page,
  }) => {
    test.setTimeout(120_000);

    const specs: ReadonlyArray<{
      name: string;
      kind: "jpeg" | "png" | "webp" | "cr3";
      primaryHex: string;
      accentHex: string;
    }> = [
      { name: "lru_01_crimson.jpg", kind: "jpeg", primaryHex: "#dc2626", accentHex: "#7f1d1d" },
      { name: "lru_02_cobalt.png", kind: "png", primaryHex: "#1d4ed8", accentHex: "#1e3a8a" },
      { name: "lru_03_emerald.webp", kind: "webp", primaryHex: "#16a34a", accentHex: "#14532d" },
      { name: "lru_04_magenta.CR3", kind: "cr3", primaryHex: "#c026d3", accentHex: "#581c87" },
      { name: "lru_05_amber.jpg", kind: "jpeg", primaryHex: "#d97706", accentHex: "#78350f" },
      { name: "lru_06_cyan.png", kind: "png", primaryHex: "#0891b2", accentHex: "#164e63" },
      { name: "lru_07_rose.webp", kind: "webp", primaryHex: "#e11d48", accentHex: "#881337" },
      { name: "lru_08_lime.CR3", kind: "cr3", primaryHex: "#65a30d", accentHex: "#365314" },
      { name: "lru_09_orange.jpg", kind: "jpeg", primaryHex: "#ea580c", accentHex: "#7c2d12" },
      { name: "lru_10_indigo.png", kind: "png", primaryHex: "#4338ca", accentHex: "#1e1b4b" },
    ];

    const uploadFiles: Array<{ name: string; mimeType: string; buffer: never }> = [];
    for (const spec of specs) {
      if (spec.kind === "cr3") {
        const previewJpeg = await createPatternedImageBytes(page, {
          width: 320,
          height: 220,
          mimeType: "image/jpeg",
          primaryHex: spec.primaryHex,
          accentHex: spec.accentHex,
        });
        const cr3 = buildPrvwCr3(previewJpeg, 320, 220);
        uploadFiles.push({
          name: spec.name,
          mimeType: "application/octet-stream",
          buffer: toPlaywrightBuffer(cr3),
        });
      } else {
        const mimeType =
          spec.kind === "png"
            ? "image/png"
            : spec.kind === "webp"
              ? "image/webp"
              : "image/jpeg";
        const imgBytes = await createPatternedImageBytes(page, {
          width: 320,
          height: 220,
          mimeType,
          primaryHex: spec.primaryHex,
          accentHex: spec.accentHex,
        });
        uploadFiles.push({ name: spec.name, mimeType, buffer: toPlaywrightBuffer(imgBytes) });
      }
    }

    const initialCount = await page.locator('[data-testid^="photo-card-"]').count();
    await page.getByTestId("browser-file-input").setInputFiles(uploadFiles);
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(initialCount + 10, {
      timeout: 25_000,
    });
    await assertZeroBrokenImagesInDom(page);

    // Rapidly visit all 10 imported photos in Develop to force >8-slot LRU evictions
    await photoCardByFileName(page, "lru_01_crimson.jpg").click();
    await page.getByTestId("nav-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible();

    for (const spec of specs) {
      const stripItem = page
        .locator('[data-testid^="filmstrip-item-"]')
        .filter({ hasText: spec.name })
        .first();
      await stripItem.scrollIntoViewIfNeeded();
      await stripItem.click();
      await waitFrames(page, 2);
    }
    await assertZeroBrokenImagesInDom(page);

    // Switch rapidly across Loupe, Compare, Survey
    await page.getByTestId("nav-library").click();
    await page.getByTestId("btn-view-loupe").click();
    await expect(page.getByTestId("library-loupe")).toBeVisible();
    await waitFrames(page, 3);
    await assertZeroBrokenImagesInDom(page);

    await page.getByTestId("btn-view-compare").click();
    await expect(page.getByTestId("library-compare")).toBeVisible();
    await waitFrames(page, 3);
    await assertZeroBrokenImagesInDom(page);

    await page.getByTestId("btn-view-survey").click();
    await expect(page.getByTestId("library-survey")).toBeVisible();
    await waitFrames(page, 3);
    await assertZeroBrokenImagesInDom(page);

    // Full page reload -> RAM LRU starts cold at 0 -> revisit evicted photo #1 (crimson) & #4 (CR3 magenta)
    await page.reload();
    await page.getByTestId("nav-library").click();
    await expect(page.getByTestId("library-grid")).toBeVisible();
    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(initialCount + 10, {
      timeout: 20_000,
    });
    await assertZeroBrokenImagesInDom(page);

    // Open photo #1 (crimson) in Develop and verify genuine crimson center pixels
    await photoCardByFileName(page, "lru_01_crimson.jpg").scrollIntoViewIfNeeded();
    await photoCardByFileName(page, "lru_01_crimson.jpg").click();
    await page.getByTestId("nav-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    await expect
      .poll(
        async () => {
          const px = await auditCanvasPixels(page, '[data-testid="develop-canvas"]');
          return px.centerR > 160 && px.centerR > px.centerB + 70 && px.opaqueRatio > 0.9;
        },
        { timeout: 12_000, message: "Expected post-reload evicted photo #1 to decode real crimson pixels" }
      )
      .toBe(true);

    // Open photo #4 (CR3 magenta) in Loupe and verify non-blank magenta pixels
    await page.getByTestId("nav-library").click();
    await photoCardByFileName(page, "lru_04_magenta.CR3").scrollIntoViewIfNeeded();
    await photoCardByFileName(page, "lru_04_magenta.CR3").click();
    await page.getByTestId("btn-view-loupe").click();
    await expect(page.getByTestId("library-loupe")).toBeVisible();
    await expect
      .poll(
        async () => {
          const px = await auditCanvasPixels(page, '[data-testid="library-loupe"] canvas');
          return px.centerR > 130 && px.centerB > 130 && px.centerR > px.centerG + 50;
        },
        { timeout: 12_000, message: "Expected post-reload CR3 photo #4 to decode real magenta pixels in Loupe" }
      )
      .toBe(true);

    await assertZeroBrokenImagesInDom(page);
  });

  test('Attack 3 — Poisoned / Corrupt / Zero-Byte / Special-Character Inputs (0B .png, Truncated .jpg, Malformed .webp, A & B <test> "q".CR3)', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const zeroBytePng = new Uint8Array(0);
    const truncatedJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x99]);
    const malformedWebp = concatBytes(asciiBytes("RIFF"), new Uint8Array([0x20, 0, 0, 0]), asciiBytes("WEBP"), asciiBytes("VP8 "), new Uint8Array(16).fill(0xab));
    const specialCr3 = buildHeaderOnlyCr3("Canon EOS R50");
    const specialCr3Name = 'A & B <test> "q".CR3';

    const initialCount = await page.locator('[data-testid^="photo-card-"]').count();
    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "poison_zero.png", mimeType: "image/png", buffer: toPlaywrightBuffer(zeroBytePng) },
      { name: "poison_trunc.jpg", mimeType: "image/jpeg", buffer: toPlaywrightBuffer(truncatedJpg) },
      { name: "poison_bad.webp", mimeType: "image/webp", buffer: toPlaywrightBuffer(malformedWebp) },
      { name: specialCr3Name, mimeType: "application/octet-stream", buffer: toPlaywrightBuffer(specialCr3) },
    ]);

    await expect(page.locator('[data-testid^="photo-card-"]')).toHaveCount(initialCount + 4, {
      timeout: 20_000,
    });

    const poisonedNames = ["poison_zero.png", "poison_trunc.jpg", "poison_bad.webp", specialCr3Name];
    for (const name of poisonedNames) {
      await expect(photoCardByFileName(page, name)).toBeVisible();
    }
    await assertZeroBrokenImagesInDom(page);

    // Walk Loupe -> Develop -> Compare -> Survey across poisoned inputs
    await photoCardByFileName(page, specialCr3Name).click();
    await page.getByTestId("btn-view-loupe").click();
    await expect(page.getByTestId("library-loupe")).toBeVisible();
    await waitFrames(page, 4);
    await assertZeroBrokenImagesInDom(page);

    await page.getByTestId("nav-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    for (const name of poisonedNames) {
      const stripItem = page
        .locator('[data-testid^="filmstrip-item-"]')
        .filter({ hasText: name })
        .first();
      await stripItem.scrollIntoViewIfNeeded();
      await stripItem.click();
      await waitFrames(page, 3);
      await assertZeroBrokenImagesInDom(page);
    }

    await page.getByTestId("nav-library").click();
    await page.getByTestId("btn-view-compare").click();
    await expect(page.getByTestId("library-compare")).toBeVisible();
    await waitFrames(page, 4);
    await assertZeroBrokenImagesInDom(page);

    await page.getByTestId("btn-view-survey").click();
    await expect(page.getByTestId("library-survey")).toBeVisible();
    await waitFrames(page, 4);
    await assertZeroBrokenImagesInDom(page);
  });

  test("Attack 4 — Live WebGL2 Context Loss & Recovery (WEBGL_lose_context -> Canvas2D True Pixels -> WebGL2 Restore)", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const cobaltGoldBytes = await createPatternedImageBytes(page, {
      width: 480,
      height: 320,
      mimeType: "image/png",
      primaryHex: "#1058e8",
      accentHex: "#f59e0b",
      stripeHex: "#10b981",
    });

    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "ctx_loss_cobalt.png", mimeType: "image/png", buffer: toPlaywrightBuffer(cobaltGoldBytes) },
    ]);
    await expect(photoCardByFileName(page, "ctx_loss_cobalt.png")).toBeVisible({ timeout: 15_000 });
    await photoCardByFileName(page, "ctx_loss_cobalt.png").click();
    await page.getByTestId("nav-develop").click();

    const developCanvas = page.getByTestId("develop-canvas");
    await expect(developCanvas).toBeVisible();
    await expect(developCanvas).toHaveAttribute("data-renderer", "webgl2", { timeout: 10_000 });

    // Confirm real WebGL2 cobalt blue center pixels before context loss
    await expect
      .poll(
        async () => {
          const px = await auditCanvasPixels(page, '[data-testid="develop-canvas"]');
          return px.centerB > 170 && px.centerB > px.centerR + 90 && px.stdDevSum > 20;
        },
        { timeout: 12_000, message: "Expected initial WebGL2 Develop canvas to show real cobalt pixels" }
      )
      .toBe(true);

    // Trigger genuine live WebGL2 context loss
    const lost = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="develop-canvas"]') as HTMLCanvasElement | null;
      if (!canvas) return false;
      const gl = canvas.getContext("webgl2");
      if (!gl) return false;
      const ext = gl.getExtension("WEBGL_lose_context");
      if (!ext) return false;
      (window as unknown as { __qaWebglLoseExt?: WEBGL_lose_context }).__qaWebglLoseExt = ext;
      ext.loseContext();
      return true;
    });
    expect(lost).toBe(true);

    // Verify automatic Canvas2D fallback engages and renders NON-BLANK true cobalt pixels (never white/blank!)
    await expect(developCanvas).toHaveAttribute("data-renderer", "canvas2d", { timeout: 10_000 });
    const fallbackCanvas = page.getByTestId("develop-canvas-2d-fallback");
    await expect(fallbackCanvas).toBeVisible({ timeout: 10_000 });

    await expect
      .poll(
        async () => {
          const px = await auditCanvasPixels(page, '[data-testid="develop-canvas-2d-fallback"]');
          return (
            px.width > 0 &&
            px.height > 0 &&
            px.opaqueRatio > 0.9 &&
            px.nonWhiteRatio > 0.5 &&
            px.nonBlackRatio > 0.5 &&
            px.centerB > 170 &&
            px.centerB > px.centerR + 90 &&
            px.stdDevSum > 20
          );
        },
        { timeout: 12_000, message: "Expected Canvas2D fallback canvas to render non-blank true cobalt photo pixels" }
      )
      .toBe(true);

    // Now restore the WebGL2 context and verify clean GPU recovery + fallback canvas teardown
    await page.evaluate(() => {
      const ext = (window as unknown as { __qaWebglLoseExt?: WEBGL_lose_context }).__qaWebglLoseExt;
      ext?.restoreContext();
    });

    await expect(developCanvas).toHaveAttribute("data-renderer", "webgl2", { timeout: 12_000 });
    await expect(fallbackCanvas).toHaveCount(0);

    await expect
      .poll(
        async () => {
          const px = await auditCanvasPixels(page, '[data-testid="develop-canvas"]');
          return (
            px.opaqueRatio > 0.9 &&
            px.nonWhiteRatio > 0.5 &&
            px.nonBlackRatio > 0.5 &&
            px.centerB > 170 &&
            px.centerB > px.centerR + 90 &&
            px.stdDevSum > 20
          );
        },
        { timeout: 12_000, message: "Expected restored WebGL2 Develop canvas to render true cobalt pixels again" }
      )
      .toBe(true);

    await assertZeroBrokenImagesInDom(page);
  });

  test("Attack 5 — Visual Non-Blank Canvas Pixel Variance Audit Across Develop, Detail Loupe, Library Loupe & Compare View", async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const photoABytes = await createPatternedImageBytes(page, {
      width: 480,
      height: 320,
      mimeType: "image/png",
      primaryHex: "#d9264a",
      accentHex: "#1d4ed8",
      stripeHex: "#facc15",
    });
    const photoBBytes = await createPatternedImageBytes(page, {
      width: 480,
      height: 320,
      mimeType: "image/png",
      primaryHex: "#10b981",
      accentHex: "#7c3aed",
      stripeHex: "#fb923c",
    });

    await page.getByTestId("browser-file-input").setInputFiles([
      { name: "variance_alpha.png", mimeType: "image/png", buffer: toPlaywrightBuffer(photoABytes) },
      { name: "variance_beta.png", mimeType: "image/png", buffer: toPlaywrightBuffer(photoBBytes) },
    ]);

    await expect(photoCardByFileName(page, "variance_alpha.png")).toBeVisible({ timeout: 15_000 });
    await expect(photoCardByFileName(page, "variance_beta.png")).toBeVisible({ timeout: 15_000 });

    const assertRichCanvasPixels = async (
      selector: string,
      label: string,
      colorCheck: (px: CanvasPixelAudit) => boolean
    ) => {
      await expect
        .poll(
          async () => {
            const px = await auditCanvasPixels(page, selector);
            const ok =
              px.width > 0 &&
              px.height > 0 &&
              px.opaqueRatio > 0.9 &&
              px.nonWhiteRatio > 0.25 &&
              px.nonBlackRatio > 0.25 &&
              px.stdDevSum > 25 &&
              colorCheck(px);
            return ok ? "OK" : `${label}: ${JSON.stringify(px)}`;
          },
          { timeout: 12_000, message: `Pixel variance audit failed for ${label}` }
        )
        .toBe("OK");
    };

    // 1. Develop Canvas + 2. Detail Loupe Canvas (inside Noise Reduction panel)
    await photoCardByFileName(page, "variance_alpha.png").click();
    await page.getByTestId("nav-develop").click();
    await expect(page.getByTestId("develop-canvas")).toBeVisible();
    await assertRichCanvasPixels(
      '[data-testid="develop-canvas"]',
      "Develop Canvas",
      (px) => px.centerR > 160 && px.centerR > px.centerG + 70
    );

    const nrHeader = page.getByTestId("accordion-header-noise-reduction");
    await nrHeader.scrollIntoViewIfNeeded();
    if ((await nrHeader.getAttribute("aria-expanded")) !== "true") {
      await nrHeader.click();
    }
    await expect(page.getByTestId("detail-loupe-canvas")).toBeVisible({ timeout: 10_000 });
    await assertRichCanvasPixels(
      '[data-testid="detail-loupe-canvas"]',
      "Detail Loupe Canvas",
      (px) => px.centerR > 140 && px.centerR > px.centerG + 50
    );

    // 3. Library Loupe Canvas
    await page.getByTestId("nav-library").click();
    await photoCardByFileName(page, "variance_beta.png").click();
    await page.getByTestId("btn-view-loupe").click();
    await expect(page.getByTestId("library-loupe")).toBeVisible();
    await assertRichCanvasPixels(
      '[data-testid="library-loupe"] canvas',
      "Library Loupe Canvas",
      (px) => px.centerG > 140 && px.centerG > px.centerR + 50
    );

    // 4. Compare View — BOTH Select & Candidate canvases!
    // Ctrl-clicking beta after alpha makes beta the primary Select (emerald) and alpha the Candidate (crimson).
    await page.getByTestId("btn-view-grid").click();
    await photoCardByFileName(page, "variance_alpha.png").click();
    await photoCardByFileName(page, "variance_beta.png").click({ modifiers: ["Control"] });
    await page.getByTestId("btn-view-compare").click();
    await expect(page.getByTestId("library-compare")).toBeVisible();

    await assertRichCanvasPixels(
      '[data-testid="compare-select-pane"] canvas',
      "Compare Select Canvas",
      (px) => px.centerG > 140 && px.centerG > px.centerR + 50
    );
    await assertRichCanvasPixels(
      '[data-testid="compare-candidate-pane"] canvas',
      "Compare Candidate Canvas",
      (px) => px.centerR > 160 && px.centerR > px.centerG + 70
    );

    await assertZeroBrokenImagesInDom(page);
  });
});
