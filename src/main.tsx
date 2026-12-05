/// <reference types="vite/client" />
import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/darkroom.css";
import "./styles/cropZoom.css";
import "./styles/colorTools.css";
import "./styles/libraryStudio.css";
import "./styles/batchExportGrading.css";
import "./styles/maskCanvas.css";
import "./styles/masks.css";
import "./styles/surveyKeywords.css";
import "./styles/lensWatermark.css";
import "./styles/spotOverlay.css";
import "./styles/masteryPanels.css";
import "./styles/ergonomics.css";
import "./styles/denoiseExportPresets.css";
import "./styles/sprint09-cr3.css";
import "./styles/rawProfile.css";
import "./styles/sprint10-enhance.css";
import "./styles/superResModal.css";
import "./styles/detailLoupe.css";
import "./styles/precisionSliders.css";
import "./styles/sprint14-proofing.css";
import "./styles/sprint16-scopes.css";
import "./styles/sprint19-presets-picker.css";
import "./styles/sprint20-milestone.css";
import "./styles/sprint21-brush-nav.css";
import "./styles/sprint22-tat.css";
import "./styles/sprint23-bw-split.css";
import "./styles/sprint24-facets-gamut.css";
import "./styles/duplicateCulling.css";
import "./styles/duplicateFullscreen.css";
import "./styles/obsidianBorderless.css";
import "./styles/googlePhotosPublish.css";
import "./styles/mobile.css";
import "./styles/mobileErgonomics.css";
import "./styles/inbox.css";
import "./styles/inboxPolish.css";
import "./styles/importHub.css";
import "./styles/pipelineClean.css";
import { App } from "./App";
import {
  initPwaInstallListeners,
  registerPwaServiceWorker,
} from "./services/pwaInstall";

initPwaInstallListeners();
registerPwaServiceWorker();

if (
  import.meta.env.DEV ||
  new URLSearchParams(window.location.search).has("dkParity")
) {
  void import("./engine/webglParityHarness").then((m) => {
    m.installWebglParityHook();
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
