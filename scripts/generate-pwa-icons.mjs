#!/usr/bin/env node
/**
 * Master DarkKnight Optical Lens Logo & Multi-Platform Icon Generator.
 *
 * Clean, high-contrast, symmetric camera lens + 6-blade aperture mark engineered
 * to stay razor-sharp from 16px favicons & 18px TopBar icons up to 1024px Dock icons:
 * - public/icons/icon.svg (rounded matte-obsidian favicon & README hero SVG)
 * - public/icons/logo-mark.svg (transparent tight-cropped lens vector mark)
 * - public/icons/icon-192.png & icon-512.png (PWA icons)
 * - public/icons/icon-maskable-512.png (Android/iOS adaptive safe-zone opaque icon)
 * - public/icons/apple-touch-icon-180.png (100% opaque iOS Home Screen icon)
 * - src-tauri/icons/32x32.png, 128x128.png, 128x128@2x.png, icon.png
 * - src-tauri/icons/icon.ico (multi-res Windows ICO: 16..256px)
 * - src-tauri/icons/icon.icns (Retina macOS ICNS: 16..1024px)
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = process.cwd();
const PWA_DIR = path.join(ROOT, "public", "icons");
const TAURI_DIR = path.join(ROOT, "src-tauri", "icons");
fs.mkdirSync(PWA_DIR, { recursive: true });
fs.mkdirSync(TAURI_DIR, { recursive: true });

/**
 * Computes 6 perfectly symmetric aperture blade chords tangent to the inner iris (rInner)
 * and terminating cleanly inside the outer lens barrel (rOuter).
 */
function buildApertureBladeLines(cx = 256, cy = 256, rInner = 76, rOuter = 166) {
  const lines = [];
  for (let i = 0; i < 6; i++) {
    const a1 = (i * Math.PI) / 3 - Math.PI / 2;
    const a2 = a1 + Math.PI / 2.25;
    const x1 = (cx + Math.cos(a1) * rInner).toFixed(1);
    const y1 = (cy + Math.sin(a1) * rInner).toFixed(1);
    const x2 = (cx + Math.cos(a2) * rOuter).toFixed(1);
    const y2 = (cy + Math.sin(a2) * rOuter).toFixed(1);
    lines.push(`      <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`);
  }
  return lines.join("\n");
}

/** Core symmetric DarkKnight Optical Lens mark in a 512x512 coordinate space. */
function buildLensGroup(idPrefix = "dk") {
  const blades = buildApertureBladeLines(256, 256, 76, 168);
  return `
  <defs>
    <radialGradient id="${idPrefix}-bg" cx="50%" cy="38%" r="68%">
      <stop offset="0%" stop-color="#151924"/>
      <stop offset="72%" stop-color="#0a0b0e"/>
      <stop offset="100%" stop-color="#08090c"/>
    </radialGradient>
    <linearGradient id="${idPrefix}-ring" x1="88" y1="88" x2="424" y2="424" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#69a3ff"/>
      <stop offset="52%" stop-color="#4c8bf5"/>
      <stop offset="100%" stop-color="#2e67d4"/>
    </linearGradient>
    <radialGradient id="${idPrefix}-glass" cx="40%" cy="34%" r="68%">
      <stop offset="0%" stop-color="#1d2740"/>
      <stop offset="65%" stop-color="#0e121c"/>
      <stop offset="100%" stop-color="#090b10"/>
    </radialGradient>
    <clipPath id="${idPrefix}-iris-clip">
      <circle cx="256" cy="256" r="164"/>
    </clipPath>
  </defs>
  <g id="${idPrefix}-lens-mark">
    <!-- Deep optical glass interior -->
    <circle cx="256" cy="256" r="168" fill="url(#${idPrefix}-glass)"/>

    <!-- 6 clean symmetric camera aperture blades clipped strictly inside the lens barrel -->
    <g clip-path="url(#${idPrefix}-iris-clip)" stroke="#dce2ec" stroke-width="22" stroke-linecap="round">
${blades}
    </g>

    <!-- Precision outer optical cobalt lens ring -->
    <circle cx="256" cy="256" r="174" fill="none" stroke="url(#${idPrefix}-ring)" stroke-width="28"/>

    <!-- Center aperture core & crisp lens reflection glint -->
    <circle cx="256" cy="256" r="68" fill="#0b0e16" stroke="url(#${idPrefix}-ring)" stroke-width="20"/>
    <circle cx="234" cy="234" r="14" fill="#ffffff" fill-opacity="0.88"/>
  </g>`;
}

/**
 * Wraps the Optical Lens mark into an SVG document.
 * @param {{ background: 'rounded' | 'square' | 'transparent', scale?: number, border?: boolean, tight?: boolean }} opts
 */
function buildSvg({ background, scale = 1, border = false, tight = false }) {
  if (tight) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="56 56 400 400">
${buildLensGroup("dkm")}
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
  const inner = buildLensGroup("dk").replace(
    '<g id="dk-lens-mark">',
    `${bgEl}\n  <g id="dk-lens-mark"${transform}>`
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
${inner}
</svg>
`;
}

function packIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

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
  const iconSvg = buildSvg({ background: "rounded", scale: 0.94, border: true });
  const logoMarkSvg = buildSvg({ background: "transparent", tight: true });
  fs.writeFileSync(path.join(PWA_DIR, "icon.svg"), iconSvg, "utf8");
  fs.writeFileSync(path.join(PWA_DIR, "logo-mark.svg"), logoMarkSvg, "utf8");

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

    // Desktop Tauri icons (rounded obsidian squircle with transparent outer corners)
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

    const icoBuf = packIco(
      [16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: rendered.get(size) }))
    );
    fs.writeFileSync(path.join(TAURI_DIR, "icon.ico"), icoBuf);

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

  console.log("Generated DarkKnight Optical Lens icons in", PWA_DIR, "and", TAURI_DIR);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
