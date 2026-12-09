/**
 * ARCH-054: 8-Channel B&W Luminance Mixer GLSL Snippet (Pass 1, Stage D.5)
 *
 * Runs strictly AFTER Stage D (8-Channel HSL) and BEFORE Pass 2 (Vignette & 3-Way Color Grading)
 * so Shadows/Midtones/Highlights wheels produce authentic Selenium / Sepia split-toned B&W prints.
 * Exact closed-form match with TypeScript (`applyBwMixToRgb`) and Rust (`apply_bw_mix_to_rgb`).
 */
export const BW_MIX_UNIFORMS_GLSL = `// Stage D.5: 8-Channel B&W Luminance Mixer (ARCH-054)
uniform int u_bwEnabled;
uniform float u_bwMix[8];`;

export const BW_MIX_FUNCTIONS_GLSL = `vec3 applyBwMix(vec3 rgb) {
  vec3 c = clamp(rgb, 0.0, 1.0);
  float Y = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float delta = maxC - minC;
  float S = (maxC > 1e-5) ? (delta / maxC) : 0.0;
  if (S <= 1e-5) {
    return vec3(clamp(Y, 0.0, 1.0));
  }
  float H = 0.0;
  if (maxC == c.r) {
    H = 60.0 * (((c.g - c.b) / delta) + (c.g < c.b ? 6.0 : 0.0));
  } else if (maxC == c.g) {
    H = 60.0 * (((c.b - c.r) / delta) + 2.0);
  } else {
    H = 60.0 * (((c.r - c.g) / delta) + 4.0);
  }
  H = mod(H + 360.0, 360.0);

  float w0;
  float w1;
  float t;
  if (H < 30.0) {
    w0 = u_bwMix[0]; w1 = u_bwMix[1]; t = H / 30.0;
  } else if (H < 60.0) {
    w0 = u_bwMix[1]; w1 = u_bwMix[2]; t = (H - 30.0) / 30.0;
  } else if (H < 120.0) {
    w0 = u_bwMix[2]; w1 = u_bwMix[3]; t = (H - 60.0) / 60.0;
  } else if (H < 180.0) {
    w0 = u_bwMix[3]; w1 = u_bwMix[4]; t = (H - 120.0) / 60.0;
  } else if (H < 240.0) {
    w0 = u_bwMix[4]; w1 = u_bwMix[5]; t = (H - 180.0) / 60.0;
  } else if (H < 275.0) {
    w0 = u_bwMix[5]; w1 = u_bwMix[6]; t = (H - 240.0) / 35.0;
  } else if (H < 315.0) {
    w0 = u_bwMix[6]; w1 = u_bwMix[7]; t = (H - 275.0) / 40.0;
  } else {
    w0 = u_bwMix[7]; w1 = u_bwMix[0]; t = (H - 315.0) / 45.0;
  }

  float weight1 = (u_processVersion >= 2) ? (0.5 * (1.0 - cos(3.14159265 * t))) : t;
  float satGate = (u_processVersion >= 2) ? smoothstep(0.0, 0.10, S) : 1.0;
  float mixNorm = mix(w0, w1, weight1) / 100.0;
  float deltaL = mixNorm * 0.45 * pow(clamp(S, 0.0, 1.0), 0.75) * satGate;
  return vec3(clamp(Y + deltaL, 0.0, 1.0));
}`;
