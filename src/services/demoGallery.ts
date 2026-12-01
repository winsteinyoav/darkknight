import {
  ImageDataResponse,
  PhotoRecord,
  createDefaultEditSettings,
} from "../types/darkknight";

export interface DemoPhotoSpec {
  id: string;
  fileName: string;
  width: number;
  height: number;
  fileSize: number;
  format: string;
  capturedAt: string;
  exif: PhotoRecord["exif"];
  scene:
    | "golden-alps"
    | "neon-shibuya"
    | "pacific-dusk"
    | "emerald-mist"
    | "atrium-geometry"
    | "studio-botanicals";
}

export const DEMO_FOLDER_NAME = "Demo Sample Gallery";

export const DEMO_PHOTO_SPECS: readonly DemoPhotoSpec[] = [
  {
    id: "demo-01-golden-alps",
    fileName: "DK_001_Golden_Alps.jpg",
    width: 1200,
    height: 800,
    fileSize: 4_820_416,
    format: "jpeg",
    capturedAt: "2026-09-18T18:42:15.000Z",
    exif: {
      cameraMake: "Sony",
      cameraModel: "ILCE-7M4",
      lens: "FE 24-70mm F2.8 GM II",
      iso: 100,
      shutterSpeed: "1/320",
      aperture: 5.6,
      focalLength: 35,
    },
    scene: "golden-alps",
  },
  {
    id: "demo-02-neon-shibuya",
    fileName: "DK_002_Neon_Shibuya.jpg",
    width: 800,
    height: 1200,
    fileSize: 5_112_880,
    format: "jpeg",
    capturedAt: "2026-09-14T21:18:04.000Z",
    exif: {
      cameraMake: "FUJIFILM",
      cameraModel: "X-T5",
      lens: "XF33mmF1.4 R LM WR",
      iso: 800,
      shutterSpeed: "1/125",
      aperture: 1.4,
      focalLength: 33,
    },
    scene: "neon-shibuya",
  },
  {
    id: "demo-03-pacific-dusk",
    fileName: "DK_003_Pacific_Dusk.jpg",
    width: 1280,
    height: 720,
    fileSize: 3_940_220,
    format: "jpeg",
    capturedAt: "2026-09-11T19:54:39.000Z",
    exif: {
      cameraMake: "Leica Camera AG",
      cameraModel: "LEICA Q3",
      lens: "SUMMILUX 1:1.7/28 ASPH.",
      iso: 100,
      shutterSpeed: "1/60",
      aperture: 4.0,
      focalLength: 28,
    },
    scene: "pacific-dusk",
  },
  {
    id: "demo-04-emerald-mist",
    fileName: "DK_004_Emerald_Mist.jpg",
    width: 1200,
    height: 800,
    fileSize: 6_215_900,
    format: "jpeg",
    capturedAt: "2026-09-06T06:28:51.000Z",
    exif: {
      cameraMake: "NIKON CORPORATION",
      cameraModel: "NIKON Z 8",
      lens: "NIKKOR Z 70-200mm f/2.8 VR S",
      iso: 250,
      shutterSpeed: "1/500",
      aperture: 2.8,
      focalLength: 135,
    },
    scene: "emerald-mist",
  },
  {
    id: "demo-05-atrium-geometry",
    fileName: "DK_005_Atrium_R50.CR3",
    width: 1000,
    height: 1000,
    fileSize: 28_420_000,
    format: "cr3",
    capturedAt: "2026-09-02T14:11:27.000Z",
    exif: {
      cameraMake: "Canon",
      cameraModel: "Canon EOS R50",
      lens: "RF-S18-45mm F4.5-6.3 IS STM",
      iso: 200,
      shutterSpeed: "1/500",
      aperture: 5.6,
      focalLength: 35,
      asShotKelvin: 5600,
    },
    scene: "atrium-geometry",
  },
  {
    id: "demo-06-studio-botanicals",
    fileName: "DK_006_Studio_Botanicals.jpg",
    width: 1200,
    height: 800,
    fileSize: 7_480_310,
    format: "jpeg",
    capturedAt: "2026-08-29T11:05:12.000Z",
    exif: {
      cameraMake: "Hasselblad",
      cameraModel: "X2D 100C",
      lens: "XCD 2,5/55V",
      iso: 64,
      shutterSpeed: "1/160",
      aperture: 2.5,
      focalLength: 55,
    },
    scene: "studio-botanicals",
  },
];

export function createDemoPhotoRecords(): PhotoRecord[] {
  const importedAt = new Date().toISOString();
  return DEMO_PHOTO_SPECS.map((spec) => ({
    id: spec.id,
    filePath: `demo://${spec.id}`,
    fileName: spec.fileName,
    folderPath: DEMO_FOLDER_NAME,
    width: spec.width,
    height: spec.height,
    fileSize: spec.fileSize,
    format: spec.format,
    capturedAt: spec.capturedAt,
    importedAt,
    rating: 0,
    flag: "none",
    colorLabel: "none",
    exif: { ...spec.exif },
    edits: createDefaultEditSettings(),
    isVirtualCopy: false,
    parentPhotoId: null,
    copyName: null,
    keywords: [],
  }));
}

function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function drawGoldenAlps(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): void {
  // Rich alpine twilight-to-golden-hour sky
  const sky = ctx.createLinearGradient(0, 0, 0, h * 0.68);
  sky.addColorStop(0, "#12213d");
  sky.addColorStop(0.32, "#2d4870");
  sky.addColorStop(0.62, "#b86b52");
  sky.addColorStop(0.84, "#eb9d56");
  sky.addColorStop(1, "#f9d68b");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);

  // Sun glow
  const sunX = w * 0.66;
  const sunY = h * 0.44;
  const sunGlow = ctx.createRadialGradient(
    sunX,
    sunY,
    w * 0.01,
    sunX,
    sunY,
    w * 0.34
  );
  sunGlow.addColorStop(0, "rgba(255, 250, 224, 0.96)");
  sunGlow.addColorStop(0.18, "rgba(255, 214, 130, 0.72)");
  sunGlow.addColorStop(0.55, "rgba(240, 128, 72, 0.25)");
  sunGlow.addColorStop(1, "rgba(240, 128, 72, 0)");
  ctx.fillStyle = sunGlow;
  ctx.fillRect(0, 0, w, h);

  // High wisps of clouds
  const rand = seededRandom(101);
  for (let i = 0; i < 14; i++) {
    const cx = rand() * w;
    const cy = h * (0.1 + rand() * 0.28);
    const rx = w * (0.08 + rand() * 0.14);
    const ry = h * (0.012 + rand() * 0.02);
    const cloudGrad = ctx.createLinearGradient(cx, cy - ry, cx, cy + ry);
    cloudGrad.addColorStop(0, "rgba(255, 224, 184, 0.42)");
    cloudGrad.addColorStop(1, "rgba(118, 74, 92, 0.12)");
    ctx.fillStyle = cloudGrad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Far mountain ridge
  const drawRidge = (
    peaks: Array<[number, number]>,
    topColor: string,
    bottomColor: string,
    snowHighlight?: string
  ) => {
    const grad = ctx.createLinearGradient(0, h * 0.28, 0, h * 0.85);
    grad.addColorStop(0, topColor);
    grad.addColorStop(1, bottomColor);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (const [px, py] of peaks) {
      ctx.lineTo(px * w, py * h);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fill();

    if (snowHighlight) {
      ctx.fillStyle = snowHighlight;
      for (let i = 1; i < peaks.length - 1; i++) {
        const [px, py] = peaks[i];
        const [nx, ny] = peaks[i + 1];
        if (py < peaks[i - 1][1] && py < ny) {
          ctx.beginPath();
          ctx.moveTo(px * w, py * h);
          ctx.lineTo((px + (nx - px) * 0.32) * w, (py + (ny - py) * 0.34) * h);
          ctx.lineTo((px + 0.015) * w, (py + 0.08) * h);
          ctx.closePath();
          ctx.fill();
        }
      }
    }
  };

  drawRidge(
    [
      [0, 0.54],
      [0.14, 0.42],
      [0.29, 0.51],
      [0.44, 0.35],
      [0.58, 0.48],
      [0.76, 0.39],
      [0.9, 0.49],
      [1, 0.44],
    ],
    "#5d5c78",
    "#2c3147",
    "rgba(255, 224, 180, 0.55)"
  );

  drawRidge(
    [
      [0, 0.62],
      [0.12, 0.49],
      [0.24, 0.57],
      [0.39, 0.44],
      [0.52, 0.59],
      [0.68, 0.47],
      [0.84, 0.58],
      [1, 0.51],
    ],
    "#323a4e",
    "#181e2c",
    "rgba(250, 186, 120, 0.45)"
  );

  // Alpine lake in foreground reflecting sky & sun
  const lakeTop = h * 0.66;
  const lakeGrad = ctx.createLinearGradient(0, lakeTop, 0, h);
  lakeGrad.addColorStop(0, "#5c4a5c");
  lakeGrad.addColorStop(0.3, "#3c4b69");
  lakeGrad.addColorStop(0.7, "#1e2e47");
  lakeGrad.addColorStop(1, "#101826");
  ctx.fillStyle = lakeGrad;
  ctx.fillRect(0, lakeTop, w, h - lakeTop);

  // Shimmering golden reflection path on water
  for (let i = 0; i < 42; i++) {
    const t = i / 42;
    const y = lakeTop + t * (h - lakeTop);
    const halfW = w * (0.04 + t * 0.14) * (0.6 + rand() * 0.8);
    ctx.fillStyle = `rgba(255, 198, 124, ${0.42 * (1 - t * 0.7)})`;
    ctx.fillRect(sunX - halfW, y, halfW * 2, Math.max(1.5, h * 0.004));
  }

  // Dark foreground pine silhouettes left & right
  ctx.fillStyle = "#0e1319";
  for (let i = 0; i < 24; i++) {
    const side = i < 13 ? 0 : 1;
    const tx = side === 0 ? rand() * w * 0.25 : w * (0.76 + rand() * 0.24);
    const treeH = h * (0.14 + rand() * 0.16);
    const baseY = h * (0.98 + rand() * 0.04);
    const treeW = treeH * 0.26;
    ctx.beginPath();
    ctx.moveTo(tx, baseY - treeH);
    ctx.lineTo(tx - treeW, baseY);
    ctx.lineTo(tx + treeW, baseY);
    ctx.closePath();
    ctx.fill();
  }
}

function drawNeonShibuya(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): void {
  // Deep indigo cyber night backdrop
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, "#0b0d1f");
  bg.addColorStop(0.5, "#191233");
  bg.addColorStop(1, "#091826");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const rand = seededRandom(202);

  // Urban building columns
  for (let i = 0; i < 12; i++) {
    const bx = (i / 12) * w;
    const bw = w * (0.09 + rand() * 0.08);
    const bh = h * (0.55 + rand() * 0.35);
    ctx.fillStyle = i % 2 === 0 ? "#121629" : "#18142e";
    ctx.fillRect(bx, h - bh, bw, bh);

    // Warm/cool apartment window grid
    for (let wy = h - bh + 20; wy < h * 0.75; wy += 24) {
      for (let wx = bx + 8; wx < bx + bw - 10; wx += 18) {
        if (rand() > 0.45) {
          ctx.fillStyle =
            rand() > 0.5
              ? "rgba(0, 224, 255, 0.35)"
              : "rgba(255, 110, 175, 0.32)";
          ctx.fillRect(wx, wy, 9, 13);
        }
      }
    }
  }

  // Vivid neon vertical signs (cyan, magenta, amber)
  const signs: Array<[number, number, number, number, string, string]> = [
    [0.08, 0.14, 0.11, 0.34, "#ff2a85", "#ff85c0"],
    [0.24, 0.22, 0.09, 0.28, "#00e5ff", "#a6f6ff"],
    [0.72, 0.11, 0.12, 0.36, "#ff9e2c", "#ffe0a3"],
    [0.86, 0.26, 0.09, 0.26, "#8c52ff", "#d4b8ff"],
  ];

  for (const [x, y, sw, sh, glow, core] of signs) {
    const gx = (x + sw / 2) * w;
    const gy = (y + sh / 2) * h;
    const aura = ctx.createRadialGradient(gx, gy, sw * w * 0.1, gx, gy, w * 0.32);
    aura.addColorStop(0, glow + "66");
    aura.addColorStop(1, glow + "00");
    ctx.fillStyle = aura;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = "#161124";
    ctx.fillRect(x * w, y * h, sw * w, sh * h);
    ctx.strokeStyle = glow;
    ctx.lineWidth = Math.max(2, w * 0.005);
    ctx.strokeRect(x * w, y * h, sw * w, sh * h);

    // Stylized neon glyphs inside sign
    ctx.fillStyle = core;
    for (let g = 0; g < 4; g++) {
      ctx.fillRect(
        (x + sw * 0.22) * w,
        (y + 0.04 + g * 0.068) * h,
        sw * 0.56 * w,
        h * 0.025
      );
    }
  }

  // Wet street reflections in bottom third
  const roadTop = h * 0.68;
  const roadGrad = ctx.createLinearGradient(0, roadTop, 0, h);
  roadGrad.addColorStop(0, "#121526");
  roadGrad.addColorStop(1, "#090a12");
  ctx.fillStyle = roadGrad;
  ctx.fillRect(0, roadTop, w, h - roadTop);

  // Streaked neon puddle reflections
  const colors = ["#ff2a85", "#00e5ff", "#ff9e2c", "#9d5cff"];
  for (let i = 0; i < 65; i++) {
    const rx = rand() * w;
    const ry = roadTop + rand() * (h - roadTop);
    const rw = w * (0.04 + rand() * 0.15);
    const col = colors[i % colors.length];
    ctx.fillStyle = col + "38";
    ctx.fillRect(rx - rw / 2, ry, rw, Math.max(2, h * 0.005));
  }

  // Foreground portrait silhouette with rim lighting (magenta left, cyan right)
  const cx = w * 0.5;
  const headY = h * 0.48;
  const headR = w * 0.12;
  const bodyGrad = ctx.createLinearGradient(cx - w * 0.24, headY, cx + w * 0.24, headY);
  bodyGrad.addColorStop(0, "#ff4d9a");
  bodyGrad.addColorStop(0.18, "#1c182c");
  bodyGrad.addColorStop(0.82, "#131c2b");
  bodyGrad.addColorStop(1, "#00e5ff");
  ctx.fillStyle = bodyGrad;

  // Shoulders & coat
  ctx.beginPath();
  ctx.moveTo(cx - w * 0.27, h);
  ctx.quadraticCurveTo(cx - w * 0.24, h * 0.62, cx - w * 0.08, h * 0.58);
  ctx.lineTo(cx + w * 0.08, h * 0.58);
  ctx.quadraticCurveTo(cx + w * 0.24, h * 0.62, cx + w * 0.27, h);
  ctx.closePath();
  ctx.fill();

  // Head silhouette with warm/cool rim
  ctx.beginPath();
  ctx.arc(cx, headY, headR, 0, Math.PI * 2);
  ctx.fill();

  // Bokeh orbs
  for (let i = 0; i < 28; i++) {
    const bx = rand() * w;
    const by = rand() * h * 0.82;
    const br = w * (0.015 + rand() * 0.04);
    const col = colors[i % colors.length];
    const bokeh = ctx.createRadialGradient(bx, by, 0, bx, by, br);
    bokeh.addColorStop(0, col + "66");
    bokeh.addColorStop(0.7, col + "22");
    bokeh.addColorStop(1, col + "00");
    ctx.fillStyle = bokeh;
    ctx.beginPath();
    ctx.arc(bx, by, br, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawPacificDusk(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): void {
  const horizon = h * 0.56;

  // Wide cinematic coastal sky
  const sky = ctx.createLinearGradient(0, 0, 0, horizon);
  sky.addColorStop(0, "#1c2d52");
  sky.addColorStop(0.38, "#4c4a73");
  sky.addColorStop(0.68, "#c7615e");
  sky.addColorStop(0.88, "#f0995b");
  sky.addColorStop(1, "#ffe3a3");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, horizon);

  // Setting sun on horizon
  const sunX = w * 0.42;
  const sunR = h * 0.085;
  const sunHalo = ctx.createRadialGradient(sunX, horizon, sunR * 0.2, sunX, horizon, w * 0.36);
  sunHalo.addColorStop(0, "rgba(255, 252, 232, 0.98)");
  sunHalo.addColorStop(0.2, "rgba(255, 200, 120, 0.65)");
  sunHalo.addColorStop(0.55, "rgba(220, 96, 84, 0.22)");
  sunHalo.addColorStop(1, "rgba(220, 96, 84, 0)");
  ctx.fillStyle = sunHalo;
  ctx.fillRect(0, 0, w, h);

  // Ocean plane
  const sea = ctx.createLinearGradient(0, horizon, 0, h);
  sea.addColorStop(0, "#755264");
  sea.addColorStop(0.25, "#374d6b");
  sea.addColorStop(0.65, "#19354d");
  sea.addColorStop(1, "#0d1f2e");
  ctx.fillStyle = sea;
  ctx.fillRect(0, horizon, w, h - horizon);

  // Sun reflection & turquoise rolling wave bands
  const rand = seededRandom(303);
  for (let i = 0; i < 60; i++) {
    const t = i / 60;
    const y = horizon + t * (h - horizon);
    const width = w * (0.05 + t * 0.22) * (0.6 + rand() * 0.6);
    ctx.fillStyle = `rgba(255, 210, 140, ${0.5 * (1 - t * 0.65)})`;
    ctx.fillRect(sunX - width / 2, y, width, Math.max(1.5, h * 0.004));
  }

  // Seafoam shore curves
  ctx.strokeStyle = "rgba(230, 244, 248, 0.42)";
  for (let i = 0; i < 5; i++) {
    const wy = h * (0.76 + i * 0.05);
    ctx.lineWidth = Math.max(1.5, h * 0.004);
    ctx.beginPath();
    ctx.moveTo(0, wy);
    for (let x = 0; x <= w; x += w / 16) {
      ctx.lineTo(x, wy + Math.sin(x * 0.015 + i * 1.4) * h * 0.012);
    }
    ctx.stroke();
  }

  // Dramatic sea stacks silhouetted on right
  ctx.fillStyle = "#161b26";
  ctx.beginPath();
  ctx.moveTo(w * 0.72, horizon + h * 0.12);
  ctx.lineTo(w * 0.76, horizon - h * 0.14);
  ctx.lineTo(w * 0.82, horizon - h * 0.09);
  ctx.lineTo(w * 0.87, horizon + h * 0.12);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(w * 0.85, horizon + h * 0.16);
  ctx.lineTo(w * 0.91, horizon - h * 0.22);
  ctx.lineTo(w * 1.0, horizon - h * 0.16);
  ctx.lineTo(w * 1.0, horizon + h * 0.24);
  ctx.closePath();
  ctx.fill();
}

function drawEmeraldMist(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): void {
  // Misty morning sky and canopy light
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, "#b8cec8");
  bg.addColorStop(0.35, "#7ea398");
  bg.addColorStop(0.7, "#2b5245");
  bg.addColorStop(1, "#12241d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Diagonal volumetric morning sunbeams
  ctx.save();
  for (let i = 0; i < 6; i++) {
    const x0 = w * (0.18 + i * 0.12);
    const beam = ctx.createLinearGradient(x0, 0, x0 + w * 0.15, h * 0.85);
    beam.addColorStop(0, "rgba(240, 250, 232, 0.28)");
    beam.addColorStop(0.6, "rgba(215, 240, 224, 0.09)");
    beam.addColorStop(1, "rgba(215, 240, 224, 0)");
    ctx.fillStyle = beam;
    ctx.beginPath();
    ctx.moveTo(x0, 0);
    ctx.lineTo(x0 + w * 0.07, 0);
    ctx.lineTo(x0 + w * 0.25, h);
    ctx.lineTo(x0 + w * 0.13, h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  const rand = seededRandom(404);
  // 4 layered depth planes of pine forest with atmospheric mist between layers
  const layers = [
    { color: "#4d7066", count: 28, minH: 0.34, maxH: 0.56, mist: "rgba(195, 218, 210, 0.36)" },
    { color: "#325448", count: 24, minH: 0.42, maxH: 0.68, mist: "rgba(170, 200, 190, 0.26)" },
    { color: "#1d382e", count: 18, minH: 0.52, maxH: 0.82, mist: "rgba(140, 178, 166, 0.16)" },
    { color: "#0e1f18", count: 12, minH: 0.62, maxH: 0.94, mist: null },
  ];

  for (const layer of layers) {
    ctx.fillStyle = layer.color;
    for (let i = 0; i < layer.count; i++) {
      const tx = rand() * w;
      const th = h * (layer.minH + rand() * (layer.maxH - layer.minH));
      const tw = th * 0.17;
      // Trunk
      ctx.fillRect(tx - tw * 0.09, h - th * 0.8, tw * 0.18, th * 0.8);
      // Pine tiers
      for (let tier = 0; tier < 4; tier++) {
        const tierTop = h - th + tier * th * 0.16;
        const tierBottom = tierTop + th * 0.28;
        const tierW = tw * (0.45 + tier * 0.22);
        ctx.beginPath();
        ctx.moveTo(tx, tierTop);
        ctx.lineTo(tx - tierW, tierBottom);
        ctx.lineTo(tx + tierW, tierBottom);
        ctx.closePath();
        ctx.fill();
      }
    }

    if (layer.mist) {
      const mistGrad = ctx.createLinearGradient(0, h * 0.35, 0, h);
      mistGrad.addColorStop(0, "rgba(200, 224, 215, 0)");
      mistGrad.addColorStop(0.55, layer.mist);
      mistGrad.addColorStop(1, "rgba(20, 42, 34, 0)");
      ctx.fillStyle = mistGrad;
      ctx.fillRect(0, h * 0.3, w, h * 0.7);
    }
  }
}

function drawAtriumGeometry(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): void {
  // Bright architectural sky & sunlit concrete atrium
  const sky = ctx.createLinearGradient(0, 0, w, h);
  sky.addColorStop(0, "#2f5f9e");
  sky.addColorStop(0.45, "#6b9bd2");
  sky.addColorStop(1, "#dce8f5");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);

  // Left sunlit limestone wall
  const leftWall = ctx.createLinearGradient(0, 0, w * 0.55, h);
  leftWall.addColorStop(0, "#ede6dc");
  leftWall.addColorStop(0.6, "#cfc4b6");
  leftWall.addColorStop(1, "#9c9184");
  ctx.fillStyle = leftWall;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(w * 0.44, h * 0.22);
  ctx.lineTo(w * 0.44, h * 0.88);
  ctx.lineTo(0, h);
  ctx.closePath();
  ctx.fill();

  // Right shadow-side concrete wall
  const rightWall = ctx.createLinearGradient(w * 0.56, 0, w, h);
  rightWall.addColorStop(0, "#464c56");
  rightWall.addColorStop(0.5, "#2f353e");
  rightWall.addColorStop(1, "#1a1e24");
  ctx.fillStyle = rightWall;
  ctx.beginPath();
  ctx.moveTo(w, 0);
  ctx.lineTo(w * 0.58, h * 0.22);
  ctx.lineTo(w * 0.58, h * 0.88);
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fill();

  // Warm terracotta accent bridge & arches
  ctx.fillStyle = "#c96846";
  ctx.fillRect(w * 0.44, h * 0.48, w * 0.14, h * 0.08);
  ctx.fillStyle = "#8a422b";
  ctx.fillRect(w * 0.44, h * 0.54, w * 0.14, h * 0.025);

  // Deep dramatic diagonal sunlight shaft across courtyard floor
  const floor = ctx.createLinearGradient(0, h * 0.82, 0, h);
  floor.addColorStop(0, "#3d3f45");
  floor.addColorStop(1, "#1e2024");
  ctx.fillStyle = floor;
  ctx.beginPath();
  ctx.moveTo(0, h);
  ctx.lineTo(w * 0.44, h * 0.88);
  ctx.lineTo(w * 0.58, h * 0.88);
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fill();

  // Sunlight trapezoid on floor and left wall
  ctx.fillStyle = "rgba(255, 245, 224, 0.55)";
  ctx.beginPath();
  ctx.moveTo(w * 0.06, h * 0.12);
  ctx.lineTo(w * 0.44, h * 0.34);
  ctx.lineTo(w * 0.44, h * 0.62);
  ctx.lineTo(w * 0.06, h * 0.46);
  ctx.closePath();
  ctx.fill();

  // Architectural louvered shadows
  ctx.fillStyle = "rgba(22, 26, 34, 0.42)";
  for (let i = 0; i < 8; i++) {
    const y0 = h * (0.14 + i * 0.055);
    ctx.beginPath();
    ctx.moveTo(0, y0);
    ctx.lineTo(w * 0.44, y0 + h * 0.15);
    ctx.lineTo(w * 0.44, y0 + h * 0.172);
    ctx.lineTo(0, y0 + h * 0.022);
    ctx.closePath();
    ctx.fill();
  }

  // Recessed modern windows on right shadowed facade
  for (let row = 0; row < 4; row++) {
    const wy = h * (0.28 + row * 0.135);
    ctx.fillStyle = row % 2 === 0 ? "#8db3d9" : "#242a33";
    ctx.beginPath();
    ctx.moveTo(w * 0.64, wy);
    ctx.lineTo(w * 0.9, wy - h * 0.045);
    ctx.lineTo(w * 0.9, wy + h * 0.04);
    ctx.lineTo(w * 0.64, wy + h * 0.075);
    ctx.closePath();
    ctx.fill();
  }
}

function drawStudioBotanicals(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): void {
  // Warm editorial studio backdrop with directional key light
  const wall = ctx.createRadialGradient(
    w * 0.32,
    h * 0.28,
    w * 0.05,
    w * 0.5,
    h * 0.5,
    w * 0.75
  );
  wall.addColorStop(0, "#706052");
  wall.addColorStop(0.45, "#423932");
  wall.addColorStop(1, "#1b1715");
  ctx.fillStyle = wall;
  ctx.fillRect(0, 0, w, h);

  // Walnut tabletop
  const tableY = h * 0.72;
  const table = ctx.createLinearGradient(0, tableY, 0, h);
  table.addColorStop(0, "#3b2c23");
  table.addColorStop(0.45, "#281d17");
  table.addColorStop(1, "#140f0c");
  ctx.fillStyle = table;
  ctx.fillRect(0, tableY, w, h - tableY);

  // Soft cast shadow on table
  const shadow = ctx.createRadialGradient(
    w * 0.56,
    tableY + h * 0.07,
    w * 0.02,
    w * 0.56,
    tableY + h * 0.07,
    w * 0.24
  );
  shadow.addColorStop(0, "rgba(8, 5, 4, 0.85)");
  shadow.addColorStop(1, "rgba(8, 5, 4, 0)");
  ctx.fillStyle = shadow;
  ctx.beginPath();
  ctx.ellipse(w * 0.56, tableY + h * 0.07, w * 0.24, h * 0.06, 0, 0, Math.PI * 2);
  ctx.fill();

  // Botanical stems & lush foliage behind vase
  const drawLeaf = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rot: number,
    color: string
  ) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  // Stems
  ctx.strokeStyle = "#3c5e42";
  ctx.lineWidth = Math.max(3, w * 0.004);
  const stemPaths: Array<[number, number, number, number]> = [
    [0.47, 0.45, 0.34, 0.16],
    [0.49, 0.45, 0.46, 0.11],
    [0.51, 0.45, 0.62, 0.18],
    [0.52, 0.45, 0.67, 0.31],
  ];
  for (const [x1, y1, x2, y2] of stemPaths) {
    ctx.beginPath();
    ctx.moveTo(x1 * w, y1 * h);
    ctx.quadraticCurveTo(((x1 + x2) / 2) * w, (y1 - 0.12) * h, x2 * w, y2 * h);
    ctx.stroke();
  }

  // Deep eucalyptus and olive leaves
  drawLeaf(w * 0.37, h * 0.25, w * 0.045, h * 0.025, -0.5, "#467d57");
  drawLeaf(w * 0.42, h * 0.32, w * 0.048, h * 0.026, -0.3, "#366647");
  drawLeaf(w * 0.56, h * 0.28, w * 0.05, h * 0.028, 0.45, "#4d875f");
  drawLeaf(w * 0.63, h * 0.35, w * 0.045, h * 0.024, 0.7, "#2f593e");

  // Vibrant blooms (coral, marigold, cream)
  const blooms: Array<[number, number, number, string, string]> = [
    [0.34, 0.16, 0.048, "#e35a4b", "#ffd2a6"],
    [0.46, 0.12, 0.056, "#f2a93b", "#fff1c7"],
    [0.62, 0.19, 0.05, "#d64968", "#ffc2d1"],
    [0.54, 0.24, 0.044, "#f5ede1", "#d6a456"],
  ];
  for (const [bx, by, br, petal, center] of blooms) {
    const x = bx * w;
    const y = by * h;
    const r = br * w;
    for (let p = 0; p < 7; p++) {
      const ang = (p / 7) * Math.PI * 2;
      ctx.fillStyle = petal;
      ctx.beginPath();
      ctx.arc(x + Math.cos(ang) * r * 0.45, y + Math.sin(ang) * r * 0.45, r * 0.55, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = center;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.35, 0, Math.PI * 2);
    ctx.fill();
  }

  // Handcrafted ceramic matte cream vase with specular highlight
  const vx = w * 0.5;
  const vaseGrad = ctx.createLinearGradient(vx - w * 0.11, 0, vx + w * 0.11, 0);
  vaseGrad.addColorStop(0, "#f5efe6");
  vaseGrad.addColorStop(0.28, "#e6d8c5");
  vaseGrad.addColorStop(0.68, "#a6937e");
  vaseGrad.addColorStop(1, "#5c4f43");
  ctx.fillStyle = vaseGrad;
  ctx.beginPath();
  ctx.moveTo(vx - w * 0.045, h * 0.42);
  ctx.lineTo(vx + w * 0.045, h * 0.42);
  ctx.bezierCurveTo(vx + w * 0.12, h * 0.52, vx + w * 0.12, h * 0.68, vx + w * 0.06, h * 0.77);
  ctx.lineTo(vx - w * 0.06, h * 0.77);
  ctx.bezierCurveTo(vx - w * 0.12, h * 0.68, vx - w * 0.12, h * 0.52, vx - w * 0.045, h * 0.42);
  ctx.closePath();
  ctx.fill();

  // Warm citrus fruit on left of tabletop
  const ox = w * 0.32;
  const oy = h * 0.75;
  const or = w * 0.045;
  const orangeGrad = ctx.createRadialGradient(ox - or * 0.35, oy - or * 0.35, or * 0.1, ox, oy, or);
  orangeGrad.addColorStop(0, "#ffbe5c");
  orangeGrad.addColorStop(0.55, "#e06d24");
  orangeGrad.addColorStop(1, "#7a2c0c");
  ctx.fillStyle = orangeGrad;
  ctx.beginPath();
  ctx.arc(ox, oy, or, 0, Math.PI * 2);
  ctx.fill();
}

function drawScene(
  ctx: CanvasRenderingContext2D,
  scene: DemoPhotoSpec["scene"],
  w: number,
  h: number
): void {
  switch (scene) {
    case "golden-alps":
      drawGoldenAlps(ctx, w, h);
      break;
    case "neon-shibuya":
      drawNeonShibuya(ctx, w, h);
      break;
    case "pacific-dusk":
      drawPacificDusk(ctx, w, h);
      break;
    case "emerald-mist":
      drawEmeraldMist(ctx, w, h);
      break;
    case "atrium-geometry":
      drawAtriumGeometry(ctx, w, h);
      break;
    case "studio-botanicals":
      drawStudioBotanicals(ctx, w, h);
      break;
  }
}

const imageCache = new Map<string, ImageDataResponse>();

function makeFallbackSvgDataUrl(spec: DemoPhotoSpec, w: number, h: number): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#334455"/><text x="50%" y="50%" fill="#eee" text-anchor="middle">${spec.fileName}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function renderDemoImage(
  photoId: string,
  kind: "thumbnail" | "preview"
): ImageDataResponse {
  const cacheKey = `${photoId}:${kind}`;
  const cached = imageCache.get(cacheKey);
  if (cached) return cached;

  const spec =
    DEMO_PHOTO_SPECS.find((s) => s.id === photoId) ?? DEMO_PHOTO_SPECS[0];

  const maxEdge = kind === "thumbnail" ? 400 : Math.max(spec.width, spec.height);
  const scale = Math.min(1, maxEdge / Math.max(spec.width, spec.height));
  const width = Math.max(1, Math.round(spec.width * scale));
  const height = Math.max(1, Math.round(spec.height * scale));

  let dataUrl: string;
  let mimeType = "image/jpeg";

  const isJsdom =
    typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);

  if (typeof document !== "undefined" && !isJsdom) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      drawScene(ctx, spec.scene, width, height);
      const quality = kind === "thumbnail" ? 0.84 : 0.92;
      dataUrl = canvas.toDataURL("image/jpeg", quality);
    } else {
      mimeType = "image/svg+xml";
      dataUrl = makeFallbackSvgDataUrl(spec, width, height);
    }
  } else {
    mimeType = "image/svg+xml";
    dataUrl = makeFallbackSvgDataUrl(spec, width, height);
  }

  const response: ImageDataResponse = {
    photoId: spec.id,
    width,
    height,
    mimeType,
    dataUrl,
  };
  imageCache.set(cacheKey, response);
  return response;
}
