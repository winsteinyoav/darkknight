import React from "react";
import { NavigatorPanel } from "./NavigatorPanel";
import { PresetsSidebarPanel } from "./PresetsSidebarPanel";
import { HistorySnapshotsPanel } from "./HistorySnapshotsPanel";

export { NavigatorPanel, PresetsSidebarPanel, HistorySnapshotsPanel };

export const DevelopLeftPanels: React.FC = () => (
  <div className="develop-accordions">
    <NavigatorPanel />
    <PresetsSidebarPanel />
    <HistorySnapshotsPanel />
  </div>
);
