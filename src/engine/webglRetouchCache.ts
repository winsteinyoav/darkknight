import { EditSettings, SpotRemoval } from "../types/darkknight";
import { applyContentAwareFillRgba } from "./retouchFill";
import { ResizeSurfaceState, ensureResizeSurface2d } from "./webglCpuFallback";

/**
 * Maximum working pixel area for a single local-ROI PatchMatch canvas (2048x2048 = 16 MB RGBA).
 * Prevents allocating a full 54 MP (9000x6000 = 216 MB) 2D canvas on desktop or crashing iOS Safari's
 * 16.7 MP hard canvas ceiling when solving `mode === "remove"` spots.
 */
export const MAX_RETOUCH_ROI_PIXELS = 4_194_304;

export interface RemoveSpotRoiPx {
  rx0: number;
  ry0: number;
  rw: number;
  rh: number;
  workW: number;
  workH: number;
}

export interface RemoveSpotRoiCluster {
  roi: RemoveSpotRoiPx;
  spots: SpotRemoval[];
}

interface CachedSolvedRoi {
  roi: RemoveSpotRoiPx;
  canvas: HTMLCanvasElement;
}

function getSourceNaturalDimensions(
  src: TexImageSource,
  fallbackW: number,
  fallbackH: number
): { width: number; height: number } {
  const s = src as {
    naturalWidth?: number;
    naturalHeight?: number;
    videoWidth?: number;
    videoHeight?: number;
    width?: number;
    height?: number;
  };
  const w = s.naturalWidth || s.videoWidth || s.width || fallbackW;
  const h = s.naturalHeight || s.videoHeight || s.height || fallbackH;
  return {
    width: Math.max(1, w),
    height: Math.max(1, h),
  };
}

function computeCappedWorkingSize(rw: number, rh: number): { workW: number; workH: number } {
  const area = rw * rh;
  if (area <= MAX_RETOUCH_ROI_PIXELS) {
    return { workW: rw, workH: rh };
  }
  const scale = Math.sqrt(MAX_RETOUCH_ROI_PIXELS / area);
  return {
    workW: Math.max(8, Math.min(rw, Math.floor(rw * scale))),
    workH: Math.max(8, Math.min(rh, Math.floor(rh * scale))),
  };
}

/**
 * Computes the tight local pixel ROI `[rx0, ry0, rw, rh]` around a `mode === "remove"` spot
 * (circular or freehand polyline `spot.points`) with a generous PatchMatch search margin
 * (`>= 4x radius` or `256px` min margin, clamped to image bounds) and capped working dimensions.
 */
export function computeRemoveSpotRoiPx(
  imageWidth: number,
  imageHeight: number,
  spot: SpotRemoval
): RemoveSpotRoiPx | null {
  if (
    imageWidth < 8 ||
    imageHeight < 8 ||
    !Number.isFinite(spot.radius) ||
    spot.radius <= 0 ||
    !Number.isFinite(spot.targetX) ||
    !Number.isFinite(spot.targetY)
  ) {
    return null;
  }

  const aspect = imageWidth / Math.max(imageHeight, 1);
  const ru = spot.radius / Math.max(aspect, 1e-4);

  let minU = spot.targetX;
  let maxU = spot.targetX;
  let minV = spot.targetY;
  let maxV = spot.targetY;
  if (Array.isArray(spot.points) && spot.points.length > 0) {
    minU = 1;
    maxU = 0;
    minV = 1;
    maxV = 0;
    for (const [pu, pv] of spot.points) {
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
  }

  const radiusPxX = ru * imageWidth;
  const radiusPxY = spot.radius * imageHeight;
  const minMargin = Math.min(
    256,
    Math.max(32, Math.ceil(Math.min(imageWidth, imageHeight) * 0.08))
  );
  const padPxX = Math.max(Math.ceil(radiusPxX * 4), minMargin, 16);
  const padPxY = Math.max(Math.ceil(radiusPxY * 4), minMargin, 16);

  const rx0 = Math.max(0, Math.min(imageWidth - 1, Math.floor(minU * imageWidth) - padPxX));
  const rx1 = Math.max(rx0 + 1, Math.min(imageWidth, Math.ceil(maxU * imageWidth) + padPxX));
  const ry0 = Math.max(0, Math.min(imageHeight - 1, Math.floor(minV * imageHeight) - padPxY));
  const ry1 = Math.max(ry0 + 1, Math.min(imageHeight, Math.ceil(maxV * imageHeight) + padPxY));

  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  if (rw < 8 || rh < 8) return null;

  const { workW, workH } = computeCappedWorkingSize(rw, rh);
  return { rx0, ry0, rw, rh, workW, workH };
}

/**
 * Merges overlapping local ROIs into disjoint clusters so overlapping `mode === "remove"` spots
 * execute sequentially in one combined ROI while distant spots stay tiny independent ROIs.
 */
export function mergeOverlappingRemoveSpotRois(
  imageWidth: number,
  imageHeight: number,
  removeSpots: readonly SpotRemoval[]
): RemoveSpotRoiCluster[] {
  const clusters: Array<{ rx0: number; ry0: number; rx1: number; ry1: number; spots: SpotRemoval[] }> = [];

  for (const spot of removeSpots) {
    const roi = computeRemoveSpotRoiPx(imageWidth, imageHeight, spot);
    if (!roi) continue;
    let cur = {
      rx0: roi.rx0,
      ry0: roi.ry0,
      rx1: roi.rx0 + roi.rw,
      ry1: roi.ry0 + roi.rh,
      spots: [spot],
    };

    // Transitive merge with any existing overlapping cluster
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < clusters.length; i++) {
        const other = clusters[i];
        const overlaps =
          cur.rx0 < other.rx1 &&
          cur.rx1 > other.rx0 &&
          cur.ry0 < other.ry1 &&
          cur.ry1 > other.ry0;
        if (overlaps) {
          cur = {
            rx0: Math.min(cur.rx0, other.rx0),
            ry0: Math.min(cur.ry0, other.ry0),
            rx1: Math.max(cur.rx1, other.rx1),
            ry1: Math.max(cur.ry1, other.ry1),
            spots: [...other.spots, ...cur.spots],
          };
          clusters.splice(i, 1);
          merged = true;
          break;
        }
      }
    }
    clusters.push(cur);
  }

  return clusters.map((c) => {
    const rw = c.rx1 - c.rx0;
    const rh = c.ry1 - c.ry0;
    const { workW, workH } = computeCappedWorkingSize(rw, rh);
    return {
      roi: { rx0: c.rx0, ry0: c.ry0, rw, rh, workW, workH },
      spots: c.spots,
    };
  });
}

/**
 * Remaps a full-image normalized `SpotRemoval` into the local `[0, 1] x [0, 1]` UV coordinates
 * of an ROI `[rx0, ry0, rw, rh]`, preserving exact pixel radius, aspect ratio, feather falloff,
 * and polyline vertex positions.
 */
export function remapSpotToRoi(
  spot: SpotRemoval,
  imageWidth: number,
  imageHeight: number,
  roi: { rx0: number; ry0: number; rw: number; rh: number }
): SpotRemoval {
  const safeRw = Math.max(1, roi.rw);
  const safeRh = Math.max(1, roi.rh);
  const remapped: SpotRemoval = {
    ...spot,
    targetX: (spot.targetX * imageWidth - roi.rx0) / safeRw,
    targetY: (spot.targetY * imageHeight - roi.ry0) / safeRh,
    sourceX: (spot.sourceX * imageWidth - roi.rx0) / safeRw,
    sourceY: (spot.sourceY * imageHeight - roi.ry0) / safeRh,
    radius: spot.radius * (imageHeight / safeRh),
  };
  if (Array.isArray(spot.points) && spot.points.length > 0) {
    remapped.points = spot.points.map(([pu, pv]) => [
      (pu * imageWidth - roi.rx0) / safeRw,
      (pv * imageHeight - roi.ry0) / safeRh,
    ]);
  }
  return remapped;
}

/**
 * Pure-RGBA local-ROI PatchMatch runner: extracts strictly the local ROI pixels (never copying
 * the full image), solves PatchMatch in local coordinates, and writes back only the local ROI.
 */
export function applyLocalRoiRemoveSpotsToRgba(
  fullRgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  removeSpots: readonly SpotRemoval[]
): { clusters: RemoveSpotRoiCluster[]; peakRoiPixels: number } {
  const clusters = mergeOverlappingRemoveSpotRois(imageWidth, imageHeight, removeSpots);
  let peakRoiPixels = 0;
  if (
    imageWidth < 8 ||
    imageHeight < 8 ||
    fullRgba.length < imageWidth * imageHeight * 4 ||
    clusters.length === 0
  ) {
    return { clusters, peakRoiPixels };
  }

  for (const cluster of clusters) {
    const { rx0, ry0, rw, rh } = cluster.roi;
    peakRoiPixels = Math.max(peakRoiPixels, rw * rh);
    const roiBuf = new Uint8ClampedArray(rw * rh * 4);
    const rowBytes = rw * 4;
    for (let y = 0; y < rh; y++) {
      const srcOff = ((ry0 + y) * imageWidth + rx0) * 4;
      roiBuf.set(fullRgba.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
    }
    for (const spot of cluster.spots) {
      const localSpot = remapSpotToRoi(spot, imageWidth, imageHeight, cluster.roi);
      applyContentAwareFillRgba(roiBuf, rw, rh, localSpot);
    }
    for (let y = 0; y < rh; y++) {
      const dstOff = ((ry0 + y) * imageWidth + rx0) * 4;
      fullRgba.set(roiBuf.subarray(y * rowBytes, (y + 1) * rowBytes), dstOff);
    }
  }

  return { clusters, peakRoiPixels };
}

/**
 * Sprint v0.57.0 + Sprint Q5 (v0.80.3) — Local-ROI Pre-Composited PatchMatch Retouch Cache.
 *
 * Solves `mode === "remove"` spots (both circular and freehand `spot.points` polylines)
 * strictly inside tight local ROI canvases (`<= 16 MB` even on 54 MP 9000x6000 images, never
 * allocating a 216 MB full-image 2D canvas), caches the solved ROI patches per mutation, and
 * either uploads them via `gl.texSubImage2D` or composites them directly onto tiled source slices.
 */
export class WebglRetouchCache {
  private lastKey = "";
  private lastCleanSource: TexImageSource | null = null;
  private lastWidth = 0;
  private lastHeight = 0;
  private surface: ResizeSurfaceState = { canvas: null, ctx: null };
  private cachedRois: CachedSolvedRoi[] = [];
  private dirtyRois: RemoveSpotRoiPx[] = [];
  private isPrebakedOnGpu = false;

  private releaseCachedRois(): void {
    for (const item of this.cachedRois) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
    this.cachedRois = [];
  }

  public invalidate(): void {
    this.lastKey = "";
    this.lastCleanSource = null;
    this.lastWidth = 0;
    this.lastHeight = 0;
    this.isPrebakedOnGpu = false;
    this.dirtyRois = [];
    this.releaseCachedRois();
  }

  public dispose(): void {
    this.invalidate();
    if (this.surface.canvas) {
      this.surface.canvas.width = 0;
      this.surface.canvas.height = 0;
    }
    this.surface.canvas = null;
    this.surface.ctx = null;
  }

  public hasPrebakedOnGpu(): boolean {
    return this.isPrebakedOnGpu;
  }

  public getCachedRoiPixelCount(): number {
    let total = 0;
    for (const item of this.cachedRois) {
      total += item.roi.workW * item.roi.workH;
    }
    return total;
  }

  private computeRemoveSpotsKey(
    sourceVersion: number,
    imageWidth: number,
    imageHeight: number,
    removeSpots: readonly SpotRemoval[]
  ): string {
    if (removeSpots.length === 0) return "";
    let key = `v${sourceVersion}@${imageWidth}x${imageHeight}|`;
    for (const s of removeSpots) {
      key += `${s.id}:${s.targetX.toFixed(4)},${s.targetY.toFixed(4)},${s.radius.toFixed(4)},${s.feather},${s.opacity},${s.seed ?? 0}`;
      if (Array.isArray(s.points) && s.points.length > 0) {
        key += "[";
        for (const [px, py] of s.points) {
          key += `${px.toFixed(3)},${py.toFixed(3)};`;
        }
        key += "]";
      }
      key += "|";
    }
    return key;
  }

  private uploadCleanRectToTexture(
    gl: WebGL2RenderingContext,
    sourceTexture: WebGLTexture,
    cleanSource: TexImageSource,
    imageWidth: number,
    imageHeight: number,
    roi: RemoveSpotRoiPx
  ): void {
    const { width: natW, height: natH } = getSourceNaturalDimensions(
      cleanSource,
      imageWidth,
      imageHeight
    );
    const maxStripH = Math.max(1, Math.min(roi.rh, Math.floor(MAX_RETOUCH_ROI_PIXELS / Math.max(1, roi.rw))));
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    for (let yOff = 0; yOff < roi.rh; yOff += maxStripH) {
      const stripH = Math.min(maxStripH, roi.rh - yOff);
      const surf = ensureResizeSurface2d(this.surface, roi.rw, stripH);
      if (!surf) return;
      surf.ctx.clearRect(0, 0, roi.rw, stripH);
      surf.ctx.imageSmoothingEnabled = true;
      surf.ctx.imageSmoothingQuality = "high";
      const srcX = (roi.rx0 / imageWidth) * natW;
      const srcY = ((roi.ry0 + yOff) / imageHeight) * natH;
      const srcW = (roi.rw / imageWidth) * natW;
      const srcH = (stripH / imageHeight) * natH;
      surf.ctx.drawImage(cleanSource as CanvasImageSource, srcX, srcY, srcW, srcH, 0, 0, roi.rw, stripH);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        roi.rx0,
        roi.ry0 + yOff,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        surf.canvas
      );
    }
  }

  private uploadSolvedRoiToTexture(
    gl: WebGL2RenderingContext,
    sourceTexture: WebGLTexture,
    solved: CachedSolvedRoi
  ): void {
    const { roi, canvas } = solved;
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (roi.workW === roi.rw && roi.workH === roi.rh) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        roi.rx0,
        roi.ry0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        canvas
      );
      return;
    }
    const maxStripH = Math.max(1, Math.min(roi.rh, Math.floor(MAX_RETOUCH_ROI_PIXELS / Math.max(1, roi.rw))));
    for (let yOff = 0; yOff < roi.rh; yOff += maxStripH) {
      const stripH = Math.min(maxStripH, roi.rh - yOff);
      const surf = ensureResizeSurface2d(this.surface, roi.rw, stripH);
      if (!surf) return;
      surf.ctx.clearRect(0, 0, roi.rw, stripH);
      surf.ctx.imageSmoothingEnabled = true;
      surf.ctx.imageSmoothingQuality = "high";
      const sy = (yOff / roi.rh) * roi.workH;
      const sh = (stripH / roi.rh) * roi.workH;
      surf.ctx.drawImage(canvas, 0, sy, roi.workW, sh, 0, 0, roi.rw, stripH);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        roi.rx0,
        roi.ry0 + yOff,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        surf.canvas
      );
    }
  }

  /**
   * Solves and caches local-ROI PatchMatch canvases for all `mode === "remove"` spots at
   * `(imageWidth, imageHeight)` without ever allocating a full-image 2D canvas.
   *
   * Returns `true` if all `remove` spots were pre-solved into local ROIs (or none exist),
   * or `false` if canvas readback is restricted and GLSL fallback should be used.
   */
  public prepareRemoveSpotRois(
    cleanSource: TexImageSource | null,
    imageWidth: number,
    imageHeight: number,
    sourceVersion: number,
    edits: EditSettings,
    showBefore = false
  ): boolean {
    if (!cleanSource || imageWidth <= 0 || imageHeight <= 0) {
      return false;
    }
    const removeSpots = showBefore
      ? []
      : edits.spots.filter((s) => s.mode === "remove");
    if (removeSpots.length === 0) {
      this.releaseCachedRois();
      this.lastKey = "";
      return true;
    }

    const nextKey = this.computeRemoveSpotsKey(sourceVersion, imageWidth, imageHeight, removeSpots);
    if (
      this.cachedRois.length > 0 &&
      nextKey === this.lastKey &&
      cleanSource === this.lastCleanSource &&
      this.lastWidth === imageWidth &&
      this.lastHeight === imageHeight
    ) {
      return true;
    }

    if (typeof document === "undefined") {
      return false;
    }

    const clusters = mergeOverlappingRemoveSpotRois(imageWidth, imageHeight, removeSpots);
    if (clusters.length === 0) {
      this.releaseCachedRois();
      this.lastKey = nextKey;
      this.lastCleanSource = cleanSource;
      this.lastWidth = imageWidth;
      this.lastHeight = imageHeight;
      return true;
    }

    const { width: natW, height: natH } = getSourceNaturalDimensions(
      cleanSource,
      imageWidth,
      imageHeight
    );
    const nextSolved: CachedSolvedRoi[] = [];
    try {
      for (const cluster of clusters) {
        const { roi, spots } = cluster;
        const roiCanvas = document.createElement("canvas");
        roiCanvas.width = roi.workW;
        roiCanvas.height = roi.workH;
        const roiCtx = roiCanvas.getContext("2d", { willReadFrequently: true });
        if (!roiCtx) {
          for (const item of nextSolved) {
            item.canvas.width = 0;
            item.canvas.height = 0;
          }
          return false;
        }
        roiCtx.clearRect(0, 0, roi.workW, roi.workH);
        roiCtx.imageSmoothingEnabled = true;
        roiCtx.imageSmoothingQuality = "high";
        const srcX = (roi.rx0 / imageWidth) * natW;
        const srcY = (roi.ry0 / imageHeight) * natH;
        const srcW = (roi.rw / imageWidth) * natW;
        const srcH = (roi.rh / imageHeight) * natH;
        roiCtx.drawImage(
          cleanSource as CanvasImageSource,
          srcX,
          srcY,
          srcW,
          srcH,
          0,
          0,
          roi.workW,
          roi.workH
        );
        const imgData = roiCtx.getImageData(0, 0, roi.workW, roi.workH);
        for (const spot of spots) {
          const localSpot = remapSpotToRoi(spot, imageWidth, imageHeight, roi);
          applyContentAwareFillRgba(imgData.data, roi.workW, roi.workH, localSpot);
        }
        roiCtx.putImageData(imgData, 0, 0);
        nextSolved.push({ roi, canvas: roiCanvas });
      }
      this.releaseCachedRois();
      this.cachedRois = nextSolved;
      this.lastKey = nextKey;
      this.lastCleanSource = cleanSource;
      this.lastWidth = imageWidth;
      this.lastHeight = imageHeight;
      return true;
    } catch {
      for (const item of nextSolved) {
        item.canvas.width = 0;
        item.canvas.height = 0;
      }
      return false;
    }
  }

  /**
   * Composites any cached PatchMatch local ROIs that intersect a tiled source slice
   * `[sliceX, sliceY, sliceW, sliceH]` drawn at `(drawW, drawH)` onto `ctx`.
   * Guarantees zero cross-tile seams because every ROI is solved once in full-source space.
   */
  public compositePreparedRoisOntoSlice(
    ctx: CanvasRenderingContext2D,
    sliceX: number,
    sliceY: number,
    sliceW: number,
    sliceH: number,
    drawW: number,
    drawH: number
  ): void {
    if (this.cachedRois.length === 0 || sliceW <= 0 || sliceH <= 0 || drawW <= 0 || drawH <= 0) {
      return;
    }
    const sliceRight = sliceX + sliceW;
    const sliceBottom = sliceY + sliceH;
    for (const { roi, canvas } of this.cachedRois) {
      const ix0 = Math.max(sliceX, roi.rx0);
      const iy0 = Math.max(sliceY, roi.ry0);
      const ix1 = Math.min(sliceRight, roi.rx0 + roi.rw);
      const iy1 = Math.min(sliceBottom, roi.ry0 + roi.rh);
      if (ix1 <= ix0 || iy1 <= iy0) continue;

      const sx = ((ix0 - roi.rx0) / roi.rw) * roi.workW;
      const sy = ((iy0 - roi.ry0) / roi.rh) * roi.workH;
      const sw = ((ix1 - ix0) / roi.rw) * roi.workW;
      const sh = ((iy1 - iy0) / roi.rh) * roi.workH;
      const dx = ((ix0 - sliceX) / sliceW) * drawW;
      const dy = ((iy0 - sliceY) / sliceH) * drawH;
      const dw = ((ix1 - ix0) / sliceW) * drawW;
      const dh = ((iy1 - iy0) / sliceH) * drawH;
      ctx.drawImage(canvas, sx, sy, sw, sh, dx, dy, dw, dh);
    }
  }

  /**
   * Synchronizes the WebGL2 `sourceTexture` with either:
   * - the local-ROI PatchMatch-filled sub-rectangles (when `!showBefore` and `mode === "remove"` spots exist), or
   * - the clean original sub-rectangles (when `showBefore` or all `remove` spots were deleted).
   *
   * Never allocates a full-image 2D canvas: all PatchMatch solves and `gl.texSubImage2D`
   * uploads are strictly bounded to the local ROIs (`<= MAX_RETOUCH_ROI_PIXELS`).
   */
  public syncSourceTexture(
    gl: WebGL2RenderingContext,
    sourceTexture: WebGLTexture,
    cleanSource: TexImageSource | null,
    imageWidth: number,
    imageHeight: number,
    sourceVersion: number,
    edits: EditSettings,
    showBefore: boolean
  ): { prebakedRemove: boolean; textureChanged: boolean } {
    if (!cleanSource || imageWidth <= 0 || imageHeight <= 0) {
      return { prebakedRemove: false, textureChanged: false };
    }
    const removeSpots = showBefore
      ? []
      : edits.spots.filter((s) => s.mode === "remove");

    if (removeSpots.length === 0) {
      if (this.isPrebakedOnGpu) {
        try {
          if (typeof gl.texSubImage2D === "function" && this.dirtyRois.length > 0) {
            for (const roi of this.dirtyRois) {
              this.uploadCleanRectToTexture(gl, sourceTexture, cleanSource, imageWidth, imageHeight, roi);
            }
          }
        } catch {
          // Ignore headless canvas/readback errors when restoring clean texture
        }
        this.dirtyRois = [];
        this.releaseCachedRois();
        this.isPrebakedOnGpu = false;
        this.lastKey = "";
        return { prebakedRemove: false, textureChanged: true };
      }
      return { prebakedRemove: false, textureChanged: false };
    }

    const nextKey = this.computeRemoveSpotsKey(sourceVersion, imageWidth, imageHeight, removeSpots);
    if (
      this.isPrebakedOnGpu &&
      nextKey === this.lastKey &&
      cleanSource === this.lastCleanSource &&
      this.lastWidth === imageWidth &&
      this.lastHeight === imageHeight
    ) {
      return { prebakedRemove: true, textureChanged: false };
    }

    const prevDirty =
      this.isPrebakedOnGpu &&
      cleanSource === this.lastCleanSource &&
      this.lastWidth === imageWidth &&
      this.lastHeight === imageHeight
        ? this.dirtyRois
        : [];

    const prepared = this.prepareRemoveSpotRois(
      cleanSource,
      imageWidth,
      imageHeight,
      sourceVersion,
      edits,
      showBefore
    );
    if (!prepared) {
      return { prebakedRemove: false, textureChanged: false };
    }

    try {
      if (typeof gl.texSubImage2D !== "function") {
        return { prebakedRemove: false, textureChanged: false };
      }
      for (const oldRoi of prevDirty) {
        this.uploadCleanRectToTexture(gl, sourceTexture, cleanSource, imageWidth, imageHeight, oldRoi);
      }
      for (const solved of this.cachedRois) {
        this.uploadSolvedRoiToTexture(gl, sourceTexture, solved);
      }
      this.dirtyRois = this.cachedRois.map((item) => item.roi);
      this.isPrebakedOnGpu = true;
      return { prebakedRemove: true, textureChanged: true };
    } catch {
      // Cross-origin or headless canvas readback restricted — gracefully fall back to GLSL preview
      return { prebakedRemove: false, textureChanged: false };
    }
  }
}
