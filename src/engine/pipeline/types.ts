import type { ClippingThresholdMode, SplitOrientation } from "../../types/darkknight";

export interface HistogramData {
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  maxCount: number;
  pixelCount: number;
  hasShadowClipping?: boolean;
  hasHighlightClipping?: boolean;
}

export interface CropRect {
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
}

export interface FullPipelineOptions {
  showBefore?: boolean;
  splitX?: number;
  splitOrientation?: SplitOrientation;
  applyCrop?: boolean;
  showShadowClipping?: boolean;
  showHighlightClipping?: boolean;
  clippingThresholdMode?: ClippingThresholdMode;
  showMaskOverlay?: boolean;
  activeMaskId?: string | null;
  unclippedDst?: Uint8ClampedArray | null;
}
