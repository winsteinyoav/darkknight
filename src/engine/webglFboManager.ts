import { HdrFboMode } from "../types/darkknight";
import type { ResolvedLut3d } from "./lut3dEngine";
import {
  POINT_CURVE_LUT_SIZE_F16,
  POINT_CURVE_LUT_SIZE_U8,
} from "./pipeline/mastery";

export const HISTOGRAM_FBO_WIDTH = 160;
export const HISTOGRAM_FBO_HEIGHT = 120;

function activateTexture0(gl: WebGL2RenderingContext): void {
  if (typeof gl.activeTexture === "function" && typeof gl.TEXTURE0 === "number") {
    gl.activeTexture(gl.TEXTURE0);
  }
}

function drainGlErrors(gl: WebGL2RenderingContext): number {
  if (typeof gl.getError !== "function") return 0;
  let firstErr = 0;
  for (let i = 0; i < 8; i++) {
    const err = gl.getError();
    if (!err) break;
    if (firstErr === 0) firstErr = err;
  }
  return firstErr;
}

function clearBoundFramebuffer(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  r = 0,
  g = 0,
  b = 0,
  a = 1
): void {
  if (typeof gl.viewport === "function" && width > 0 && height > 0) {
    gl.viewport(0, 0, width, height);
  }
  if (
    typeof gl.clearColor === "function" &&
    typeof gl.clear === "function" &&
    typeof gl.COLOR_BUFFER_BIT === "number"
  ) {
    gl.clearColor(r, g, b, a);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
}

export function createLinearTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  activateTexture0(gl);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

/**
 * Manages WebGL2 FBOs & core GPU texture/VAO resources:
 * - Fullscreen VAO, source texture, and 256x1 RGBA8 point-curve LUT texture
 * - Pass 1 FBO with RGBA16F HDR probing (EXT_color_buffer_float / half_float) & RGBA8 fallback
 * - Dedicated 160x120 unclipped Histogram FBO & readback buffer
 */
export class WebglFboManager {
  private vao: WebGLVertexArrayObject | null = null;
  private sourceTexture: WebGLTexture | null = null;
  private pointCurveLutTex: WebGLTexture | null = null;
  private pointCurveLutSize = POINT_CURVE_LUT_SIZE_U8;
  private pointCurveLutIsFloat = false;
  private lut3dTex: WebGLTexture | null = null;
  private lastLut3dKey = "";

  private pass1Fbo: WebGLFramebuffer | null = null;
  private pass1Tex: WebGLTexture | null = null;
  private pass1Width = 0;
  private pass1Height = 0;
  private pass1Valid = false;
  private dehazeFbo: WebGLFramebuffer | null = null;
  private dehazeTex: WebGLTexture | null = null;
  private dehazeWidth = 0;
  private dehazeHeight = 0;
  private dehazeValid = false;
  private denoiseFbo: WebGLFramebuffer | null = null;
  private denoiseTex: WebGLTexture | null = null;
  private denoiseWidth = 0;
  private denoiseHeight = 0;
  private denoiseValid = false;
  private useHdrFbo = false;
  private hdrFboMode: HdrFboMode = "rgba8";

  private histFbo: WebGLFramebuffer | null = null;
  private histTex: WebGLTexture | null = null;
  private readonly histReadbackBuffer = new Uint8Array(
    HISTOGRAM_FBO_WIDTH * HISTOGRAM_FBO_HEIGHT * 4
  );

  private onHdrFboModeChange?: (mode: HdrFboMode) => void;

  public setOnHdrFboModeChange(cb?: (mode: HdrFboMode) => void): void {
    this.onHdrFboModeChange = cb;
  }

  public getHdrFboMode(): HdrFboMode { return this.hdrFboMode; }
  public getVao(): WebGLVertexArrayObject | null { return this.vao; }
  public getSourceTexture(): WebGLTexture | null { return this.sourceTexture; }
  public getPointCurveLutTex(): WebGLTexture | null { return this.pointCurveLutTex; }
  public getPointCurveLutSize(): number { return this.pointCurveLutSize; }
  public isPointCurveLutFloat(): boolean { return this.pointCurveLutIsFloat; }
  public getPass1Fbo(): WebGLFramebuffer | null { return this.pass1Fbo; }
  public getPass1Tex(): WebGLTexture | null { return this.pass1Tex; }
  public hasValidPass1(): boolean {
    return this.pass1Valid && this.pass1Fbo !== null && this.pass1Tex !== null && this.pass1Width > 0 && this.pass1Height > 0;
  }
  public markPass1Valid(): void { this.pass1Valid = true; }
  public invalidatePass1(): void {
    this.pass1Valid = false;
    this.dehazeValid = false;
    this.denoiseValid = false;
  }
  public getDehazeFbo(): WebGLFramebuffer | null { return this.dehazeFbo; }
  public getDehazeTex(): WebGLTexture | null { return this.dehazeTex; }
  public hasValidDehaze(): boolean {
    return this.dehazeValid && this.dehazeFbo !== null && this.dehazeTex !== null && this.dehazeWidth > 0 && this.dehazeHeight > 0;
  }
  public markDehazeValid(): void { this.dehazeValid = true; }
  public invalidateDehaze(): void {
    this.dehazeValid = false;
    this.denoiseValid = false;
  }
  public getDenoiseFbo(): WebGLFramebuffer | null { return this.denoiseFbo; }
  public getDenoiseTex(): WebGLTexture | null { return this.denoiseTex; }
  public hasValidDenoise(): boolean {
    return this.denoiseValid && this.denoiseFbo !== null && this.denoiseTex !== null && this.denoiseWidth > 0 && this.denoiseHeight > 0;
  }
  public markDenoiseValid(): void { this.denoiseValid = true; }
  public invalidateDenoise(): void { this.denoiseValid = false; }
  public getHistFbo(): WebGLFramebuffer | null { return this.histFbo; }
  public getHistReadbackBuffer(): Uint8Array { return this.histReadbackBuffer; }

  public ensureLut3dTexture(
    gl: WebGL2RenderingContext,
    resolved: ResolvedLut3d
  ): WebGLTexture | null {
    if (
      typeof gl.TEXTURE_3D !== "number" ||
      typeof gl.texImage3D !== "function"
    ) {
      return null;
    }
    if (!this.lut3dTex) {
      this.lut3dTex = gl.createTexture();
      if (!this.lut3dTex) return null;
      this.lastLut3dKey = "";
    }
    if (this.lastLut3dKey !== resolved.key) {
      activateTexture0(gl);
      gl.bindTexture(gl.TEXTURE_3D, this.lut3dTex);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(
        gl.TEXTURE_3D,
        0,
        gl.RGBA8,
        resolved.size,
        resolved.size,
        resolved.size,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        resolved.rgba8Data
      );
      gl.bindTexture(gl.TEXTURE_3D, null);
      this.lastLut3dKey = resolved.key;
    }
    return this.lut3dTex;
  }

  private setHdrFboMode(next: HdrFboMode): void {
    if (this.hdrFboMode === next) return;
    this.hdrFboMode = next;
    this.onHdrFboModeChange?.(next);
  }

  public init(
    gl: WebGL2RenderingContext,
    lutBuffer: Uint8Array,
    lutFloatBuffer?: Float32Array
  ): boolean {
    const vao = gl.createVertexArray();
    const sourceTexture = createLinearTexture(gl);
    const pointCurveLutTex = createLinearTexture(gl);
    const pass1Tex = createLinearTexture(gl);
    const pass1Fbo = gl.createFramebuffer();
    const histTex = createLinearTexture(gl);
    const histFbo = gl.createFramebuffer();

    const cleanupPartial = () => {
      if (vao) gl.deleteVertexArray(vao);
      if (sourceTexture) gl.deleteTexture(sourceTexture);
      if (pointCurveLutTex) gl.deleteTexture(pointCurveLutTex);
      if (pass1Tex) gl.deleteTexture(pass1Tex);
      if (pass1Fbo) gl.deleteFramebuffer(pass1Fbo);
      if (histTex) gl.deleteTexture(histTex);
      if (histFbo) gl.deleteFramebuffer(histFbo);
    };

    if (!sourceTexture || !pointCurveLutTex || !pass1Tex || !pass1Fbo || !histTex || !histFbo) {
      cleanupPartial();
      return false;
    }

    // Initialize 1024x1 RGBA16F identity point-curve LUT when supported (core WebGL2),
    // with graceful fallback to 256x1 RGBA8 for minimal/legacy contexts.
    activateTexture0(gl);
    gl.bindTexture(gl.TEXTURE_2D, pointCurveLutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    let lutIsFloat = false;
    let lutSize = POINT_CURVE_LUT_SIZE_U8;
    if (typeof gl.RGBA16F === "number" && typeof gl.FLOAT === "number") {
      try {
        const fBuf =
          lutFloatBuffer && lutFloatBuffer.length >= POINT_CURVE_LUT_SIZE_F16 * 4
            ? lutFloatBuffer
            : new Float32Array(POINT_CURVE_LUT_SIZE_F16 * 4);
        const invMax = 1.0 / (POINT_CURVE_LUT_SIZE_F16 - 1);
        for (let i = 0; i < POINT_CURVE_LUT_SIZE_F16; i++) {
          const v = i * invMax;
          const o4 = i * 4;
          fBuf[o4] = fBuf[o4 + 1] = fBuf[o4 + 2] = v;
          fBuf[o4 + 3] = 1.0;
        }
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA16F,
          POINT_CURVE_LUT_SIZE_F16,
          1,
          0,
          gl.RGBA,
          gl.FLOAT,
          fBuf
        );
        const err = typeof gl.getError === "function" ? gl.getError() : 0;
        if (err === 0) {
          lutIsFloat = true;
          lutSize = POINT_CURVE_LUT_SIZE_F16;
        }
      } catch {
        lutIsFloat = false;
      }
    }
    if (!lutIsFloat) {
      for (let i = 0; i < POINT_CURVE_LUT_SIZE_U8; i++) {
        const o4 = i * 4;
        lutBuffer[o4] = lutBuffer[o4 + 1] = lutBuffer[o4 + 2] = i;
        lutBuffer[o4 + 3] = 255;
      }
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        POINT_CURVE_LUT_SIZE_U8,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        lutBuffer
      );
    }

    // Initialize dedicated 160x120 Histogram FBO once
    activateTexture0(gl);
    gl.bindTexture(gl.TEXTURE_2D, histTex);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA8, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT,
      0, gl.RGBA, gl.UNSIGNED_BYTE, null
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, histFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, histTex, 0);
    activateTexture0(gl);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const histStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (histStatus === gl.FRAMEBUFFER_COMPLETE) {
      clearBoundFramebuffer(gl, HISTOGRAM_FBO_WIDTH, HISTOGRAM_FBO_HEIGHT, 0, 0, 0, 1);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (histStatus !== gl.FRAMEBUFFER_COMPLETE) {
      console.warn("WebGL2 Histogram FBO incomplete:", histStatus);
      cleanupPartial();
      return false;
    }

    const hdrSupported = this.probeHdrFloatFbo(gl, pass1Tex, pass1Fbo);

    this.vao = vao;
    this.sourceTexture = sourceTexture;
    this.pointCurveLutTex = pointCurveLutTex;
    this.pointCurveLutSize = lutSize;
    this.pointCurveLutIsFloat = lutIsFloat;
    this.pass1Tex = pass1Tex;
    this.pass1Fbo = pass1Fbo;
    this.pass1Width = 0;
    this.pass1Height = 0;
    this.pass1Valid = false;
    this.useHdrFbo = hdrSupported;
    this.histTex = histTex;
    this.histFbo = histFbo;
    this.setHdrFboMode(hdrSupported ? "rgba16f" : "rgba8");
    return true;
  }

  private probeHdrFloatFbo(
    gl: WebGL2RenderingContext,
    pass1Tex: WebGLTexture,
    pass1Fbo: WebGLFramebuffer
  ): boolean {
    const hasFloatExt =
      Boolean(gl.getExtension("EXT_color_buffer_float")) ||
      Boolean(gl.getExtension("EXT_color_buffer_half_float"));
    if (!hasFloatExt || typeof gl.RGBA16F !== "number" || typeof gl.HALF_FLOAT !== "number") {
      return false;
    }

    try {
      drainGlErrors(gl);
      activateTexture0(gl);
      gl.bindTexture(gl.TEXTURE_2D, pass1Tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 1, 1, 0, gl.RGBA, gl.HALF_FLOAT, null);
      const texErr = drainGlErrors(gl);
      gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pass1Tex, 0);
      activateTexture0(gl);
      gl.bindTexture(gl.TEXTURE_2D, null);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (texErr !== 0 || status !== gl.FRAMEBUFFER_COMPLETE) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        drainGlErrors(gl);
        return false;
      }
      // Verify a real clear into the RGBA16F attachment succeeds without driver errors
      clearBoundFramebuffer(gl, 1, 1, 0.25, 0.5, 0.75, 1.0);
      const clearErr = drainGlErrors(gl);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return clearErr === 0;
    } catch {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      drainGlErrors(gl);
      return false;
    }
  }

  private allocateAndVerifyFboTexture(
    gl: WebGL2RenderingContext,
    fbo: WebGLFramebuffer,
    tex: WebGLTexture,
    width: number,
    height: number,
    useHdr: boolean
  ): boolean {
    drainGlErrors(gl);
    activateTexture0(gl);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (useHdr && typeof gl.RGBA16F === "number" && typeof gl.HALF_FLOAT === "number") {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    const texErr = drainGlErrors(gl);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    // Unbind color attachment from TEXTURE0 before status/clear so tile GPUs never observe a feedback loop
    activateTexture0(gl);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (texErr !== 0 || status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      drainGlErrors(gl);
      return false;
    }
    clearBoundFramebuffer(gl, width, height, 0, 0, 0, 1);
    const clearErr = drainGlErrors(gl);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return clearErr === 0;
  }

  /**
   * Immediately downgrades ALL offscreen FBOs (`pass1Tex`, `dehazeTex`, `denoiseTex`) from
   * `RGBA16F` to `RGBA8` (`UNSIGNED_BYTE`) if a full-resolution float allocation/draw fails
   * (OOM or mobile driver bug), verifying `FRAMEBUFFER_COMPLETE` cleanly.
   */
  public downgradeHdrToRgba8(
    gl: WebGL2RenderingContext,
    skipFbo?: "pass1" | "dehaze" | "denoise"
  ): boolean {
    this.useHdrFbo = false;
    this.pass1Valid = false;
    this.dehazeValid = false;
    this.denoiseValid = false;
    this.setHdrFboMode("rgba8");

    let ok = true;
    if (skipFbo !== "pass1" && this.pass1Fbo && this.pass1Tex && this.pass1Width > 0 && this.pass1Height > 0) {
      if (!this.allocateAndVerifyFboTexture(gl, this.pass1Fbo, this.pass1Tex, this.pass1Width, this.pass1Height, false)) {
        this.pass1Width = 0;
        this.pass1Height = 0;
        ok = false;
      }
    }
    if (skipFbo !== "dehaze" && this.dehazeFbo && this.dehazeTex && this.dehazeWidth > 0 && this.dehazeHeight > 0) {
      if (!this.allocateAndVerifyFboTexture(gl, this.dehazeFbo, this.dehazeTex, this.dehazeWidth, this.dehazeHeight, false)) {
        this.dehazeWidth = 0;
        this.dehazeHeight = 0;
        ok = false;
      }
    }
    if (skipFbo !== "denoise" && this.denoiseFbo && this.denoiseTex && this.denoiseWidth > 0 && this.denoiseHeight > 0) {
      if (!this.allocateAndVerifyFboTexture(gl, this.denoiseFbo, this.denoiseTex, this.denoiseWidth, this.denoiseHeight, false)) {
        this.denoiseWidth = 0;
        this.denoiseHeight = 0;
        ok = false;
      }
    }
    return ok;
  }

  public ensurePass1Size(gl: WebGL2RenderingContext, width: number, height: number): boolean {
    if (!this.pass1Fbo || !this.pass1Tex) return false;
    if (this.pass1Width === width && this.pass1Height === height) return true;
    this.pass1Valid = false;

    if (this.useHdrFbo && typeof gl.RGBA16F === "number" && typeof gl.HALF_FLOAT === "number") {
      if (this.allocateAndVerifyFboTexture(gl, this.pass1Fbo, this.pass1Tex, width, height, true)) {
        this.pass1Width = width;
        this.pass1Height = height;
        this.setHdrFboMode("rgba16f");
        return true;
      }
      this.downgradeHdrToRgba8(gl, "pass1");
    }

    if (!this.allocateAndVerifyFboTexture(gl, this.pass1Fbo, this.pass1Tex, width, height, false)) {
      return false;
    }

    this.pass1Width = width;
    this.pass1Height = height;
    return true;
  }

  /**
   * Lazily allocates/resizes the Pass 1.5 ping-pong FBO used when v2 DCP Dehaze
   * is combined with downstream spatial filters (Clarity, Texture, Sharpness, Halation, NR),
   * preventing downstream stages from subtracting pre-Dehaze blur from post-Dehaze pixels.
   */
  public ensureDehazeSize(gl: WebGL2RenderingContext, width: number, height: number): boolean {
    if (!this.dehazeFbo || !this.dehazeTex) {
      const tex = createLinearTexture(gl);
      const fbo = gl.createFramebuffer();
      if (!tex || !fbo) {
        if (tex) gl.deleteTexture(tex);
        if (fbo) gl.deleteFramebuffer(fbo);
        return false;
      }
      this.dehazeTex = tex;
      this.dehazeFbo = fbo;
      this.dehazeWidth = 0;
      this.dehazeHeight = 0;
      this.dehazeValid = false;
    }
    if (this.dehazeWidth === width && this.dehazeHeight === height) return true;
    this.dehazeValid = false;

    if (this.useHdrFbo && typeof gl.RGBA16F === "number" && typeof gl.HALF_FLOAT === "number") {
      if (this.allocateAndVerifyFboTexture(gl, this.dehazeFbo, this.dehazeTex, width, height, true)) {
        this.dehazeWidth = width;
        this.dehazeHeight = height;
        return true;
      }
      this.downgradeHdrToRgba8(gl, "dehaze");
    }

    if (!this.allocateAndVerifyFboTexture(gl, this.dehazeFbo, this.dehazeTex, width, height, false)) {
      return false;
    }
    this.dehazeWidth = width;
    this.dehazeHeight = height;
    return true;
  }

  /**
   * Lazily allocates/resizes the Pass 2A post-Denoise ping-pong FBO used when
   * Noise Reduction (`nrLuminance > 0 || nrColor > 0`) is combined with Sharpness
   * (or local mask Clarity/Sharpness), ensuring Stage F.3 Sharpness samples
   * post-Denoise pixels instead of re-injecting pre-Denoise noise spikes.
   */
  public ensureDenoiseSize(gl: WebGL2RenderingContext, width: number, height: number): boolean {
    if (!this.denoiseFbo || !this.denoiseTex) {
      const tex = createLinearTexture(gl);
      const fbo = gl.createFramebuffer();
      if (!tex || !fbo) {
        if (tex) gl.deleteTexture(tex);
        if (fbo) gl.deleteFramebuffer(fbo);
        return false;
      }
      this.denoiseTex = tex;
      this.denoiseFbo = fbo;
      this.denoiseWidth = 0;
      this.denoiseHeight = 0;
      this.denoiseValid = false;
    }
    if (this.denoiseWidth === width && this.denoiseHeight === height) return true;
    this.denoiseValid = false;

    if (this.useHdrFbo && typeof gl.RGBA16F === "number" && typeof gl.HALF_FLOAT === "number") {
      if (this.allocateAndVerifyFboTexture(gl, this.denoiseFbo, this.denoiseTex, width, height, true)) {
        this.denoiseWidth = width;
        this.denoiseHeight = height;
        return true;
      }
      this.downgradeHdrToRgba8(gl, "denoise");
    }

    if (!this.allocateAndVerifyFboTexture(gl, this.denoiseFbo, this.denoiseTex, width, height, false)) {
      return false;
    }
    this.denoiseWidth = width;
    this.denoiseHeight = height;
    return true;
  }

  public clearGlHandleRefs(notifyHdrChange = false): void {
    this.vao = null;
    this.sourceTexture = null;
    this.pointCurveLutTex = null;
    this.pointCurveLutSize = POINT_CURVE_LUT_SIZE_U8;
    this.pointCurveLutIsFloat = false;
    this.lut3dTex = null;
    this.lastLut3dKey = "";
    this.pass1Fbo = null;
    this.pass1Tex = null;
    this.pass1Width = 0;
    this.pass1Height = 0;
    this.pass1Valid = false;
    this.dehazeFbo = null;
    this.dehazeTex = null;
    this.dehazeWidth = 0;
    this.dehazeHeight = 0;
    this.dehazeValid = false;
    this.denoiseFbo = null;
    this.denoiseTex = null;
    this.denoiseWidth = 0;
    this.denoiseHeight = 0;
    this.denoiseValid = false;
    this.useHdrFbo = false;
    this.histFbo = null;
    this.histTex = null;
    if (notifyHdrChange) {
      this.setHdrFboMode("rgba8");
    } else {
      this.hdrFboMode = "rgba8";
    }
  }

  public dispose(gl: WebGL2RenderingContext | null): void {
    if (gl && !(typeof gl.isContextLost === "function" && gl.isContextLost())) {
      if (this.sourceTexture) gl.deleteTexture(this.sourceTexture);
      if (this.pointCurveLutTex) gl.deleteTexture(this.pointCurveLutTex);
      if (this.lut3dTex) gl.deleteTexture(this.lut3dTex);
      if (this.pass1Tex) gl.deleteTexture(this.pass1Tex);
      if (this.pass1Fbo) gl.deleteFramebuffer(this.pass1Fbo);
      if (this.dehazeTex) gl.deleteTexture(this.dehazeTex);
      if (this.dehazeFbo) gl.deleteFramebuffer(this.dehazeFbo);
      if (this.denoiseTex) gl.deleteTexture(this.denoiseTex);
      if (this.denoiseFbo) gl.deleteFramebuffer(this.denoiseFbo);
      if (this.histTex) gl.deleteTexture(this.histTex);
      if (this.histFbo) gl.deleteFramebuffer(this.histFbo);
      if (this.vao) gl.deleteVertexArray(this.vao);
    }
    this.clearGlHandleRefs(false);
    this.onHdrFboModeChange = undefined;
  }
}
