import React, { Suspense, useRef } from "react";
import { ChevronDown, ChevronUp, Info, SlidersHorizontal, Sparkles } from "lucide-react";
import { InspectorPanel } from "./InspectorPanel";

export type MobileSheetHeight = "peek" | "half" | "tall";
export type MobileDevelopTab = "edit" | "presets" | "info";

export interface MobileDevelopSheetProps {
  height: MobileSheetHeight;
  activeTab: MobileDevelopTab;
  onChangeHeight: (next: MobileSheetHeight) => void;
  onChangeTab: (next: MobileDevelopTab) => void;
  developPanel: React.ReactNode;
  presetsPanel: React.ReactNode;
}

const SHEET_TABS: ReadonlyArray<{
  key: MobileDevelopTab;
  label: string;
  icon: React.ReactNode;
}> = [
  { key: "edit", label: "Edit", icon: <SlidersHorizontal size={14} /> },
  { key: "presets", label: "Presets", icon: <Sparkles size={14} /> },
  { key: "info", label: "Info", icon: <Info size={14} /> },
];

export const MobileDevelopSheet: React.FC<MobileDevelopSheetProps> = ({
  height,
  activeTab,
  onChangeHeight,
  onChangeTab,
  developPanel,
  presetsPanel,
}) => {
  const dragStartYRef = useRef<number | null>(null);

  const cycleHeight = () => {
    onChangeHeight(
      height === "half" ? "tall" : height === "tall" ? "peek" : "half"
    );
  };

  const handleGripPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragStartYRef.current = e.clientY;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore in jsdom
    }
  };

  const handleGripPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const startY = dragStartYRef.current;
    dragStartYRef.current = null;
    if (startY === null) return;
    const dy = e.clientY - startY;
    if (Math.abs(dy) < 20) {
      cycleHeight();
    } else if (dy <= -20) {
      onChangeHeight(height === "peek" ? "half" : "tall");
    } else {
      onChangeHeight(height === "tall" ? "half" : "peek");
    }
  };

  return (
    <section
      className={`mobile-develop-sheet is-${height}`}
      data-testid="mobile-develop-sheet"
      data-sheet-height={height}
      aria-label="Mobile Develop Adjustments"
    >
      <div
        className="mobile-sheet-grip-bar"
        role="button"
        tabIndex={0}
        aria-label="Resize adjustments drawer"
        data-testid="mobile-sheet-grip"
        onPointerDown={handleGripPointerDown}
        onPointerUp={handleGripPointerUp}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            cycleHeight();
          }
        }}
      >
        <span className="mobile-sheet-grip-pill" aria-hidden="true" />
      </div>

      <div className="mobile-sheet-tabs" role="tablist" aria-label="Develop Sheet Tabs">
        {SHEET_TABS.map((tab) => (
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
            {activeTab === "edit" && developPanel}
            {activeTab === "presets" && presetsPanel}
            {activeTab === "info" && <InspectorPanel />}
          </Suspense>
        </div>
      )}
    </section>
  );
};
