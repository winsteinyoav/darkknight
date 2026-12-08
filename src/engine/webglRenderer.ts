import { EditSettings, HdrFboMode, hasLut3dEdits, normalizeEditSettings } from "../types/darkknight";
import {
  HistogramData,
  computeHistogramFromRgba,
  getClarityRadius,
  getDcpDehazeRadius,
  getDenoiseRadius,
  getOutputDimensions,
  getTextureRadii,
} from "./colorPipeline";
import { resolveLut3dData } from "./lut3dEngine";
import { computeHiDpiBackingSize, getEffectiveDpr } from "./hidpi";
import { computePass1Signature } from "./pass1Signature";
import { computeSourceHistogramFromImage } from "./previewImageCache";
import { bindPass1Uniforms, bindPass2Uniforms, createUniformScratch } from "./webglUniformBinders";
import { HISTOGRAM_FBO_HEIGHT, HISTOGRAM_FBO_WIDTH, WebglFboManager } from "./webglFboManager";
import { WebglMaskAtlasManager, maskUsesAtlas } from "./maskAtlasCache";
import { WebglProgramCache } from "./webglProgramCache";
import { WebglRetouchCache } from "./webglRetouchCache";
import { publishScopeReadbackFrame } from "../store/histogramChannel";
import {
  CpuImageInput,
  CpuRenderOptions,
  ResizeSurfaceState,
  computeHistogramFromCpuFallback,
  ensureResizeSurface2d,
  mountSiblingFallbackCanvas2d,
  normalizeDevelopRenderOptions,
  prepareCpuFallbackBuffers,
  rasterizeSampleBufferForEyedropper,
  renderCpu2dFrame,
  sampleAnalysisBuffer,
  samplePixelFromCpuFallback,
  sampleSourcePixelRgbFromData,
  unmountSiblingFallbackCanvas2d,
} from "./webglCpuFallback";

export {
  DECODED_IMAGE_CACHE_MAX_ENTRIES, DESKTOP_DECODED_IMAGE_CACHE_MAX_ENTRIES,
  MOBILE_DECODED_IMAGE_CACHE_MAX_ENTRIES, DecodedImageLruCache, clearDecodedImageCache,
  computeDataUrlCacheKey, computeSourceHistogramFromImage, loadCachedPreviewImage,
  loadImageFromDataUrl, peekCachedPreviewImage, previewImageLruCache,
  type CachedDecodedImage, type CachedPreviewImage,
} from "./previewImageCache";
export { renderEditedBlob, stampWatermarkOnCanvas } from "./blobExporter";
export { HISTOGRAM_FBO_HEIGHT, HISTOGRAM_FBO_WIDTH } from "./webglFboManager";

export type DevelopRenderOptions = CpuRenderOptions;

export interface DevelopRendererOptions {
  /**
   * Defer WebGL2 context acquisition & ResizeObserver attachment until first `setImage()` / `render()`.
   * Prevents idle overlays (e.g. ZoomRetinaTileOverlay in Fit mode) from holding a 2nd live WebGL2 context.
   */
  lazyInit?: boolean;
}

export interface TileSourceSubRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  subCropX: number;
  subCropY: number;
  subCropW: number;
  subCropH: number;
  subRotW: number;
  subRotH: number;
}

export interface RenderTileOptions {
  fullSourceImage?: CpuImageInput | null;
  sourceWidth?: number;
  sourceHeight?: number;
  haloPx?: number;
  destTopDownRgba?: Uint8Array | Uint8ClampedArray;
  destRowStrideBytes?: number;
  destByteOffset?: number;
}

export function canSliceSourceTextureForTile(edits: EditSettings): boolean {
  return (
    Math.abs(edits.straighten) <= 1e-4 &&
    Math.abs(edits.perspectiveVertical) <= 1e-4 &&
    Math.abs(edits.perspectiveHorizontal) <= 1e-4 &&
    Math.abs(edits.lensDistortion) <= 1e-4 &&
    Math.abs(edits.lensDistortionK2) <= 1e-4 &&
    Math.abs(edits.lensChromaticAberration) <= 1e-4 &&
    Math.abs(edits.lensDefringe) <= 1e-4 &&
    Math.abs(edits.lensVignette) <= 1e-4 &&
    edits.spots.length === 0
  );
}

export function computeTileHaloPx(
  edits: EditSettings,
  fullOutW: number,
  fullOutH: number
): number {
  let maxRadius = 0;
  const hasMaskClarity = edits.masks.some(
    (m) => m.enabled && Math.abs(m.adjustments.clarity) > 1e-4
  );
  const hasMaskSharp = edits.masks.some(
    (m) => m.enabled && m.adjustments.sharpness > 1e-4
  );
  if (Math.abs(edits.clarity) > 1e-4 || hasMaskClarity) {
    maxRadius = Math.max(maxRadius, getClarityRadius(fullOutW, fullOutH));
  }
  if (Math.abs(edits.texture) > 1e-4) {
    maxRadius = Math.max(maxRadius, getTextureRadii(fullOutW, fullOutH)[1]);
  }
  if (edits.sharpness > 1e-4 || hasMaskSharp) {
    maxRadius = Math.max(
      maxRadius,
      Math.max(1, Math.round(0.001 * Math.max(fullOutW, fullOutH)))
    );
  }
  if (edits.processVersion >= 2 && Math.abs(edits.dehaze) > 1e-4) {
    maxRadius = Math.max(maxRadius, getDcpDehazeRadius(fullOutW, fullOutH));
  }
  if (edits.nrLuminance > 1e-4 || edits.nrColor > 1e-4) {
    const nrRad = getDenoiseRadius(fullOutW, fullOutH);
    if (edits.nrNightMode) {
      const nightLumaReach = edits.nrLuminance > 1e-4 ? Math.max(5, 3 * nrRad) : 0;
      const nightColorReach =
        edits.nrColor > 1e-4
          ? Math.max(22, Math.round(nrRad * (2.2 + (edits.nrSmoothness ?? 50) / 28.0)))
          : 0;
      maxRadius = Math.max(maxRadius, nightLumaReach, nightColorReach);
    } else {
      maxRadius = Math.max(maxRadius, nrRad);
    }
  }
  if (edits.halationAmount > 1e-4) {
    maxRadius = Math.max(maxRadius, 16);
  }
  if (maxRadius <= 0) return 0;
  return Math.min(128, Math.ceil(maxRadius) + 2);
}

export function computeTileSourceSubRect(
  srcW: number,
  srcH: number,
  fullOutW: number,
  fullOutH: number,
  p1X: number,
  p1Y: number,
  p1W: number,
  p1H: number,
  edits: EditSettings
): TileSourceSubRect {
  const u0 = p1X / Math.max(1, fullOutW);
  const u1 = (p1X + p1W) / Math.max(1, fullOutW);
  const v0 = p1Y / Math.max(1, fullOutH);
  const v1 = (p1Y + p1H) / Math.max(1, fullOutH);

  const cU0 = edits.cropX + u0 * edits.cropW;
  const cU1 = edits.cropX + u1 * edits.cropW;
  const cV0 = edits.cropY + v0 * edits.cropH;
  const cV1 = edits.cropY + v1 * edits.cropH;

  const invFlipRot = (rx: number, ry: number): [number, number] => {
    const fx = edits.flipH ? 1.0 - rx : rx;
    const fy = edits.flipV ? 1.0 - ry : ry;
    if (edits.rotation === 90) return [fy, 1.0 - fx];
    if (edits.rotation === 180) return [1.0 - fx, 1.0 - fy];
    if (edits.rotation === 270) return [1.0 - fy, fx];
    return [fx, fy];
  };

  const [sU0, sV0] = invFlipRot(cU0, cV0);
  const [sU1, sV1] = invFlipRot(cU1, cV1);

  const minSrcU = Math.min(sU0, sU1);
  const maxSrcU = Math.max(sU0, sU1);
  const minSrcV = Math.min(sV0, sV1);
  const maxSrcV = Math.max(sV0, sV1);

  const sx = Math.max(0, Math.floor(minSrcU * srcW) - 2);
  const sy = Math.max(0, Math.floor(minSrcV * srcH) - 2);
  const sx2 = Math.min(srcW, Math.ceil(maxSrcU * srcW) + 2);
  const sy2 = Math.min(srcH, Math.ceil(maxSrcV * srcH) + 2);
  const sw = Math.max(1, sx2 - sx);
  const sh = Math.max(1, sy2 - sy);

  const subU0 = (sU0 * srcW - sx) / sw;
  const subV0 = (sV0 * srcH - sy) / sh;
  const subU1 = (sU1 * srcW - sx) / sw;
  const subV1 = (sV1 * srcH - sy) / sh;

  const fwdRotFlip = (su: number, sv: number): [number, number] => {
    let fx = su;
    let fy = sv;
    if (edits.rotation === 90) {
      fx = 1.0 - sv;
      fy = su;
    } else if (edits.rotation === 180) {
      fx = 1.0 - su;
      fy = 1.0 - sv;
    } else if (edits.rotation === 270) {
      fx = sv;
      fy = 1.0 - su;
    }
    return [edits.flipH ? 1.0 - fx : fx, edits.flipV ? 1.0 - fy : fy];
  };

  const [rx0, ry0] = fwdRotFlip(subU0, subV0);
  const [rx1, ry1] = fwdRotFlip(subU1, subV1);

  const isSwap = edits.rotation === 90 || edits.rotation === 270;
  return {
    sx,
    sy,
    sw,
    sh,
    subCropX: rx0,
    subCropY: ry0,
    subCropW: rx1 - rx0,
    subCropH: ry1 - ry0,
    subRotW: isSwap ? sh : sw,
    subRotH: isSwap ? sw : sh,
  };
}

export class DevelopRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private fallbackCtx2d: CanvasRenderingContext2D | null = null;
  private readonly fboManager = new WebglFboManager();
  private readonly maskAtlas = new WebglMaskAtlasManager();
  private readonly programCache = new WebglProgramCache();
  private readonly retouchCache = new WebglRetouchCache();
  private readonly uniformScratch = createUniformScratch();
  private readonly tileUniformLocCache = new WeakMap<
    WebGLProgram,
    { fboRect: WebGLUniformLocation | null; outRect: WebGLUniformLocation | null }
  >();
  private tileReadbackBuf: Uint8Array | null = null;

  private readonly resizeSurface: ResizeSurfaceState = { canvas: null, ctx: null };
  private sourceImageData: ImageData | null = null;
  private sourceSampleImageData: ImageData | null = null;
  private sourceAnalysisCache: {
    data: Uint8ClampedArray; width: number; height: number; maxW: number; maxH: number;
  } | null = null;
  private destImageData: ImageData | null = null;
  private unclipped2dBuffer: Uint8ClampedArray | null = null;
  private sourceHistogram: HistogramData | null = null;

  private contextLost = false;
  private initialized = false;
  private hasHistReadback = false;
  private sourceVersion = 0;
  private lastPass1Signature = "";
  private pass1RenderCount = 0;
  private pass2RenderCount = 0;
  private cachedCssWidth = 0;
  private cachedCssHeight = 0;
  private hasMeasuredCssSize = false;
  private resizeObserver: ResizeObserver | null = null;
  private lastImageSource: CpuImageInput | null = null;
  private lastMaxDimension = 1600;
  private lastRenderState: {
    edits: EditSettings; showBefore: boolean; splitPosition: number; options?: DevelopRenderOptions;
  } | null = null;
  private onModeChange?: (mode: "webgl2" | "canvas2d") => void;

  public mode: "webgl2" | "canvas2d" = "canvas2d";
  public imageWidth = 0;
  public imageHeight = 0;
  public renderWidth = 0;
  public renderHeight = 0;

  private readonly handleContextLost = (e: Event): void => {
    e.preventDefault();
    this.contextLost = true;
    this.clearGlHandleRefs(true);
    this.mode = "canvas2d";
    if (!this.ctx2d && !this.fallbackCtx2d) {
      const mounted = mountSiblingFallbackCanvas2d(this.canvas);
      if (mounted) {
        this.fallbackCanvas = mounted.canvas;
        this.fallbackCtx2d = mounted.ctx;
        // Hide the lost WebGL2 canvas surface (prevents pure-white filler bars on Windows WebView2)
        // while keeping opacity:0 so pointer/click/eyedropper events still target this.canvas.
        if (this.canvas.style) this.canvas.style.opacity = "0";
      }
    }
    this.prepareCpuFallbackFromLastImage();
    this.onModeChange?.("canvas2d");
    if (this.lastRenderState) {
      const { edits, showBefore, splitPosition, options } = this.lastRenderState;
      this.render(edits, showBefore, splitPosition, options);
    }
  };

  private readonly handleContextRestored = (): void => {
    this.contextLost = false;
    this.initWebGL2();
    if (this.gl && this.mode === "webgl2") {
      unmountSiblingFallbackCanvas2d(this.fallbackCanvas);
      this.fallbackCanvas = this.fallbackCtx2d = null;
      if (this.canvas.style) this.canvas.style.opacity = "";
      this.onModeChange?.("webgl2");
      if (this.lastImageSource) {
        this.setImage(this.lastImageSource, this.lastMaxDimension, this.sourceHistogram ?? undefined);
      }
      if (this.lastRenderState) {
        const { edits, showBefore, splitPosition, options } = this.lastRenderState;
        this.render(edits, showBefore, splitPosition, options);
      }
    }
  };

  constructor(
    canvas: HTMLCanvasElement,
    onModeChange?: (mode: "webgl2" | "canvas2d") => void,
    options?: DevelopRendererOptions
  ) {
    this.canvas = canvas;
    this.onModeChange = onModeChange;
    if (!options?.lazyInit) {
      this.ensureInitialized();
    }
  }

  private ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    if (typeof this.canvas.addEventListener === "function") {
      this.canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
    if (typeof ResizeObserver !== "undefined" && typeof Element !== "undefined" && this.canvas instanceof Element) {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        this.cachedCssWidth = entry.contentRect.width;
        this.cachedCssHeight = entry.contentRect.height;
        this.hasMeasuredCssSize = true;
      });
      this.resizeObserver.observe(this.canvas);
    }
    this.initWebGL2();
    if (!this.gl) {
      this.ctx2d = this.canvas.getContext("2d", { willReadFrequently: true });
      this.mode = "canvas2d";
    }
  }

  public setOnModeChange(cb?: (mode: "webgl2" | "canvas2d") => void): void { this.onModeChange = cb; }
  public setOnHdrFboModeChange(cb?: (mode: HdrFboMode) => void): void { this.fboManager.setOnHdrFboModeChange(cb); }
  public getHdrFboMode(): HdrFboMode { return this.fboManager.getHdrFboMode(); }
  public isContextLost(): boolean { return this.contextLost || Boolean(this.gl && this.gl.isContextLost()); }
  public hasCompiledSpotShader(): boolean { return this.programCache.hasCompiledSpotShader(); }
  public hasCompiledNightDenoiseShader(): boolean { return this.programCache.hasCompiledNightDenoiseShader(); }
  public hasCompiledMaskShader(): boolean { return this.programCache.hasCompiledMaskShader(); }
  public hasCompiledBrushMaskShader(): boolean { return this.programCache.hasCompiledBrushMaskShader(); }
  public hasCompiledSoftProofShader(): boolean { return this.programCache.hasCompiledSoftProofShader(); }
  public hasCompiledDcpDehazeShader(): boolean { return this.programCache.hasCompiledDcpDehazeShader(); }
  public hasCompiledLut3dShader(): boolean { return this.programCache.hasCompiledLut3dShader(); }
  public hasCompiledHalationShader(): boolean { return this.programCache.hasCompiledHalationShader(); }
  public getCompiledPass2VariantCount(): number { return this.programCache.getCompiledPass2VariantCount(); }
  public getPass1RenderCount(): number { return this.pass1RenderCount; }
  public getPass2RenderCount(): number { return this.pass2RenderCount; }
  public getSourceHistogram(): HistogramData | null { return this.sourceHistogram; }
  public sampleSourcePixelAtUv(u: number, v: number): { r: number; g: number; b: number } | null { return this.sampleSourcePixelRgb(u, v); }

  private clearGlHandleRefs(notifyHdrChange = false): void {
    this.gl = null;
    this.hasHistReadback = false;
    this.lastPass1Signature = "";
    this.sourceVersion += 1;
    this.uniformScratch.lastPointCurveSig = "";
    this.programCache.clearGlHandleRefs();
    this.maskAtlas.clearGlHandleRefs();
    this.fboManager.clearGlHandleRefs(notifyHdrChange);
  }

  private initWebGL2(): void {
    try {
      const gl = this.canvas.getContext("webgl2", {
        preserveDrawingBuffer: true, alpha: false, antialias: false,
        depth: false, stencil: false, powerPreference: "high-performance",
      });
      if (!gl || (typeof gl.isContextLost === "function" && gl.isContextLost())) return;
      if (!this.programCache.initBase(gl)) return;
      if (!this.fboManager.init(gl, this.uniformScratch.pointCurveLutBuffer)) {
        this.programCache.dispose(gl);
        return;
      }
      this.gl = gl;
      this.uniformScratch.lastPointCurveSig = "";
      this.mode = "webgl2";
    } catch {
      this.clearGlHandleRefs(false);
      this.mode = "canvas2d";
    }
  }

  private prepareCpuFallbackFromLastImage(): void {
    const prepared = prepareCpuFallbackBuffers(
      this.lastImageSource, this.imageWidth, this.imageHeight, this.ctx2d ?? this.fallbackCtx2d
    );
    if (!prepared) return;
    this.sourceImageData = prepared.sourceImageData;
    if (prepared.destImageData) this.destImageData = prepared.destImageData;
    this.unclipped2dBuffer = prepared.unclipped2dBuffer;
  }

  public getMaxTextureSize(): number | null {
    if (!this.initialized) {
      this.ensureInitialized();
    }
    if (!this.gl || this.isContextLost() || typeof this.gl.getParameter !== "function") return null;
    const raw = Number(this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE));
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }

  private getTileUniformLocations(
    gl: WebGL2RenderingContext,
    program: WebGLProgram
  ): { fboRect: WebGLUniformLocation | null; outRect: WebGLUniformLocation | null } {
    let entry = this.tileUniformLocCache.get(program);
    if (!entry) {
      entry = {
        fboRect: gl.getUniformLocation(program, "u_tileFboRect"),
        outRect: gl.getUniformLocation(program, "u_tileOutRect"),
      };
      this.tileUniformLocCache.set(program, entry);
    }
    return entry;
  }

  private resolvePass2Program(
    gl: WebGL2RenderingContext, edits: EditSettings, showBefore: boolean, enableSoftProof: boolean,
    postCropAspect: number
  ) {
    const needNightDenoise = !showBefore && edits.nrNightMode && (edits.nrLuminance > 0 || edits.nrColor > 0);
    const needMasks = !showBefore && edits.masks.length > 0;
    const needBrushMask = needMasks && edits.masks.some(maskUsesAtlas);
    const needDcpDehaze = !showBefore && edits.processVersion >= 2 && Math.abs(edits.dehaze) > 1e-4;
    const resolvedLut = !showBefore && hasLut3dEdits(edits.lut3d) ? resolveLut3dData(edits.lut3d) : null;
    const lut3dTexture = resolvedLut ? this.fboManager.ensureLut3dTexture(gl, resolvedLut) : null;
    const maskAtlasTexture = needBrushMask ? this.maskAtlas.ensureAndSync(gl, edits.masks, postCropAspect) : null;
    const needHalation = !showBefore && edits.halationAmount > 1e-4;
    const pass2Base = this.programCache.getPass2Base()!;
    const activePass2 =
      this.programCache.getPass2Variant(
        gl, needNightDenoise, needMasks, enableSoftProof, needBrushMask, needDcpDehaze, Boolean(lut3dTexture), needHalation
      ) ?? pass2Base;
    return {
      activePass2,
      lut3dTexture,
      lut3dSize: resolvedLut?.size ?? 0,
      lut3dIntensity: resolvedLut ? edits.lut3d.intensity / 100 : 0,
      maskAtlasTexture,
    };
  }

  public setImage(img: CpuImageInput, maxDimension = 1600, cachedSourceHistogram?: HistogramData | null): void {
    const naturalW = "naturalWidth" in img ? img.naturalWidth : img.width;
    const naturalH = "naturalHeight" in img ? img.naturalHeight : img.height;
    if (naturalW <= 0 || naturalH <= 0) return;

    if (!this.initialized) {
      this.ensureInitialized();
    }

    this.lastImageSource = img;
    this.lastMaxDimension = maxDimension;
    this.sourceSampleImageData = this.sourceAnalysisCache = null;
    this.hasHistReadback = false;
    this.sourceVersion += 1;
    this.lastPass1Signature = "";
    this.fboManager.invalidatePass1();

    const maxTex = this.getMaxTextureSize();
    const effectiveMaxDim = maxTex ? Math.min(maxDimension, maxTex) : maxDimension;
    const scale = Math.min(1, effectiveMaxDim / Math.max(naturalW, naturalH));
    const targetW = Math.max(1, Math.round(naturalW * scale));
    const targetH = Math.max(1, Math.round(naturalH * scale));
    this.imageWidth = this.renderWidth = targetW;
    this.imageHeight = this.renderHeight = targetH;

    this.sourceHistogram =
      cachedSourceHistogram !== undefined ? cachedSourceHistogram : computeSourceHistogramFromImage(img);

    const sourceTexture = this.fboManager.getSourceTexture();
    if (this.gl && sourceTexture && !this.isContextLost()) {
      let uploadSource: TexImageSource = img;
      if (naturalW > targetW || naturalH > targetH) {
        const surface = ensureResizeSurface2d(this.resizeSurface, targetW, targetH);
        if (surface) {
          surface.ctx.clearRect(0, 0, targetW, targetH);
          surface.ctx.imageSmoothingEnabled = true;
          surface.ctx.imageSmoothingQuality = "high";
          surface.ctx.drawImage(img, 0, 0, targetW, targetH);
          uploadSource = surface.canvas;
        }
      }
      this.gl.viewport(0, 0, targetW, targetH);
      this.gl.bindTexture(this.gl.TEXTURE_2D, sourceTexture);
      this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 1);
      this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, uploadSource);
      this.retouchCache.invalidate();
    } else if (this.ctx2d || this.contextLost) {
      this.prepareCpuFallbackFromLastImage();
      if (!this.sourceHistogram && this.sourceImageData) {
        this.sourceHistogram = computeHistogramFromRgba(this.sourceImageData.data, 2);
      }
    }
  }

  public getSourceAnalysisBuffer(
    maxW = 320,
    maxH = 240
  ): { data: Uint8ClampedArray; width: number; height: number } | null {
    const capW = Math.max(1, maxW | 0);
    const capH = Math.max(1, maxH | 0);
    if (this.sourceAnalysisCache?.maxW === capW && this.sourceAnalysisCache.maxH === capH) {
      const { data, width, height } = this.sourceAnalysisCache;
      return { data, width, height };
    }
    let sampled = sampleAnalysisBuffer(
      this.lastImageSource, this.sourceImageData, this.imageWidth, this.imageHeight, capW, capH
    );
    if (!sampled && this.gl && !this.isContextLost() && this.hasHistReadback) {
      // Zero-taint WebGL2 fallback: read upright top-down RGBA from Histogram FBO readback
      const buf = this.fboManager.getHistReadbackBuffer();
      const fw = HISTOGRAM_FBO_WIDTH;
      const fh = HISTOGRAM_FBO_HEIGHT;
      const flipped = new Uint8ClampedArray(fw * fh * 4);
      const rowBytes = fw * 4;
      for (let y = 0; y < fh; y++) {
        const srcOff = (fh - 1 - y) * rowBytes;
        flipped.set(buf.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
      }
      sampled = { data: flipped, width: fw, height: fh };
    }
    if (!sampled) return null;
    this.sourceAnalysisCache = { ...sampled, maxW: capW, maxH: capH };
    return sampled;
  }

  public sampleSourcePixelRgb(normX: number, normY: number): { r: number; g: number; b: number } | null {
    if (!this.sourceImageData && !this.sourceSampleImageData) {
      this.sourceSampleImageData = rasterizeSampleBufferForEyedropper(
        this.lastImageSource, this.imageWidth, this.imageHeight
      );
    }
    return sampleSourcePixelRgbFromData(
      this.sourceImageData ?? this.sourceSampleImageData,
      normX, normY, this.imageWidth, this.imageHeight,
      this.lastRenderState?.edits ?? null,
      this.lastRenderState?.options?.applyCrop ?? true
    );
  }

  private computeBackingSize(outW: number, outH: number, dpr: number): { width: number; height: number } {
    // Offscreen export canvases (detached from DOM) must render at exact pixel dimensions —
    // never scale up by window.devicePixelRatio (which would 2x upscale crops or blow past iOS Safari's 16.7 MP limit).
    if (this.canvas.isConnected === false || dpr <= 1) return { width: outW, height: outH };
    if (!this.hasMeasuredCssSize && typeof this.canvas.getBoundingClientRect === "function") {
      const rect = this.canvas.getBoundingClientRect();
      this.cachedCssWidth = rect.width;
      this.cachedCssHeight = rect.height;
      this.hasMeasuredCssSize = true;
    }
    const backingMaxDim = Math.max(this.lastMaxDimension, outW, outH);
    const size = computeHiDpiBackingSize(
      outW,
      outH,
      this.cachedCssWidth,
      this.cachedCssHeight,
      dpr,
      backingMaxDim
    );
    const maxTex = this.getMaxTextureSize();
    if (maxTex && Math.max(size.width, size.height) > maxTex) {
      const s = maxTex / Math.max(size.width, size.height);
      return { width: Math.max(1, Math.round(size.width * s)), height: Math.max(1, Math.round(size.height * s)) };
    }
    return size;
  }

  public syncHiDpiBackingSize(): void {
    if (!this.lastRenderState || this.imageWidth <= 0 || this.imageHeight <= 0) return;
    const dpr = getEffectiveDpr();
    if (dpr <= 1) return;
    if (!this.resizeObserver && typeof this.canvas.getBoundingClientRect === "function") {
      const rect = this.canvas.getBoundingClientRect();
      this.cachedCssWidth = rect.width;
      this.cachedCssHeight = rect.height;
      this.hasMeasuredCssSize = true;
    }
    const { edits, showBefore, splitPosition, options } = this.lastRenderState;
    const { width: outW, height: outH } = getOutputDimensions(
      this.imageWidth, this.imageHeight, edits, options?.applyCrop ?? true
    );
    const { width: backingW, height: backingH } = this.computeBackingSize(outW, outH, dpr);
    if (Math.abs(this.canvas.width - backingW) <= 2 && Math.abs(this.canvas.height - backingH) <= 2) return;
    this.render(edits, showBefore, splitPosition, options);
  }

  public render(
    rawEdits: EditSettings, showBefore = false, splitPosition = -1, options?: DevelopRenderOptions
  ): void {
    if (this.imageWidth <= 0 || this.imageHeight <= 0) return;
    if (!this.initialized) {
      this.ensureInitialized();
    }
    const edits = normalizeEditSettings(rawEdits);
    const normOpts = normalizeDevelopRenderOptions(options);
    this.lastRenderState = { edits, showBefore, splitPosition, options: normOpts };

    const {
      applyCrop, showShadowClipping, showHighlightClipping, highlightBlinkOverlay, clippingThresholdMode,
      showMaskOverlay, activeMaskId, softProofMode, splitOrientation,
    } = normOpts;
    const activeSplit = !showBefore && splitPosition >= 0 && splitPosition <= 1 ? splitPosition : -1;
    const { width: outW, height: outH, rotWidth, rotHeight } = getOutputDimensions(
      this.imageWidth, this.imageHeight, edits, applyCrop
    );
    const { width: backingW, height: backingH } = this.computeBackingSize(outW, outH, getEffectiveDpr());
    if (this.canvas.width !== backingW || this.canvas.height !== backingH) {
      this.canvas.width = backingW;
      this.canvas.height = backingH;
    }
    this.renderWidth = outW;
    this.renderHeight = outH;

    const pass1Base = this.programCache.getPass1Base();
    const pass2Base = this.programCache.getPass2Base();
    const sourceTexture = this.fboManager.getSourceTexture();
    const pass1Fbo = this.fboManager.getPass1Fbo();
    const pass1Tex = this.fboManager.getPass1Tex();
    const enableSoftProof = softProofMode && !showBefore && applyCrop;

    if (
      this.gl && !this.isContextLost() && pass1Base && pass2Base &&
      sourceTexture && pass1Fbo && pass1Tex &&
      this.fboManager.ensurePass1Size(this.gl, outW, outH)
    ) {
      const gl = this.gl;
      const vao = this.fboManager.getVao();
      const { prebakedRemove, textureChanged } = this.retouchCache.syncSourceTexture(
        gl, sourceTexture, this.lastImageSource, this.imageWidth, this.imageHeight,
        this.sourceVersion, edits, showBefore
      );
      const pass1Edits =
        prebakedRemove && edits.spots.some((s) => s.mode === "remove")
          ? { ...edits, spots: edits.spots.filter((s) => s.mode !== "remove") }
          : edits;
      const pass1Sig = computePass1Signature(this.sourceVersion, outW, outH, applyCrop, showBefore, edits);
      if (textureChanged || pass1Sig !== this.lastPass1Signature || !this.fboManager.hasValidPass1()) {
        const activePass1 = this.programCache.getPass1Variant(gl, !showBefore && pass1Edits.spots.length > 0) ?? pass1Base;
        gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Fbo);
        gl.viewport(0, 0, outW, outH);
        bindPass1Uniforms({
          gl, program: activePass1.program, vao, sourceTexture,
          pointCurveLutTex: this.fboManager.getPointCurveLutTex(), u1: activePass1.uniforms,
          scratch: this.uniformScratch, edits: pass1Edits, showBefore, applyCrop, outW, outH, rotWidth, rotHeight,
        });
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.fboManager.markPass1Valid();
        this.lastPass1Signature = pass1Sig;
        this.pass1RenderCount += 1;
      }

      const postCropAspect = applyCrop
        ? outW / Math.max(outH, 1)
        : (outW * Math.max(edits.cropW, 1e-4)) / Math.max(outH * Math.max(edits.cropH, 1e-4), 1);
      const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture } = this.resolvePass2Program(
        gl, edits, showBefore, enableSoftProof, postCropAspect
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, backingW, backingH);
      bindPass2Uniforms({
        gl, program: activePass2.program, vao, pass1Tex, sourceTexture, u2: activePass2.uniforms,
        scratch: this.uniformScratch, edits, showBefore, activeSplit, splitOrientation, applyCrop,
        outW, outH, rotWidth, rotHeight, targetW: outW, targetH: outH, showShadowClipping, showHighlightClipping,
        highlightBlinkOverlay,
        clippingThresholdMode, showMaskOverlay, activeMaskId, softProofMode: enableSoftProof,
        lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture,
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.pass2RenderCount += 1;
      return;
    }

    if (!this.sourceImageData) return;
    const cpuResult = renderCpu2dFrame({
      sourceImageData: this.sourceImageData, imageWidth: this.imageWidth, imageHeight: this.imageHeight,
      outW, outH, backingW, backingH, edits, showBefore, activeSplit, splitOrientation, applyCrop,
      showShadowClipping, showHighlightClipping, highlightBlinkOverlay, clippingThresholdMode, showMaskOverlay, activeMaskId,
      enableSoftProof, active2d: this.ctx2d ?? this.fallbackCtx2d,
      targetCanvas: this.ctx2d ? this.canvas : this.fallbackCanvas,
      unclipped2dBuffer: this.unclipped2dBuffer, destImageData: this.destImageData,
      resizeSurface: this.resizeSurface,
    });
    this.unclipped2dBuffer = cpuResult.unclipped2dBuffer;
    this.destImageData = cpuResult.destImageData;
  }

  public computeHistogram(): HistogramData | null {
    const w = this.renderWidth || this.imageWidth;
    const h = this.renderHeight || this.imageHeight;
    if (w <= 0 || h <= 0) return null;

    const pass2Base = this.programCache.getPass2Base();
    const pass1Tex = this.fboManager.getPass1Tex();
    const histFbo = this.fboManager.getHistFbo();
    if (this.gl && !this.isContextLost() && pass2Base && pass1Tex && histFbo && this.lastRenderState) {
      const gl = this.gl;
      const { edits, showBefore, splitPosition, options } = this.lastRenderState;
      const activeSplit = !showBefore && splitPosition >= 0 && splitPosition <= 1 ? splitPosition : -1;
      const applyCropHist = options?.applyCrop ?? true;
      const histAspect = applyCropHist
        ? w / Math.max(h, 1)
        : (w * Math.max(edits.cropW, 1e-4)) / Math.max(h * Math.max(edits.cropH, 1e-4), 1);
      const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture } = this.resolvePass2Program(
        gl, edits, showBefore, false, histAspect
      );
      const readback = this.fboManager.getHistReadbackBuffer();
      const { rotWidth, rotHeight } = getOutputDimensions(
        this.imageWidth, this.imageHeight, edits, applyCropHist
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, histFbo);
      gl.viewport(0, 0, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT);
      bindPass2Uniforms({
        gl, program: activePass2.program, vao: this.fboManager.getVao(), pass1Tex,
        sourceTexture: this.fboManager.getSourceTexture(), u2: activePass2.uniforms,
        scratch: this.uniformScratch, edits, showBefore, activeSplit,
        splitOrientation: options?.splitOrientation ?? "vertical", applyCrop: applyCropHist,
        outW: w, outH: h, rotWidth, rotHeight, targetW: HISTOGRAM_FBO_WIDTH, targetH: HISTOGRAM_FBO_HEIGHT,
        showShadowClipping: false, showHighlightClipping: false, clippingThresholdMode: "off",
        showMaskOverlay: false, activeMaskId: null, softProofMode: false,
        lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture,
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, readback);
      this.hasHistReadback = true;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width || w, this.canvas.height || h);
      publishScopeReadbackFrame(readback, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT);
      return computeHistogramFromRgba(readback, 1);
    }

    return computeHistogramFromCpuFallback(this.unclipped2dBuffer ?? this.destImageData?.data, w, h);
  }

  /**
   * Renders an exact output sub-rectangle `[tileX, tileY, tileW, tileH]` of a full-resolution
   * `fullOutW x fullOutH` edited image onto a small `tileW x tileH` WebGL2 canvas.
   *
   * - Pass 1 FBO is sized strictly to `(tileW + 2*halo) x (tileH + 2*halo)` (~2-4 MB VRAM vs 432 MB!).
   * - When `options.fullSourceImage` is provided and edits are affine in Pass 1, uploads ONLY the
   *   exact source sub-region needed for the tile (bypassing `MAX_TEXTURE_SIZE` caps with 0 downscale
   *   and keeping peak mobile VRAM under ~10 MB even on 54 MP 9000x6000 images).
   * - Automatically flips `gl.readPixels` rows into top-down order when `destTopDownRgba` is supplied.
   */
  public renderTile(
    rawEdits: EditSettings,
    fullOutW: number,
    fullOutH: number,
    tileX: number,
    tileY: number,
    tileW: number,
    tileH: number,
    options?: RenderTileOptions
  ): boolean {
    if (tileW <= 0 || tileH <= 0 || fullOutW <= 0 || fullOutH <= 0) return false;
    if (!this.initialized) {
      this.ensureInitialized();
    }
    const gl = this.gl;
    const pass1Base = this.programCache.getPass1Base();
    const pass2Base = this.programCache.getPass2Base();
    const sourceTexture = this.fboManager.getSourceTexture();
    const pass1Fbo = this.fboManager.getPass1Fbo();
    const pass1Tex = this.fboManager.getPass1Tex();
    if (!gl || this.isContextLost() || !pass1Base || !pass2Base || !sourceTexture || !pass1Fbo || !pass1Tex) {
      return false;
    }

    const edits = normalizeEditSettings(rawEdits);
    const halo = options?.haloPx ?? computeTileHaloPx(edits, fullOutW, fullOutH);
    const p1X = Math.max(0, tileX - halo);
    const p1Y = Math.max(0, tileY - halo);
    const p1Right = Math.min(fullOutW, tileX + tileW + halo);
    const p1Bottom = Math.min(fullOutH, tileY + tileH + halo);
    const p1W = Math.max(1, p1Right - p1X);
    const p1H = Math.max(1, p1Bottom - p1Y);
    const haloL = tileX - p1X;
    const haloB = p1Bottom - (tileY + tileH);

    if (this.canvas.width !== tileW || this.canvas.height !== tileH) {
      this.canvas.width = tileW;
      this.canvas.height = tileH;
    }
    if (!this.fboManager.ensurePass1Size(gl, p1W, p1H)) {
      return false;
    }

    const srcImg = options?.fullSourceImage ?? null;
    const srcW =
      options?.sourceWidth ??
      (srcImg ? ("naturalWidth" in srcImg ? srcImg.naturalWidth : srcImg.width) : this.imageWidth);
    const srcH =
      options?.sourceHeight ??
      (srcImg ? ("naturalHeight" in srcImg ? srcImg.naturalHeight : srcImg.height) : this.imageHeight);
    const useSubSlice = Boolean(srcImg && srcW > 0 && srcH > 0 && canSliceSourceTextureForTile(edits));

    const { rotWidth: fullRotW, rotHeight: fullRotH } = getOutputDimensions(
      Math.max(1, srcW),
      Math.max(1, srcH),
      edits,
      true
    );

    let pass1Edits: EditSettings;
    let pass1RotW = fullRotW;
    let pass1RotH = fullRotH;

    if (useSubSlice && srcImg) {
      const sub = computeTileSourceSubRect(srcW, srcH, fullOutW, fullOutH, p1X, p1Y, p1W, p1H, edits);
      const maxTex = this.getMaxTextureSize();
      const isSwap = edits.rotation === 90 || edits.rotation === 270;
      const targetSrcW = isSwap ? p1H : p1W;
      const targetSrcH = isSwap ? p1W : p1H;
      let drawW = sub.sw;
      let drawH = sub.sh;
      if (sub.sw > targetSrcW * 2 || sub.sh > targetSrcH * 2) {
        drawW = Math.min(drawW, Math.max(targetSrcW * 2, 1));
        drawH = Math.min(drawH, Math.max(targetSrcH * 2, 1));
      }
      if (maxTex && Math.max(drawW, drawH) > maxTex) {
        const s = maxTex / Math.max(drawW, drawH);
        drawW = Math.max(1, Math.round(drawW * s));
        drawH = Math.max(1, Math.round(drawH * s));
      }
      const surface = ensureResizeSurface2d(this.resizeSurface, drawW, drawH);
      if (!surface) return false;
      surface.ctx.clearRect(0, 0, drawW, drawH);
      surface.ctx.imageSmoothingEnabled = true;
      surface.ctx.imageSmoothingQuality = "high";
      surface.ctx.drawImage(srcImg, sub.sx, sub.sy, sub.sw, sub.sh, 0, 0, drawW, drawH);
      gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, surface.canvas);

      pass1Edits = {
        ...edits,
        cropX: sub.subCropX,
        cropY: sub.subCropY,
        cropW: sub.subCropW,
        cropH: sub.subCropH,
      };
      pass1RotW = sub.subRotW;
      pass1RotH = sub.subRotH;
    } else {
      const { prebakedRemove } = this.retouchCache.syncSourceTexture(
        gl,
        sourceTexture,
        this.lastImageSource,
        this.imageWidth,
        this.imageHeight,
        this.sourceVersion,
        edits,
        false
      );
      const p1NormX = p1X / fullOutW;
      const p1NormY = p1Y / fullOutH;
      const p1NormW = p1W / fullOutW;
      const p1NormH = p1H / fullOutH;
      const activeSpots =
        prebakedRemove && edits.spots.some((s) => s.mode === "remove")
          ? edits.spots.filter((s) => s.mode !== "remove")
          : edits.spots;
      const tileSpots =
        activeSpots.length > 0
          ? activeSpots.map((s) => ({
              ...s,
              targetX: (s.targetX - p1NormX) / p1NormW,
              targetY: (s.targetY - p1NormY) / p1NormH,
              sourceX: (s.sourceX - p1NormX) / p1NormW,
              sourceY: (s.sourceY - p1NormY) / p1NormH,
              radius: s.radius / p1NormH,
            }))
          : activeSpots;
      pass1Edits = {
        ...edits,
        cropX: edits.cropX + p1NormX * edits.cropW,
        cropY: edits.cropY + p1NormY * edits.cropH,
        cropW: p1NormW * edits.cropW,
        cropH: p1NormH * edits.cropH,
        spots: tileSpots,
      };
    }

    const vao = this.fboManager.getVao();
    const activePass1 = this.programCache.getPass1Variant(gl, pass1Edits.spots.length > 0) ?? pass1Base;
    gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Fbo);
    gl.viewport(0, 0, p1W, p1H);
    bindPass1Uniforms({
      gl,
      program: activePass1.program,
      vao,
      sourceTexture,
      pointCurveLutTex: this.fboManager.getPointCurveLutTex(),
      u1: activePass1.uniforms,
      scratch: this.uniformScratch,
      edits: pass1Edits,
      showBefore: false,
      applyCrop: true,
      outW: p1W,
      outH: p1H,
      rotWidth: pass1RotW,
      rotHeight: pass1RotH,
    });
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.fboManager.invalidatePass1();
    this.lastPass1Signature = "";
    this.pass1RenderCount += 1;

    const postCropAspect = fullOutW / Math.max(fullOutH, 1);
    const { activePass2, lut3dTexture, lut3dSize, lut3dIntensity, maskAtlasTexture } =
      this.resolvePass2Program(gl, edits, false, false, postCropAspect);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, tileW, tileH);
    bindPass2Uniforms({
      gl,
      program: activePass2.program,
      vao,
      pass1Tex,
      sourceTexture,
      u2: activePass2.uniforms,
      scratch: this.uniformScratch,
      edits,
      showBefore: false,
      activeSplit: -1,
      splitOrientation: "vertical",
      applyCrop: true,
      outW: fullOutW,
      outH: fullOutH,
      rotWidth: fullRotW,
      rotHeight: fullRotH,
      targetW: fullOutW,
      targetH: fullOutH,
      showShadowClipping: false,
      showHighlightClipping: false,
      highlightBlinkOverlay: false,
      clippingThresholdMode: "off",
      showMaskOverlay: false,
      activeMaskId: null,
      softProofMode: false,
      lut3dTexture,
      lut3dSize,
      lut3dIntensity,
      maskAtlasTexture,
    });

    // Override texel step for the actual Pass 1 tile+halo FBO and set exact tile UV remaps
    gl.uniform2f(activePass2.uniforms.u_fboTexelSize, 1.0 / p1W, 1.0 / p1H);
    const tileLocs = this.getTileUniformLocations(gl, activePass2.program);
    if (tileLocs.fboRect) {
      gl.uniform4f(tileLocs.fboRect, haloL / p1W, haloB / p1H, tileW / p1W, tileH / p1H);
    }
    if (tileLocs.outRect) {
      gl.uniform4f(tileLocs.outRect, tileX / fullOutW, tileY / fullOutH, tileW / fullOutW, tileH / fullOutH);
    }

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.pass2RenderCount += 1;

    // Reset tile UV remaps to identity so any subsequent full-frame render stays pristine
    if (tileLocs.fboRect) gl.uniform4f(tileLocs.fboRect, 0, 0, 0, 0);
    if (tileLocs.outRect) gl.uniform4f(tileLocs.outRect, 0, 0, 0, 0);

    if (options?.destTopDownRgba) {
      const tileBytes = tileW * tileH * 4;
      if (!this.tileReadbackBuf || this.tileReadbackBuf.byteLength < tileBytes) {
        this.tileReadbackBuf = new Uint8Array(tileBytes);
      }
      const readBuf = this.tileReadbackBuf.subarray(0, tileBytes);
      gl.readPixels(0, 0, tileW, tileH, gl.RGBA, gl.UNSIGNED_BYTE, readBuf);

      const dst = options.destTopDownRgba;
      const tileRowBytes = tileW * 4;
      const dstStride = options.destRowStrideBytes ?? tileRowBytes;
      const dstBase = options.destByteOffset ?? 0;
      for (let y = 0; y < tileH; y++) {
        const srcOff = (tileH - 1 - y) * tileRowBytes;
        dst.set(readBuf.subarray(srcOff, srcOff + tileRowBytes), dstBase + y * dstStride);
      }
    }

    return true;
  }

  public sampleRenderedPixelAtUv(u: number, v: number): [number, number, number] | null {
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    const cu = Math.max(0, Math.min(1, u)), cv = Math.max(0, Math.min(1, v));
    if (this.mode === "webgl2" && this.hasHistReadback) {
      const buf = this.fboManager.getHistReadbackBuffer();
      const i = (Math.round((1 - cv) * (HISTOGRAM_FBO_HEIGHT - 1)) * HISTOGRAM_FBO_WIDTH + Math.round(cu * (HISTOGRAM_FBO_WIDTH - 1))) << 2;
      return [buf[i], buf[i + 1], buf[i + 2]];
    }
    return samplePixelFromCpuFallback(
      this.unclipped2dBuffer ?? this.destImageData?.data,
      this.renderWidth || this.imageWidth, this.renderHeight || this.imageHeight, cu, cv
    );
  }

  public dispose(releaseContext = false): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (typeof this.canvas.removeEventListener === "function") {
      this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
    const gl = this.gl;
    const glAlive = Boolean(gl && !(typeof gl.isContextLost === "function" && gl.isContextLost()));
    this.fboManager.dispose(glAlive ? gl : null);
    this.maskAtlas.dispose(glAlive ? gl : null);
    this.programCache.dispose(glAlive ? gl : null);
    if (gl && glAlive && releaseContext) gl.getExtension("WEBGL_lose_context")?.loseContext();

    this.clearGlHandleRefs(false);
    unmountSiblingFallbackCanvas2d(this.fallbackCanvas);
    if (this.canvas.style) this.canvas.style.opacity = "";
    this.fallbackCanvas = this.fallbackCtx2d = this.ctx2d = null;
    this.sourceImageData = this.sourceSampleImageData = this.destImageData = null;
    this.sourceAnalysisCache = this.unclipped2dBuffer = this.sourceHistogram = null;
    this.tileReadbackBuf = null;
    if (this.resizeSurface.canvas) {
      this.resizeSurface.canvas.width = 0;
      this.resizeSurface.canvas.height = 0;
    }
    this.lastImageSource = this.lastRenderState = this.resizeSurface.canvas = this.resizeSurface.ctx = null;
    this.initialized = false;
    this.onModeChange = undefined;
  }
}
