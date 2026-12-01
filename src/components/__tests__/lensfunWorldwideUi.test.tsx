// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  clearCustomLensProfiles,
  importLensfunXml,
  matchLensProfile,
} from "../../engine/lensProfiles";
import { LensCorrectionsPanel } from "../LensCorrectionsPanel";
import { DEFAULT_LENS_CORRECTIONS } from "../../types/lensWatermark";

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

describe("Track A v0.35.0: Lensfun LensCorrectionsPanel UI Integration", () => {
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
