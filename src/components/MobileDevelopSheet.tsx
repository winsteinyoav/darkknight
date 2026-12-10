import React, { Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Info,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from "lucide-react";
import { InspectorPanel } from "./InspectorPanel";

export type MobileSheetHeight = "peek" | "half" | "tall";
export type MobileDevelopTab = "edit" | "tools" | "presets" | "info";

export interface MobileDevelopSheetProps {
  height: MobileSheetHeight;
  activeTab: MobileDevelopTab;
  onChangeHeight: (next: MobileSheetHeight) => void;
  onChangeTab: (next: MobileDevelopTab) => void;
  hud?: React.ReactNode;
  developPanel: React.ReactNode;
  /** Compact focused category-rail tray rendered in `half` detent to keep >=65% of photo canvas visible. */
  compactEditTray?: React.ReactNode;
  /** Expands `half` detent smoothly when the compact mini histogram is open so sliders remain visible. */
  hasMiniHistogram?: boolean;
  toolsPanel?: React.ReactNode;
  presetsPanel: React.ReactNode;
}

const SHEET_TABS: ReadonlyArray<{
  key: MobileDevelopTab;
  label: string;
  icon: React.ReactNode;
}> = [
  { key: "edit", label: "Edit", icon: <SlidersHorizontal size={14} /> },
  { key: "tools", label: "Tools", icon: <Wrench size={14} /> },
  { key: "presets", label: "Presets", icon: <Sparkles size={14} /> },
  { key: "info", label: "Info", icon: <Info size={14} /> },
];

interface DragState {
  pointerId: number;
  startY: number;
  startHeight: number;
  containerHeight: number;
  lastY: number;
  lastTime: number;
  vy: number;
}

function isLandscapeCoarsePhone(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(max-height: 500px) and (pointer: coarse)").matches;
  } catch {
    return false;
  }
}

export const MobileDevelopSheet: React.FC<MobileDevelopSheetProps> = ({
  height,
  activeTab,
  onChangeHeight,
  onChangeTab,
  hud,
  developPanel,
  compactEditTray,
  hasMiniHistogram = false,
  toolsPanel,
  presetsPanel,
}) => {
  const sheetRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [dragPx, setDragPx] = useState<number | null>(null);

  const cycleHeight = () => {
    onChangeHeight(
      height === "half" ? "tall" : height === "tall" ? "peek" : "half"
    );
  };

  const handleGripPointerCancel = useCallback(() => {
    dragRef.current = null;
    setDragPx(null);
  }, []);

  useEffect(() => {
    window.addEventListener("blur", handleGripPointerCancel);
    window.addEventListener("orientationchange", handleGripPointerCancel);
    return () => {
      window.removeEventListener("blur", handleGripPointerCancel);
      window.removeEventListener("orientationchange", handleGripPointerCancel);
    };
  }, [handleGripPointerCancel]);

  const handleGripPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isLandscapeCoarsePhone()) return;
    const sheetEl = sheetRef.current;
    const parentEl = sheetEl?.parentElement;
    const startH = sheetEl ? sheetEl.getBoundingClientRect().height : 260;
    const containerH = parentEl ? parentEl.getBoundingClientRect().height : 700;
    dragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startHeight: startH,
      containerHeight: Math.max(320, containerH),
      lastY: e.clientY,
      lastTime: performance.now(),
      vy: 0,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore in jsdom
    }
  };

  const handleGripPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const now = performance.now();
    const dt = Math.max(1, now - drag.lastTime);
    drag.vy = (e.clientY - drag.lastY) / dt;
    drag.lastY = e.clientY;
    drag.lastTime = now;

    const dy = e.clientY - drag.startY;
    if (Math.abs(dy) >= 6) {
      const minH = hud ? 114 : 68;
      const maxH = Math.round(drag.containerHeight * 0.78);
      const nextPx = Math.max(minH, Math.min(maxH, Math.round(drag.startHeight - dy)));
      setDragPx(nextPx);
    }
  };

  const handleGripPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    const finalDragPx = dragPx;
    setDragPx(null);

    const dy = e.clientY - drag.startY;
    if (Math.abs(dy) < 12) {
      cycleHeight();
      return;
    }
    const isFreshFlick = performance.now() - drag.lastTime < 80;
    if (isFreshFlick && drag.vy < -0.45) {
      onChangeHeight(height === "peek" ? "half" : "tall");
      return;
    }
    if (isFreshFlick && drag.vy > 0.45) {
      onChangeHeight(height === "tall" ? "half" : "peek");
      return;
    }

    const effectiveH = finalDragPx ?? drag.startHeight - dy;
    const ratio = effectiveH / drag.containerHeight;
    if (ratio < 0.24) {
      onChangeHeight("peek");
    } else if (ratio < 0.50) {
      onChangeHeight("half");
    } else {
      onChangeHeight("tall");
    }
  };

  const visibleTabs = toolsPanel
    ? SHEET_TABS
    : SHEET_TABS.filter((t) => t.key !== "tools");

  const dragStyle: React.CSSProperties | undefined =
    dragPx !== null
      ? { flexBasis: `${dragPx}px`, height: `${dragPx}px`, maxHeight: `${dragPx}px`, transition: "none" }
      : undefined;

  // In default `half` detent, show the slim focused category tray if provided;
  // dragging up to `tall` detent reveals full DevelopPanel controls.
  const useCompactTray = Boolean(compactEditTray && activeTab === "edit" && height === "half");

  return (
    <section
      ref={sheetRef}
      className={`mobile-develop-sheet is-${height} ${useCompactTray ? "is-compact-tray" : ""} ${useCompactTray && hasMiniHistogram ? "has-mini-histogram" : ""} ${dragPx !== null ? "is-dragging" : ""}`.trim()}
      data-testid="mobile-develop-sheet"
      data-sheet-height={height}
      data-compact-tray={useCompactTray ? "true" : "false"}
      data-mini-histogram={useCompactTray && hasMiniHistogram ? "true" : "false"}
      style={dragStyle}
      aria-label="Mobile Develop Adjustments"
    >
      <div
        className="mobile-sheet-grip-bar"
        role="button"
        tabIndex={0}
        aria-label="Resize adjustments drawer"
        data-testid="mobile-sheet-grip"
        onPointerDown={handleGripPointerDown}
        onPointerMove={handleGripPointerMove}
        onPointerUp={handleGripPointerUp}
        onPointerCancel={handleGripPointerCancel}
        onLostPointerCapture={handleGripPointerCancel}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            cycleHeight();
          }
        }}
      >
        <span className="mobile-sheet-grip-pill" aria-hidden="true" />
      </div>

      {hud}

      <div className="mobile-sheet-tabs" role="tablist" aria-label="Develop Sheet Tabs">
        {visibleTabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.key}
            data-testid={`mobile-develop-tab-${tab.key}`}
            className={`mobile-sheet-tab ${activeTab === tab.key ? "is-active" : ""}`}
            onClick={() => {
              onChangeTab(tab.key);
              if (height === "peek") onChangeHeight("half");
            }}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}

        <button
          type="button"
          className="mobile-sheet-collapse-btn"
          data-testid="mobile-sheet-toggle-height"
          onClick={() => onChangeHeight(height === "peek" ? "half" : "peek")}
          aria-label={height === "peek" ? "Expand adjustments" : "Collapse adjustments"}
          title={height === "peek" ? "Expand adjustments" : "Collapse adjustments"}
        >
          {height === "peek" ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>
      </div>

      {height !== "peek" && (
        <div className="mobile-sheet-content">
          <Suspense
            fallback={
              <div className="panel-loading-placeholder">Loading controls…</div>
            }
          >
            {activeTab === "edit" && (useCompactTray ? compactEditTray : developPanel)}
            {activeTab === "tools" && toolsPanel}
            {activeTab === "presets" && presetsPanel}
            {activeTab === "info" && <InspectorPanel />}
          </Suspense>
        </div>
      )}
    </section>
  );
};
