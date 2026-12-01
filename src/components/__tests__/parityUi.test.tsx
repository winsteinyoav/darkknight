// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  applyClipboardToEdits,
  createDefaultEditSettings,
  normalizeEditSettings,
} from "../../types/darkknight";
import { createDefaultMaskLayer } from "../../types/maskTypes";
import { applyFullPipelineToRgba } from "../../engine/colorPipeline";
import { computePass1Signature } from "../../engine/pass1Signature";
import { DevelopRenderer } from "../../engine/webglRenderer";
import {
  clearSourceAnalysisProvider,
  registerSourceAnalysisProvider,
} from "../../services/sourceAnalysisChannel";
import { buildSprint1To8ClipboardEdits } from "../../store/developWorkflowActions";
import { ErrorBoundary } from "../ErrorBoundary";
import {
  COPY_GROUP_SPECS,
  isCopyGroupModified,
} from "../CopySettingsModal";
import { LensCorrectionsPanel } from "../LensCorrectionsPanel";

afterEach(() => {
  cleanup();
});

describe("ARCH-005: Scoped ErrorBoundary Recovery UI", () => {
  it("catches render exceptions, shows darkroom fallback, and recovers on Reload Panel", () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    let shouldThrow = true;

    const FlakyPanel: React.FC = () => {
      if (shouldThrow) {
        throw new Error("Simulated GPU pipeline failure");
      }
      return React.createElement("div", { "data-testid": "healthy-panel" }, "OK");
    };

    const onReturnToLibrary = vi.fn();

    render(
      React.createElement(
        ErrorBoundary,
        {
          panelName: "Develop Viewport",
          onReturnToLibrary,
        },
        React.createElement(FlakyPanel)
      )
    );

    expect(screen.getByTestId("error-boundary-fallback")).toBeTruthy();
    expect(screen.getByText(/Simulated GPU pipeline failure/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("btn-error-return-library"));
    expect(onReturnToLibrary).toHaveBeenCalledTimes(1);

    // Re-trigger error and verify Reload Panel restores healthy UI
    render(
      React.createElement(
        ErrorBoundary,
        {
          panelName: "Develop Viewport",
          onReset: () => {
            shouldThrow = false;
          },
        },
        React.createElement(FlakyPanel)
      )
    );

    const reloadButtons = screen.getAllByTestId("btn-error-reload");
    fireEvent.click(reloadButtons[reloadButtons.length - 1]);
    expect(screen.getByTestId("healthy-panel")).toBeTruthy();

    consoleErrorSpy.mockRestore();
  });
});

describe("ARCH-017 & ARCH-018: CopySettingsModal Sprint 1-8 Groups", () => {
  it("supports all Sprint 1-8 groups in CopySettingsModal & buildSprint1To8ClipboardEdits with UUID cloning", () => {
    const keys = COPY_GROUP_SPECS.map((g) => g.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "toneCurve",
        "hsl",
        "effects",
        "colorGrading",
        "detail",
        "cropTransform",
        "masks",
        "lensCorrections",
        "pointCurves",
        "calibration",
        "spots",
        "noiseReduction",
      ])
    );

    const source = normalizeEditSettings({
      ...createDefaultEditSettings(),
      lensDistortion: -25,
      lensChromaticAberration: 30,
      lensDefringe: 45,
      lensVignette: 50,
      pointCurveRgb: [
        { x: 0, y: 0.12 },
        { x: 1, y: 1 },
      ],
      calBlueHue: -60,
      calShadowTint: 25,
      nrLuminance: 40,
      nrColor: 55,
      spots: [
        {
          id: "orig-spot-uuid",
          mode: "heal",
          targetX: 0.4,
          targetY: 0.4,
          sourceX: 0.2,
          sourceY: 0.2,
          radius: 0.04,
          feather: 50,
          opacity: 100,
        },
      ],
    });

    expect(isCopyGroupModified(source, "lensCorrections")).toBe(true);
    expect(isCopyGroupModified(source, "pointCurves")).toBe(true);
    expect(isCopyGroupModified(source, "calibration")).toBe(true);
    expect(isCopyGroupModified(source, "spots")).toBe(true);
    expect(isCopyGroupModified(source, "noiseReduction")).toBe(true);
    // Parametric toneCurve & detail remain unmodified when only pointCurves / noiseReduction are edited
    expect(isCopyGroupModified(source, "toneCurve")).toBe(false);
    expect(isCopyGroupModified(source, "detail")).toBe(false);

    const copiedPartial = buildSprint1To8ClipboardEdits(source, [], [
      "lensCorrections",
      "pointCurves",
      "calibration",
      "spots",
      "noiseReduction",
    ]);
    const pasted = applyClipboardToEdits(createDefaultEditSettings(), {
      sourcePhotoId: "p1",
      sourcePhotoName: "IMG_0001.jpg",
      selectedKeys: [],
      edits: copiedPartial,
    });

    expect(pasted.lensDistortion).toBe(-25);
    expect(pasted.lensDefringe).toBe(45);
    expect(pasted.pointCurveRgb[0].y).toBeCloseTo(0.12, 4);
    expect(pasted.calBlueHue).toBe(-60);
    expect(pasted.calShadowTint).toBe(25);
    expect(pasted.nrLuminance).toBe(40);
    expect(pasted.nrColor).toBe(55);
    expect(pasted.spots).toHaveLength(1);
    expect(pasted.spots[0].id).not.toBe("orig-spot-uuid");
  });
});

describe("ARCH-040: Optical Perspective / Upright UI in LensCorrectionsPanel", () => {
  it("renders Perspective / Upright sliders and Reset Upright button inside LensCorrectionsPanel", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      React.createElement(LensCorrectionsPanel, {
        edits: {
          lensDistortion: 0,
          lensChromaticAberration: 0,
          lensDefringe: 0,
          lensVignette: 0,
          perspectiveVertical: -40,
          perspectiveHorizontal: 25,
        },
        defaultOpen: true,
        onChange,
        onCommit,
      })
    );

    const vSlider = screen.getByTestId("slider-perspectiveVertical") as HTMLInputElement;
    const hSlider = screen.getByTestId("slider-perspectiveHorizontal") as HTMLInputElement;
    const resetBtn = screen.getByTestId("btn-reset-perspective") as HTMLButtonElement;

    expect(vSlider.value).toBe("-40");
    expect(hSlider.value).toBe("25");
    expect(screen.getByTestId("slider-value-perspectiveVertical").textContent).toBe("-40");
    expect(screen.getByTestId("slider-value-perspectiveHorizontal").textContent).toBe("+25");
    expect(resetBtn.disabled).toBe(false);

    fireEvent.click(resetBtn);
    expect(onChange).toHaveBeenCalledWith({
      perspectiveVertical: 0,
      perspectiveHorizontal: 0,
    });
    expect(onCommit).toHaveBeenCalledWith("Reset Perspective");
  });

  it("wires btn-auto-upright in LensCorrectionsPanel to detectVerticalKeystone and commits 1 undoable History step", () => {
    const w = 160;
    const h = 120;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const tanA = Math.tan((10 * Math.PI) / 180);
    for (let y = 0; y < h; y++) {
      const leftWall = 44 - (y - h / 2) * tanA;
      const rightWall = 116 + (y - h / 2) * tanA;
      for (let x = 0; x < w; x++) {
        const inside = x >= leftWall && x <= rightWall;
        const v = inside ? 45 : 220;
        const i = (y * w + x) * 4;
        rgba[i] = v;
        rgba[i + 1] = v;
        rgba[i + 2] = v;
        rgba[i + 3] = 255;
      }
    }

    registerSourceAnalysisProvider("test-upright", () => ({
      data: rgba,
      width: w,
      height: h,
    }));
    try {
      const onChange = vi.fn();
      const onCommit = vi.fn();
      render(
        React.createElement(LensCorrectionsPanel, {
          edits: {
            lensDistortion: 0,
            lensChromaticAberration: 0,
            lensDefringe: 0,
            lensVignette: 0,
            perspectiveVertical: 0,
            perspectiveHorizontal: 0,
          },
          defaultOpen: true,
          onChange,
          onCommit,
        })
      );

      const autoBtns = screen.getAllByTestId("btn-auto-upright");
      fireEvent.click(autoBtns[autoBtns.length - 1]);
      expect(onChange).toHaveBeenCalledTimes(1);
      const patch = onChange.mock.calls[0][0] as { perspectiveVertical: number };
      expect(patch.perspectiveVertical).toBeLessThan(-20);
      expect(patch.perspectiveVertical).toBeGreaterThanOrEqual(-65);
      expect(onCommit).toHaveBeenCalledWith("Auto Upright");
    } finally {
      clearSourceAnalysisProvider();
    }
  });
});

describe("ARCH-056 / ARCH-057 (D13): Pass-1 Dirty-Signature Cache & HiDPI DOM Reflow Guard", () => {
  it("ARCH-056 / ARCH-057 (D13): Pass-1 Dirty-Signature Cache skips Pass 1 on Pass-2 drags, zero per-frame getBoundingClientRect reflows, no mid-frame gl.flush, and horizontal split parity", () => {
    const base = createDefaultEditSettings();
    const sigBase = computePass1Signature(1, 800, 600, true, false, base);
    const sigPass2Only = computePass1Signature(1, 800, 600, true, false, normalizeEditSettings({
      ...base, vignette: -60, clarity: 50, texture: 40, dehaze: 60, splitShadowSat: 40,
      nrLuminance: 30, sharpness: 50, grainAmount: 25, masks: [createDefaultMaskLayer("linear", 1, "m1")],
    }));
    expect(sigPass2Only).toBe(sigBase);

    const sigBw = computePass1Signature(1, 800, 600, true, false, normalizeEditSettings({ ...base, bwEnabled: true }));
    expect(sigBw).not.toBe(sigBase);
    const sigV1Dehaze = computePass1Signature(1, 800, 600, true, false, normalizeEditSettings({ ...base, processVersion: 1, dehaze: 40 }));
    expect(sigV1Dehaze).not.toBe(sigBase);

    // Mock WebGL2 renderer verifying Pass-1 skip, 0 gl.flush(), and 0 per-frame getBoundingClientRect() reflows
    const drawArraysSpy = vi.fn();
    const flushSpy = vi.fn();
    const getRectSpy = vi.fn(() => ({ width: 800, height: 600 }));
    let idCounter = 1;
    const mockGl = {
      VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
      TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1,
      TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f, LINEAR: 0x2601, RGBA: 0x1908, RGBA8: 0x8058, UNSIGNED_BYTE: 0x1401,
      UNPACK_ALIGNMENT: 0x0cf5, FRAMEBUFFER: 0x8d40, COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5, TRIANGLE_STRIP: 0x0005,
      isContextLost: () => false,
      createShader: () => ({ id: idCounter++ }), shaderSource: vi.fn(), compileShader: vi.fn(),
      getShaderParameter: () => true, getShaderInfoLog: () => "", deleteShader: vi.fn(),
      createProgram: () => ({ id: idCounter++ }), attachShader: vi.fn(), linkProgram: vi.fn(),
      getProgramParameter: () => true, getProgramInfoLog: () => "", deleteProgram: vi.fn(),
      createVertexArray: () => ({ id: idCounter++ }), bindVertexArray: vi.fn(), deleteVertexArray: vi.fn(),
      createTexture: () => ({ id: idCounter++ }), bindTexture: vi.fn(), texParameteri: vi.fn(),
      texImage2D: vi.fn(), deleteTexture: vi.fn(),
      createFramebuffer: () => ({ id: idCounter++ }), bindFramebuffer: vi.fn(),
      framebufferTexture2D: vi.fn(), checkFramebufferStatus: () => 0x8cd5, deleteFramebuffer: vi.fn(),
      getUniformLocation: (_p: unknown, name: string) => ({ name }),
      useProgram: vi.fn(), activeTexture: vi.fn(), pixelStorei: vi.fn(), viewport: vi.fn(),
      uniform1i: vi.fn(), uniform1f: vi.fn(), uniform1fv: vi.fn(), uniform2f: vi.fn(),
      uniform3f: vi.fn(), uniform3fv: vi.fn(), uniform4f: vi.fn(), uniform4fv: vi.fn(),
      drawArrays: drawArraysSpy, flush: flushSpy, readPixels: vi.fn(), getExtension: () => null,
    };
    const mockCanvas = {
      width: 800, height: 600,
      getContext: (t: string) => (t === "webgl2" ? mockGl : null),
      getBoundingClientRect: getRectSpy,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const prevDpr = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
    try {
      const renderer = new DevelopRenderer(mockCanvas);
      renderer.setImage({ naturalWidth: 800, naturalHeight: 600 } as HTMLImageElement, 1600, null);
      renderer.render(base, false, -1, { applyCrop: false });
      renderer.render({ ...base, vignette: -55 }, false, -1, { applyCrop: false });
      renderer.render({ ...base, vignette: -55, clarity: 40 }, false, 0.5, { applyCrop: false, splitOrientation: "horizontal" });
      const mask = createDefaultMaskLayer("linear", 1, "m-cache");
      mask.adjustments.exposure = -1.0;
      renderer.render({ ...base, vignette: -55, clarity: 40, masks: [mask] }, false, -1, { applyCrop: false });

      expect(renderer.getPass1RenderCount()).toBe(1);
      expect(renderer.getPass2RenderCount()).toBe(4);
      expect(drawArraysSpy).toHaveBeenCalledTimes(5); // 1 Pass 1 + 4 Pass 2
      expect(flushSpy).not.toHaveBeenCalled();
      expect(getRectSpy).toHaveBeenCalledTimes(1); // Measured ONCE, 0 per-frame reflows!

      // Pass-1 edit invalidates cache cleanly
      renderer.render({ ...base, bwEnabled: true }, false, -1, { applyCrop: false });
      expect(renderer.getPass1RenderCount()).toBe(2);
      expect(renderer.getPass2RenderCount()).toBe(5);
      renderer.dispose();
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { value: prevDpr, configurable: true });
    }

    // Horizontal Split Canvas2D parity: top half = Before, bottom half = After
    const w = 16, h = 16;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      src[i * 4] = 120; src[i * 4 + 1] = 80; src[i * 4 + 2] = 200; src[i * 4 + 3] = 255;
    }
    const dst = new Uint8ClampedArray(src.length);
    applyFullPipelineToRgba(src, w, h, dst, w, h, normalizeEditSettings({ ...base, bwEnabled: true }), {
      applyCrop: false, splitX: 0.5, splitOrientation: "horizontal",
    });
    const topIdx = (2 * w + 8) * 4;
    const botIdx = (12 * w + 8) * 4;
    expect([dst[topIdx], dst[topIdx + 1], dst[topIdx + 2]]).toEqual([120, 80, 200]); // Before (color)
    expect(dst[botIdx]).toBe(dst[botIdx + 1]);
    expect(dst[botIdx + 1]).toBe(dst[botIdx + 2]); // After (B&W)
  });
});
