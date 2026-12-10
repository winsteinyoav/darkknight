import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Contrast,
  Droplets,
  Layers,
  Maximize2,
  Palette,
  Sliders,
  Sparkles,
  Sun,
} from "lucide-react";
import {
  DEFAULT_EDIT_SETTINGS,
  EditSettingKey,
  formatEditValue,
} from "../types/darkknight";
import { useCatalog, useDevelop, useUi, useViewport } from "../store/useDarkKnightStore";
import { DevelopPanel } from "./DevelopPanel";
import { ErrorBoundary } from "./ErrorBoundary";
import { Histogram } from "./Histogram";
import { MasksPanel } from "./MasksPanel";
import { MobileDevelopHud } from "./MobileDevelopHud";
import {
  MobileDevelopSheet,
  MobileDevelopTab,
  MobileSheetHeight,
} from "./MobileDevelopSheet";
import { MobileDevelopToolsTab } from "./MobileDevelopToolsTab";
import { PrecisionSlider } from "./PrecisionSlider";
import { PresetsSidebarPanel } from "./PresetsSidebarPanel";

export type MobileEditCategory =
  | "light"
  | "color"
  | "effects"
  | "detail"
  | "masks"
  | "presets";

interface MobileCategorySpec {
  key: MobileEditCategory;
  label: string;
  icon: React.ReactNode;
}

export const MOBILE_EDIT_CATEGORIES: readonly MobileCategorySpec[] = [
  { key: "light", label: "Light", icon: <Sun size={14} /> },
  { key: "color", label: "Color", icon: <Palette size={14} /> },
  { key: "effects", label: "Effects", icon: <Contrast size={14} /> },
  { key: "detail", label: "Detail", icon: <Droplets size={14} /> },
  { key: "masks", label: "Masks", icon: <Layers size={14} /> },
  { key: "presets", label: "Presets", icon: <Sparkles size={14} /> },
];

interface CompactSliderDef {
  key: EditSettingKey;
  label: string;
  min: number;
  max: number;
  step: number;
  trackClass?: string;
}

const COMPACT_CATEGORY_SLIDERS: Record<
  "light" | "color" | "effects" | "detail",
  readonly CompactSliderDef[]
> = {
  light: [
    { key: "exposure", label: "Exposure", min: -5, max: 5, step: 0.05, trackClass: "slider-track-exposure" },
    { key: "contrast", label: "Contrast", min: -100, max: 100, step: 1 },
    { key: "highlights", label: "Highlights", min: -100, max: 100, step: 1, trackClass: "slider-track-highlights" },
    { key: "shadows", label: "Shadows", min: -100, max: 100, step: 1, trackClass: "slider-track-shadows" },
    { key: "whites", label: "Whites", min: -100, max: 100, step: 1 },
    { key: "blacks", label: "Blacks", min: -100, max: 100, step: 1 },
  ],
  color: [
    { key: "temperature", label: "Temp", min: -100, max: 100, step: 1, trackClass: "slider-track-temperature" },
    { key: "tint", label: "Tint", min: -100, max: 100, step: 1, trackClass: "slider-track-tint" },
    { key: "vibrance", label: "Vibrance", min: -100, max: 100, step: 1, trackClass: "slider-track-vibrance" },
    { key: "saturation", label: "Saturation", min: -100, max: 100, step: 1, trackClass: "slider-track-saturation" },
  ],
  effects: [
    { key: "texture", label: "Texture", min: -100, max: 100, step: 1 },
    { key: "clarity", label: "Clarity", min: -100, max: 100, step: 1 },
    { key: "dehaze", label: "Dehaze", min: -100, max: 100, step: 1 },
    { key: "vignette", label: "Vignette", min: -100, max: 100, step: 1 },
    { key: "grainAmount", label: "Grain", min: 0, max: 100, step: 1 },
  ],
  detail: [
    { key: "sharpness", label: "Sharpening", min: 0, max: 100, step: 1 },
    { key: "nrLuminance", label: "Luminance NR", min: 0, max: 100, step: 1 },
    { key: "nrColor", label: "Color NR", min: 0, max: 100, step: 1 },
    { key: "lensVignette", label: "Lens Vignette", min: -100, max: 100, step: 1 },
  ],
};

export interface MobileDevelopCategoryTrayProps {
  activeCategory: MobileEditCategory;
  onChangeCategory: (cat: MobileEditCategory) => void;
  onExpandAllControls: () => void;
  presetsPanel: React.ReactNode;
  showMiniHistogram?: boolean;
  onToggleMiniHistogram?: () => void;
}

export const MobileDevelopCategoryTray: React.FC<MobileDevelopCategoryTrayProps> = ({
  activeCategory,
  onChangeCategory,
  onExpandAllControls,
  presetsPanel,
  showMiniHistogram: controlledMiniHistogram,
  onToggleMiniHistogram,
}) => {
  const {
    selectedPhoto,
    setEditValue,
    commitSliderEdit,
    resetSingleEdit,
    updateEditPatch,
    addMask,
    toggleMaskEnabled,
    toggleMaskInverted,
    duplicateMask,
    deleteMask,
    updateMask,
    updateMaskAdjustment,
    resetMaskAdjustments,
  } = useDevelop();
  const {
    activeMaskId,
    showMaskOverlay,
    setActiveMaskId,
    toggleMaskOverlay,
  } = useViewport();

  const [uncontrolledMiniHistogram, setUncontrolledMiniHistogram] = useState(false);
  const showMiniHistogram = controlledMiniHistogram ?? uncontrolledMiniHistogram;
  const handleToggleMiniHistogram = useCallback(() => {
    if (onToggleMiniHistogram) onToggleMiniHistogram();
    else setUncontrolledMiniHistogram((v) => !v);
  }, [onToggleMiniHistogram]);

  const railRef = useRef<HTMLDivElement | null>(null);
  const [railScrollState, setRailScrollState] = useState<{
    canLeft: boolean;
    canRight: boolean;
  }>({ canLeft: false, canRight: true });

  const syncRailScrollCue = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const canLeft = el.scrollLeft > 4;
    const canRight = maxScroll > 4 && el.scrollLeft < maxScroll - 4;
    setRailScrollState((prev) =>
      prev.canLeft === canLeft && prev.canRight === canRight
        ? prev
        : { canLeft, canRight }
    );
  }, []);

  useEffect(() => {
    syncRailScrollCue();
    window.addEventListener("resize", syncRailScrollCue);
    return () => window.removeEventListener("resize", syncRailScrollCue);
  }, [syncRailScrollCue]);

  const edits = selectedPhoto?.edits ?? DEFAULT_EDIT_SETTINGS;
  const disabled = !selectedPhoto;

  const handlePanelCommit = useCallback(
    (label?: string) => {
      if (label) updateEditPatch({}, label, true);
      else commitSliderEdit();
    },
    [commitSliderEdit, updateEditPatch]
  );

  const isSliderCategory =
    activeCategory === "light" ||
    activeCategory === "color" ||
    activeCategory === "effects" ||
    activeCategory === "detail";

  return (
    <div className="mobile-category-tray" data-testid="mobile-category-tray" data-active-category={activeCategory}>
      <div className="mobile-category-header-bar">
        <div
          ref={railRef}
          className={`mobile-category-rail ${railScrollState.canLeft ? "has-fade-left" : ""} ${railScrollState.canRight ? "has-fade-right" : ""}`.trim()}
          data-testid="mobile-category-rail"
          role="tablist"
          aria-label="Mobile Edit Categories"
          onScroll={syncRailScrollCue}
        >
          {MOBILE_EDIT_CATEGORIES.map((cat) => {
            const active = activeCategory === cat.key;
            return (
              <button
                key={cat.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`mobile-cat-${cat.key}`}
                className={`mobile-cat-pill ${active ? "is-active" : ""}`}
                onClick={() => onChangeCategory(cat.key)}
              >
                {cat.icon}
                <span>{cat.label}</span>
              </button>
            );
          })}
        </div>

        <div className="mobile-category-util-pills">
          <button
            type="button"
            className={`mobile-mini-util-btn ${showMiniHistogram ? "is-active" : ""}`}
            data-testid="mobile-mini-histogram-pill"
            aria-pressed={showMiniHistogram}
            onClick={handleToggleMiniHistogram}
            title="Toggle compact histogram preview"
            aria-label="Toggle mini histogram"
          >
            <Activity size={14} />
          </button>
          <button
            type="button"
            className="mobile-mini-util-btn"
            data-testid="mobile-all-controls-btn"
            onClick={onExpandAllControls}
            title="Expand full Develop controls"
            aria-label="All Controls"
          >
            <Sliders size={13} />
            <Maximize2 size={11} />
          </button>
        </div>
      </div>

      {showMiniHistogram && (
        <div className="mobile-mini-histogram-box" data-testid="mobile-mini-histogram-box">
          <Histogram />
        </div>
      )}

      <div className="mobile-category-body" data-testid={`mobile-cat-panel-${activeCategory}`}>
        {isSliderCategory && (
          <div className="mobile-compact-sliders">
            {COMPACT_CATEGORY_SLIDERS[activeCategory].map((spec) => {
              const val = edits[spec.key];
              return (
                <PrecisionSlider
                  key={spec.key}
                  id={`dk-mobile-slider-${spec.key}`}
                  sliderKey={spec.key}
                  label={spec.label}
                  value={val}
                  min={spec.min}
                  max={spec.max}
                  step={spec.step}
                  defaultValue={0}
                  formatValue={(v) => formatEditValue(spec.key, v)}
                  disabled={disabled}
                  trackClass={spec.trackClass}
                  onChange={(nextVal) => setEditValue(spec.key, nextVal)}
                  onCommit={() => commitSliderEdit()}
                  onReset={() => resetSingleEdit(spec.key)}
                />
              );
            })}
          </div>
        )}

        {activeCategory === "masks" && (
          <MasksPanel
            masks={edits.masks}
            activeMaskId={activeMaskId}
            showMaskOverlay={showMaskOverlay}
            disabled={disabled}
            defaultOpen
            onAddMask={addMask}
            onSelectMask={setActiveMaskId}
            onToggleOverlay={toggleMaskOverlay}
            onToggleEnabled={toggleMaskEnabled}
            onToggleInverted={toggleMaskInverted}
            onDuplicateMask={duplicateMask}
            onDeleteMask={deleteMask}
            onChangeGeometry={(id, patch) => updateMask(id, patch, false)}
            onChangeAdjustment={updateMaskAdjustment}
            onCommit={handlePanelCommit}
            onResetMaskAdjustments={resetMaskAdjustments}
          />
        )}

        {activeCategory === "presets" && presetsPanel}
      </div>
    </div>
  );
};

export interface MobileWorkspaceDevelopSheetProps {
  isMobile: boolean;
}

export const MobileWorkspaceDevelopSheet: React.FC<MobileWorkspaceDevelopSheetProps> = ({
  isMobile,
}) => {
  const { activeModule, setActiveModule } = useUi();
  const { selectedPhotoId } = useCatalog();
  const { cropMode } = useViewport();
  const [sheetHeight, setSheetHeight] = useState<MobileSheetHeight>("half");
  const [developTab, setDevelopTab] = useState<MobileDevelopTab>("edit");
  const [editCategory, setEditCategory] = useState<MobileEditCategory>("light");
  const [showMiniHistogram, setShowMiniHistogram] = useState(false);
  const prevHeightBeforeCropRef = useRef<MobileSheetHeight | null>(null);

  const handleOpenMasks = useCallback(() => {
    setDevelopTab("edit");
    setEditCategory("masks");
    setSheetHeight("half");
  }, []);

  const handleToggleMiniHistogram = useCallback(() => {
    setShowMiniHistogram((prev) => !prev);
  }, []);

  // Auto-peek bottom sheet while Crop Mode is active so the crop frame gets max vertical space
  useEffect(() => {
    if (!isMobile) return;
    if (cropMode) {
      if (prevHeightBeforeCropRef.current === null) {
        prevHeightBeforeCropRef.current = sheetHeight;
      }
      if (sheetHeight !== "peek") {
        setSheetHeight("peek");
      }
    } else if (prevHeightBeforeCropRef.current !== null) {
      const restore = prevHeightBeforeCropRef.current;
      prevHeightBeforeCropRef.current = null;
      setSheetHeight(restore);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cropMode, isMobile]);

  if (!isMobile || activeModule !== "develop") return null;

  return (
    <MobileDevelopSheet
      height={sheetHeight}
      activeTab={developTab}
      onChangeHeight={setSheetHeight}
      onChangeTab={setDevelopTab}
      hud={<MobileDevelopHud />}
      hasMiniHistogram={showMiniHistogram && developTab === "edit"}
      compactEditTray={
        <MobileDevelopCategoryTray
          activeCategory={editCategory}
          onChangeCategory={setEditCategory}
          onExpandAllControls={() => setSheetHeight("tall")}
          presetsPanel={<PresetsSidebarPanel />}
          showMiniHistogram={showMiniHistogram}
          onToggleMiniHistogram={handleToggleMiniHistogram}
        />
      }
      developPanel={
        <ErrorBoundary
          panelName="Develop Panel"
          resetKey={selectedPhotoId}
          onReturnToLibrary={() => setActiveModule("library")}
        >
          <DevelopPanel />
        </ErrorBoundary>
      }
      toolsPanel={<MobileDevelopToolsTab onOpenMasks={handleOpenMasks} />}
      presetsPanel={<PresetsSidebarPanel />}
    />
  );
};
