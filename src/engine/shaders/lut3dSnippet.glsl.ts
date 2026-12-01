/**
 * Lazy `#ifdef ENABLE_3D_LUT` WebGL2 `TEXTURE_3D` Uniforms & Exact Texel-Center Sampler (ARCH-066).
 * Kept in a dedicated module so `spatialDisplayPass.frag.ts` stays strictly under the 595 SLOC ceiling.
 */
export const LUT3D_UNIFORMS_GLSL = `#ifdef ENABLE_3D_LUT
uniform highp sampler3D u_lut3dTex;
uniform float u_lutSize;
uniform float u_lutIntensity;
#endif`;

export const LUT3D_APPLY_GLSL = `#ifdef ENABLE_3D_LUT
  // Stage F.22 — True 3D LUT (WebGL2 native TEXTURE_3D exact texel-center trilinear sampling)
  if (u_lutIntensity > 0.0001 && u_lutSize > 1.0) {
    vec3 lutCoord = clamp(rgb, 0.0, 1.0) * ((u_lutSize - 1.0) / u_lutSize) + (0.5 / u_lutSize);
    rgb = mix(rgb, texture(u_lut3dTex, lutCoord).rgb, clamp(u_lutIntensity, 0.0, 1.0));
  }
#endif`;
