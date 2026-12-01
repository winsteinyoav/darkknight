import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RawInfoBanner } from "../RawInfoBanner";
import type { ExifData } from "../../types/photo";

afterEach(cleanup);

const EOS_R50_EXIF: ExifData = {
  cameraMake: "Canon",
  cameraModel: "Canon EOS R50",
  lens: "RF-S18-45mm F4.5-6.3 IS STM",
  iso: 200,
  shutterSpeed: "1/500",
  aperture: 5.6,
  focalLength: 35,
};

describe("RawInfoBanner", () => {
  it("renders CR3 RAW badge, Canon EOS R50 camera & lens readout, and all 5 Camera Profiles", () => {
    const onChangeProfile = vi.fn();
    render(
      <RawInfoBanner
        format="cr3"
        exif={EOS_R50_EXIF}
        cameraProfile="standard"
        onChangeProfile={onChangeProfile}
      />
    );

    const panel = screen.getByTestId("panel-raw-profile");
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain("CR3 · RAW");
    expect(panel.textContent).toContain("14-bit · Non-Destructive");

    const readout = screen.getByTestId("raw-camera-readout");
    expect(readout.textContent).toContain(
      "Canon EOS R50 · RF-S18-45mm F4.5-6.3 IS STM"
    );

    const select = screen.getByTestId(
      "select-camera-profile"
    ) as HTMLSelectElement;
    expect(select.value).toBe("standard");
    const optionValues = Array.from(select.options).map((o) => o.value);
    const optionLabels = Array.from(select.options).map((o) => o.text);
    expect(optionValues).toEqual([
      "standard",
      "portrait",
      "landscape",
      "neutral",
      "monochrome",
    ]);
    expect(optionLabels).toEqual([
      "Camera Standard",
      "Camera Portrait",
      "Camera Landscape",
      "Camera Neutral",
      "Camera Monochrome",
    ]);
  });

  it("invokes onChangeProfile when switching profiles and supports reset to standard", () => {
    const onChangeProfile = vi.fn();
    const { rerender } = render(
      <RawInfoBanner
        format="cr3"
        exif={EOS_R50_EXIF}
        cameraProfile="standard"
        onChangeProfile={onChangeProfile}
      />
    );

    fireEvent.change(screen.getByTestId("select-camera-profile"), {
      target: { value: "monochrome" },
    });
    expect(onChangeProfile).toHaveBeenCalledWith("monochrome");

    rerender(
      <RawInfoBanner
        format="cr3"
        exif={EOS_R50_EXIF}
        cameraProfile="monochrome"
        onChangeProfile={onChangeProfile}
      />
    );
    const resetBtn = screen.getByRole("button", {
      name: /reset camera profile/i,
    });
    fireEvent.click(resetBtn);
    expect(onChangeProfile).toHaveBeenCalledWith("standard");
  });

  it("renders non-RAW JPEG badge and respects disabled state", () => {
    const onChangeProfile = vi.fn();
    render(
      <RawInfoBanner
        format="jpg"
        exif={{ ...EOS_R50_EXIF, lens: null }}
        cameraProfile="landscape"
        disabled
        onChangeProfile={onChangeProfile}
      />
    );

    const panel = screen.getByTestId("panel-raw-profile");
    expect(panel.textContent).toContain("JPEG");
    expect(panel.textContent).toContain("8-bit · Non-Destructive");
    expect(screen.getByTestId("raw-camera-readout").textContent).toContain(
      "Canon EOS R50"
    );
    const select = screen.getByTestId(
      "select-camera-profile"
    ) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
  });
});
