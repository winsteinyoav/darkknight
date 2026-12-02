import {
  PASS1_VERTEX_SHADER_SOURCE,
  PASS2_VERTEX_SHADER_SOURCE,
} from "./shaders/fullscreen.vert";
import { buildColorPassFragmentShaderSource } from "./shaders/colorPass.frag";
import { buildSpatialDisplayPassFragmentShaderSource } from "./shaders/spatialDisplayPass.frag";
import {
  PASS1_ARRAY_UNIFORMS,
  PASS1_SCALAR_UNIFORMS,
  PASS2_ARRAY_UNIFORMS,
  PASS2_SCALAR_UNIFORMS,
  Pass1UniformLocations,
  Pass2UniformLocations,
  resolveUniforms,
} from "./webglUniformBinders";

export interface Pass1ProgramEntry {
  program: WebGLProgram;
  uniforms: Pass1UniformLocations;
}

export interface Pass2VariantEntry {
  program: WebGLProgram;
  uniforms: Pass2UniformLocations;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn("WebGL2 shader compile error:", gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vertSource: string,
  fragSource: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSource);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }

  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn("WebGL2 program link error:", gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

/**
 * Lazy WebGL2 Shader Program & Uniform-Location Cache (ARCH-019 + D5 + D11 + D12):
 * - Startup compiles ONLY base Pass 1 (no spots) and base Pass 2 (variant 0:
 *   no night denoise, no masks, no soft-proof gamut overlay, no brush mask, no DCP dehaze).
 * - Specialized variants compile lazily on first use:
 *   - Pass 1: `#define ENABLE_SPOTS 1`
 *   - Pass 2 (7-bit key 0..127):
 *       bit 0 (1)  = ENABLE_NIGHT_DENOISE
 *       bit 1 (2)  = ENABLE_MASKS
 *       bit 2 (4)  = ENABLE_SOFT_PROOF
 *       bit 3 (8)  = ENABLE_BRUSH_MASK (only when ENABLE_MASKS is also set)
 *       bit 4 (16) = ENABLE_DCP_DEHAZE (processVersion >= 2 && dehaze != 0)
 *       bit 5 (32) = ENABLE_3D_LUT (active 3D LUT texture)
 *       bit 6 (64) = ENABLE_HALATION (halationAmount > 0)
 */
const MAX_PASS2_VARIANTS = 16;

export class WebglProgramCache {
  private pass1Base: Pass1ProgramEntry | null = null;
  private pass1Spot: Pass1ProgramEntry | null = null;
  private readonly pass2Variants = new Map<number, Pass2VariantEntry>();

  public static getPass2VariantKey(
    enableNightDenoise: boolean,
    enableMasks: boolean,
    enableSoftProof = false,
    enableBrushMask = false,
    enableDcpDehaze = false,
    enable3dLut = false,
    enableHalation = false
  ): number {
    return (
      (enableNightDenoise ? 1 : 0) |
      (enableMasks ? 2 : 0) |
      (enableSoftProof ? 4 : 0) |
      (enableMasks && enableBrushMask ? 8 : 0) |
      (enableDcpDehaze ? 16 : 0) |
      (enable3dLut ? 32 : 0) |
      (enableHalation ? 64 : 0)
    );
  }

  public initBase(gl: WebGL2RenderingContext): boolean {
    const pass1Program = linkProgram(
      gl,
      PASS1_VERTEX_SHADER_SOURCE,
      buildColorPassFragmentShaderSource(false)
    );
    const pass2Program = linkProgram(
      gl,
      PASS2_VERTEX_SHADER_SOURCE,
      buildSpatialDisplayPassFragmentShaderSource({
        enableNightDenoise: false,
        enableMasks: false,
        enableSoftProof: false,
      })
    );
    if (!pass1Program || !pass2Program) {
      if (pass1Program) gl.deleteProgram(pass1Program);
      if (pass2Program) gl.deleteProgram(pass2Program);
      return false;
    }

    this.pass1Base = {
      program: pass1Program,
      uniforms: resolveUniforms(
        gl,
        pass1Program,
        PASS1_SCALAR_UNIFORMS,
        PASS1_ARRAY_UNIFORMS
      ),
    };
    this.pass1Spot = null;
    this.pass2Variants.clear();
    this.pass2Variants.set(0, {
      program: pass2Program,
      uniforms: resolveUniforms(
        gl,
        pass2Program,
        PASS2_SCALAR_UNIFORMS,
        PASS2_ARRAY_UNIFORMS
      ),
    });
    return true;
  }

  public getPass1Base(): Pass1ProgramEntry | null {
    return this.pass1Base;
  }

  public getPass2Base(): Pass2VariantEntry | null {
    return this.pass2Variants.get(0) ?? null;
  }

  public getPass1Variant(
    gl: WebGL2RenderingContext,
    enableSpots: boolean
  ): Pass1ProgramEntry | null {
    if (!enableSpots) return this.pass1Base;
    if (this.pass1Spot) return this.pass1Spot;

    const spotProgram = linkProgram(
      gl,
      PASS1_VERTEX_SHADER_SOURCE,
      buildColorPassFragmentShaderSource(true)
    );
    if (!spotProgram) return this.pass1Base;

    this.pass1Spot = {
      program: spotProgram,
      uniforms: resolveUniforms(
        gl,
        spotProgram,
        PASS1_SCALAR_UNIFORMS,
        PASS1_ARRAY_UNIFORMS
      ),
    };
    return this.pass1Spot;
  }

  public getPass2Variant(
    gl: WebGL2RenderingContext,
    enableNightDenoise: boolean,
    enableMasks: boolean,
    enableSoftProof = false,
    enableBrushMask = false,
    enableDcpDehaze = false,
    enable3dLut = false,
    enableHalation = false
  ): Pass2VariantEntry | null {
    const brushActive = enableMasks && enableBrushMask;
    const key = WebglProgramCache.getPass2VariantKey(
      enableNightDenoise,
      enableMasks,
      enableSoftProof,
      brushActive,
      enableDcpDehaze,
      enable3dLut,
      enableHalation
    );
    const cached = this.pass2Variants.get(key);
    if (cached) {
      // Refresh LRU position so active variants stay resident without GPU program churn
      if (key !== 0) {
        this.pass2Variants.delete(key);
        this.pass2Variants.set(key, cached);
      }
      return cached;
    }

    // Evict oldest non-base variant if cache reached cap to bound GPU shader memory
    if (this.pass2Variants.size >= MAX_PASS2_VARIANTS) {
      for (const oldestKey of this.pass2Variants.keys()) {
        if (oldestKey !== 0) {
          const evicted = this.pass2Variants.get(oldestKey);
          this.pass2Variants.delete(oldestKey);
          if (evicted && !(typeof gl.isContextLost === "function" && gl.isContextLost())) {
            gl.deleteProgram(evicted.program);
          }
          break;
        }
      }
    }

    const program = linkProgram(
      gl,
      PASS2_VERTEX_SHADER_SOURCE,
      buildSpatialDisplayPassFragmentShaderSource({
        enableNightDenoise,
        enableMasks,
        enableSoftProof,
        enableBrushMask: brushActive,
        enableDcpDehaze,
        enable3dLut,
        enableHalation,
      })
    );
    if (!program) return this.pass2Variants.get(0) ?? null;

    const entry: Pass2VariantEntry = {
      program,
      uniforms: resolveUniforms(
        gl,
        program,
        PASS2_SCALAR_UNIFORMS,
        PASS2_ARRAY_UNIFORMS
      ),
    };
    this.pass2Variants.set(key, entry);
    return entry;
  }

  public hasCompiledSpotShader(): boolean {
    return this.pass1Spot !== null;
  }

  public hasCompiledNightDenoiseShader(): boolean {
    for (const key of this.pass2Variants.keys()) {
      if ((key & 1) !== 0) return true;
    }
    return false;
  }

  public hasCompiledMaskShader(): boolean {
    for (const key of this.pass2Variants.keys()) {
      if ((key & 2) !== 0) return true;
    }
    return false;
  }

  public hasCompiledSoftProofShader(): boolean {
    for (const key of this.pass2Variants.keys()) {
      if ((key & 4) !== 0) return true;
    }
    return false;
  }

  public hasCompiledBrushMaskShader(): boolean {
    for (const key of this.pass2Variants.keys()) {
      if ((key & 8) !== 0) return true;
    }
    return false;
  }

  public hasCompiledDcpDehazeShader(): boolean {
    for (const key of this.pass2Variants.keys()) {
      if ((key & 16) !== 0) return true;
    }
    return false;
  }

  public hasCompiledLut3dShader(): boolean {
    for (const key of this.pass2Variants.keys()) {
      if ((key & 32) !== 0) return true;
    }
    return false;
  }

  public hasCompiledHalationShader(): boolean {
    for (const key of this.pass2Variants.keys()) {
      if ((key & 64) !== 0) return true;
    }
    return false;
  }

  public getCompiledPass2VariantCount(): number {
    return this.pass2Variants.size;
  }

  public clearGlHandleRefs(): void {
    this.pass1Base = null;
    this.pass1Spot = null;
    this.pass2Variants.clear();
  }

  public dispose(gl: WebGL2RenderingContext | null): void {
    if (gl && !(typeof gl.isContextLost === "function" && gl.isContextLost())) {
      if (this.pass1Base) gl.deleteProgram(this.pass1Base.program);
      if (this.pass1Spot) gl.deleteProgram(this.pass1Spot.program);
      for (const entry of this.pass2Variants.values()) {
        gl.deleteProgram(entry.program);
      }
    }
    this.clearGlHandleRefs();
  }
}
