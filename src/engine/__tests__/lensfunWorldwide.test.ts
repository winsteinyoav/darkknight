import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  BUILTIN_LENS_PROFILES,
  clearCustomLensProfiles,
  ensureLensfunDbLoaded,
  getAllLensProfiles,
  getLensfunProfileCount,
  importLensfunXml,
  isLensfunDbLoaded,
  matchLensProfile,
} from "../lensProfiles";
import { parseLensfunXml } from "../lensfunLoader";
import { LensCorrectionsPanel } from "../../components/LensCorrectionsPanel";
import { DEFAULT_LENS_CORRECTIONS } from "../../types/lensWatermark";

const FORBIDDEN_BRAND_RE = new RegExp("light" + "room", "i");

afterEach(() => {
  cleanup();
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

  it("registers imported custom XML profiles with priority and integrates with LensCorrectionsPanel UI", async () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();

    render(
      React.createElement(LensCorrectionsPanel, {
        edits: { ...DEFAULT_LENS_CORRECTIONS },
        defaultOpen: true,
        lensModel: "FE 85mm f/1.4 GM",
        focalLength: 85,
        onChange,
        onCommit,
      })
    );

    // Wait for lazy Lensfun DB load & badge count update
    await waitFor(() => {
      const countBadge = screen.getByTestId("lens-catalog-count-badge");
      expect(countBadge.textContent).toMatch(/1,\d{3} lenses/);
    });

    const profileBadge = screen.getByTestId("lens-profile-badge");
    expect(profileBadge.textContent).toContain("85mm");
    fireEvent.click(screen.getByTestId("btn-auto-lens-profile"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledTimes(1);

    // Import custom XML via hidden file input and verify immediate match
    cleanup();
    const onChange2 = vi.fn();
    const onCommit2 = vi.fn();
    render(
      React.createElement(LensCorrectionsPanel, {
        edits: { ...DEFAULT_LENS_CORRECTIONS },
        defaultOpen: true,
        lensModel: "CustomOptics Pro 24mm f/1.4 DG",
        focalLength: 24,
        onChange: onChange2,
        onCommit: onCommit2,
      })
    );

    expect(screen.queryByTestId("lens-profile-badge")).toBeNull();
    const fileInput = screen.getByTestId("input-import-lensfun-xml") as HTMLInputElement;
    const xmlFile = new File([SAMPLE_PARITY_XML], "custom-lens.xml", { type: "text/xml" });
    fireEvent.change(fileInput, { target: { files: [xmlFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("lens-xml-import-status").textContent).toContain(
        "Imported 1 Lensfun profile"
      );
      expect(screen.getByTestId("lens-profile-badge").textContent).toContain("CustomOptics Pro 24mm");
    });

    fireEvent.click(screen.getByTestId("btn-auto-lens-profile"));
    expect(onChange2).toHaveBeenCalledWith({
      lensDistortion: -19,
      lensDistortionK2: 19,
      lensVignette: 90,
      lensChromaticAberration: 9,
      lensConstrainCrop: true,
    });

    // Programmatic importLensfunXml API check
    clearCustomLensProfiles();
    const imported = importLensfunXml(SAMPLE_PARITY_XML);
    expect(imported).toHaveLength(1);
    expect(matchLensProfile("Pro 24mm f/1.4 DG", 24)?.distortion).toBe(-19);
  });
});
