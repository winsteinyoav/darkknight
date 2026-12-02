import { EditSettings, SpotRemoval } from "../types/darkknight";
import { applyContentAwareFillRgba } from "./retouchFill";
import { ResizeSurfaceState, ensureResizeSurface2d } from "./webglCpuFallback";

/**
 * Sprint v0.57.0 — Pre-Composited PatchMatch Retouch Cache for WebGL2 WYSIWYG.
 *
 * Solves `mode === "remove"` spots (both circular and freehand `spot.points` polylines)
 * once per mutation onto a cached RGBA canvas using the exact Barnes et al. PatchMatch +
 * Laplace algorithm matching Rust export, then uploads that pre-retouched source texture
 * to WebGL2 so Pass 1 runs at full 60fps with 100% WYSIWYG fidelity.
 */
export class WebglRetouchCache {
  private lastKey = "";
  private surface: ResizeSurfaceState = { canvas: null, ctx: null };
  private isPrebakedOnGpu = false;

  public invalidate(): void {
    this.lastKey = "";
    this.isPrebakedOnGpu = false;
  }

  public hasPrebakedOnGpu(): boolean {
    return this.isPrebakedOnGpu;
  }

  private computeRemoveSpotsKey(sourceVersion: number, removeSpots: readonly SpotRemoval[]): string {
    if (removeSpots.length === 0) return "";
    let key = `v${sourceVersion}|`;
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

  /**
   * Synchronizes the WebGL2 `sourceTexture` with either:
   * - the PatchMatch-filled source image (when `!showBefore` and `mode === "remove"` spots exist), or
   * - the clean original image (when `showBefore` or all `remove` spots were deleted).
   *
   * Returns `true` if `mode === "remove"` spots are pre-baked into `sourceTexture` (so Pass 1
   * should omit them from its spot uniform array and avoid double-blurring).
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
        const surf = ensureResizeSurface2d(this.surface, imageWidth, imageHeight);
        if (surf) {
          surf.ctx.clearRect(0, 0, imageWidth, imageHeight);
          surf.ctx.drawImage(cleanSource as CanvasImageSource, 0, 0, imageWidth, imageHeight);
          gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, surf.canvas);
        }
        this.isPrebakedOnGpu = false;
        this.lastKey = "";
        return { prebakedRemove: false, textureChanged: true };
      }
      return { prebakedRemove: false, textureChanged: false };
    }

    const nextKey = this.computeRemoveSpotsKey(sourceVersion, removeSpots);
    if (this.isPrebakedOnGpu && nextKey === this.lastKey) {
      return { prebakedRemove: true, textureChanged: false };
    }

    const surf = ensureResizeSurface2d(this.surface, imageWidth, imageHeight);
    if (!surf) {
      return { prebakedRemove: false, textureChanged: false };
    }
    try {
      surf.ctx.clearRect(0, 0, imageWidth, imageHeight);
      surf.ctx.drawImage(cleanSource as CanvasImageSource, 0, 0, imageWidth, imageHeight);
      const imgData = surf.ctx.getImageData(0, 0, imageWidth, imageHeight);
      for (const spot of removeSpots) {
        applyContentAwareFillRgba(imgData.data, imageWidth, imageHeight, spot);
      }
      surf.ctx.putImageData(imgData, 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, surf.canvas);
      this.lastKey = nextKey;
      this.isPrebakedOnGpu = true;
      return { prebakedRemove: true, textureChanged: true };
    } catch {
      // Cross-origin or headless canvas readback restricted — gracefully fall back to GLSL preview
      return { prebakedRemove: false, textureChanged: false };
    }
  }
}
