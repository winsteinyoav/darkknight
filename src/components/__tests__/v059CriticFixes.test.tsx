// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ExportFormatSection } from "../ExportFormatSection";
import { createDefaultOutputSharpeningOptions } from "../../types/ipc";

describe("v0.59.0 Critic-Driven UI Fixes", () => {
  it("shows Sensor RAW HDR hint for CR3 sources and Synthetic HDR for JPEG sources", () => {
    const baseProps = {
      isBatch: false,
      photoCount: 1,
      primaryWidth: 4000,
      primaryHeight: 6000,
      previewThumbs: [],
      effectiveMaxEdge: null,
      format: "ultraHdrJpeg" as const,
      colorSpace: "srgb" as const,
      quality: 90,
      outputSharpening: createDefaultOutputSharpeningOptions(),
      disabled: false,
      onFormatChange: vi.fn(),
      onColorSpaceChange: vi.fn(),
      onQualityChange: vi.fn(),
      onOutputSharpeningChange: vi.fn(),
    };

    const { rerender } = render(
      <ExportFormatSection {...baseProps} primaryFileName="IMG_3618.CR3" />
    );
    expect(screen.getByTestId("hdr-colorspace-note").textContent).toContain(
      "Sensor RAW HDR"
    );

    rerender(
      <ExportFormatSection {...baseProps} primaryFileName="IMG_3373.JPG" />
    );
    expect(screen.getByTestId("hdr-colorspace-note").textContent).toContain(
      "Synthetic HDR (8-bit source)"
    );
  });
});
