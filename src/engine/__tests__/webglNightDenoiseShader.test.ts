import { describe, expect, it } from "vitest";
import {
  SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE,
  buildSpatialDisplayPassFragmentShaderSource,
} from "../shaders/spatialDisplayPass.frag";
import {
  SPATIAL_PASS_DENOISE_STAGE_GLSL,
  SPATIAL_PASS_HELPER_FUNCTIONS_GLSL,
} from "../shaders/spatialPassHelpers.glsl";
import { PASS2_SCALAR_UNIFORMS } from "../webglUniformBinders";

function glslClamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function glslSmoothstep(edge0: number, edge1: number, x: number): number {
  const t = glslClamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

/** Exact JS mirror of GLSL `starRingPx` in `computeStarEdgeProtect`. */
function evalGlslStarRingPx(fboW: number, fboH: number): number {
  const texelX = 1.0 / fboW;
  const texelY = 1.0 / fboH;
  const fboSizeX = 1.0 / Math.max(texelX, 1e-6);
  const fboSizeY = 1.0 / Math.max(texelY, 1e-6);
  return glslClamp(Math.floor(0.0008 * Math.max(fboSizeX, fboSizeY) + 0.5), 2.0, 5.0);
}

/** Exact JS mirror of GLSL faint/bright `starMask` in `computeStarEdgeProtect`. */
function evalGlslStarMask(lumC: number, ringMean: number): number {
  const peakExcess = Math.max(0.0, lumC - ringMean);
  return lumC > 0.12 && peakExcess > 0.06
    ? glslSmoothstep(0.06, 0.18, peakExcess)
    : 0.0;
}

/** Exact JS mirror of GLSL luminance-adaptive chroma guide `sigmaY`. */
function evalGlslChromaSigmaY(yP: number): number {
  return 0.03 + 0.085 * Math.sqrt(Math.max(yP, 0.0));
}

/** Exact JS mirror of GLSL shadow-adaptive Patch-NLM bandwidth boost. */
function evalGlslShadowBoost(lumC: number): number {
  return 1.0 + 0.45 * (1.0 - glslSmoothstep(0.05, 0.35, lumC));
}

/** Exact JS mirror of GLSL 3-scale chroma blotch radius `r3`. */
function evalGlslChromaScale3Radius(nrRadius: number, nrSmoothness: number): number {
  const smoothN = glslClamp(nrSmoothness / 100.0, 0.0, 1.0);
  const r2 = Math.max(3.0, Math.floor(nrRadius * (2.2 + nrSmoothness / 28.0) + 0.5));
  return glslClamp(Math.floor(Math.max(r2 + 4.0, 14.0 + 8.0 * smoothN) + 0.5), 14.0, 22.0);
}

/** Minimal GLSL `#ifdef` / `#endif` stripper to inspect active code paths. */
function preprocessIfdefs(source: string, activeDefines: ReadonlySet<string>): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    const ifdefMatch = /^#ifdef\s+([A-Za-z0-9_]+)/.exec(trimmed);
    if (ifdefMatch) {
      const parentActive = stack.every(Boolean);
      stack.push(parentActive && activeDefines.has(ifdefMatch[1]));
      continue;
    }
    if (/^#endif\b/.test(trimmed)) {
      stack.pop();
      continue;
    }
    if (stack.every(Boolean)) {
      out.push(line);
    }
  }
  return out.join("\n");
}

function stripGlslComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

function countDelimiters(source: string): { braces: number; parens: number; minBraces: number; minParens: number } {
  const clean = stripGlslComments(source);
  let braces = 0;
  let parens = 0;
  let minBraces = 0;
  let minParens = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "{") braces++;
    else if (ch === "}") { braces--; if (braces < minBraces) minBraces = braces; }
    else if (ch === "(") parens++;
    else if (ch === ")") { parens--; if (parens < minParens) minParens = parens; }
  }
  return { braces, parens, minBraces, minParens };
}

describe("v0.34.0 WebGL2 Night Denoise Shader Parity & GLSL ES 3.00 Contracts", () => {
  const baseSource = buildSpatialDisplayPassFragmentShaderSource({ enableNightDenoise: false });
  const nightSource = buildSpatialDisplayPassFragmentShaderSource({ enableNightDenoise: true });
  const nightBoolSource = buildSpatialDisplayPassFragmentShaderSource(true);

  it("keeps ENABLE_NIGHT_DENOISE lazy-compiled so base shader stays lean when off", () => {
    expect(baseSource).toBe(SPATIAL_DISPLAY_PASS_FRAGMENT_SHADER_SOURCE);
    expect(nightSource).toBe(nightBoolSource);

    expect(baseSource).not.toContain("#define ENABLE_NIGHT_DENOISE 1");
    expect(nightSource).toContain("#define ENABLE_NIGHT_DENOISE 1");

    // Preprocessed active code when ENABLE_NIGHT_DENOISE is off must exclude Night Denoise functions & loops
    const activeBase = preprocessIfdefs(baseSource, new Set());
    expect(activeBase).not.toContain("computeStarEdgeProtect");
    expect(activeBase).not.toContain("chromaDirs");
    expect(activeBase).not.toContain("nlmOffsets");
    expect(activeBase).not.toContain("shadowBoost");
    expect(activeBase).not.toContain("step3C");

    // Preprocessed active code when ENABLE_NIGHT_DENOISE is on includes all v0.34.0 parity stages
    const activeNight = preprocessIfdefs(nightSource, new Set(["ENABLE_NIGHT_DENOISE"]));
    expect(activeNight).toContain("computeStarEdgeProtect");
    expect(activeNight).toContain("starRingPx");
    expect(activeNight).toContain("sigmaY");
    expect(activeNight).toContain("step3C");
    expect(activeNight).toContain("shadowBoost");
  });

  it("enforces GLSL ES 3.00 structural validity, monotonic smoothstep, strict float typing & declared uniforms", () => {
    for (const [label, src, defs] of [
      ["base", baseSource, new Set<string>()],
      ["night", nightSource, new Set<string>(["ENABLE_NIGHT_DENOISE"])],
    ] as const) {
      expect(src.startsWith("#version 300 es\n"), `${label} header`).toBe(true);

      // Balanced #ifdef / #endif directives
      const ifdefs = (src.match(/^\s*#ifdef\b/gm) ?? []).length;
      const endifs = (src.match(/^\s*#endif\b/gm) ?? []).length;
      expect(ifdefs, `${label} #ifdef/#endif balance`).toBe(endifs);

      // Balanced braces and parentheses in active preprocessed shader
      const active = preprocessIfdefs(src, defs);
      const delims = countDelimiters(active);
      expect(delims.braces, `${label} braces`).toBe(0);
      expect(delims.parens, `${label} parens`).toBe(0);
      expect(delims.minBraces, `${label} never negative braces`).toBe(0);
      expect(delims.minParens, `${label} never negative parens`).toBe(0);
    }

    // Verify stale v0.32 thresholds/fixed sigma are replaced
    expect(SPATIAL_PASS_HELPER_FUNCTIONS_GLSL).not.toContain("lumC > 0.30 && peakExcess > 0.15");
    expect(SPATIAL_PASS_DENOISE_STAGE_GLSL).not.toContain("1.0 / (0.11 * 0.11)");

    // Extract Night Denoise helper and stage blocks for strict GLSL ES 3.00 checks
    const helperMatch = /#ifdef ENABLE_NIGHT_DENOISE([\s\S]*?)#endif/.exec(
      SPATIAL_PASS_HELPER_FUNCTIONS_GLSL
    );
    const stageMatch = /#ifdef ENABLE_NIGHT_DENOISE([\s\S]*?)#endif/.exec(
      SPATIAL_PASS_DENOISE_STAGE_GLSL
    );
    expect(helperMatch).not.toBeNull();
    expect(stageMatch).not.toBeNull();

    const nightBlocks = stripGlslComments(`${helperMatch![1]}\n${stageMatch![1]}`);

    // Every smoothstep(numA, numB, x) literal call must satisfy numA < numB (GLSL ES 3.00 UB guard)
    const smoothstepRegex = /smoothstep\(\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*,/g;
    let smMatch: RegExpExecArray | null;
    let literalSmoothstepCount = 0;
    while ((smMatch = smoothstepRegex.exec(nightBlocks)) !== null) {
      literalSmoothstepCount++;
      expect(parseFloat(smMatch[1])).toBeLessThan(parseFloat(smMatch[2]));
    }
    expect(literalSmoothstepCount).toBeGreaterThanOrEqual(2);

    // No bare integer literals in arithmetic/comparison with float variables inside Night Denoise blocks
    // (Allow loop header `int k = 0; k < 8; k++`, array lengths `[8]`, scientific floats `1e-6`, and `u_nrNightMode == 1`)
    const withoutAllowedInts = nightBlocks
      .replace(/for\s*\(\s*int\s+\w+\s*=\s*0\s*;\s*\w+\s*<\s*\d+\s*;\s*\w+\+\+\s*\)/g, "")
      .replace(/\b\d+(?:\.\d+)?[eE][+-]?\d+\b/g, "0.0")
      .replace(/vec2\s*\[\s*\d+\s*\]/g, "vec2[]")
      .replace(/\[\s*\d+\s*\]/g, "[]")
      .replace(/u_nrNightMode\s*==\s*1/g, "true");
    expect(withoutAllowedInts).not.toMatch(/[+\-*/]\s*\b\d+\b(?!\.|[eE]|[uU])/);
    expect(withoutAllowedInts).not.toMatch(/(?<!\.)\b\d+\b\s*[+\-*/](?!\.)/);

    // Every uniform u_* referenced in Night Denoise blocks must be declared in Pass 2 shader AND bound in PASS2_SCALAR_UNIFORMS
    const referencedUniforms = Array.from(
      new Set(nightBlocks.match(/\bu_[A-Za-z0-9_]+\b/g) ?? [])
    );
    expect(referencedUniforms.length).toBeGreaterThanOrEqual(7);
    const boundUniformSet = new Set<string>(PASS2_SCALAR_UNIFORMS);
    for (const uName of referencedUniforms) {
      expect(nightSource, `uniform ${uName} declared in Pass 2 shader`).toMatch(
        new RegExp(`uniform\\s+[A-Za-z0-9_]+\\s+${uName}\\s*;`)
      );
      expect(boundUniformSet.has(uName), `uniform ${uName} present in PASS2_SCALAR_UNIFORMS`).toBe(
        true
      );
    }
  });

  it("matches v0.33.0 Faint-Star detection & resolution-scaled ring radius (mag 4-6 star >= 0.85)", () => {
    // Resolution-scaled ring radius matches nightDenoise.ts (clamped 2..5px)
    expect(evalGlslStarRingPx(640, 480)).toBe(2);
    expect(evalGlslStarRingPx(1600, 1067)).toBe(2);
    expect(evalGlslStarRingPx(2048, 1365)).toBe(2);
    expect(evalGlslStarRingPx(4000, 3000)).toBe(3);
    expect(evalGlslStarRingPx(6000, 4000)).toBe(5);
    expect(evalGlslStarRingPx(8000, 6000)).toBe(5);

    // Faint mag 4-6 star (Y = 0.22) over noisy dark sky (Y = 0.05) -> peakExcess = 0.17 -> starMask >= 0.85
    const faintStarMask = evalGlslStarMask(0.22, 0.05);
    expect(faintStarMask).toBeGreaterThanOrEqual(0.85);
    expect(faintStarMask).toBeCloseTo(0.9803, 3);

    // Bright star (Y = 0.80) over dark sky (Y = 0.05) -> full protection 1.0
    expect(evalGlslStarMask(0.8, 0.05)).toBe(1.0);

    // Subtle sky noise spike (Y = 0.09 over Y = 0.05) -> 0.0 (not misclassified as a star)
    expect(evalGlslStarMask(0.09, 0.05)).toBe(0.0);
    // Low-contrast bright haze (Y = 0.25 over Y = 0.20, peakExcess = 0.05 <= 0.06) -> 0.0
    expect(evalGlslStarMask(0.25, 0.2)).toBe(0.0);
  });

  it("enforces luminance-adaptive chroma sigmaY <= 0.045 in shadows and 3-scale wide blotch collapse", () => {
    // Deep shadow (y = 0.02): tight guide sigmaY <= 0.045 prevents purple/red bleed across dark silhouettes
    const sigmaShadow = evalGlslChromaSigmaY(0.02);
    expect(sigmaShadow).toBeLessThanOrEqual(0.045);
    expect(sigmaShadow).toBeCloseTo(0.04202, 4);

    // Across a 0.12 luminance silhouette step in dark shadows, adaptive weight is < 0.001 vs old 0.304
    const dyEdge = 0.12;
    const adaptiveEdgeWeight = Math.exp(-(dyEdge * dyEdge) / (sigmaShadow * sigmaShadow));
    const legacyFixedWeight = Math.exp(-(dyEdge * dyEdge) / (0.11 * 0.11));
    expect(adaptiveEdgeWeight).toBeLessThan(0.001);
    expect(legacyFixedWeight).toBeGreaterThan(0.25);

    // Bright midtone relaxes guide smoothly
    const sigmaMid = evalGlslChromaSigmaY(0.5);
    expect(sigmaMid).toBeGreaterThan(sigmaShadow * 2.0);
    expect(sigmaMid).toBeCloseTo(0.0901, 3);

    // 3rd chroma scale reaches 14..22 px guided monotonically by u_nrSmoothness
    const r3Low = evalGlslChromaScale3Radius(2, 0);
    const r3Mid = evalGlslChromaScale3Radius(2, 50);
    const r3High = evalGlslChromaScale3Radius(2, 100);
    expect(r3Low).toBe(14);
    expect(r3Mid).toBe(18);
    expect(r3High).toBe(22);
    expect(r3Low).toBeLessThan(r3Mid);
    expect(r3Mid).toBeLessThan(r3High);

    // Simulate 3-scale chroma blotch collapse at center of an 18px-diameter purple blotch on flat dark sky (Y=0.04)
    const dirs: ReadonlyArray<[number, number]> = [
      [-1, 0], [1, 0], [0, 1], [0, -1],
      [-1, 1], [1, 1], [-1, -1], [1, -1],
    ];
    const r1 = 2;
    const r2 = 8;
    const r3 = 18;
    const blotchRadius = 9; // 18px wide blotch
    const smoothN = 0.75;
    const wSp1Scale = 0.70 - 0.35 * smoothN;
    const wSp2Scale = 0.60 + 0.30 * smoothN;
    const wSp3Scale = 0.45 + 0.75 * smoothN;
    const blotchCb = 0.18;

    let sumCb = blotchCb;
    let sumW = 1.0;
    for (const [dx, dy] of dirs) {
      const d2 = dx * dx + dy * dy;
      const g1 = wSp1Scale * Math.exp(-0.125 * d2);
      const g2 = wSp2Scale * Math.exp(-0.20 * d2);
      const g3 = wSp3Scale * Math.exp(-0.25 * d2);

      const dist1 = Math.hypot(dx * r1, dy * r1);
      const dist2 = Math.hypot(dx * r2, dy * r2);
      const dist3 = Math.hypot(dx * r3, dy * r3);

      sumCb += g1 * (dist1 <= blotchRadius ? blotchCb : 0.0);
      sumCb += g2 * (dist2 <= blotchRadius ? blotchCb : 0.0);
      sumCb += g3 * (dist3 <= blotchRadius ? blotchCb : 0.0);
      sumW += g1 + g2 + g3;
    }
    const filteredCb = sumCb / sumW;
    // 3rd scale pulls clean sky chroma from outside the 18px blotch, collapsing blotch amplitude by >= 50%
    expect(filteredCb).toBeLessThan(blotchCb * 0.5);
  });

  it("applies shadow-adaptive Patch-NLM bandwidth boost (1.45 in deep shadow, 1.0 in midtones)", () => {
    // Deep shadow (lumC = 0.02): full 1.45x boost
    expect(evalGlslShadowBoost(0.02)).toBeCloseTo(1.45, 6);
    expect(evalGlslShadowBoost(0.05)).toBeCloseTo(1.45, 6);

    // Mid-transition (lumC = 0.20): exact midpoint 1.225x
    expect(evalGlslShadowBoost(0.2)).toBeCloseTo(1.225, 6);

    // Midtones & highlights (lumC >= 0.35): crisp 1.0x
    expect(evalGlslShadowBoost(0.35)).toBeCloseTo(1.0, 6);
    expect(evalGlslShadowBoost(0.5)).toBeCloseTo(1.0, 6);
    expect(evalGlslShadowBoost(0.95)).toBeCloseTo(1.0, 6);

    // Strictly monotonic non-increasing across luminance [0, 1]
    let prev = evalGlslShadowBoost(0.0);
    for (let i = 1; i <= 100; i++) {
      const cur = evalGlslShadowBoost(i / 100);
      expect(cur).toBeLessThanOrEqual(prev + 1e-12);
      prev = cur;
    }
  });
});
