#!/usr/bin/env node
/**
 * Master DarkKnight "Prism Joust" (PJ-1) Logo & Multi-Platform Icon Generator.
 *
 * Single source of truth for:
 * - public/icons/icon.svg (rounded matte-obsidian favicon & README hero SVG)
 * - public/icons/logo-mark.svg (transparent tight-cropped vector mark)
 * - public/icons/icon-192.png & icon-512.png (PWA icons)
 * - public/icons/icon-maskable-512.png (Android/iOS adaptive safe-zone opaque icon)
 * - public/icons/apple-touch-icon-180.png (100% opaque iOS Home Screen icon)
 * - src-tauri/icons/32x32.png, 128x128.png, 128x128@2x.png, icon.png
 * - src-tauri/icons/icon.ico (multi-res Windows ICO: 16..256px)
 * - src-tauri/icons/icon.icns (Retina macOS ICNS: 16..1024px)
 *
 * Renders directly from the master SVG via headless Chromium (Playwright) for
 * pixel-exact subpixel antialiasing across every target resolution.
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = process.cwd();
const PWA_DIR = path.join(ROOT, "public", "icons");
const TAURI_DIR = path.join(ROOT, "src-tauri", "icons");
fs.mkdirSync(PWA_DIR, { recursive: true });
fs.mkdirSync(TAURI_DIR, { recursive: true });

/** Core PJ-1 "Prism Joust" Bauhaus vector mark in a 512x512 coordinate space (optically centered at 256,256). */
function buildMarkGroup(idPrefix = "dk") {
  return `
  <defs>
    <radialGradient id="${idPrefix}-bg" cx="50%" cy="38%" r="68%">
      <stop offset="0%" stop-color="#151822"/>
      <stop offset="72%" stop-color="#0a0b0e"/>
      <stop offset="100%" stop-color="#08090c"/>
    </radialGradient>
    <linearGradient id="${idPrefix}-cloak-rim" x1="86" y1="274" x2="306" y2="210" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#b4bcc7"/>
      <stop offset="52%" stop-color="#edf0f5"/>
      <stop offset="100%" stop-color="#cfd6e0"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-cloak-body" x1="120" y1="205" x2="292" y2="282" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#3c4452"/>
      <stop offset="100%" stop-color="#2c323d"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-helm-dome" x1="286" y1="132" x2="352" y2="238" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#606978"/>
      <stop offset="55%" stop-color="#454d5b"/>
      <stop offset="100%" stop-color="#323844"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-visor" x1="306" y1="158" x2="368" y2="246" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#e7ebf2"/>
      <stop offset="65%" stop-color="#cbd1db"/>
      <stop offset="100%" stop-color="#b5bcc8"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-shaft" x1="54" y1="328" x2="368" y2="328" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#bfc6d1"/>
      <stop offset="55%" stop-color="#d4dae3"/>
      <stop offset="100%" stop-color="#c3cad5"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-cobalt" x1="366" y1="280" x2="460" y2="328" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#5a9bff"/>
      <stop offset="100%" stop-color="#3478f6"/>
    </linearGradient>
  </defs>
  <g id="${idPrefix}-prism-joust">
    <!-- Sweeping Bauhaus cloak arch (rich dark-slate shadow body + sleek brushed-silver crest rim) -->
    <path d="M 86 284 C 134 164 266 144 306 238 C 308 253 308 270 305 284 C 282 214 196 206 160 284 Z" fill="url(#${idPrefix}-cloak-body)"/>
    <path d="M 86 284 C 134 164 266 144 306 238 C 308 253 308 270 305 284 C 296 234 252 182 192 194 C 148 203 122 242 108 284 Z" fill="url(#${idPrefix}-cloak-rim)"/>

    <!-- Faceted minimalist knight helmet leaning forward -->
    <path d="M 272 184 C 276 140 308 124 338 130 C 352 133 363 144 369 159 L 344 252 L 306 226 C 296 208 286 193 272 184 Z" fill="url(#${idPrefix}-helm-dome)"/>
    <path d="M 307 166 L 366 153 L 374 195 L 334 181 L 339 195 L 376 209 L 344 252 L 307 210 Z" fill="url(#${idPrefix}-visor)"/>
    <polygon points="360,203 376,209 344,252" fill="#f2f5fa"/>

    <!-- 3 parallel speed/pipeline input bars (RAW ingest) -->
    <polygon points="82,299 156,299 150,312 76,312" fill="url(#${idPrefix}-shaft)"/>
    <polygon points="56,321 146,321 140,335 50,335" fill="url(#${idPrefix}-shaft)"/>
    <polygon points="70,344 138,344 132,357 64,357" fill="url(#${idPrefix}-shaft)"/>

    <!-- Straight horizontal titanium spear shaft -->
    <polygon points="157,321 222,321 222,335 151,335" fill="url(#${idPrefix}-shaft)"/>
    <rect x="282" y="321" width="84" height="14" fill="url(#${idPrefix}-shaft)"/>

    <!-- Minimal geometric clenched gauntlet gripping the shaft -->
    <path d="M 240 298 L 267 298 Q 274 298 279 304 L 283 310 Q 285 313 285 317 L 285 321 L 275 321 L 275 347 Q 275 359 263 359 L 239 359 Q 227 359 227 347 L 227 310 Q 227 298 240 298 Z" fill="#c3cad5"/>

    <!-- Faceted dark diamond prism node (Auto-Polish optics) -->
    <polygon points="322,294 295,328 322,328" fill="#535c6b"/>
    <polygon points="322,294 349,328 322,328" fill="#687385"/>
    <polygon points="295,328 322,362 322,328" fill="#2d333d"/>
    <polygon points="349,328 322,362 322,328" fill="#3e4654"/>

    <!-- Sharp two-tone cobalt & white triangular spearhead (Polished export) -->
    <polygon points="366,281 460,328 366,328" fill="url(#${idPrefix}-cobalt)"/>
    <polygon points="366,328 460,328 366,375" fill="#ffffff"/>
  </g>`;
}

/**
 * Wraps the PJ-1 mark into an SVG document.
 * @param {{ background: 'rounded' | 'square' | 'transparent', scale?: number, border?: boolean, tight?: boolean }} opts
 */
function buildSvg({ background, scale = 1, border = false, tight = false }) {
  if (tight) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="46 124 418 256">
${buildMarkGroup("dkm")}
</svg>
`;
  }
  const transform =
    scale === 1
      ? ""
      : ` transform="translate(256 256) scale(${scale.toFixed(4)}) translate(-256 -256)"`;
  const bgEl =
    background === "rounded"
      ? `  <rect width="512" height="512" rx="112" fill="url(#dk-bg)"/>${
          border
            ? `\n  <rect x="4" y="4" width="504" height="504" rx="108" fill="none" stroke="rgba(255,255,255,0.09)" stroke-width="4"/>`
            : ""
        }`
      : background === "square"
        ? `  <rect width="512" height="512" fill="url(#dk-bg)"/>`
        : "";
  const inner = buildMarkGroup("dk").replace(
    '<g id="dk-prism-joust">',
    `${bgEl}\n  <g id="dk-prism-joust"${transform}>`
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
${inner}
</svg>
`;
}

/** Packs an array of `{ size, png }` buffers into a multi-resolution Windows `.ico`. */
function packIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0; // palette
    dir[3] = 0; // reserved
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

/** Packs an array of `{ type, png }` chunks into a Retina macOS `.icns`. */
function packIcns(chunks) {
  const packed = chunks.map(({ type, png }) => {
    const hdr = Buffer.alloc(8);
    hdr.write(type, 0, 4, "ascii");
    hdr.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([hdr, png]);
  });
  const totalLen = 8 + packed.reduce((sum, b) => sum + b.length, 0);
  const top = Buffer.alloc(8);
  top.write("icns", 0, 4, "ascii");
  top.writeUInt32BE(totalLen, 4);
  return Buffer.concat([top, ...packed]);
}

async function renderSvgToPng(page, svgString, size, transparentBg) {
  await page.setViewportSize({ width: size, height: size });
  const html = `<!doctype html><html><body style="margin:0;padding:0;width:${size}px;height:${size}px;overflow:hidden;background:${transparentBg ? "transparent" : "#0a0b0e"};">${svgString.replace(
    "<svg ",
    `<svg width="${size}" height="${size}" style="display:block;" `
  )}</body></html>`;
  await page.setContent(html, { waitUntil: "load" });
  return await page.screenshot({
    type: "png",
    omitBackground: transparentBg,
    clip: { x: 0, y: 0, width: size, height: size },
  });
}

async function launchBrowser() {
  for (const opts of [
    { headless: true, channel: "chrome" },
    { headless: true, channel: "msedge" },
    { headless: true },
  ]) {
    try {
      return await chromium.launch(opts);
    } catch {
      // try next installed browser channel
    }
  }
  throw new Error("No Chromium/Chrome/Edge browser available for SVG rasterization");
}

async function main() {
  // 1. Write master SVG files
  const iconSvg = buildSvg({ background: "rounded", scale: 0.94, border: true });
  const logoMarkSvg = buildSvg({ background: "transparent", tight: true });
  fs.writeFileSync(path.join(PWA_DIR, "icon.svg"), iconSvg, "utf8");
  fs.writeFileSync(path.join(PWA_DIR, "logo-mark.svg"), logoMarkSvg, "utf8");

  // 2. Render all PNGs via Chromium for razor-sharp antialiasing
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });

    // Opaque PWA & iOS icons (no alpha corners so iOS/Android masks never produce halos)
    const pwaSquareSvg = buildSvg({ background: "square", scale: 0.92 });
    const pwaMaskableSvg = buildSvg({ background: "square", scale: 0.74 });
    const iosTouchSvg = buildSvg({ background: "square", scale: 0.86 });

    fs.writeFileSync(
      path.join(PWA_DIR, "icon-192.png"),
      await renderSvgToPng(page, pwaSquareSvg, 192, false)
    );
    fs.writeFileSync(
      path.join(PWA_DIR, "icon-512.png"),
      await renderSvgToPng(page, pwaSquareSvg, 512, false)
    );
    fs.writeFileSync(
      path.join(PWA_DIR, "icon-maskable-512.png"),
      await renderSvgToPng(page, pwaMaskableSvg, 512, false)
    );
    fs.writeFileSync(
      path.join(PWA_DIR, "apple-touch-icon-180.png"),
      await renderSvgToPng(page, iosTouchSvg, 180, false)
    );

    // Desktop Tauri icons (sleek rounded obsidian squircle with transparent outer corners)
    const desktopSquircleSvg = buildSvg({ background: "rounded", scale: 0.92, border: true });
    const desktopSizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
    const rendered = new Map();
    for (const sz of desktopSizes) {
      rendered.set(sz, await renderSvgToPng(page, desktopSquircleSvg, sz, true));
    }

    fs.writeFileSync(path.join(TAURI_DIR, "32x32.png"), rendered.get(32));
    fs.writeFileSync(path.join(TAURI_DIR, "128x128.png"), rendered.get(128));
    fs.writeFileSync(path.join(TAURI_DIR, "128x128@2x.png"), rendered.get(256));
    fs.writeFileSync(path.join(TAURI_DIR, "icon.png"), rendered.get(512));

    // Windows .ico (16, 24, 32, 48, 64, 128, 256)
    const icoBuf = packIco(
      [16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: rendered.get(size) }))
    );
    fs.writeFileSync(path.join(TAURI_DIR, "icon.ico"), icoBuf);

    // macOS .icns (icp4..ic10)
    const icnsBuf = packIcns([
      { type: "icp4", png: rendered.get(16) },
      { type: "icp5", png: rendered.get(32) },
      { type: "icp6", png: rendered.get(64) },
      { type: "ic07", png: rendered.get(128) },
      { type: "ic08", png: rendered.get(256) },
      { type: "ic09", png: rendered.get(512) },
      { type: "ic10", png: rendered.get(1024) },
    ]);
    fs.writeFileSync(path.join(TAURI_DIR, "icon.icns"), icnsBuf);
  } finally {
    await browser.close();
  }

  console.log("Generated DarkKnight PJ-1 Prism Joust icons in", PWA_DIR, "and", TAURI_DIR);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
