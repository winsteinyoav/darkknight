import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from "react";
import {
  BeforeAfterMode, ClippingThresholdMode, EditSettings, PhotoRecord, ZoomLevel,
} from "../types/darkknight";
import { HistogramData } from "../engine/colorPipeline";
import {
  getCurrentSourceHistogram, publishHistogram, publishSourceHistogram, resetHistogramChannel,
} from "./histogramChannel";
import {
  DEFAULT_SPOT_TOOL_DEFAULTS, DetailLoupeCenter, SplitOrientation, SpotToolDefaults,
  TatHslChannel, TatMode, ViewportContextValue,
} from "./storeTypes";
import {
  DEFAULT_LOUPE_CENTER, ZERO_PAN_OFFSET, attachViewportBridgeHooks, clampDetailLoupeCenter,
  clampPanOffset, clampSplitPosition, clampZoom, computeNextBeforeAfterMode,
  computeNextSpotDefaults, computeNextZoomToggle, reconcileActiveMaskId,
  reconcileActiveSpotId, resolveReferencePhotoId, toggleSetMember,
} from "./viewportToolHelpers";
import { getSourceAnalysisBuffer as readSourceAnalysisBuffer } from "../services/sourceAnalysisChannel";
import type { DevelopPanelSection } from "../components/PanelBypassSwitch";
import { useStoreInternals } from "./UiContext";

const ViewportContext = createContext<ViewportContextValue | null>(null);

/** State paired with a synchronously-updated ref for cross-slice bridge reads. */
function useRefState<T>(initial: T | (() => T)) {
  const [value, setState] = useState<T>(initial);
  const ref = useRef<T>(value);
  ref.current = value;
  const set = useCallback((next: T) => {
    if (Object.is(ref.current, next)) return;
    ref.current = next;
    setState(next);
  }, []);
  return [value, set, ref] as const;
}

export const ViewportProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { bridgeRef, showToast } = useStoreInternals();

  const [beforeAfterMode, setBeforeAfterMode] = useState<BeforeAfterMode>("off");
  const [splitPosition, setSplitPositionState] = useState<number>(0.5);
  const [splitOrientation, setSplitOrientation] = useState<SplitOrientation>("vertical");
  // Availability flag only: live histogram streams via histogramChannel (0 provider re-renders)
  const [hasSourceHistogram, setHasSourceHistogram] = useState<boolean>(false);

  const [cropMode, setCropMode, cropModeRef] = useRefState<boolean>(false);
  const [zoomLevel, setZoomLevelState, zoomLevelRef] = useRefState<ZoomLevel>("fit");
  const [panOffset, setPanOffsetState] = useState<{ x: number; y: number }>({ ...ZERO_PAN_OFFSET });
  const [showShadowClipping, setShowShadowClipping, showShadowClippingRef] = useRefState(false);
  const [showHighlightClipping, setShowHighlightClipping, showHighlightClippingRef] = useRefState(false);
  const [clippingThresholdMode, setClippingThresholdModeState] =
    useState<ClippingThresholdMode>("off");
  const [softProofMode, setSoftProofMode, softProofModeRef] = useRefState(false);

  const [maskMode, setMaskMode, maskModeRef] = useRefState(false);
  const [activeMaskId, setActiveMaskIdState, activeMaskIdRef] = useRefState<string | null>(null);
  const [showMaskOverlay, setShowMaskOverlay, showMaskOverlayRef] = useRefState(false);
  const [isMaskDragging, setIsMaskDraggingState, isMaskDraggingRef] = useRefState(false);
  const [maskColorPickerActive, setMaskColorPickerActive, maskColorPickerActiveRef] =
    useRefState(false);

  const [spotMode, setSpotMode, spotModeRef] = useRefState(false);
  const [activeSpotId, setActiveSpotIdState, activeSpotIdRef] = useRefState<string | null>(null);
  const [spotToolDefaults, setSpotToolDefaultsState, spotToolDefaultsRef] =
    useRefState<SpotToolDefaults>(() => ({ ...DEFAULT_SPOT_TOOL_DEFAULTS }));

  const [wbPickerMode, setWbPickerMode, wbPickerModeRef] = useRefState(false);
  const [tatMode, setTatModeState, tatModeRef] = useRefState<TatMode>("off");
  const [tatHslChannel, setTatHslChannelState] = useState<TatHslChannel>("s");
  const [referenceViewActive, setReferenceViewActive, referenceViewActiveRef] = useRefState(false);
  const [referencePhotoId, setReferencePhotoId, referencePhotoIdRef] =
    useRefState<string | null>(null);
  const [detailLoupeCenter, setDetailLoupeCenterState] =
    useState<DetailLoupeCenter>({ ...DEFAULT_LOUPE_CENTER });
  const [bypassedPanels, setBypassedPanels] = useState<ReadonlySet<DevelopPanelSection>>(
    () => new Set()
  );

  useEffect(() => () => resetHistogramChannel(), []);

  // --- Histogram & Before/After ---
  const setHistogram = useCallback((data: HistogramData | null) => publishHistogram(data), []);
  const setSourceHistogram = useCallback((data: HistogramData | null) => {
    publishSourceHistogram(data);
    const available = data !== null;
    setHasSourceHistogram((prev) => (prev === available ? prev : available));
  }, []);
  const setShowBefore = useCallback(
    (show: boolean) =>
      setBeforeAfterMode((prev) => {
        const next: BeforeAfterMode = show ? "before" : "off";
        return prev === next ? prev : next;
      }),
    []
  );
  const toggleShowBefore = useCallback(
    () => setBeforeAfterMode((prev) => computeNextBeforeAfterMode(prev, "before")),
    []
  );
  const toggleSplitView = useCallback(
    () => setBeforeAfterMode((prev) => computeNextBeforeAfterMode(prev, "split")),
    []
  );
  const setSplitPosition = useCallback(
    (pos: number) =>
      setSplitPositionState((prev) => {
        const next = clampSplitPosition(pos);
        return prev === next ? prev : next;
      }),
    []
  );
  const toggleSplitOrientation = useCallback(
    () => setSplitOrientation((prev) => (prev === "vertical" ? "horizontal" : "vertical")),
    []
  );
  const recenterSplitPosition = useCallback(
    () => setSplitPositionState((prev) => (prev === 0.5 ? prev : 0.5)),
    []
  );
  const setIsMaskDragging = useCallback(
    (dragging: boolean) => {
      const next = Boolean(dragging);
      if (isMaskDraggingRef.current !== next) setIsMaskDraggingState(next);
    },
    [isMaskDraggingRef, setIsMaskDraggingState]
  );

  // --- Shared interactive tool teardown ---
  const resetInteractiveTools = useCallback(() => {
    setMaskMode(false);
    setShowMaskOverlay(false);
    setIsMaskDraggingState(false);
    setMaskColorPickerActive(false);
    setSpotMode(false);
    setWbPickerMode(false);
    setTatModeState("off");
    setClippingThresholdModeState((prev) => (prev === "off" ? prev : "off"));
    setZoomLevelState("fit");
    setPanOffsetState((prev) =>
      prev.x === ZERO_PAN_OFFSET.x && prev.y === ZERO_PAN_OFFSET.y
        ? prev
        : { ...ZERO_PAN_OFFSET }
    );
  }, [setIsMaskDraggingState, setMaskColorPickerActive, setMaskMode, setShowMaskOverlay, setSpotMode, setTatModeState, setWbPickerMode, setZoomLevelState]);

  const resetViewportForNavigation = useCallback(() => {
    setBeforeAfterMode((prev) => (prev === "off" ? prev : "off"));
    setCropMode(false);
    resetInteractiveTools();
    setDetailLoupeCenterState((prev) =>
      prev.x === DEFAULT_LOUPE_CENTER.x && prev.y === DEFAULT_LOUPE_CENTER.y
        ? prev
        : { ...DEFAULT_LOUPE_CENTER }
    );
  }, [resetInteractiveTools, setCropMode]);

  // --- Crop, Zoom, Pan, Clipping & Soft-Proof ---
  const exitCropMode = useCallback(() => {
    if (!cropModeRef.current) return;
    bridgeRef.current.finalizeCropMode();
    setCropMode(false);
  }, [bridgeRef, cropModeRef, setCropMode]);

  const prepareCanvasTool = useCallback(
    (target: "mask" | "spot" | "wb" | "maskColorPicker" | "tat") => {
      if (cropModeRef.current) exitCropMode();
      if (target !== "mask" && target !== "maskColorPicker" && maskModeRef.current) {
        setMaskMode(false);
        setIsMaskDraggingState(false);
      }
      if (target !== "maskColorPicker" && maskColorPickerActiveRef.current) {
        setMaskColorPickerActive(false);
      }
      if (target !== "spot" && spotModeRef.current) setSpotMode(false);
      if (target !== "wb" && wbPickerModeRef.current) setWbPickerMode(false);
      if (target !== "tat" && tatModeRef.current !== "off") setTatModeState("off");
      bridgeRef.current.commitPendingSliderHistory();
      bridgeRef.current.clearPreviewEdits();
    },
    [bridgeRef, cropModeRef, exitCropMode, maskColorPickerActiveRef, maskModeRef, setIsMaskDraggingState, setMaskColorPickerActive, setMaskMode, setSpotMode, setTatModeState, setWbPickerMode, spotModeRef, tatModeRef, wbPickerModeRef]
  );

  const toggleCropMode = useCallback(() => {
    if (cropModeRef.current) {
      exitCropMode();
      return;
    }
    if (!bridgeRef.current.prepareCropMode()) return;
    setBeforeAfterMode("off");
    resetInteractiveTools();
    setCropMode(true);
  }, [bridgeRef, cropModeRef, exitCropMode, resetInteractiveTools, setCropMode]);

  const setZoomLevel = useCallback(
    (level: ZoomLevel) => {
      const normalized = clampZoom(level);
      setZoomLevelState(normalized);
      if (normalized === "fit") {
        setPanOffsetState((prev) =>
          prev.x === ZERO_PAN_OFFSET.x && prev.y === ZERO_PAN_OFFSET.y
            ? prev
            : { ...ZERO_PAN_OFFSET }
        );
      }
    },
    [setZoomLevelState]
  );

  const toggleZoomFit100 = useCallback(() => {
    if (cropModeRef.current) return;
    const next = computeNextZoomToggle(zoomLevelRef.current);
    setZoomLevelState(next);
    if (next === "fit") {
      setPanOffsetState((prev) =>
        prev.x === ZERO_PAN_OFFSET.x && prev.y === ZERO_PAN_OFFSET.y
          ? prev
          : { ...ZERO_PAN_OFFSET }
      );
    }
  }, [cropModeRef, setZoomLevelState, zoomLevelRef]);

  const setPanOffset = useCallback(
    (offset: { x: number; y: number }) =>
      setPanOffsetState((prev) => {
        const next = clampPanOffset(offset);
        return prev.x === next.x && prev.y === next.y ? prev : next;
      }),
    []
  );

  const toggleClippingOverlays = useCallback(() => {
    const next = !(showShadowClippingRef.current || showHighlightClippingRef.current);
    setShowShadowClipping(next);
    setShowHighlightClipping(next);
  }, [setShowHighlightClipping, setShowShadowClipping, showHighlightClippingRef, showShadowClippingRef]);
  const toggleShadowClipping = useCallback(
    () => setShowShadowClipping(!showShadowClippingRef.current),
    [setShowShadowClipping, showShadowClippingRef]
  );
  const toggleHighlightClipping = useCallback(
    () => setShowHighlightClipping(!showHighlightClippingRef.current),
    [setShowHighlightClipping, showHighlightClippingRef]
  );
  const setClippingThresholdMode = useCallback((mode: ClippingThresholdMode) => {
    setClippingThresholdModeState((prev) => (prev === mode ? prev : mode));
  }, []);
  const toggleSoftProofMode = useCallback(
    () => setSoftProofMode(!softProofModeRef.current),
    [setSoftProofMode, softProofModeRef]
  );

  // --- Masking Mode & Active Mask Selection ---
  const setActiveMaskId = useCallback(
    (maskId: string | null) => {
      if (maskId !== activeMaskIdRef.current) {
        setActiveMaskIdState(maskId);
        if (maskColorPickerActiveRef.current) setMaskColorPickerActive(false);
      }
      if (!maskId) {
        if (showMaskOverlayRef.current) setShowMaskOverlay(false);
        if (isMaskDraggingRef.current) setIsMaskDraggingState(false);
      }
    },
    [activeMaskIdRef, isMaskDraggingRef, maskColorPickerActiveRef, setActiveMaskIdState, setIsMaskDraggingState, setMaskColorPickerActive, setShowMaskOverlay, showMaskOverlayRef]
  );

  const syncActiveMaskForPhoto = useCallback(
    (photo: PhotoRecord | null) =>
      setActiveMaskId(
        photo ? reconcileActiveMaskId(activeMaskIdRef.current, photo.edits.masks, "first") : null
      ),
    [activeMaskIdRef, setActiveMaskId]
  );

  const reconcileMaskSelection = useCallback(
    (edits: EditSettings) =>
      setActiveMaskId(reconcileActiveMaskId(activeMaskIdRef.current, edits.masks, "last")),
    [activeMaskIdRef, setActiveMaskId]
  );

  const clearMaskState = useCallback(() => {
    setActiveMaskIdState(null);
    setMaskMode(false);
    setShowMaskOverlay(false);
    setIsMaskDraggingState(false);
    setMaskColorPickerActive(false);
  }, [setActiveMaskIdState, setIsMaskDraggingState, setMaskColorPickerActive, setMaskMode, setShowMaskOverlay]);

  const activateMask = useCallback(
    (maskId: string, enterMode = false) => {
      setActiveMaskIdState(maskId);
      if (maskColorPickerActiveRef.current) setMaskColorPickerActive(false);
      if (enterMode) {
        if (tatModeRef.current !== "off") setTatModeState("off");
        setMaskMode(true);
      }
    },
    [maskColorPickerActiveRef, setActiveMaskIdState, setMaskColorPickerActive, setMaskMode, setTatModeState, tatModeRef]
  );

  const exitMaskColorPicker = useCallback(() => {
    if (maskColorPickerActiveRef.current) setMaskColorPickerActive(false);
  }, [maskColorPickerActiveRef, setMaskColorPickerActive]);

  const toggleMaskColorPicker = useCallback(() => {
    if (maskColorPickerActiveRef.current) {
      exitMaskColorPicker();
      return;
    }
    if (!bridgeRef.current.getSelectedPhotoId()) return;
    prepareCanvasTool("maskColorPicker");
    setMaskColorPickerActive(true);
  }, [bridgeRef, exitMaskColorPicker, maskColorPickerActiveRef, prepareCanvasTool, setMaskColorPickerActive]);

  const exitMaskMode = useCallback(() => {
    bridgeRef.current.commitPendingSliderHistory();
    if (isMaskDraggingRef.current) setIsMaskDraggingState(false);
    if (maskColorPickerActiveRef.current) setMaskColorPickerActive(false);
    if (maskModeRef.current) setMaskMode(false);
  }, [bridgeRef, isMaskDraggingRef, maskColorPickerActiveRef, maskModeRef, setIsMaskDraggingState, setMaskColorPickerActive, setMaskMode]);

  const toggleMaskMode = useCallback(() => {
    if (maskModeRef.current) {
      exitMaskMode();
      return;
    }
    const masks = bridgeRef.current.getSelectedPhotoMasks();
    if (!masks) return;
    prepareCanvasTool("mask");
    setMaskMode(true);
    const nextMaskId = reconcileActiveMaskId(activeMaskIdRef.current, masks, "first");
    if (nextMaskId !== activeMaskIdRef.current) setActiveMaskIdState(nextMaskId);
  }, [activeMaskIdRef, bridgeRef, exitMaskMode, maskModeRef, prepareCanvasTool, setActiveMaskIdState, setMaskMode]);

  const toggleMaskOverlay = useCallback(() => {
    const masks = bridgeRef.current.getSelectedPhotoMasks();
    if (!masks || masks.length === 0) {
      setShowMaskOverlay(false);
      return;
    }
    const nextMaskId = reconcileActiveMaskId(activeMaskIdRef.current, masks, "first");
    if (nextMaskId !== activeMaskIdRef.current) setActiveMaskIdState(nextMaskId);
    setShowMaskOverlay(!showMaskOverlayRef.current);
  }, [activeMaskIdRef, bridgeRef, setActiveMaskIdState, setShowMaskOverlay, showMaskOverlayRef]);

  // --- Spot Heal/Clone, WB Picker, Reference View, Detail Loupe & Panel Bypass ---
  const syncActiveSpotForPhoto = useCallback(
    (photo: PhotoRecord | null) => {
      const next = photo ? reconcileActiveSpotId(activeSpotIdRef.current, photo.edits.spots, "first") : null;
      if (next !== activeSpotIdRef.current) setActiveSpotIdState(next);
    },
    [activeSpotIdRef, setActiveSpotIdState]
  );

  const reconcileSpotSelection = useCallback(
    (edits: EditSettings) => {
      const next = reconcileActiveSpotId(activeSpotIdRef.current, edits.spots, "last");
      if (next !== activeSpotIdRef.current) setActiveSpotIdState(next);
    },
    [activeSpotIdRef, setActiveSpotIdState]
  );

  const clearSpotState = useCallback(() => {
    setActiveSpotIdState(null);
    setSpotMode(false);
  }, [setActiveSpotIdState, setSpotMode]);

  const activateSpot = useCallback(
    (spotId: string, enterMode = false) => {
      setActiveSpotIdState(spotId);
      if (enterMode) {
        setMaskMode(false);
        setIsMaskDraggingState(false);
        setMaskColorPickerActive(false);
        setTatModeState("off");
        setSpotMode(true);
      }
    },
    [setActiveSpotIdState, setIsMaskDraggingState, setMaskColorPickerActive, setMaskMode, setSpotMode, setTatModeState]
  );

  const exitSpotMode = useCallback(() => {
    bridgeRef.current.commitPendingSliderHistory();
    if (spotModeRef.current) setSpotMode(false);
  }, [bridgeRef, setSpotMode, spotModeRef]);

  const toggleSpotMode = useCallback(() => {
    if (spotModeRef.current) {
      exitSpotMode();
      return;
    }
    const spots = bridgeRef.current.getSelectedPhotoSpots();
    if (!spots) return;
    prepareCanvasTool("spot");
    setSpotMode(true);
    const next = reconcileActiveSpotId(activeSpotIdRef.current, spots, "first");
    if (next !== activeSpotIdRef.current) setActiveSpotIdState(next);
  }, [activeSpotIdRef, bridgeRef, exitSpotMode, prepareCanvasTool, setActiveSpotIdState, setSpotMode, spotModeRef]);

  const setSpotToolDefaults = useCallback(
    (patch: Partial<SpotToolDefaults>) => {
      setSpotToolDefaultsState(computeNextSpotDefaults(spotToolDefaultsRef.current, patch));
    },
    [setSpotToolDefaultsState, spotToolDefaultsRef]
  );

  const exitWbPickerMode = useCallback(() => {
    if (wbPickerModeRef.current) setWbPickerMode(false);
  }, [setWbPickerMode, wbPickerModeRef]);

  const toggleWbPickerMode = useCallback(() => {
    if (wbPickerModeRef.current) {
      exitWbPickerMode();
      return;
    }
    if (!bridgeRef.current.getSelectedPhotoId()) return;
    prepareCanvasTool("wb");
    setWbPickerMode(true);
  }, [bridgeRef, exitWbPickerMode, prepareCanvasTool, setWbPickerMode, wbPickerModeRef]);

  const setTatMode = useCallback(
    (mode: TatMode) => {
      if (mode === "off") {
        if (tatModeRef.current !== "off") setTatModeState("off");
        return;
      }
      if (!bridgeRef.current.getSelectedPhotoId()) return;
      prepareCanvasTool("tat");
      setTatModeState(mode);
    },
    [bridgeRef, prepareCanvasTool, setTatModeState, tatModeRef]
  );

  const toggleTatMode = useCallback(
    (target: "hsl" | "curve") => {
      if (tatModeRef.current === target) {
        setTatModeState("off");
        return;
      }
      setTatMode(target);
    },
    [setTatMode, setTatModeState, tatModeRef]
  );

  const setTatHslChannel = useCallback((channel: TatHslChannel) => {
    setTatHslChannelState((prev) => (prev === channel ? prev : channel));
  }, []);

  const exitReferenceView = useCallback(() => {
    if (referenceViewActiveRef.current) setReferenceViewActive(false);
  }, [referenceViewActiveRef, setReferenceViewActive]);

  const toggleReferenceView = useCallback(() => {
    if (referenceViewActiveRef.current) {
      setReferenceViewActive(false);
      return;
    }
    const selectedId = bridgeRef.current.getSelectedPhotoId();
    if (!selectedId) return;
    if (cropModeRef.current) exitCropMode();
    const candidate = resolveReferencePhotoId(
      referencePhotoIdRef.current,
      selectedId,
      bridgeRef.current.getOrderedPhotoIds(),
      (id) => bridgeRef.current.findPhotoById(id) !== null
    );
    if (candidate !== referencePhotoIdRef.current) setReferencePhotoId(candidate);
    setReferenceViewActive(true);
  }, [bridgeRef, cropModeRef, exitCropMode, referencePhotoIdRef, referenceViewActiveRef, setReferencePhotoId, setReferenceViewActive]);

  const pinReferencePhoto = useCallback(
    (photoId: string) => {
      const target = bridgeRef.current.findPhotoById(photoId);
      if (!target) return;
      if (cropModeRef.current) exitCropMode();
      setReferencePhotoId(photoId);
      if (!referenceViewActiveRef.current) setReferenceViewActive(true);
      showToast(`Pinned "${target.fileName}" as Reference`, undefined, "info");
    },
    [bridgeRef, cropModeRef, exitCropMode, referenceViewActiveRef, setReferencePhotoId, setReferenceViewActive, showToast]
  );

  const setDetailLoupeCenter = useCallback(
    (center: DetailLoupeCenter) =>
      setDetailLoupeCenterState((prev) => {
        const next = clampDetailLoupeCenter(center);
        return prev.x === next.x && prev.y === next.y ? prev : next;
      }),
    []
  );
  const resetDetailLoupeCenter = useCallback(
    () =>
      setDetailLoupeCenterState((prev) =>
        prev.x === DEFAULT_LOUPE_CENTER.x && prev.y === DEFAULT_LOUPE_CENTER.y
          ? prev
          : { ...DEFAULT_LOUPE_CENTER }
      ),
    []
  );
  const togglePanelBypass = useCallback(
    (section: DevelopPanelSection) => setBypassedPanels((prev) => toggleSetMember(prev, section)),
    []
  );
  const getSourceAnalysisBuffer = useCallback(
    (photoId?: string | null) => readSourceAnalysisBuffer(photoId),
    []
  );

  attachViewportBridgeHooks(bridgeRef.current, {
    resetViewportForNavigation,
    resetBeforeAfterMode: () => setBeforeAfterMode((prev) => (prev === "off" ? prev : "off")),
    syncActiveMaskForPhoto, reconcileMaskSelection, clearMaskState, activateMask,
    exitCropModeIfActive: exitCropMode,
    isCropModeActive: () => cropModeRef.current,
    getActiveMaskId: () => activeMaskIdRef.current,
    syncActiveSpotForPhoto, reconcileSpotSelection, clearSpotState, activateSpot,
    exitSpotModeIfActive: exitSpotMode,
    getActiveSpotId: () => activeSpotIdRef.current,
    getSpotToolDefaults: () => spotToolDefaultsRef.current,
    exitWbPickerModeIfActive: exitWbPickerMode,
    exitReferenceViewIfActive: exitReferenceView,
  });

  const showBefore = beforeAfterMode === "before";
  const sourceHistogram = hasSourceHistogram ? getCurrentSourceHistogram() : null;

  const value = useMemo<ViewportContextValue>(
    () => ({
      beforeAfterMode, splitPosition, splitOrientation, showBefore, histogram: null, sourceHistogram,
      cropMode, zoomLevel, panOffset, showShadowClipping, showHighlightClipping,
      clippingThresholdMode, softProofMode, maskMode, activeMaskId, showMaskOverlay,
      isMaskDragging, maskColorPickerActive, spotMode, activeSpotId, spotToolDefaults, wbPickerMode,
      tatMode, tatHslChannel, referenceViewActive, referencePhotoId, detailLoupeCenter, bypassedPanels,
      setShowBefore, toggleShowBefore, toggleSplitView, setSplitPosition,
      toggleSplitOrientation, recenterSplitPosition,
      setHistogram, setSourceHistogram, toggleCropMode, exitCropMode, setZoomLevel,
      toggleZoomFit100, setPanOffset, toggleClippingOverlays, toggleShadowClipping,
      toggleHighlightClipping, setClippingThresholdMode, toggleSoftProofMode,
      toggleMaskMode, exitMaskMode, setActiveMaskId, toggleMaskOverlay,
      setIsMaskDragging, toggleMaskColorPicker, exitMaskColorPicker, toggleSpotMode, exitSpotMode,
      setActiveSpotId: setActiveSpotIdState, setSpotToolDefaults, toggleWbPickerMode,
      exitWbPickerMode, setTatMode, toggleTatMode, setTatHslChannel, toggleReferenceView, pinReferencePhoto, setDetailLoupeCenter,
      resetDetailLoupeCenter, togglePanelBypass, getSourceAnalysisBuffer,
    }),
    [
      beforeAfterMode, splitPosition, splitOrientation, showBefore, sourceHistogram, cropMode,
      zoomLevel, panOffset, showShadowClipping, showHighlightClipping,
      clippingThresholdMode, softProofMode, maskMode, activeMaskId, showMaskOverlay,
      isMaskDragging, maskColorPickerActive, spotMode, activeSpotId, spotToolDefaults, wbPickerMode,
      tatMode, tatHslChannel, referenceViewActive, referencePhotoId, detailLoupeCenter, bypassedPanels,
      setShowBefore, toggleShowBefore, toggleSplitView, setSplitPosition,
      toggleSplitOrientation, recenterSplitPosition,
      setHistogram, setSourceHistogram, toggleCropMode, exitCropMode, setZoomLevel,
      toggleZoomFit100, setPanOffset, toggleClippingOverlays, toggleShadowClipping,
      toggleHighlightClipping, setClippingThresholdMode, toggleSoftProofMode,
      toggleMaskMode, exitMaskMode, setActiveMaskId, toggleMaskOverlay,
      setIsMaskDragging, toggleMaskColorPicker, exitMaskColorPicker, toggleSpotMode, exitSpotMode,
      setActiveSpotIdState, setSpotToolDefaults, toggleWbPickerMode, exitWbPickerMode,
      setTatMode, toggleTatMode, setTatHslChannel, toggleReferenceView, pinReferencePhoto, setDetailLoupeCenter, resetDetailLoupeCenter,
      togglePanelBypass, getSourceAnalysisBuffer,
    ]
  );

  return <ViewportContext.Provider value={value}>{children}</ViewportContext.Provider>;
};

export function useOptionalViewport(): ViewportContextValue | null {
  return useContext(ViewportContext);
}

export function useViewport(): ViewportContextValue {
  const ctx = useContext(ViewportContext);
  if (!ctx) throw new Error("useViewport must be used inside DarkKnightProvider");
  return ctx;
}

export const useViewportStore = useViewport;
