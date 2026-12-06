// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CommandPaletteModal } from "../CommandPaletteModal";

describe("v0.60.0 / v0.74.3 Lean Pipeline Actions Menu", () => {
  it("contains zero legacy studio/catalog clutter and invokes core pipeline actions", () => {
    const onClose = vi.fn();
    const onImport = vi.fn();
    const onOpenShortcuts = vi.fn();

    render(
      <CommandPaletteModal
        isOpen={true}
        isDesktop={true}
        onClose={onClose}
        onImport={onImport}
        onOpenShortcuts={onOpenShortcuts}
      />
    );

    const modal = screen.getByTestId("command-palette-modal");
    // Must never show removed legacy studio/catalog items
    expect(modal.textContent).not.toMatch(/demo/i);
    expect(screen.queryByTestId("btn-open-duplicate-review")).toBeNull();
    expect(screen.queryByTestId("btn-open-contact-sheet")).toBeNull();
    expect(screen.queryByTestId("btn-open-date-shift")).toBeNull();
    expect(screen.queryByTestId("btn-open-catalog-backup")).toBeNull();
    expect(screen.queryByTestId("btn-lights-out")).toBeNull();
    expect(screen.queryByTestId("cmd-go-library")).toBeNull();
    expect(screen.queryByTestId("cmd-go-develop")).toBeNull();

    const input = screen.getByTestId("command-palette-input");
    fireEvent.change(input, { target: { value: "short" } });

    const shortcutsBtn = screen.getByTestId("btn-shortcuts-help");
    fireEvent.click(shortcutsBtn);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenShortcuts).toHaveBeenCalledTimes(1);
  });
});
