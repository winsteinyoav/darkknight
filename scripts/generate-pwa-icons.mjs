#!/usr/bin/env node
/**
 * Deterministic zero-dependency PNG & SVG icon generator for DarkKnight PWA.
 * Produces crisp 4x supersampled Matte Obsidian (#111115) aperture icons:
 * - public/icons/icon.svg
 * - public/icons/icon-192.png
 * - public/icons/icon-512.png
 * - public/icons/icon-maskable-512.png (safe-zone padded for Android adaptive masks)
 * - public/icons/apple-touch-icon-180.png (100% opaque for iOS Home Screen)
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const OUT_DIR = path.resolve(process.cwd(), "public", "icons");
fs.mkdirSync(OUT_DIR, { recursive: true });

const BG = [0x11, 0x11, 0x15];
const RING = [0x4c, 0x8b, 0xf5];
const BLADE = [0xe0, 0xe0, 0xe6];

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbPng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB opaque (zero alpha artifacts on iOS/Android)
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function distSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy || 1;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}

// 6 aperture blade tangent segments in normalized [-1, 1] icon coordinates
const BLADES = Array.from({ length: 6 }, (_, i) => {
  const a1 = (i * Math.PI) / 3 - Math.PI / 2;
  const a2 = a1 + Math.PI / 3;
  const rInner = 0.27;
  const rOuter = 0.72;
  return [
    Math.cos(a1) * rInner,
    Math.sin(a1) * rInner,
    Math.cos(a2) * rOuter,
    Math.sin(a2) * rOuter,
  ];
});

function renderApertureIcon(size, scale = 1.0) {
  const rgb = Buffer.alloc(size * size * 3);
  const ss = 4;
  const invSize = 2.0 / size;
  const invSs = 1.0 / ss;
  const weight = 1.0 / (ss * ss);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      for (let sy = 0; sy < ss; sy++) {
        const ny = ((y + (sy + 0.5) * invSs) * invSize - 1.0) / scale;
        for (let sx = 0; sx < ss; sx++) {
          const nx = ((x + (sx + 0.5) * invSs) * invSize - 1.0) / scale;
          const dist = Math.hypot(nx, ny);
          // Subtle radial ambient vignette on Obsidian background
          const vig = Math.max(0, 1 - dist * 0.45);
          let col = [
            BG[0] + vig * 10,
            BG[1] + vig * 11,
            BG[2] + vig * 18,
          ];

          // Inner iris blades (clipped inside outer ring)
          if (dist < 0.72 && dist > 0.24) {
            let minBlade = 999;
            for (let b = 0; b < BLADES.length; b++) {
              const seg = BLADES[b];
              const d = distSegment(nx, ny, seg[0], seg[1], seg[2], seg[3]);
              if (d < minBlade) minBlade = d;
            }
            if (minBlade < 0.044) col = BLADE;
          }

          // Outer accent ring
          if (Math.abs(dist - 0.72) < 0.068) col = RING;
          // Center lens core ring
          if (dist < 0.25) {
            col = Math.abs(dist - 0.215) < 0.042 ? RING : BG;
          }

          rAcc += col[0] * weight;
          gAcc += col[1] * weight;
          bAcc += col[2] * weight;
        }
      }
      const o = (y * size + x) * 3;
      rgb[o] = Math.round(rAcc);
      rgb[o + 1] = Math.round(gAcc);
      rgb[o + 2] = Math.round(bAcc);
    }
  }
  return encodeRgbPng(size, size, rgb);
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="108" fill="#111115"/>
  <circle cx="256" cy="256" r="176" fill="none" stroke="#4c8bf5" stroke-width="30"/>
  <g stroke="#e0e0e6" stroke-width="18" stroke-linecap="round">
    <line x1="256" y1="186" x2="408" y2="168"/>
    <line x1="316" y1="221" x2="408" y2="344"/>
    <line x1="316" y1="291" x2="256" y2="432"/>
    <line x1="256" y1="326" x2="104" y2="344"/>
    <line x1="196" y1="291" x2="104" y2="168"/>
    <line x1="196" y1="221" x2="256" y2="80"/>
  </g>
  <circle cx="256" cy="256" r="56" fill="#111115" stroke="#4c8bf5" stroke-width="22"/>
</svg>
`;

fs.writeFileSync(path.join(OUT_DIR, "icon.svg"), SVG, "utf8");
fs.writeFileSync(path.join(OUT_DIR, "icon-192.png"), renderApertureIcon(192, 0.92));
fs.writeFileSync(path.join(OUT_DIR, "icon-512.png"), renderApertureIcon(512, 0.92));
fs.writeFileSync(path.join(OUT_DIR, "icon-maskable-512.png"), renderApertureIcon(512, 0.74));
fs.writeFileSync(path.join(OUT_DIR, "apple-touch-icon-180.png"), renderApertureIcon(180, 0.88));
console.log("Generated PWA icons in", OUT_DIR);

