import { isMobileMemoryConstrained } from "../engine/deviceProfile";

export const HISTOGRAM_SCRUB_THROTTLE_MS = 60;
export const MOBILE_HISTOGRAM_SCRUB_THROTTLE_MS = 180;
export const HISTOGRAM_TRAILING_IDLE_MS = 60;
export const MOBILE_HISTOGRAM_TRAILING_IDLE_MS = 180;

export interface RenderSchedulerTimers {
  now?: () => number;
  raf?: (cb: FrameRequestCallback) => number;
  cancelRaf?: (id: number) => void;
  setTimeoutFn?: (cb: () => void, ms: number) => number;
  clearTimeoutFn?: (id: number) => void;
  histogramThrottleMs?: number;
  histogramTrailingIdleMs?: number;
}

export interface DevelopRenderScheduler {
  renderImmediate: (renderTask: () => void, histogramTask?: () => void) => void;
  scheduleRender: (renderTask: () => void, histogramTask?: () => void) => void;
  scheduleHistogram: (histogramTask: () => void) => void;
  cancelAll: () => void;
}

/**
 * Coalesces rapid Develop edits to at most 1 WebGL2 render per rAF and
 * throttles active-scrub Histogram readbacks to 60 ms desktop / 180 ms mobile.
 */
export function createDevelopRenderScheduler(
  timers: RenderSchedulerTimers = {}
): DevelopRenderScheduler {
  const now = timers.now ?? (() => performance.now());
  const raf = timers.raf ?? ((cb) => requestAnimationFrame(cb));
  const cancelRaf = timers.cancelRaf ?? ((id) => cancelAnimationFrame(id));
  const setTimeoutFn = timers.setTimeoutFn ?? ((cb, ms) => window.setTimeout(cb, ms));
  const clearTimeoutFn = timers.clearTimeoutFn ?? ((id) => window.clearTimeout(id));
  const mobile = isMobileMemoryConstrained();
  const throttleMs =
    timers.histogramThrottleMs ??
    (mobile ? MOBILE_HISTOGRAM_SCRUB_THROTTLE_MS : HISTOGRAM_SCRUB_THROTTLE_MS);
  const trailingIdleMs =
    timers.histogramTrailingIdleMs ??
    (mobile ? MOBILE_HISTOGRAM_TRAILING_IDLE_MS : HISTOGRAM_TRAILING_IDLE_MS);

  let renderRafId: number | null = null;
  let histIdleTimerId: number | null = null;
  let lastHistMs = -Infinity;
  let pendingRender: (() => void) | null = null;
  let pendingHist: (() => void) | null = null;
  let latestHist: (() => void) | null = null;

  const clearIdleTimer = () => {
    if (histIdleTimerId !== null) { clearTimeoutFn(histIdleTimerId); histIdleTimerId = null; }
  };
  const runHistogramNow = (task: () => void) => { lastHistMs = now(); task(); };

  const scheduleHistogram = (histogramTask: () => void) => {
    clearIdleTimer();
    if (now() - lastHistMs >= throttleMs) {
      latestHist = null;
      runHistogramNow(histogramTask);
      return;
    }
    latestHist = histogramTask;
    histIdleTimerId = setTimeoutFn(() => {
      histIdleTimerId = null;
      const task = latestHist;
      latestHist = null;
      if (task) runHistogramNow(task);
    }, trailingIdleMs);
  };

  const scheduleRender = (renderTask: () => void, histogramTask?: () => void) => {
    pendingRender = renderTask;
    pendingHist = histogramTask ?? null;
    if (renderRafId !== null) return;
    renderRafId = raf(() => {
      renderRafId = null;
      const run = pendingRender; const hist = pendingHist;
      pendingRender = null; pendingHist = null;
      if (run) run();
      if (hist) scheduleHistogram(hist);
    });
  };

  const cancelAll = () => {
    if (renderRafId !== null) { cancelRaf(renderRafId); renderRafId = null; }
    clearIdleTimer();
    pendingRender = null; pendingHist = null; latestHist = null;
  };

  const renderImmediate = (renderTask: () => void, histogramTask?: () => void) => {
    cancelAll();
    renderTask();
    if (histogramTask) runHistogramNow(histogramTask);
  };

  return { renderImmediate, scheduleRender, scheduleHistogram, cancelAll };
}
