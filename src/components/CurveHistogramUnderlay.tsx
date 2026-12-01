import React, { useMemo, useSyncExternalStore } from "react";
import type { HistogramData } from "../engine/colorPipeline";
import type { PointCurveChannel } from "../types/masteryTools";
import {
  getCurrentHistogram,
  subscribeHistogram,
  useHistogramData,
} from "../store/histogramChannel";

export type CurveHistogramChannel = PointCurveChannel;

export const HISTOGRAM_CHANNEL_FILLS: Record<CurveHistogramChannel, string> = {
  rgb: "rgba(255, 255, 255, 0.14)",
  red: "rgba(224, 72, 72, 0.22)",
  green: "rgba(76, 184, 102, 0.22)",
  blue: "rgba(82, 148, 240, 0.24)",
};

export function selectHistogramBins(
  histogram: HistogramData | null,
  channel: CurveHistogramChannel
): Uint32Array | null {
  if (!histogram) return null;
  if (channel === "red") return histogram.r;
  if (channel === "green") return histogram.g;
  if (channel === "blue") return histogram.b;
  return histogram.luma;
}

export function hasNonEmptyBins(bins: Uint32Array | number[] | null): boolean {
  if (!bins || bins.length === 0) return false;
  for (let i = 0; i < bins.length; i++) {
    const v = bins[i];
    if (Number.isFinite(v) && v > 0) return true;
  }
  return false;
}

/**
 * Downsamples 256-bin histogram data into `buckets` (default 64) peak-normalized
 * buckets and returns a closed SVG area `<path>` anchored to the bottom baseline
 * of `(width, height)`. Returns `""` when bins are empty or all-zero.
 */
export function buildHistogramUnderlayPath(
  bins: Uint32Array | number[],
  width: number,
  height: number,
  buckets = 64
): string {
  if (
    !bins ||
    bins.length === 0 ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    buckets <= 0
  ) {
    return "";
  }

  const bucketCount = Math.max(1, Math.min(Math.floor(buckets), bins.length));
  const totals = new Float64Array(bucketCount);
  let maxBucket = 0;

  for (let i = 0; i < bucketCount; i++) {
    const start = Math.floor((i * bins.length) / bucketCount);
    const end = Math.max(start + 1, Math.floor(((i + 1) * bins.length) / bucketCount));
    let sum = 0;
    for (let j = start; j < end; j++) {
      const val = bins[j];
      if (Number.isFinite(val) && val > 0) sum += val;
    }
    totals[i] = sum;
    if (sum > maxBucket) maxBucket = sum;
  }

  if (maxBucket <= 0) return "";

  const usableHeight = height * 0.92;
  const baseline = height.toFixed(2);
  const parts: string[] = [`M0.00,${baseline}`];

  for (let i = 0; i < bucketCount; i++) {
    const x = bucketCount === 1 ? width / 2 : (i / (bucketCount - 1)) * width;
    const y = height - (totals[i] / maxBucket) * usableHeight;
    parts.push(`L${x.toFixed(2)},${y.toFixed(2)}`);
  }

  parts.push(`L${width.toFixed(2)},${baseline} Z`);
  return parts.join(" ");
}

/** Boolean-only subscription so parent curve SVGs avoid 60fps bin re-renders. */
export function useHasHistogram(channel: CurveHistogramChannel = "rgb"): boolean {
  return useSyncExternalStore(
    subscribeHistogram,
    () => hasNonEmptyBins(selectHistogramBins(getCurrentHistogram(), channel)),
    () => false
  );
}

export interface CurveHistogramUnderlayProps {
  channel: CurveHistogramChannel;
  width: number;
  height: number;
  x?: number;
  y?: number;
  buckets?: number;
}

export const CurveHistogramUnderlay: React.FC<CurveHistogramUnderlayProps> = React.memo(
  ({ channel, width, height, x = 0, y = 0, buckets = 64 }) => {
    const histogram = useHistogramData();

    const d = useMemo(() => {
      const bins = selectHistogramBins(histogram, channel);
      return bins ? buildHistogramUnderlayPath(bins, width, height, buckets) : "";
    }, [histogram, channel, width, height, buckets]);

    if (!d) return null;

    return (
      <path
        data-testid="curve-histogram-path"
        data-channel={channel}
        d={d}
        fill={HISTOGRAM_CHANNEL_FILLS[channel]}
        transform={x !== 0 || y !== 0 ? `translate(${x}, ${y})` : undefined}
        pointerEvents="none"
      />
    );
  }
);
CurveHistogramUnderlay.displayName = "CurveHistogramUnderlay";
