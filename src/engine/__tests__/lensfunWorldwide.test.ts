import { afterEach, describe, expect, it } from "vitest";
import rawLensfunParityVectors from "../../../shared/lensfun_parity_vectors.json";
import {
  BUILTIN_LENS_PROFILES,
  boundaryPatternMatches,
  brandsCompatible,
  canonicalizeLensCompact,
  canonicalizeLensCompactWithMap,
  clearCustomLensProfiles,
  ensureLensfunDbLoaded,
  extractLensBrandMask,
  getAllLensProfiles,
  getLensfunProfileCount,
  hasIdentifyingLensToken,
  isLensfunDbLoaded,
  matchLensProfile,
  normalizeLensName,
} from "../lensProfiles";
import { parseLensfunXml } from "../lensfunLoader";

const FORBIDDEN_BRAND_RE = new RegExp("light" + "room", "i");

afterEach(() => {
  clearCustomLensProfiles();
});

const SAMPLE_PARITY_XML = `
<!DOCTYPE lensdatabase SYSTEM "lensfun-database.dtd">
<lensdatabase version="2">
  <!-- Sample custom calibration matching Rust harness 1:1 -->
  <lens>
    <maker>CustomOptics</maker>
    <model>Pro 24mm f/1.4 DG</model>
    <mount>Sony E</mount>
    <cropfactor>1.0</cropfactor>
    <calibration>
      <distortion model="ptlens" focal="24" a="0.01" b="-0.03" c="0.005"/>
      <vignetting model="pa" focal="24" aperture="1.4" distance="1000" k1="-0.45" k2="0.1" k3="-0.02"/>
      <vignetting model="pa" focal="24" aperture="5.6" distance="1000" k1="-0.1" k2="0.0" k3="0.0"/>
      <tca model="poly3" focal="24" vr="1.0005" vb="0.9996" br="0.00005" bb="-0.00004"/>
    </calibration>
  </lens>
</lensdatabase>
`;

describe("Track A v0.35.0: Worldwide Lensfun Optical Database & Custom XML Importer", () => {
  it("lazily loads >= 1,400 worldwide calibrated lenses across major brands with zero forbidden brand tokens", async () => {
    const total = await ensureLensfunDbLoaded();
    expect(isLensfunDbLoaded()).toBe(true);
    expect(getLensfunProfileCount()).toBeGreaterThanOrEqual(1400);
    expect(total).toBe(BUILTIN_LENS_PROFILES.length + getLensfunProfileCount());

    // Idempotent second call
    expect(await ensureLensfunDbLoaded()).toBe(total);

    const all = getAllLensProfiles();
    expect(all.length).toBe(total);

    const requiredBrands = [
      "canon",
      "nikon",
      "sony",
      "fujifilm",
      "sigma",
      "tamron",
      "olympus",
      "panasonic",
      "leica",
      "pentax",
      "zeiss",
      "samyang",
      "tokina",
    ];
    for (const brand of requiredBrands) {
      const count = all.filter((p) => p.displayName.toLowerCase().includes(brand)).length;
      expect(count, `expected calibrated lenses for brand ${brand}`).toBeGreaterThanOrEqual(10);
    }

    // Validate structural invariants & forbidden brand absence across entire catalog
    const seenIds = new Set<string>();
    for (const p of all) {
      expect(p.id.length).toBeGreaterThan(0);
      expect(seenIds.has(p.id)).toBe(false);
      seenIds.add(p.id);
      expect(p.matchPatterns.length).toBeGreaterThan(0);
      expect(p.focalPoints.length).toBeGreaterThan(0);
      expect(p.focalPoints.length).toBeLessThanOrEqual(12);
      expect(FORBIDDEN_BRAND_RE.test(p.displayName)).toBe(false);
      expect(FORBIDDEN_BRAND_RE.test(p.mount)).toBe(false);
      for (let i = 0; i < p.focalPoints.length; i++) {
        const fp = p.focalPoints[i];
        expect(fp.focalMm).toBeGreaterThan(0);
        expect(fp.distortion).toBeGreaterThanOrEqual(-100);
        expect(fp.distortion).toBeLessThanOrEqual(100);
        expect(fp.vignette).toBeGreaterThanOrEqual(-100);
        expect(fp.vignette).toBeLessThanOrEqual(100);
        expect(fp.chromaticAberration).toBeGreaterThanOrEqual(-100);
        expect(fp.chromaticAberration).toBeLessThanOrEqual(100);
        if (i > 0) {
          expect(fp.focalMm).toBeGreaterThan(p.focalPoints[i - 1].focalMm);
        }
      }
    }
  });

  it("preserves curated flagship priority, matches worldwide lenses accurately, and runs in < 5 ms", async () => {
    await ensureLensfunDbLoaded();

    // Curated flagship profiles ALWAYS win over Lensfun tier-2
    const r50 = matchLensProfile("RF-S18-45mm F4.5-6.3 IS STM", 35);
    expect(r50?.profile.id).toBe("canon-rfs-18-45");
    expect(r50?.distortion).toBe(-3);

    // Worldwide lenses across multiple mounts
    const canonEf50 = matchLensProfile("Canon EF 50mm f/1.8 STM", 50);
    expect(canonEf50).not.toBeNull();
    expect(canonEf50!.profile.id).toMatch(/^lf-canon-ef-50mm/);

    const sonyFe85 = matchLensProfile("FE 85mm f/1.4 GM", 85);
    expect(sonyFe85).not.toBeNull();
    expect(sonyFe85!.profile.displayName).toContain("85mm");

    // Longest-pattern specificity distinguishes Mark II from Mark I
    const nikonMk1 = matchLensProfile("Nikon Nikkor Z 24-70mm f/2.8 S", 35);
    const nikonMk2 = matchLensProfile("Nikon Nikkor Z 24-70mm f/2.8 S II", 35);
    expect(nikonMk1).not.toBeNull();
    expect(nikonMk2).not.toBeNull();
    expect(nikonMk2!.profile.id).not.toBe(nikonMk1!.profile.id);
    expect(nikonMk2!.profile.displayName).toContain("II");

    // MFT lens match + focal interpolation
    const oly = matchLensProfile("Olympus M.Zuiko Digital ED 12-40mm f/2.8 Pro", 12);
    expect(oly).not.toBeNull();
    expect(oly!.distortion).toBeLessThan(-20);

    // Aperture vignette attenuation works on Lensfun matches
    const wide = matchLensProfile("FE 85mm f/1.4 GM", 85, { aperture: 1.4 })!;
    const stopped = matchLensProfile("FE 85mm f/1.4 GM", 85, { aperture: 8.0 })!;
    expect(stopped.vignette).toBeLessThan(wide.vignette);

    // Unknown lenses still return null
    expect(matchLensProfile("XCD 2,5/55V", 55)).toBeNull();
    expect(matchLensProfile("Unknown Vintage 58mm f/2", 58)).toBeNull();

    // Performance budget: worst-case miss across 1,490+ lenses must stay < 5 ms
    matchLensProfile("Warmup Unknown Lens 999mm", 999);
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      matchLensProfile("Unknown Vintage 58mm f/2", 58);
    }
    const avgMs = (performance.now() - t0) / 50;
    expect(avgMs).toBeLessThan(5.0);
  });

  it("parses Lensfun XML with exact 1:1 optical parity with Rust (ptlens, poly3, poly5, pa, tca, <= 12 focals)", () => {
    const parity = parseLensfunXml(SAMPLE_PARITY_XML);
    expect(parity).toHaveLength(1);
    expect(parity[0].displayName).toBe("CustomOptics Pro 24mm f/1.4 DG");
    expect(parity[0].mount).toBe("Sony E");
    expect(parity[0].focalPoints).toEqual([
      {
        focalMm: 24,
        distortion: -19,
        distortionK2: 19,
        vignette: 90,
        chromaticAberration: 9,
      },
    ]);

    // Multi-model zoom with > 12 focals, poly3/poly5, linear TCA, MFT 4:3, entity decoding
    const zoomDistortions = Array.from({ length: 16 }, (_, i) => {
      const f = 12 + i * 2;
      const k1 = (-0.04 + i * 0.004).toFixed(5);
      return `<distortion model="poly3" focal="${f}" k1="${k1}"/>`;
    }).join("\n");
    const zoomXml = `
      <lensdatabase version="2">
        <lens>
          <maker>Acme &amp; Co</maker>
          <model>SuperZoom 12-42mm f/2.8-4</model>
          <mount>Micro 4/3 System</mount>
          <cropfactor>2.0</cropfactor>
          <calibration>
            ${zoomDistortions}
            <tca model="linear" focal="12" kr="1.0004" kb="0.9995"/>
            <vignetting model="pa" focal="12" aperture="2.8" distance="1000" k1="-0.3" k2="0.05" k3="0.0"/>
          </calibration>
        </lens>
        <lens>
          <maker>PolyFive</maker>
          <model>Cine 35mm f/1.5</model>
          <mount>Canon RF</mount>
          <cropfactor>1.0</cropfactor>
          <calibration>
            <distortion model="poly5" focal="35" k1="-0.02" k2="0.002"/>
          </calibration>
        </lens>
      </lensdatabase>
    `;
    const parsed = parseLensfunXml(zoomXml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].displayName).toBe("Acme & Co SuperZoom 12-42mm f/2.8-4");
    expect(parsed[0].focalPoints.length).toBeLessThanOrEqual(12);
    expect(parsed[0].focalPoints[0].focalMm).toBe(12);
    expect(parsed[0].focalPoints[parsed[0].focalPoints.length - 1].focalMm).toBe(42);
    expect(parsed[0].focalPoints[0].chromaticAberration).toBeGreaterThan(0);
    expect(parsed[1].focalPoints[0].distortion).toBeLessThan(0);

    // Malformed / empty XML returns empty array cleanly
    expect(parseLensfunXml("")).toEqual([]);
    expect(parseLensfunXml("not xml at all")).toEqual([]);
  });
});

describe("Track A v0.37.0: 1:1 Rust Anti-Collision Parity & Worldwide EXIF Verification", () => {
  it("enforces brand bitmask, f/-tolerant canonicalization, boundary guards, and identifying token filtering", async () => {
    await ensureLensfunDbLoaded();

    // Helper unit checks mirroring Rust lens_profiles.rs 1:1
    expect(canonicalizeLensCompact("fe 85mm f/1.4 gm")).toBe("fe85mmf1.4gm");
    expect(canonicalizeLensCompact("fe 85mm f1.4 gm")).toBe("fe85mmf1.4gm");
    expect(canonicalizeLensCompact("e 55-210mm f/4.5-6.3 oss")).toBe("e55-210mmf4.5-6.3oss");

    const panNorm = normalizeLensName("Panasonic Lumix G X Vario 12-35mm f/2.8");
    const panMap = canonicalizeLensCompactWithMap(panNorm);
    expect(
      boundaryPatternMatches(panNorm, panMap.compact, panMap.indexMap, canonicalizeLensCompact("35mm f/2"))
    ).toBe(false);

    const feNorm = normalizeLensName("FE 85mm F1.8");
    const feMap = canonicalizeLensCompactWithMap(feNorm);
    expect(
      boundaryPatternMatches(feNorm, feMap.compact, feMap.indexMap, canonicalizeLensCompact("e 85mm f1.8"))
    ).toBe(false);
    expect(
      boundaryPatternMatches(feNorm, feMap.compact, feMap.indexMap, canonicalizeLensCompact("fe 85mm f/1.8"))
    ).toBe(true);

    // Brand bitmask anti-collision (including bits > 31 such as Contax, Kodak, GoPro, DJI, Apple, Google)
    const canonMask = extractLensBrandMask("rf-s55-210mm f5-7.1 is stm");
    const sonyMask = extractLensBrandMask("e 55-210mm f4.5-6.3 oss");
    const appleMask = extractLensBrandMask("apple iphone 15 pro");
    const googleMask = extractLensBrandMask("google pixel 9 pro");
    expect(canonMask).not.toBe(0n);
    expect(sonyMask).not.toBe(0n);
    expect(brandsCompatible(canonMask, sonyMask)).toBe(false);
    expect(brandsCompatible(appleMask, canonMask)).toBe(false);
    expect(brandsCompatible(googleMask, canonMask)).toBe(false);
    expect(brandsCompatible(appleMask, googleMask)).toBe(false);
    expect(brandsCompatible(0n, sonyMask)).toBe(true);

    // Identifying lens token filter drops bare focal+aperture standalone patterns
    expect(hasIdentifyingLensToken("35mm f/2")).toBe(false);
    expect(hasIdentifyingLensToken("35mm f1.7")).toBe(false);
    expect(hasIdentifyingLensToken("55-210mm")).toBe(false);
    expect(hasIdentifyingLensToken("voigtländer 35mm f/2")).toBe(true);
    expect(hasIdentifyingLensToken("fe 85mm f/1.4 gm")).toBe(true);

    // Regression 1: Sony E 55-210mm must NEVER hijack to canon-rfs-55-210
    expect(matchLensProfile("Sony E 55-210mm f/4.5-6.3 OSS", 100)?.profile.id).toBe(
      "lf-sony-e-55-210mm-f-4-5-6-3-oss"
    );
    expect(matchLensProfile("E 55-210mm F4.5-6.3 OSS", 100)?.profile.id).toBe(
      "lf-sony-e-55-210mm-f-4-5-6-3-oss"
    );
    expect(matchLensProfile("RF-S55-210mm F5-7.1 IS STM", 100)?.profile.id).toBe(
      "canon-rfs-55-210"
    );

    // Regression 2: Panasonic 12-35mm f/2.8 must NEVER match brandless 35mm f/2 (Voigtländer)
    expect(matchLensProfile("Panasonic Lumix G X Vario 12-35mm f/2.8", 20)).toBeNull();
    expect(
      matchLensProfile("Panasonic Lumix G Vario 12-35mm f/2.8 Asph. Power O.I.S.", 20)
    ).toBeNull();

    // Regression 3: FE 85mm F1.8 / FE 24mm F2.8 G must NOT match Zeiss/Tamron E tail patterns
    expect(matchLensProfile("Sony FE 85mm F1.8", 85)?.profile.id).toBe("lf-sony-fe-85mm-f-1-8");
    expect(matchLensProfile("FE 85mm F1.8", 85)?.profile.id).toBe("lf-sony-fe-85mm-f-1-8");
    expect(matchLensProfile("Sony FE 24mm F2.8 G", 24)?.profile.id).toBe("lf-sony-fe-24mm-f-2-8-g");
    expect(matchLensProfile("FE 24mm F2.8 G", 24)?.profile.id).toBe("lf-sony-fe-24mm-f-2-8-g");
    expect(matchLensProfile("FE 85mm F1.4 GM", 85)?.profile.id).toBe("lf-sony-fe-85mm-f-1-4-gm");

    // Regression 4: Leica Summicron-M 35mm f/2 ASPH must NOT match Voigtländer 35mm f/2
    expect(matchLensProfile("Leica Summicron-M 35mm f/2 ASPH", 35)).toBeNull();
    expect(matchLensProfile("Voigtländer 35mm f/2", 35)?.profile.id).toBe(
      "lf-voigtl-nder-35mm-f-2"
    );
  });

  it("accurately resolves 32 realistic EXIF lens strings across 15 brands with zero cross-brand collisions", async () => {
    await ensureLensfunDbLoaded();

    const exifMatrix: ReadonlyArray<{
      brand: string;
      exif: string;
      focalMm: number;
      expectedId: string;
    }> = [
      // Canon (3)
      { brand: "Canon", exif: "RF-S18-45mm F4.5-6.3 IS STM", focalMm: 35, expectedId: "canon-rfs-18-45" },
      { brand: "Canon", exif: "RF-S55-210mm F5-7.1 IS STM", focalMm: 100, expectedId: "canon-rfs-55-210" },
      { brand: "Canon", exif: "Canon EF 50mm f/1.8 STM", focalMm: 50, expectedId: "lf-canon-ef-50mm-f-1-8-stm" },
      // Sony (4)
      { brand: "Sony", exif: "E 55-210mm F4.5-6.3 OSS", focalMm: 100, expectedId: "lf-sony-e-55-210mm-f-4-5-6-3-oss" },
      { brand: "Sony", exif: "FE 85mm F1.4 GM", focalMm: 85, expectedId: "lf-sony-fe-85mm-f-1-4-gm" },
      { brand: "Sony", exif: "Sony FE 85mm F1.8", focalMm: 85, expectedId: "lf-sony-fe-85mm-f-1-8" },
      { brand: "Sony", exif: "Sony FE 24mm F2.8 G", focalMm: 24, expectedId: "lf-sony-fe-24mm-f-2-8-g" },
      // Nikon (3)
      { brand: "Nikon", exif: "Nikon Nikkor Z 24-70mm f/2.8 S", focalMm: 50, expectedId: "lf-nikon-nikkor-z-24-70mm-f-2-8-s" },
      { brand: "Nikon", exif: "Nikon Nikkor Z 14-30mm f/4 S", focalMm: 20, expectedId: "lf-nikon-nikkor-z-14-30mm-f-4-s" },
      { brand: "Nikon", exif: "Nikon Nikkor Z MC 50mm f/2.8", focalMm: 50, expectedId: "lf-nikon-nikkor-z-mc-50mm-f-2-8" },
      // Fujifilm (2)
      { brand: "Fujifilm", exif: "XF33mmF1.4 R LM WR", focalMm: 33, expectedId: "fuji-xf-33-14" },
      { brand: "Fujifilm", exif: "Fujifilm XF18-55mmF2.8-4 R LM OIS", focalMm: 35, expectedId: "lf-fujifilm-xf18-55mmf2-8-4-r-lm-ois" },
      // Sigma (2)
      { brand: "Sigma", exif: "18-50mm F2.8 DC DN | C 021", focalMm: 24, expectedId: "sigma-rfs-18-50-28" },
      { brand: "Sigma", exif: "Sigma 56mm F1.4 DC DN | C 018", focalMm: 56, expectedId: "lf-sigma-56mm-f1-4-dc-dn-c-018" },
      // Tamron (2)
      { brand: "Tamron", exif: "Tamron 17-70mm F2.8 B070 Z/RF/X/E", focalMm: 35, expectedId: "lf-tamron-17-70mm-f2-8-b070-z-rf-x-e" },
      { brand: "Tamron", exif: "Tamron E 28-75mm F2.8-2.8", focalMm: 50, expectedId: "lf-tamron-e-28-75mm-f2-8-2-8" },
      // Olympus (2)
      { brand: "Olympus", exif: "Olympus M.Zuiko Digital ED 12-40mm f/2.8 Pro", focalMm: 25, expectedId: "lf-olympus-m-zuiko-digital-ed-12-40mm-f-2-8-pro" },
      { brand: "Olympus", exif: "Olympus M.Zuiko Digital ED 12mm f/2.0", focalMm: 12, expectedId: "lf-olympus-m-zuiko-digital-ed-12mm-f-2-0" },
      // Panasonic (2)
      { brand: "Panasonic", exif: "Panasonic Lumix G X Vario 12-35mm f/2.8 Asph. Power OIS", focalMm: 24, expectedId: "lf-panasonic-lumix-g-x-vario-12-35mm-f-2-8-asph-power-ois" },
      { brand: "Panasonic", exif: "Panasonic Lumix G 20mm f/1.7 Asph.", focalMm: 20, expectedId: "lf-panasonic-lumix-g-20mm-f-1-7-asph" },
      // Leica (2)
      { brand: "Leica", exif: "Leica Camera AG APO-Summicron-SL 1:2/50 Asph.", focalMm: 50, expectedId: "lf-leica-camera-ag-apo-summicron-sl-1-2-50-asph" },
      { brand: "Leica", exif: "Leica SUMMILUX 1:1.7/28 ASPH.", focalMm: 28, expectedId: "leica-q3-28-17" },
      // Pentax (2)
      { brand: "Pentax", exif: "Pentax HD Pentax-D FA 15-30mm f/2.8 ED SDM WR", focalMm: 24, expectedId: "lf-pentax-hd-pentax-d-fa-15-30mm-f-2-8-ed-sdm-wr" },
      { brand: "Pentax", exif: "Pentax smc Pentax-DA 12-24mm f/4 ED AL IF", focalMm: 18, expectedId: "lf-pentax-smc-pentax-da-12-24mm-f-4-ed-al-if" },
      // Zeiss (2)
      { brand: "Zeiss", exif: "Zeiss E 85mm F1.8", focalMm: 85, expectedId: "lf-zeiss-e-85mm-f1-8" },
      { brand: "Zeiss", exif: "Zeiss E 25mm f/2", focalMm: 25, expectedId: "lf-zeiss-e-25mm-f-2" },
      // Samyang (2)
      { brand: "Samyang", exif: "Samyang 12mm f/2.0 NCS CS", focalMm: 12, expectedId: "lf-samyang-12mm-f-2-0-ncs-cs" },
      { brand: "Samyang", exif: "Samyang 50mm f/1.4 AS UMC", focalMm: 50, expectedId: "lf-samyang-50mm-f-1-4-as-umc" },
      // Tokina (1)
      { brand: "Tokina", exif: "Tokina ATX-i 11-20mm F2.8 CF", focalMm: 16, expectedId: "lf-tokina-atx-i-11-20mm-f2-8-cf" },
      // Viltrox (1)
      { brand: "Viltrox", exif: "Viltrox AF 85mm f/1.8 Z", focalMm: 85, expectedId: "lf-viltrox-af-85mm-f-1-8-z" },
      // Voigtländer (2)
      { brand: "Voigtländer", exif: "Voigtländer 35mm f/2", focalMm: 35, expectedId: "lf-voigtl-nder-35mm-f-2" },
      { brand: "Voigtländer", exif: "Voigtländer Nokton 25mm f/0.95 II", focalMm: 25, expectedId: "lf-voigtl-nder-nokton-25mm-f-0-95-ii" },
    ];

    expect(exifMatrix).toHaveLength(32);
    expect(new Set(exifMatrix.map((c) => c.brand)).size).toBe(15);

    for (const tc of exifMatrix) {
      const resolved = matchLensProfile(tc.exif, tc.focalMm);
      expect(resolved, `expected match for ${tc.brand}: ${tc.exif}`).not.toBeNull();
      expect(resolved!.profile.id, `exact profile for ${tc.exif}`).toBe(tc.expectedId);
      expect(resolved!.focalMm, `focal match for ${tc.exif}`).toBe(tc.focalMm);

      const expectedBrandMask = extractLensBrandMask(normalizeLensName(tc.brand));
      const resolvedBrandMask = extractLensBrandMask(normalizeLensName(resolved!.profile.displayName));
      expect(
        brandsCompatible(expectedBrandMask, resolvedBrandMask),
        `brand parity for ${tc.exif} -> ${resolved!.profile.displayName}`
      ).toBe(true);
    }
  });

  it("self-resolves all 1,494 profiles with zero cross-brand collisions and < 1 ms worst-case lookup", async () => {
    const total = await ensureLensfunDbLoaded();
    expect(total).toBe(1494);

    const all = getAllLensProfiles();
    expect(all).toHaveLength(1494);

    let crossBrandCollisions = 0;
    for (const entry of all) {
      const resolved = matchLensProfile(entry.displayName, null);
      expect(resolved, `Profile '${entry.id}' failed to self-resolve`).not.toBeNull();
      const inputMask = extractLensBrandMask(normalizeLensName(entry.displayName));
      const resolvedMask = extractLensBrandMask(normalizeLensName(resolved!.profile.displayName));
      if (!brandsCompatible(inputMask, resolvedMask)) {
        crossBrandCollisions++;
      }
    }
    expect(crossBrandCollisions).toBe(0);

    // Pre-indexed worst-case miss across all 1,493 profiles must stay < 1 ms
    matchLensProfile("Warmup Unknown Lens 999mm", 999);
    const iterations = 100;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      matchLensProfile("Unknown Vintage 58mm f/2", 58);
    }
    const avgMs = (performance.now() - t0) / iterations;
    expect(avgMs).toBeLessThan(1.0);
  });
});

interface LensfunParityVector {
  id: string;
  exifLens: string;
  focalMm: number;
  aperture: number;
  expectMatch: boolean;
  expectedMaker?: string;
  forbidMakers?: string[];
  expectedProfileId?: string;
  expectedDistortion?: number;
  expectedDistortionK2?: number;
  expectedVignette?: number;
  expectedChromaticAberration?: number;
}

interface LensfunParitySpec {
  version: string;
  description: string;
  vectors: LensfunParityVector[];
}

describe("Track B v0.42.0: Shared 15-Brand / 32-Vector Rust <-> TypeScript Lensfun Cross-Parity Golden Gate", () => {
  it("matches every shared golden vector with 100% identical profile.id, maker, anti-collision, and optical parameters as Rust", async () => {
    await ensureLensfunDbLoaded();

    const spec = rawLensfunParityVectors as LensfunParitySpec;
    expect(spec.version.trim().length).toBeGreaterThan(0);
    expect(spec.description.trim().length).toBeGreaterThan(0);
    expect(FORBIDDEN_BRAND_RE.test(JSON.stringify(spec))).toBe(false);
    expect(spec.vectors.length).toBeGreaterThanOrEqual(24);

    const seenIds = new Set<string>();
    const makersCovered = new Set<string>();
    let positiveCount = 0;
    let negativeCount = 0;

    for (const v of spec.vectors) {
      expect(seenIds.has(v.id), `duplicate vector id '${v.id}'`).toBe(false);
      seenIds.add(v.id);

      const resolved = matchLensProfile(v.exifLens, v.focalMm, {
        aperture: v.aperture,
        aspectRatio: 1.5,
      });

      if (!v.expectMatch) {
        negativeCount++;
        expect(v.forbidMakers?.length ?? 0, `negative vector '${v.id}' must specify forbidMakers`).toBeGreaterThan(0);
        expect(resolved, `anti-collision vector '${v.id}' ('${v.exifLens}') must return null`).toBeNull();
        continue;
      }

      positiveCount++;
      expect(resolved, `expected match for vector '${v.id}' ('${v.exifLens}')`).not.toBeNull();
      const matched = resolved!;

      if (v.expectedProfileId !== undefined) {
        expect(matched.profile.id, `exact profile.id for '${v.id}'`).toBe(v.expectedProfileId);
      }
      expect(matched.focalMm, `exact focalMm for '${v.id}'`).toBe(v.focalMm);

      const displayNorm = normalizeLensName(matched.profile.displayName);
      const resolvedBrandMask = extractLensBrandMask(displayNorm);

      if (v.expectedMaker !== undefined) {
        const makerNorm = normalizeLensName(v.expectedMaker);
        expect(
          displayNorm.includes(makerNorm),
          `expected maker '${v.expectedMaker}' in '${matched.profile.displayName}'`
        ).toBe(true);
        const expectedMakerMask = extractLensBrandMask(makerNorm);
        expect(expectedMakerMask).not.toBe(0n);
        expect(brandsCompatible(expectedMakerMask, resolvedBrandMask)).toBe(true);
        makersCovered.add(makerNorm);
      }

      for (const forbid of v.forbidMakers ?? []) {
        const forbidNorm = normalizeLensName(forbid);
        expect(
          displayNorm.includes(forbidNorm),
          `forbidden maker '${forbid}' collided on '${v.id}' -> '${matched.profile.displayName}'`
        ).toBe(false);
        const forbidMask = extractLensBrandMask(forbidNorm);
        if (forbidMask !== 0n && resolvedBrandMask !== 0n) {
          expect(
            brandsCompatible(forbidMask, resolvedBrandMask),
            `brand bitmask collision '${forbid}' on '${v.id}'`
          ).toBe(false);
        }
      }

      // Finite bounded optical parameters + exact Rust <-> TS golden parity
      expect(Number.isFinite(matched.distortion)).toBe(true);
      expect(matched.distortion).toBeGreaterThanOrEqual(-100);
      expect(matched.distortion).toBeLessThanOrEqual(100);

      expect(Number.isFinite(matched.distortionK2)).toBe(true);
      expect(matched.distortionK2).toBeGreaterThanOrEqual(-100);
      expect(matched.distortionK2).toBeLessThanOrEqual(100);

      expect(Number.isFinite(matched.vignette)).toBe(true);
      expect(matched.vignette).toBeGreaterThanOrEqual(-100);
      expect(matched.vignette).toBeLessThanOrEqual(100);

      expect(Number.isFinite(matched.chromaticAberration)).toBe(true);
      expect(matched.chromaticAberration).toBeGreaterThanOrEqual(-100);
      expect(matched.chromaticAberration).toBeLessThanOrEqual(100);

      expect(Number.isFinite(matched.framingScale)).toBe(true);
      expect(matched.framingScale).toBeGreaterThanOrEqual(0.5);
      expect(matched.framingScale).toBeLessThanOrEqual(2.0);

      if (v.expectedDistortion !== undefined) {
        expect(matched.distortion, `distortion parity for '${v.id}'`).toBe(v.expectedDistortion);
      }
      if (v.expectedDistortionK2 !== undefined) {
        expect(matched.distortionK2, `distortionK2 parity for '${v.id}'`).toBe(v.expectedDistortionK2);
      }
      if (v.expectedVignette !== undefined) {
        expect(matched.vignette, `vignette parity for '${v.id}'`).toBe(v.expectedVignette);
      }
      if (v.expectedChromaticAberration !== undefined) {
        expect(matched.chromaticAberration, `chromaticAberration parity for '${v.id}'`).toBe(
          v.expectedChromaticAberration
        );
      }
    }

    expect(makersCovered.size).toBeGreaterThanOrEqual(15);
    expect(positiveCount).toBeGreaterThanOrEqual(20);
    expect(negativeCount).toBeGreaterThanOrEqual(4);
  });
});
