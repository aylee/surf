import { getSpotProfile, NORCAL_SPOTS } from "@surf/forecast-core";
import { describe, expect, it } from "vitest";
import { stableThreeHourForecastTimes } from "../time";
import {
  fetchNwsGridWaveForSpots,
  nwsGridLayerValueAt,
  nwsHeightAt,
  parseNwsValidTime
} from "./nws-grid-wave";
import type { SourceFetch } from "./types";

function layer(uom: string, value: number, validTime = "2026-07-09T14:00:00+00:00/P7DT11H") {
  return { uom, values: [{ validTime, value }] };
}

function gridPayload(
  waveHeight = 1.2,
  validTime = "2026-07-09T14:00:00+00:00/P7DT11H",
  updateTime = "2026-07-09T20:26:07+00:00"
) {
  return {
    properties: {
      updateTime,
      validTimes: validTime,
      waveHeight: layer("wmoUnit:m", waveHeight, validTime),
      wavePeriod: layer("nwsUnit:s", 9, validTime),
      wavePeriod2: layer("nwsUnit:s", 16, validTime),
      primarySwellHeight: layer("wmoUnit:m", 1.1, validTime),
      primarySwellDirection: layer("wmoUnit:degree_(angle)", 300, validTime),
      secondarySwellHeight: layer("wmoUnit:m", 0.4, validTime),
      secondarySwellDirection: layer("wmoUnit:degree_(angle)", 210, validTime),
      windWaveHeight: layer("wmoUnit:m", 0.3, validTime)
    }
  };
}

describe("NWS coastal-grid wave adapter", () => {
  it("parses all supported NWS ISO-8601 interval shapes and respects end boundaries", () => {
    expect(parseNwsValidTime("2026-07-10T00:00:00Z/PT10H")).toEqual({
      startMs: Date.parse("2026-07-10T00:00:00Z"),
      endMs: Date.parse("2026-07-10T10:00:00Z")
    });
    expect(parseNwsValidTime("P1DT12H/2026-07-11T12:00:00Z")).toEqual({
      startMs: Date.parse("2026-07-10T00:00:00Z"),
      endMs: Date.parse("2026-07-11T12:00:00Z")
    });
    expect(parseNwsValidTime("2026-07-10T00:00:00Z/2026-07-10T03:00:00Z")).toEqual({
      startMs: Date.parse("2026-07-10T00:00:00Z"),
      endMs: Date.parse("2026-07-10T03:00:00Z")
    });

    const testLayer = layer("wmoUnit:m", 1.5, "2026-07-10T00:00:00Z/PT3H");
    expect(nwsGridLayerValueAt(testLayer, "2026-07-10T02:59:59Z")).toBe(1.5);
    expect(nwsGridLayerValueAt(testLayer, "2026-07-10T03:00:00Z")).toBeNull();
  });

  it("aligns seven days to local 3-hour clock boundaries, including the DST fall-back fold", () => {
    const times = stableThreeHourForecastTimes(new Date("2026-07-10T02:53:07Z"), 168, "America/Los_Angeles");
    expect(times).toHaveLength(56);
    expect(times[0]).toBe("2026-07-09T07:00:00.000Z");
    const localHour = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "2-digit",
      hourCycle: "h23"
    });
    expect(times.every((time) => Number(localHour.format(new Date(time))) % 3 === 0)).toBe(true);

    const fallBack = stableThreeHourForecastTimes(
      new Date("2026-11-01T18:00:00Z"),
      24,
      "America/Los_Angeles"
    );
    expect(fallBack.slice(0, 2)).toEqual(["2026-11-01T07:00:00.000Z", "2026-11-01T11:00:00.000Z"]);
  });

  it("retains both 1 am readings in a four-hour fall-back block", async () => {
    const payload = gridPayload(1, "2026-11-01T07:00:00Z/PT4H", "2026-11-01T06:00:00Z");
    payload.properties.waveHeight.values = [
      { validTime: "2026-11-01T09:00:00Z/PT2H", value: 2 },
      { validTime: "2026-11-01T07:00:00Z/PT2H", value: 1 }
    ];
    const result = await fetchNwsGridWaveForSpots([getSpotProfile("bolinas")], {
      fetcher: async () => Response.json(payload), now: new Date("2026-11-01T08:00:00Z"), horizonHours: 24
    });
    const heights = result.rows[0]!.waveHeightLayer!;
    expect(nwsHeightAt(heights, Date.parse("2026-11-01T01:00:00-07:00"), 0.65)?.estimatedBreakingHeightM).toBe(0.65);
    expect(nwsHeightAt(heights, Date.parse("2026-11-01T01:00:00-08:00"), 0.65)?.estimatedBreakingHeightM).toBe(1.3);
  });

  it("refuses partial hours, incorrect units, conflicting or malformed stored height intervals", () => {
    const startMs = Date.parse("2027-01-03T00:00:00Z");
    const good = { startMs, endMs: startMs + 3_600_000, value: 2 };
    const unit = "wmoUnit:m";
    for (const layer of [
      { unit: "wmoUnit:ft", samples: [good] },
      { unit, samples: [good, good] },
      { unit, samples: [{ ...good, startMs: startMs + 1 }] },
      { unit, samples: [{ ...good, endMs: good.endMs - 1 }] },
      { unit, samples: [{ ...good, endMs: Number.MAX_VALUE }] },
      { unit, samples: [{ ...good, value: -1 }] }
    ]) expect(nwsHeightAt(layer, startMs, 0.65)).toBeNull();
  });

  it.each([
    ["normal", "2026-07-01T07:17:00.000Z", "2026-07-08T07:00:00.000Z"],
    ["spring-forward", "2026-03-08T08:17:00.000Z", "2026-03-15T07:00:00.000Z"],
    ["fall-back", "2026-11-01T07:17:00.000Z", "2026-11-08T08:00:00.000Z"]
  ])("keeps the NWS %s source window through the exact seventh local midnight", async (
    _label,
    nowAt,
    horizonEndAt
  ) => {
    const now = new Date(nowAt);
    const validTime = `${new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()}/P7D`;
    const fetcher: SourceFetch = async () => Response.json(
      gridPayload(1.2, validTime, new Date(now.getTime() - 60 * 60 * 1000).toISOString())
    );
    const outcome = await fetchNwsGridWaveForSpots([getSpotProfile("bolinas")], {
      fetcher,
      now,
      horizonHours: 168,
      horizonEndAt
    });

    expect(outcome.status).toBe("success");
    expect(outcome.metadata.windowEnd).toBe(horizonEndAt);
    expect(outcome.rows).toHaveLength(56);
    expect(outcome.rows.at(-1)?.forecastAt).toBe(
      new Date(Date.parse(horizonEndAt) - 3 * 60 * 60 * 1000).toISOString()
    );
    expect(outcome.rows.every(({ forecastAt }) => Date.parse(forecastAt) < Date.parse(horizonEndAt)))
      .toBe(true);
  });

  it("locks MTR marine-grid mappings and explicit cold-start scales", () => {
    expect(
      Object.fromEntries(
        NORCAL_SPOTS.map((spot) => [
          spot.id,
          {
            grid: `${spot.sourceMap.nwsWaveGrid.office}/${spot.sourceMap.nwsWaveGrid.gridX},${spot.sourceMap.nwsWaveGrid.gridY}`,
            zone: spot.sourceMap.nwsWaveGrid.forecastZone,
            scale: spot.sourceMap.nwsWaveGrid.breakingHeightScale
          }
        ])
      )
    ).toEqual({
      "obsf-north": { grid: "MTR/81,106", zone: "PZZ545", scale: 1 },
      "obsf-central": { grid: "MTR/81,105", zone: "PZZ545", scale: 1 },
      "obsf-south": { grid: "MTR/80,104", zone: "PZZ545", scale: 1 },
      "linda-mar": { grid: "MTR/79,98", zone: "PZZ545", scale: 0.6 },
      stinson: { grid: "MTR/78,112", zone: "PZZ545", scale: 0.55 },
      bolinas: { grid: "MTR/75,113", zone: "PZZ545", scale: 0.65 },
      "rodeo-beach": { grid: "MTR/81,108", zone: "PZZ545", scale: 1 },
      "steamer-lane": { grid: "MTR/91,66", zone: "PZZ535", scale: 1 },
      "pleasure-point": { grid: "MTR/93,66", zone: "PZZ535", scale: 1 },
      cowells: { grid: "MTR/91,66", zone: "PZZ535", scale: 0.5 },
      jacks: { grid: "MTR/93,66", zone: "PZZ535", scale: 1 },
      montara: { grid: "MTR/79,96", zone: "PZZ545", scale: 1 },
      "poplar-beach": { grid: "MTR/80,92", zone: "PZZ545", scale: 1 },
      pescadero: { grid: "MTR/80,83", zone: "PZZ545", scale: 1 },
      "fort-point": { grid: "MTR/83,107", zone: "PZZ530", scale: 1 },
      rockaway: { grid: "MTR/80,99", zone: "PZZ545", scale: 1 },
      "sharp-park": { grid: "MTR/80,100", zone: "PZZ545", scale: 1 },
      "princeton-jetty": { grid: "MTR/80,93", zone: "PZZ545", scale: 1 },
      mavericks: { grid: "MTR/79,93", zone: "PZZ545", scale: 1 }
    });
  });

  it("expands typed wave and swell layers and preserves raw versus scaled height", async () => {
    const fetcher: SourceFetch = async () => Response.json(gridPayload());
    const outcome = await fetchNwsGridWaveForSpots([getSpotProfile("bolinas")], {
      fetcher,
      now: new Date("2026-07-10T02:53:07Z"),
      horizonHours: 6
    });

    expect(outcome.status).toBe("success");
    // Keep the first elapsed hour available to the previous issue. This
    // issue's first row starts at the actual boundary, one hour into the block.
    expect(outcome.rows).toHaveLength(6);
    expect(outcome.rows[0]).toMatchObject({
      forecastAt: "2026-07-09T14:00:00.000Z",
      significantHeightM: 1.2,
      estimatedBreakingHeightM: 0.78,
      waveHeightLayer: { unit: "wmoUnit:m", samples: [{
        startMs: Date.parse("2026-07-09T14:00:00Z"), value: 1.2
      }] }
    });
    expect(outcome.rows[1]).toMatchObject({
      spotId: "bolinas",
      forecastAt: "2026-07-09T16:00:00.000Z",
      modelCycleAt: "2026-07-09T20:26:07.000Z",
      significantHeightM: 1.2,
      estimatedBreakingHeightM: 0.78,
      breakingHeightScale: 0.65,
      primarySwellHeightM: 1.1,
      primarySwellPeriodS: 9,
      primarySwellDirectionDeg: 300,
      secondarySwellHeightM: 0.4,
      secondarySwellPeriodS: 16,
      secondarySwellDirectionDeg: 210,
      windWaveHeightM: 0.3
    });
  });

  it("scales a shared cell separately for every break and publishes nothing from a dry cell", async () => {
    const options = { now: new Date("2026-07-10T02:53:07Z"), horizonHours: 6 };
    const wet = await fetchNwsGridWaveForSpots(NORCAL_SPOTS, {
      ...options,
      fetcher: async () => Response.json(gridPayload())
    });
    expect(wet.status).toBe("success");
    expect(wet.errors).toEqual([]);
    expect(wet.metadata.requestUrls).not.toContain("https://api.weather.gov/gridpoints/MTR/83,107");
    expect(wet.metadata.rowCountBySpot["sharp-park"]).toBe(6);
    for (const spot of NORCAL_SPOTS) {
      const scale = spot.sourceMap.nwsWaveGrid.breakingHeightScale;
      const heights = wet.rows
        .filter((row) => row.spotId === spot.id)
        .map((row) => row.estimatedBreakingHeightM);
      expect(heights, spot.id).toEqual(spot.id === "fort-point" ? [] : Array(6).fill(Number((1.2 * scale).toFixed(5))));
    }
    const dry = await fetchNwsGridWaveForSpots(NORCAL_SPOTS, {
      ...options,
      fetcher: async () => Response.json(gridPayload(0))
    });
    expect(dry.rows).toEqual([]);
  });

  it("skips the unsupported bay wave grid without producing a source error or a synthetic zero", async () => {
    expect((await fetchNwsGridWaveForSpots([])).status).toBe("failure");
    const outcome = await fetchNwsGridWaveForSpots([getSpotProfile("fort-point")], {
      fetcher: async () => { throw new Error("Unexpected grid request"); }
    });
    expect(outcome).toMatchObject({
      status: "success", rows: [], errors: [],
      caveats: [{ code: "nws_grid_wave_unavailable" }],
      metadata: { requestUrls: [], modelCycleBySpot: {}, rowCountBySpot: {} }
    });
  });

  it("rejects an all-zero marine mapping instead of manufacturing a wave forecast", async () => {
    const fetcher: SourceFetch = async () => Response.json(gridPayload(0));
    const outcome = await fetchNwsGridWaveForSpots([getSpotProfile("bolinas")], {
      fetcher,
      now: new Date("2026-07-10T02:53:07Z"),
      horizonHours: 6
    });

    expect(outcome.status).toBe("failure");
    expect(outcome.rows).toEqual([]);
    expect(outcome.caveats).toContainEqual(
      expect.objectContaining({ code: "nws_grid_wave_all_zero" })
    );
  });

  it.each([
    "2026-07-09T13:30:00Z/PT1H",
    "2026-07-09T06:00:00Z/PT1H30M",
    "2026-07-09T18:30:00Z/PT3H",
  ])("requires an entire hour inside the requested horizon for %s", async (validTime) => {
    const result = await fetchNwsGridWaveForSpots([getSpotProfile("bolinas")], {
      now: new Date("2026-07-09T13:00:00Z"),
      horizonEndAt: "2026-07-09T19:00:00Z",
      fetcher: async () => Response.json(gridPayload(2, validTime))
    });
    expect(result).toMatchObject({ status: "failure", rows: [] });
  });

  it("fails closed when NWS changes a declared wave-layer unit", async () => {
    const payload = gridPayload();
    payload.properties.waveHeight.uom = "wmoUnit:ft";
    const fetcher: SourceFetch = async () => Response.json(payload);
    const outcome = await fetchNwsGridWaveForSpots([getSpotProfile("bolinas")], {
      fetcher,
      now: new Date("2026-07-10T02:53:07Z"),
      horizonHours: 6
    });

    expect(outcome.status).toBe("failure");
    expect(outcome.rows).toEqual([]);
    expect(outcome.caveats).toContainEqual(
      expect.objectContaining({ code: "nws_grid_wave_unit_mismatch" })
    );
  });

  it("keeps source units and validity while excluding a partition layer with mismatched units", async () => {
    const payload = gridPayload();
    const validTime = "2026-07-09T16:00:00Z/PT1H";
    payload.properties.primarySwellDirection = layer("wmoUnit:degree_(angle)", 0, validTime);
    payload.properties.secondarySwellHeight.uom = "wmoUnit:ft";
    const outcome = await fetchNwsGridWaveForSpots([getSpotProfile("bolinas")], {
      fetcher: async () => Response.json(payload),
      now: new Date("2026-07-10T02:53:07Z"),
      horizonHours: 6
    });
    const row = outcome.rows.find((sample) => sample.forecastAt === "2026-07-09T16:00:00.000Z");
    expect(outcome.status).toBe("success");
    expect(outcome.caveats).toContainEqual(expect.objectContaining({ code: "nws_grid_wave_unit_mismatch" }));
    expect(row).toMatchObject({
      primarySwellDirectionDeg: 0,
      secondarySwellHeightM: null,
      regionalSwellLayers: {
        primarySwellDirection: { unit: "wmoUnit:degree_(angle)", samples: [{
          startMs: Date.parse("2026-07-09T16:00:00Z"), endMs: Date.parse("2026-07-09T17:00:00Z"), value: 0
        }] },
        secondarySwellHeight: { unit: "wmoUnit:ft", samples: [] }
      }
    });
  });
});
