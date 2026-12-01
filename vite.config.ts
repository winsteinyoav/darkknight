import os from "node:os";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const DEFAULT_TEST_WORKERS = Math.min(
  4,
  Math.max(2, Math.floor((os.cpus().length || 4) / 2))
);
const PARSED_TEST_WORKERS = Number(process.env.DK_TEST_WORKERS);
const MAX_TEST_WORKERS =
  Number.isFinite(PARSED_TEST_WORKERS) && PARSED_TEST_WORKERS > 0
    ? Math.floor(PARSED_TEST_WORKERS)
    : DEFAULT_TEST_WORKERS;

const DEVELOP_PANEL_COMPONENTS = [
  "/src/components/DevelopPanel.tsx",
  "/src/components/DevelopColorAccordion.tsx",
  "/src/components/ToneCurvePanel.tsx",
  "/src/components/PointCurveEditor.tsx",
  "/src/components/PointCurveSvgCanvas.tsx",
  "/src/components/CurveHistogramUnderlay.tsx",
  "/src/components/HslColorPanel.tsx",
  "/src/components/BwMixerPanel.tsx",
  "/src/components/ColorGradingPanel.tsx",
  "/src/components/ColorWheelControl.tsx",
  "/src/components/DetailGrainSection.tsx",
  "/src/components/LensCorrectionsPanel.tsx",
  "/src/components/MasksPanel.tsx",
  "/src/components/MaskLayerList.tsx",
  "/src/components/MaskIntersectControls.tsx",
  "/src/components/PresetsSidebarPanel.tsx",
  "/src/components/HistorySnapshotsPanel.tsx",
  "/src/components/NavigatorPanel.tsx",
  "/src/components/DetailLoupePreview.tsx",
  "/src/components/CameraCalibrationPanel.tsx",
  "/src/components/CalibrationPanel.tsx",
  "/src/components/Histogram.tsx",
  "/src/components/EffectsPanel.tsx",
  "/src/components/NoiseReductionSection.tsx",
  "/src/components/NightDenoiseControls.tsx",
  "/src/components/SpotRemovalPanel.tsx",
  "/src/components/RawInfoBanner.tsx",
  "/src/components/DevelopLeftPanels.tsx",
  "/src/components/PanelBypassSwitch.tsx",
];

const MODAL_STUDIO_COMPONENTS = [
  "/src/components/BatchExportModal.tsx",
  "/src/components/SuperResolutionModal.tsx",
  "/src/components/SuperResPreviewPane.tsx",
  "/src/components/CatalogBackupModal.tsx",
  "/src/components/CopySettingsModal.tsx",
  "/src/components/ShortcutsModal.tsx",
  "/src/components/SmartCollectionModal.tsx",
  "/src/components/RemoveConfirmModal.tsx",
  "/src/components/ExportWatermarkSection.tsx",
  "/src/components/ExportWatermarkControls.tsx",
  "/src/components/ExportPresetsBar.tsx",
];

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (
            normalized.includes("/node_modules/react/") ||
            normalized.includes("/node_modules/react-dom/") ||
            normalized.includes("/node_modules/scheduler/")
          ) {
            return "vendor-react";
          }
          if (normalized.includes("/node_modules/lucide-react/")) {
            return "vendor-icons";
          }
          if (
            normalized.includes("/src/engine/") ||
            normalized.includes("/shared/lens_profiles.json") ||
            normalized.endsWith("/src/services/sourceAnalysisChannel.ts") ||
            normalized.includes("vite/preload-helper")
          ) {
            return "engine-core";
          }
          if (DEVELOP_PANEL_COMPONENTS.some((p) => normalized.endsWith(p))) {
            return "develop-panels";
          }
          if (MODAL_STUDIO_COMPONENTS.some((p) => normalized.endsWith(p))) {
            return "modals-studio";
          }
          return undefined;
        },
      },
    },
  },
  test: {
    globals: true,
    pool: "threads",
    maxWorkers: MAX_TEST_WORKERS,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: [
            "src/engine/**/*.test.ts",
            "tests/quality/**/*.test.ts",
          ],
          exclude: [
            "src/engine/__tests__/autoSkyAndColorSpace.test.ts",
            "src/engine/__tests__/autoSubjectAndLensDb.test.ts",
            "src/engine/__tests__/lensfunWorldwide.test.ts",
            "src/engine/__tests__/outputSharpenAndModularity.test.ts",
            "src/engine/__tests__/parity.test.ts",
            "src/engine/__tests__/sprint27Engines.test.ts",
            "src/engine/__tests__/superResWorker.test.ts",
            "src/engine/__tests__/tatMath.test.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          environment: "jsdom",
          include: [
            "src/**/*.test.tsx",
            "src/components/**/*.test.ts",
            "src/store/**/*.test.ts",
            "src/services/**/*.test.ts",
            "src/engine/__tests__/autoSkyAndColorSpace.test.ts",
            "src/engine/__tests__/autoSubjectAndLensDb.test.ts",
            "src/engine/__tests__/lensfunWorldwide.test.ts",
            "src/engine/__tests__/outputSharpenAndModularity.test.ts",
            "src/engine/__tests__/parity.test.ts",
            "src/engine/__tests__/sprint27Engines.test.ts",
            "src/engine/__tests__/superResWorker.test.ts",
            "src/engine/__tests__/tatMath.test.ts",
          ],
        },
      },
    ],
  },
});
