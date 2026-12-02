// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CommandPaletteModal } from "../CommandPaletteModal";

describe("v0.60.0 Minimal TopBar & Command Palette", () => {
  it("filters actions cleanly, contains zero Demo actions, and invokes selected command", () => {
    const onClose = vi.fn();
    const onOpenDuplicates = vi.fn();
    const noop = vi.fn();

    render(
      <CommandPaletteModal
        isOpen={true}
        isDesktop={true}
        hasSelection={true}
        lightsOutMode="normal"
        onClose={onClose}
        onImport={noop}
        onExport={noop}
        onOpenDuplicates={onOpenDuplicates}
        onOpenDateShift={noop}
        onOpenContactSheet={noop}
        onOpenBackup={noop}
        onCycleLightsOut={noop}
        onOpenShortcuts={noop}
        onGoLibrary={noop}
        onGoDevelop={noop}
      />
    );

    const modal = screen.getByTestId("command-palette-modal");
    expect(modal.textContent).not.toMatch(/demo/i);

    const input = screen.getByTestId("command-palette-input");
    fireEvent.change(input, { target: { value: "dup" } });

    const dupBtn = screen.getByTestId("btn-open-duplicate-review");
    fireEvent.click(dupBtn);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenDuplicates).toHaveBeenCalledTimes(1);
  });
});
