import { describe, expect, it } from "vitest";
import {
  KELVIN_MAX,
  KELVIN_MIN,
  KELVIN_ZERO,
  MIRED_MAX,
  MIRED_MIN,
  MIRED_ZERO,
  WB_PRESETS,
  formatKelvin,
  getDisplayKelvin,
  kelvinToWbSlider,
  matchWbPresetId,
  wbSliderToKelvin,
} from "../whiteBalanceKelvin";

describe("whiteBalanceKelvin (ARCH-035)", () => {
  it("exports exact reciprocal-mired anchor constants", () => {
    expect(MIRED_MAX).toBeCloseTo(1e6 / 2000, 8);
    expect(MIRED_ZERO).toBeCloseTo(1e6 / 5500, 8);
    expect(MIRED_MIN).toBeCloseTo(1e6 / 12000, 8);
  });

  it("maps exact slider endpoints and clamps out-of-range inputs", () => {
    expect(wbSliderToKelvin(-100)).toBe(KELVIN_MIN);
    expect(wbSliderToKelvin(0)).toBe(KELVIN_ZERO);
    expect(wbSliderToKelvin(100)).toBe(KELVIN_MAX);
    expect(wbSliderToKelvin(-150)).toBe(2000);
    expect(wbSliderToKelvin(250)).toBe(12000);
    expect(wbSliderToKelvin(Number.NaN)).toBe(5500);

    expect(kelvinToWbSlider(2000)).toBe(-100);
    expect(kelvinToWbSlider(5500)).toBe(0);
    expect(Object.is(kelvinToWbSlider(5500), -0)).toBe(false);
    expect(kelvinToWbSlider(12000)).toBe(100);
    expect(kelvinToWbSlider(1000)).toBe(-100);
    expect(kelvinToWbSlider(25000)).toBe(100);
    expect(kelvinToWbSlider(Number.NaN)).toBe(0);
  });

  it("is strictly monotonic across all 201 integer slider steps (-100..+100)", () => {
    let prev = wbSliderToKelvin(-100);
    for (let temp = -99; temp <= 100; temp++) {
      const next = wbSliderToKelvin(temp);
      expect(next).toBeGreaterThan(prev);
      prev = next;
    }
    expect(prev).toBe(12000);
  });

  it("maintains round-trip accuracy <= 60K and integer outputs across photographic range", () => {
    const sampleKelvins = [
      2000, 2200, 2500, 2800, 3000, 3200, 3500, 4000, 4500, 5000, 5500, 6000,
      6500, 7000, 7500, 8000, 9000, 10000, 10500, 12000,
    ];
    for (const k of sampleKelvins) {
      const slider = kelvinToWbSlider(k);
      expect(Number.isInteger(slider)).toBe(true);
      expect(slider).toBeGreaterThanOrEqual(-100);
      expect(slider).toBeLessThanOrEqual(100);
      expect(Math.abs(wbSliderToKelvin(slider) - k)).toBeLessThanOrEqual(60);
    }

    // Also sweep densely every 25K from 2000K..10800K
    for (let k = 2000; k <= 10800; k += 25) {
      const slider = kelvinToWbSlider(k);
      expect(Math.abs(wbSliderToKelvin(slider) - k)).toBeLessThanOrEqual(60);
    }
  });

  it("defines all 6 studio WB presets with exact values and matching", () => {
    expect(WB_PRESETS).toHaveLength(6);

    const byId = new Map(WB_PRESETS.map((p) => [p.id, p]));
    expect(byId.get("as-shot")).toEqual({
      id: "as-shot",
      label: "As Shot",
      kelvin: 5500,
      temperature: 0,
      tint: 0,
    });
    expect(byId.get("daylight")).toEqual({
      id: "daylight",
      label: "Daylight (5500K)",
      kelvin: 5500,
      temperature: 0,
      tint: 0,
    });
    expect(byId.get("cloudy")).toEqual({
      id: "cloudy",
      label: "Cloudy (6500K)",
      kelvin: 6500,
      temperature: kelvinToWbSlider(6500),
      tint: 4,
    });
    expect(byId.get("shade")).toEqual({
      id: "shade",
      label: "Shade (7500K)",
      kelvin: 7500,
      temperature: kelvinToWbSlider(7500),
      tint: 8,
    });
    expect(byId.get("tungsten")).toEqual({
      id: "tungsten",
      label: "Tungsten (3200K)",
      kelvin: 3200,
      temperature: kelvinToWbSlider(3200),
      tint: -2,
    });
    expect(byId.get("tungsten")!.temperature).toBeLessThan(-40);
    expect(byId.get("fluorescent")).toEqual({
      id: "fluorescent",
      label: "Fluorescent (4000K)",
      kelvin: 4000,
      temperature: kelvinToWbSlider(4000),
      tint: 18,
    });

    expect(matchWbPresetId(0, 0)).toBe("as-shot");
    expect(matchWbPresetId(byId.get("cloudy")!.temperature, 4)).toBe("cloudy");
    expect(matchWbPresetId(byId.get("shade")!.temperature, 8)).toBe("shade");
    expect(matchWbPresetId(byId.get("tungsten")!.temperature, -2)).toBe("tungsten");
    expect(matchWbPresetId(byId.get("fluorescent")!.temperature, 18)).toBe("fluorescent");
    expect(matchWbPresetId(12, 3)).toBe("custom");
    expect(matchWbPresetId(byId.get("tungsten")!.temperature, 0)).toBe("custom");

    expect(getDisplayKelvin(0, 0)).toBe(5500);
    expect(getDisplayKelvin(byId.get("tungsten")!.temperature, -2)).toBe(3200);
    expect(getDisplayKelvin(byId.get("cloudy")!.temperature, 4)).toBe(6500);
    expect(getDisplayKelvin(byId.get("shade")!.temperature, 8)).toBe(7500);
    expect(getDisplayKelvin(byId.get("fluorescent")!.temperature, 18)).toBe(4000);
    expect(getDisplayKelvin(-100, 0)).toBe(2000);
    expect(getDisplayKelvin(100, 0)).toBe(12000);
  });

  it("formats Kelvin values cleanly with thousands separator", () => {
    expect(formatKelvin(2000)).toBe("2,000 K");
    expect(formatKelvin(3200)).toBe("3,200 K");
    expect(formatKelvin(5500)).toBe("5,500 K");
    expect(formatKelvin(6500)).toBe("6,500 K");
    expect(formatKelvin(12000)).toBe("12,000 K");
    expect(formatKelvin(5499.6)).toBe("5,500 K");
    expect(formatKelvin(Number.NaN)).toBe("5,500 K");
  });

  it("ARCH-049: anchors temperature=0 to optional asShotKelvin baseKelvin while keeping endpoints & monotonicity intact", () => {
    for (const anchor of [3200, 5600, 7200]) {
      expect(wbSliderToKelvin(0, anchor)).toBe(anchor);
      expect(kelvinToWbSlider(anchor, anchor)).toBe(0);
      expect(wbSliderToKelvin(-100, anchor)).toBe(KELVIN_MIN);
      expect(wbSliderToKelvin(100, anchor)).toBe(KELVIN_MAX);
      expect(getDisplayKelvin(0, 0, anchor)).toBe(anchor);

      let prev = wbSliderToKelvin(-100, anchor);
      for (let t = -99; t <= 100; t++) {
        const next = wbSliderToKelvin(t, anchor);
        expect(next).toBeGreaterThan(prev);
        prev = next;
      }
      expect(prev).toBe(KELVIN_MAX);
    }

    // Round-trip accuracy with Canon EOS R50 5600K anchor
    for (const k of [2500, 3200, 4500, 5600, 6500, 8000, 10000]) {
      const slider = kelvinToWbSlider(k, 5600);
      expect(Math.abs(wbSliderToKelvin(slider, 5600) - k)).toBeLessThanOrEqual(70);
    }
  });
});
