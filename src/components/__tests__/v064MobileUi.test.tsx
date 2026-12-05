/**
 * @vitest-environment jsdom
 */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CommandPaletteModal } from "../CommandPaletteModal";
import { PwaInstallGuideModal } from "../PwaInstallGuideModal";
import {
  MobileDevelopSheet,
  MobileDevelopTab,
  MobileSheetHeight,
} from "../MobileDevelopSheet";
import { MobileSlideDrawer } from "../MobileSlideDrawer";

afterEach(() => {
  cleanup();
});

describe("v0.64.0 PWA Install & Mobile Darkroom Components", () => {
  it("shows Install DarkKnight App in CommandPaletteModal in browser mode and hides it in Desktop", () => {
    const onInstallApp = vi.fn();
    const baseProps = {
      isOpen: true,
      hasSelection: true,
      lightsOutMode: "normal" as const,
      onClose: vi.fn(),
      onImport: vi.fn(),
      onExport: vi.fn(),
      onOpenDuplicates: vi.fn(),
      onOpenDateShift: vi.fn(),
      onOpenContactSheet: vi.fn(),
      onOpenBackup: vi.fn(),
      onCycleLightsOut: vi.fn(),
      onOpenShortcuts: vi.fn(),
      onGoLibrary: vi.fn(),
      onGoDevelop: vi.fn(),
    };

    const { rerender } = render(
      <CommandPaletteModal
        {...baseProps}
        isDesktop={false}
        canInstallApp
        installMode="ios"
        onInstallApp={onInstallApp}
      />
    );
    const installBtn = screen.getByTestId("cmd-install-pwa");
    expect(installBtn.textContent).toContain("Install DarkKnight App");
    fireEvent.click(installBtn);
    expect(onInstallApp).toHaveBeenCalledTimes(1);

    rerender(
      <CommandPaletteModal
        {...baseProps}
        isDesktop
        canInstallApp
        installMode="ios"
        onInstallApp={onInstallApp}
      />
    );
    expect(screen.queryByTestId("cmd-install-pwa")).toBeNull();
  });

  it("renders iOS Add-to-Home-Screen guide modal and closes cleanly", () => {
    const onClose = vi.fn();
    render(<PwaInstallGuideModal open onClose={onClose} />);
    const modal = screen.getByTestId("pwa-ios-guide-modal");
    expect(modal.textContent).toContain("Add to Home Screen");
    fireEvent.click(screen.getByTestId("btn-close-pwa-guide"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("toggles MobileDevelopSheet height (peek/half) and switches Edit/Presets tabs", () => {
    const Harness = () => {
      const [height, setHeight] = useState<MobileSheetHeight>("half");
      const [tab, setTab] = useState<MobileDevelopTab>("edit");
      return (
        <MobileDevelopSheet
          height={height}
          activeTab={tab}
          onChangeHeight={setHeight}
          onChangeTab={setTab}
          developPanel={<div data-testid="mock-edit-panel">Edit Sliders</div>}
          presetsPanel={<div data-testid="mock-presets-panel">Preset List</div>}
        />
      );
    };

    render(<Harness />);
    expect(screen.getByTestId("mock-edit-panel")).toBeTruthy();

    fireEvent.click(screen.getByTestId("mobile-develop-tab-presets"));
    expect(screen.getByTestId("mock-presets-panel")).toBeTruthy();

    fireEvent.click(screen.getByTestId("mobile-sheet-toggle-height"));
    expect(screen.getByTestId("mobile-develop-sheet").getAttribute("data-sheet-height")).toBe("peek");
    expect(screen.queryByTestId("mock-presets-panel")).toBeNull();

    fireEvent.click(screen.getByTestId("mobile-develop-tab-edit"));
    expect(screen.getByTestId("mobile-develop-sheet").getAttribute("data-sheet-height")).toBe("half");
    expect(screen.getByTestId("mock-edit-panel")).toBeTruthy();
  });

  it("closes MobileSlideDrawer on Escape and backdrop click", () => {
    const onClose = vi.fn();
    render(
      <MobileSlideDrawer
        open
        side="left"
        title="Catalog"
        testId="mobile-catalog-drawer"
        onClose={onClose}
      >
        <div>Catalog Content</div>
      </MobileSlideDrawer>
    );
    expect(screen.getByTestId("mobile-catalog-drawer")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("mobile-catalog-drawer-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
