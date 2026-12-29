import { describe, expect, it } from "vitest";
import {
  circularWindowCenterDeg,
  distanceToCircularWindowDeg,
  getSpotProfile,
  relativeWind,
  surfaceConditionForWind
} from "../src/index";

describe("surface conditions", () => {
  it("applies the break's upper wind limit even across or away from shore", () => {
    for (const spot of [getSpotProfile("obsf-north"), getSpotProfile("bolinas")]) {
      const offshore = spot.offshoreWindFromDeg.minDeg;
      const at = (windSpeedKt: number, windDirectionDeg: number | null) =>
        surfaceConditionForWind(spot, { windSpeedKt, windDirectionDeg });
      expect(at(spot.maxOkWindKt, offshore)).toBe("clean");
      expect(at(spot.maxOkWindKt + 0.01, offshore)).toBe("choppy");
      for (const degrees of [0, 90, 180, 270, 360]) expect(at(38, degrees)).toBe("choppy");
      expect(at(38, null)).toBe("unknown");
      expect(at(0, null)).toBe("clean");
      expect(at(0.49, null)).toBe("clean");
      expect(at(0.5, null)).toBe("unknown");
      expect(at(0, 90)).toBe("clean");
    }
  });

  it("handles offshore windows that wrap through true north", () => {
    const spot = getSpotProfile("bolinas");

    expect(circularWindowCenterDeg(270, 20)).toBe(325);
    expect(distanceToCircularWindowDeg(25, 270, 20)).toBe(5);
    expect(surfaceConditionForWind(spot, { windSpeedKt: 10, windDirectionDeg: 300 })).toBe(
      "clean"
    );
    expect(surfaceConditionForWind(spot, { windSpeedKt: 10, windDirectionDeg: 145 })).toBe(
      "choppy"
    );
  });
});

describe("wind relative to the break", () => {
  const sector = { minDeg: 330, maxDeg: 20 };
  const at = (windDirectionDeg: number | null, windSpeedKt: number | null = 10) =>
    relativeWind(sector, { windDirectionDeg, windSpeedKt });

  it("keeps both sides of a sector through north and reverses for onshore", () => {
    for (const degrees of [330, 360, 0, 20]) expect(at(degrees)).toBe("Offshore");
    for (const degrees of [150, 180, 200]) expect(at(degrees)).toBe("Onshore");
    expect(at(325)).toBe("Cross-shore");
    expect(at(90, 0.5)).toBe("Cross-shore");
  });

  it("distinguishes still air, unknown direction and missing wind", () => {
    expect(at(null, 0)).toBe("Calm");
    expect(at(20, 0.49)).toBe("Calm");
    expect(at(null, 9)).toBe("Unknown");
    expect(at(10, null)).toBe("Unavailable");
    expect(relativeWind(sector)).toBe("Unavailable");
  });
});
