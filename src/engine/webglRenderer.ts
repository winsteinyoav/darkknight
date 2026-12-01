import { ClippingThresholdMode, EditSettings, HdrFboMode, SplitOrientation, hasLut3dEdits, normalizeEditSettings } from "../types/darkknight";
import {
  HistogramData, applyFullPipelineToRgba, computeHistogramFromRgba,
  getOutputDimensions, mapOutputUvToSourceUv,
} from "./colorPipeline";
import { resolveLut3dData } from "./lut3dEngine";
import { computeHiDpiBackingSize, getEffectiveDpr } from "./hidpi";
import { computePass1Signature } from "./pass1Signature";
import { computeSourceHistogramFromImage, mountSiblingFallbackCanvas2d, rasterizeImageToData } from "./previewImageCache";
import { applySoftProofOverlay2d } from "./shaders/spatialDisplayPass.frag";
import { bindPass1Uniforms, bindPass2Uniforms, createUniformScratch } from "./webglUniformBinders";
import { HISTOGRAM_FBO_HEIGHT, HISTOGRAM_FBO_WIDTH, WebglFboManager } from "./webglFboManager";
import { WebglProgramCache } from "./webglProgramCache";
import { publishScopeReadbackFrame } from "../store/histogramChannel";

export {
  DECODED_IMAGE_CACHE_MAX_ENTRIES, DecodedImageLruCache, clearDecodedImageCache,
  computeDataUrlCacheKey, computeSourceHistogramFromImage, loadCachedPreviewImage,
  loadImageFromDataUrl, previewImageLruCache, type CachedDecodedImage,
} from "./previewImageCache";
export { renderEditedBlob, stampWatermarkOnCanvas } from "./blobExporter";
export { HISTOGRAM_FBO_HEIGHT, HISTOGRAM_FBO_WIDTH } from "./webglFboManager";

export interface DevelopRenderOptions {
  applyCrop?: boolean;
  showShadowClipping?: boolean;
  showHighlightClipping?: boolean;
  clippingThresholdMode?: ClippingThresholdMode;
  showMaskOverlay?: boolean;
  activeMaskId?: string | null;
  softProofMode?: boolean;
  splitOrientation?: SplitOrientation;
}

type ImageInput = HTMLImageElement | HTMLCanvasElement | ImageBitmap;

export class DevelopRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private fallbackCtx2d: CanvasRenderingContext2D | null = null;
  private readonly fboManager = new WebglFboManager();
  private readonly programCache = new WebglProgramCache();
  private readonly uniformScratch = createUniformScratch();

  private resizeCanvas: HTMLCanvasElement | null = null;
  private resizeCtx: CanvasRenderingContext2D | null = null;
  private sourceImageData: ImageData | null = null;
  private sourceSampleImageData: ImageData | null = null;
  private sourceAnalysisCache: {
    data: Uint8ClampedArray; width: number; height: number; maxW: number; maxH: number;
  } | null = null;
  private destImageData: ImageData | null = null;
  private unclipped2dBuffer: Uint8ClampedArray | null = null;
  private sourceHistogram: HistogramData | null = null;

  private contextLost = false;
  private hasHistReadback = false;
  private sourceVersion = 0;
  private lastPass1Signature = "";
  private pass1RenderCount = 0;
  private pass2RenderCount = 0;
  private cachedCssWidth = 0;
  private cachedCssHeight = 0;
  private hasMeasuredCssSize = false;
  private resizeObserver: ResizeObserver | null = null;
  private lastImageSource: ImageInput | null = null;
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
    this.mountFallbackCanvas2d();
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
      this.unmountFallbackCanvas2d();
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

  constructor(canvas: HTMLCanvasElement, onModeChange?: (mode: "webgl2" | "canvas2d") => void) {
    this.canvas = canvas;
    this.onModeChange = onModeChange;
    if (typeof this.canvas.addEventListener === "function") {
      this.canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
    if (
      typeof ResizeObserver !== "undefined" &&
      typeof Element !== "undefined" &&
      this.canvas instanceof Element
    ) {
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
      this.ctx2d = canvas.getContext("2d", { willReadFrequently: true });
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
    this.fboManager.clearGlHandleRefs(notifyHdrChange);
  }

  private ensureResizeCtx(width: number, height: number): CanvasRenderingContext2D | null {
    if (typeof document === "undefined") return null;
    if (!this.resizeCanvas) {
      this.resizeCanvas = document.createElement("canvas");
      this.resizeCtx = this.resizeCanvas.getContext("2d");
    }
    if (!this.resizeCtx) return null;
    if (this.resizeCanvas.width !== width || this.resizeCanvas.height !== height) {
      this.resizeCanvas.width = width;
      this.resizeCanvas.height = height;
    }
    return this.resizeCtx;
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

  private mountFallbackCanvas2d(): void {
    if (this.ctx2d || this.fallbackCtx2d) return;
    const mounted = mountSiblingFallbackCanvas2d(this.canvas);
    if (!mounted) return;
    this.fallbackCanvas = mounted.canvas;
    this.fallbackCtx2d = mounted.ctx;
  }

  private unmountFallbackCanvas2d(): void {
    if (this.fallbackCanvas) {
      this.fallbackCanvas.remove();
      this.fallbackCanvas.width = this.fallbackCanvas.height = 0;
    }
    this.fallbackCanvas = this.fallbackCtx2d = null;
  }

  private prepareCpuFallbackFromLastImage(): void {
    if (!this.lastImageSource || this.imageWidth <= 0 || this.imageHeight <= 0) return;
    const data = rasterizeImageToData(this.lastImageSource, this.imageWidth, this.imageHeight);
    if (!data) return;
    this.sourceImageData = data;
    const active2d = this.ctx2d ?? this.fallbackCtx2d;
    if (active2d) this.destImageData = active2d.createImageData(this.imageWidth, this.imageHeight);
    this.unclipped2dBuffer = new Uint8ClampedArray(this.imageWidth * this.imageHeight * 4);
  }

  private getMaxTextureSize(): number | null {
    if (!this.gl || this.isContextLost() || typeof this.gl.getParameter !== "function") return null;
    const raw = Number(this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE));
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }

  public setImage(img: ImageInput, maxDimension = 1600, cachedSourceHistogram?: HistogramData | null): void {
    const naturalW = "naturalWidth" in img ? img.naturalWidth : img.width;
    const naturalH = "naturalHeight" in img ? img.naturalHeight : img.height;
    if (naturalW <= 0 || naturalH <= 0) return;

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
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    this.sourceHistogram =
      cachedSourceHistogram !== undefined ? cachedSourceHistogram : computeSourceHistogramFromImage(img);

    const sourceTexture = this.fboManager.getSourceTexture();
    if (this.gl && sourceTexture && !this.isContextLost()) {
      let uploadSource: TexImageSource = img;
      if (naturalW > targetW || naturalH > targetH) {
        const ctx = this.ensureResizeCtx(targetW, targetH);
        if (ctx && this.resizeCanvas) {
          ctx.drawImage(img, 0, 0, targetW, targetH);
          uploadSource = this.resizeCanvas;
        }
      }
      this.gl.viewport(0, 0, targetW, targetH);
      this.gl.bindTexture(this.gl.TEXTURE_2D, sourceTexture);
      this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 1);
      this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, uploadSource);
    } else if (this.ctx2d || this.contextLost) {
      this.prepareCpuFallbackFromLastImage();
      if (!this.sourceHistogram && this.sourceImageData) {
        this.sourceHistogram = computeHistogramFromRgba(this.sourceImageData.data, 2);
      }
    }
  }

  public getSourceAnalysisBuffer(
    maxW = 160,
    maxH = 120
  ): { data: Uint8ClampedArray; width: number; height: number } | null {
    const capW = Math.max(1, maxW | 0);
    const capH = Math.max(1, maxH | 0);
    if (this.sourceAnalysisCache?.maxW === capW && this.sourceAnalysisCache.maxH === capH) {
      const { data, width, height } = this.sourceAnalysisCache;
      return { data, width, height };
    }
    if (this.imageWidth <= 0 || this.imageHeight <= 0) return null;

    const scale = Math.min(1, capW / this.imageWidth, capH / this.imageHeight);
    const aw = Math.max(1, Math.round(this.imageWidth * scale));
    const ah = Math.max(1, Math.round(this.imageHeight * scale));

    if (this.lastImageSource) {
      const imgData = rasterizeImageToData(this.lastImageSource, aw, ah);
      if (imgData) {
        this.sourceAnalysisCache = { data: imgData.data, width: aw, height: ah, maxW: capW, maxH: capH };
        return { data: imgData.data, width: aw, height: ah };
      }
    }
    if (!this.sourceImageData) return null;

    const { data: sData, width: sW, height: sH } = this.sourceImageData;
    const out = new Uint8ClampedArray(aw * ah * 4);
    for (let y = 0; y < ah; y++) {
      const sy = Math.min(sH - 1, Math.floor((y * sH) / ah));
      for (let x = 0; x < aw; x++) {
        const si = (sy * sW + Math.min(sW - 1, Math.floor((x * sW) / aw))) << 2;
        const di = (y * aw + x) << 2;
        out[di] = sData[si]; out[di + 1] = sData[si + 1];
        out[di + 2] = sData[si + 2]; out[di + 3] = sData[si + 3];
      }
    }
    this.sourceAnalysisCache = { data: out, width: aw, height: ah, maxW: capW, maxH: capH };
    return { data: out, width: aw, height: ah };
  }

  public sampleSourcePixelRgb(normX: number, normY: number): { r: number; g: number; b: number } | null {
    if (!this.sourceImageData && !this.sourceSampleImageData && this.lastImageSource && this.imageWidth > 0 && this.imageHeight > 0) {
      const scale = Math.min(1, 512 / Math.max(this.imageWidth, this.imageHeight));
      this.sourceSampleImageData = rasterizeImageToData(
        this.lastImageSource,
        Math.max(1, Math.round(this.imageWidth * scale)),
        Math.max(1, Math.round(this.imageHeight * scale))
      );
    }
    const buf = this.sourceImageData ?? this.sourceSampleImageData;
    if (!buf || buf.width <= 0 || buf.height <= 0) return null;

    const uOut = Math.max(0, Math.min(1, Number.isFinite(normX) ? normX : 0.5));
    const vOut = Math.max(0, Math.min(1, Number.isFinite(normY) ? normY : 0.5));
    const [srcU, srcV] = this.lastRenderState
      ? mapOutputUvToSourceUv(uOut, vOut, this.imageWidth, this.imageHeight, this.lastRenderState.edits, this.lastRenderState.options?.applyCrop ?? true)
      : [uOut, vOut];

    const cx = Math.max(0, Math.min(buf.width - 1, Math.round(srcU * (buf.width - 1))));
    const cy = Math.max(0, Math.min(buf.height - 1, Math.round(srcV * (buf.height - 1))));
    let sumR = 0, sumG = 0, sumB = 0, count = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const rowOff = Math.max(0, Math.min(buf.height - 1, cy + dy)) * buf.width;
      for (let dx = -1; dx <= 1; dx++) {
        const idx = (rowOff + Math.max(0, Math.min(buf.width - 1, cx + dx))) << 2;
        sumR += buf.data[idx]; sumG += buf.data[idx + 1]; sumB += buf.data[idx + 2];
        count++;
      }
    }
    if (count === 0) return null;
    const inv = 1.0 / (count * 255.0);
    return { r: sumR * inv, g: sumG * inv, b: sumB * inv };
  }

  private computeBackingSize(outW: number, outH: number, dpr: number): { width: number; height: number } {
    if (dpr <= 1) return { width: outW, height: outH };
    if (
      this.canvas.width <= 0 || this.canvas.height <= 0 ||
      Math.abs(this.canvas.width * outH - this.canvas.height * outW) > Math.max(outW, outH) * 2
    ) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }
    if (!this.hasMeasuredCssSize && typeof this.canvas.getBoundingClientRect === "function") {
      const rect = this.canvas.getBoundingClientRect();
      this.cachedCssWidth = rect.width;
      this.cachedCssHeight = rect.height;
      this.hasMeasuredCssSize = true;
    }
    const size = computeHiDpiBackingSize(outW, outH, this.cachedCssWidth, this.cachedCssHeight, dpr);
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
    rawEdits: EditSettings,
    showBefore = false,
    splitPosition = -1,
    options?: DevelopRenderOptions
  ): void {
    if (this.imageWidth <= 0 || this.imageHeight <= 0) return;
    const edits = normalizeEditSettings(rawEdits);
    const normOpts: Required<DevelopRenderOptions> = {
      applyCrop: options?.applyCrop ?? true,
      showShadowClipping: options?.showShadowClipping ?? false,
      showHighlightClipping: options?.showHighlightClipping ?? false,
      clippingThresholdMode: options?.clippingThresholdMode ?? "off",
      showMaskOverlay: options?.showMaskOverlay ?? false,
      activeMaskId: options?.activeMaskId ?? null,
      softProofMode: options?.softProofMode ?? false,
      splitOrientation: options?.splitOrientation ?? "vertical",
    };
    this.lastRenderState = { edits, showBefore, splitPosition, options: normOpts };

    const {
      applyCrop, showShadowClipping, showHighlightClipping, clippingThresholdMode,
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
      const pass1Sig = computePass1Signature(
        this.sourceVersion, outW, outH, applyCrop, showBefore, edits
      );
      if (pass1Sig !== this.lastPass1Signature || !this.fboManager.hasValidPass1()) {
        const activePass1 = this.programCache.getPass1Variant(gl, !showBefore && edits.spots.length > 0) ?? pass1Base;
        gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Fbo);
        gl.viewport(0, 0, outW, outH);
        bindPass1Uniforms({
          gl, program: activePass1.program, vao, sourceTexture,
          pointCurveLutTex: this.fboManager.getPointCurveLutTex(), u1: activePass1.uniforms,
          scratch: this.uniformScratch, edits, showBefore, applyCrop,
          outW, outH, rotWidth, rotHeight,
        });
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.fboManager.markPass1Valid();
        this.lastPass1Signature = pass1Sig;
        this.pass1RenderCount += 1;
      }

      const needNightDenoise = !showBefore && edits.nrNightMode && (edits.nrLuminance > 0 || edits.nrColor > 0);
      const needMasks = !showBefore && edits.masks.length > 0;
      const needBrushMask = needMasks && edits.masks.some((m) => m.type === "brush");
      const needDcpDehaze = !showBefore && edits.processVersion >= 2 && Math.abs(edits.dehaze) > 1e-4;
      const resolvedLut = !showBefore && hasLut3dEdits(edits.lut3d) ? resolveLut3dData(edits.lut3d) : null;
      const lut3dTexture = resolvedLut ? this.fboManager.ensureLut3dTexture(gl, resolvedLut) : null;
      const needHalation = !showBefore && edits.halationAmount > 1e-4;
      const activePass2 =
        this.programCache.getPass2Variant(gl, needNightDenoise, needMasks, enableSoftProof, needBrushMask, needDcpDehaze, Boolean(lut3dTexture), needHalation) ??
        pass2Base;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, backingW, backingH);
      bindPass2Uniforms({
        gl, program: activePass2.program, vao, pass1Tex, sourceTexture, u2: activePass2.uniforms,
        scratch: this.uniformScratch, edits, showBefore, activeSplit, splitOrientation, applyCrop,
        outW, outH, rotWidth, rotHeight, targetW: outW, targetH: outH, showShadowClipping, showHighlightClipping,
        clippingThresholdMode, showMaskOverlay, activeMaskId, softProofMode: enableSoftProof,
        lut3dTexture, lut3dSize: resolvedLut?.size ?? 0, lut3dIntensity: resolvedLut ? edits.lut3d.intensity / 100 : 0,
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.pass2RenderCount += 1;
      return;
    }

    if (!this.sourceImageData) return;
    const needed = outW * outH * 4;
    if (!this.unclipped2dBuffer || this.unclipped2dBuffer.length !== needed) {
      this.unclipped2dBuffer = new Uint8ClampedArray(needed);
    }

    const active2d = this.ctx2d ?? this.fallbackCtx2d;
    if (!active2d) {
      applyFullPipelineToRgba(
        this.sourceImageData.data, this.imageWidth, this.imageHeight, this.unclipped2dBuffer, outW, outH, edits,
        { showBefore, splitX: activeSplit, splitOrientation, applyCrop, showShadowClipping: false, showHighlightClipping: false, clippingThresholdMode: "off", showMaskOverlay: false, activeMaskId: null }
      );
      return;
    }
    const targetCanvas = this.ctx2d ? this.canvas : this.fallbackCanvas!;
    if (targetCanvas.width !== backingW || targetCanvas.height !== backingH) {
      targetCanvas.width = backingW;
      targetCanvas.height = backingH;
    }
    if (!this.destImageData || this.destImageData.width !== outW || this.destImageData.height !== outH) {
      this.destImageData = active2d.createImageData(outW, outH);
    }
    applyFullPipelineToRgba(
      this.sourceImageData.data, this.imageWidth, this.imageHeight, this.destImageData.data, outW, outH, edits,
      { showBefore, splitX: activeSplit, splitOrientation, applyCrop, showShadowClipping, showHighlightClipping, clippingThresholdMode, showMaskOverlay, activeMaskId, unclippedDst: this.unclipped2dBuffer }
    );
    if (enableSoftProof && clippingThresholdMode === "off") {
      applySoftProofOverlay2d(
        this.destImageData.data, this.unclipped2dBuffer, outW, outH, activeSplit, showShadowClipping, showHighlightClipping, splitOrientation
      );
    }
    if (backingW !== outW || backingH !== outH) {
      const ctx = this.ensureResizeCtx(outW, outH);
      if (ctx && this.resizeCanvas) {
        ctx.putImageData(this.destImageData, 0, 0);
        active2d.imageSmoothingEnabled = true;
        active2d.drawImage(this.resizeCanvas, 0, 0, backingW, backingH);
        return;
      }
    }
    active2d.putImageData(this.destImageData, 0, 0);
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
      const needNightDenoise = !showBefore && edits.nrNightMode && (edits.nrLuminance > 0 || edits.nrColor > 0);
      const needMasks = !showBefore && edits.masks.length > 0;
      const needBrushMask = needMasks && edits.masks.some((m) => m.type === "brush");
      const needDcpDehaze = !showBefore && edits.processVersion >= 2 && Math.abs(edits.dehaze) > 1e-4;
      const resolvedLut = !showBefore && hasLut3dEdits(edits.lut3d) ? resolveLut3dData(edits.lut3d) : null;
      const lut3dTexture = resolvedLut ? this.fboManager.ensureLut3dTexture(gl, resolvedLut) : null;
      const needHalation = !showBefore && edits.halationAmount > 1e-4;
      // Display-only soft-proof gamut warning NEVER runs on the 160x120 Histogram FBO
      const activePass2 =
        this.programCache.getPass2Variant(gl, needNightDenoise, needMasks, false, needBrushMask, needDcpDehaze, Boolean(lut3dTexture), needHalation) ??
        pass2Base;
      const readback = this.fboManager.getHistReadbackBuffer();

      const { rotWidth, rotHeight } = getOutputDimensions(
        this.imageWidth, this.imageHeight, edits, options?.applyCrop ?? true
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, histFbo);
      gl.viewport(0, 0, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT);
      bindPass2Uniforms({
        gl, program: activePass2.program, vao: this.fboManager.getVao(), pass1Tex,
        sourceTexture: this.fboManager.getSourceTexture(), u2: activePass2.uniforms,
        scratch: this.uniformScratch, edits, showBefore, activeSplit,
        splitOrientation: options?.splitOrientation ?? "vertical",
        applyCrop: options?.applyCrop ?? true,
        outW: w, outH: h, rotWidth, rotHeight, targetW: HISTOGRAM_FBO_WIDTH, targetH: HISTOGRAM_FBO_HEIGHT,
        showShadowClipping: false, showHighlightClipping: false, clippingThresholdMode: "off",
        showMaskOverlay: false, activeMaskId: null, softProofMode: false,
        lut3dTexture, lut3dSize: resolvedLut?.size ?? 0, lut3dIntensity: resolvedLut ? edits.lut3d.intensity / 100 : 0,
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, readback);
      this.hasHistReadback = true;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width || w, this.canvas.height || h);
      publishScopeReadbackFrame(readback, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT);
      return computeHistogramFromRgba(readback, 1);
    }

    const buf = this.unclipped2dBuffer ?? this.destImageData?.data;
    if (!buf) return null;
    publishScopeReadbackFrame(buf, w, h);
    const totalPixels = w * h;
    return computeHistogramFromRgba(buf, totalPixels > 400_000 ? 4 : totalPixels > 120_000 ? 2 : 1);
  }

  public sampleRenderedPixelAtUv(u: number, v: number): [number, number, number] | null {
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    const cu = Math.max(0, Math.min(1, u)), cv = Math.max(0, Math.min(1, v));
    if (this.mode === "webgl2" && this.hasHistReadback) {
      const buf = this.fboManager.getHistReadbackBuffer();
      const i = (Math.round((1 - cv) * (HISTOGRAM_FBO_HEIGHT - 1)) * HISTOGRAM_FBO_WIDTH + Math.round(cu * (HISTOGRAM_FBO_WIDTH - 1))) << 2;
      return [buf[i], buf[i + 1], buf[i + 2]];
    }
    const buf = this.unclipped2dBuffer ?? this.destImageData?.data;
    const w = this.renderWidth || this.imageWidth, h = this.renderHeight || this.imageHeight;
    if (!buf || w <= 0 || h <= 0 || buf.length < w * h * 4) return null;
    const i = (Math.round(cv * (h - 1)) * w + Math.round(cu * (w - 1))) << 2;
    return [buf[i], buf[i + 1], buf[i + 2]];
  }

  public dispose(releaseContext = false): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (typeof this.canvas.removeEventListener === "function") {
      this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
    const gl = this.gl;
    const glAlive = Boolean(gl && !(typeof gl.isContextLost === "function" && gl.isContextLost()));
    this.fboManager.dispose(glAlive ? gl : null);
    this.programCache.dispose(glAlive ? gl : null);
    if (gl && glAlive && releaseContext) gl.getExtension("WEBGL_lose_context")?.loseContext();

    this.clearGlHandleRefs(false);
    this.unmountFallbackCanvas2d();
    this.ctx2d = null;
    this.sourceImageData = this.sourceSampleImageData = this.destImageData = null;
    this.sourceAnalysisCache = this.unclipped2dBuffer = this.sourceHistogram = null;
    this.lastImageSource = this.lastRenderState = this.resizeCanvas = this.resizeCtx = null;
    this.onModeChange = undefined;
  }
}
