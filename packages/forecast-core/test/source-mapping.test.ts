import { describe, expect, it } from "vitest";
import {
  NORCAL_REFERENCE_CONFIG,
  NORCAL_REFERENCE_CONFIG_VERSION,
  NORCAL_SPOTS,
  getOperationalObservedWaveSources,
  getSpotSourceMap,
  isNorcalSpotId
} from "../src/index";

const expectedSpotIds = [
  "obsf-north",
  "obsf-central",
  "obsf-south",
  "linda-mar",
  "stinson",
  "bolinas",
  "rodeo-beach",
  "steamer-lane",
  "pleasure-point",
  "cowells",
  "jacks",
  "montara",
  "poplar-beach",
  "pescadero",
  "fort-point",
  "rockaway",
  "sharp-park",
  "princeton-jetty",
  "mavericks"
] as const;

describe("NorCal reference source mapping", () => {
  it("publishes one validated, versioned NorCal reference configuration", () => {
    expect(NORCAL_REFERENCE_CONFIG).toMatchObject({
      id: "norcal-reference-v2",
      region: "norcal",
      schemaVersion: NORCAL_REFERENCE_CONFIG_VERSION
    });
    expect(NORCAL_REFERENCE_CONFIG.spots).toBe(NORCAL_SPOTS);
    expect(NORCAL_SPOTS.map((spot) => spot.id)).toEqual(expectedSpotIds);
    expect(new Set(NORCAL_SPOTS.map((spot) => spot.id)).size).toBe(NORCAL_SPOTS.length);
    expect(isNorcalSpotId("bolinas")).toBe(true);
    expect(isNorcalSpotId("not-configured")).toBe(false);
  });

  it("maps every reference spot to explicit public source coverage", () => {
    for (const spot of NORCAL_SPOTS) {
      const sourceMap = getSpotSourceMap(spot.id);

      expect(sourceMap.observedWave.length).toBeGreaterThan(0);
      expect(sourceMap.observedWave.map((source) => source.capability)).toContain("observed_wave");
      const operationalStations = getOperationalObservedWaveSources(spot).map(
        (source) => source.stationId
      );
      expect(operationalStations.length).toBeGreaterThan(0);
      expect(new Set(operationalStations).size).toBe(operationalStations.length);

      expect(sourceMap.cdipMop.capability).toBe("forecast_wave_nearshore");
      expect(sourceMap.cdipMop.sourceId).toBe("cdip:mop-forecast");
      expect(sourceMap.cdipMop.dataAccessStatus).toBe("verified");
      expect(["verified", "absent", "blocked"]).toContain(sourceMap.cdipMop.coverageStatus);
      expect(sourceMap.cdipMop.notes.length).toBeGreaterThan(0);

      expect(sourceMap.coopsTide.capability).toBe("tide");
      expect(sourceMap.coopsTide.stationId).toMatch(/^941/);
      expect(sourceMap.coopsTide.predictionVerified).toBe(true);

      expect(sourceMap.nwsWaveGrid.sourceId).toBe("nws:mtr-grid-wave");
      expect(sourceMap.nwsWaveGrid.capability).toBe("forecast_wave_nearshore");
      expect(["PZZ530", "PZZ535", "PZZ545"]).toContain(sourceMap.nwsWaveGrid.forecastZone);
      expect(sourceMap.nwsWaveGrid.forecastGridData).toContain("api.weather.gov/gridpoints/MTR/");
      expect(sourceMap.nwsWaveGrid.breakingHeightScale).toBeGreaterThan(0);
      if (sourceMap.nwsWaveGrid.coverageStatus === "absent") {
        expect(sourceMap.cdipMop.modelPoint, spot.id).not.toBeNull();
      }
    }

    expect(
      Object.fromEntries(
        NORCAL_SPOTS.map((spot) => [
          spot.id,
          getOperationalObservedWaveSources(spot).map((source) => source.stationId)
        ])
      )
    ).toEqual({
      "obsf-north": ["46237", "46026", "46013"],
      "obsf-central": ["46237", "46026", "46013"],
      "obsf-south": ["46237", "46026", "46013"],
      "linda-mar": ["46012", "46237", "46026"],
      stinson: ["46237", "46013", "46026"],
      bolinas: ["46237", "46013", "46026"],
      "rodeo-beach": ["46237", "46026", "46013"],
      "steamer-lane": ["46236", "46042"],
      "pleasure-point": ["46236", "46042"],
      cowells: ["46236", "46042"],
      jacks: ["46236", "46042"],
      montara: ["46012", "46026"],
      "poplar-beach": ["46012", "46026"],
      pescadero: ["46012", "46026"],
      "fort-point": ["46237", "46026", "46013"],
      rockaway: ["46012", "46237", "46026"],
      "sharp-park": ["46012", "46237", "46026"],
      "princeton-jetty": ["46012", "46026"],
      mavericks: ["46012", "46026"]
    });
  });

  it("adds no spot with an invented height factor", () => {
    // Cold-start guesses that predate this rule. Do not add to them.
    const grandfathered = ["linda-mar", "stinson", "bolinas", "cowells"];
    const invented = NORCAL_SPOTS.filter(({ id, sourceMap }) =>
      !grandfathered.includes(id) &&
      [sourceMap.nwsWaveGrid.breakingHeightScale, sourceMap.cdipMop.modelPoint?.nearshoreHeightScale ?? 1]
        .some((scale) => scale !== 1)
    ).map(({ id }) => id);
    expect(
      invented,
      "Use a scale of 1 and say in the notes that the effect is unmeasured. Shelter, local reports and " +
        "comparisons with another break are not a calibration; only a fitted evaluation is."
    ).toEqual([]);
  });

  it("pins direct CDIP points and transparent shared proxies without inventing a Bolinas mapping", () => {
    expect(
      Object.fromEntries(
        NORCAL_SPOTS.map((spot) => [spot.id, spot.sourceMap.cdipMop.modelPoint?.id ?? null])
      )
    ).toEqual({
      "obsf-north": "SF043",
      "obsf-central": "SF029",
      "obsf-south": "SF015",
      "linda-mar": "SM371",
      stinson: "MA122",
      bolinas: null,
      "rodeo-beach": "MA048",
      "steamer-lane": "SC149",
      "pleasure-point": "SC117",
      cowells: "SC149",
      jacks: "SC117",
      montara: "SM337",
      "poplar-beach": "SM265",
      pescadero: "SM141",
      "fort-point": "SF070",
      rockaway: "SM391",
      "sharp-park": "SM406",
      "princeton-jetty": "SM290",
      mavericks: "SM305"
    });
    expect(getSpotSourceMap("linda-mar").cdipMop.modelPoint).toMatchObject({
      waterDepthM: 15.01,
      nearshoreHeightScale: 0.6,
      relationship: "outside_cove_approach_proxy"
    });
    expect(getSpotSourceMap("bolinas").cdipMop.coverageStatus).toBe("absent");
    expect(getSpotSourceMap("cowells").cdipMop.modelPoint).toMatchObject({
      id: "SC149",
      nearshoreHeightScale: 0.5,
      relationship: "outside_cove_approach_proxy"
    });
    expect(getSpotSourceMap("jacks").cdipMop.modelPoint).toMatchObject({
      id: "SC117",
      nearshoreHeightScale: 1,
      relationship: "outside_cove_approach_proxy"
    });
  });

  it.each([
    ["fort-point", "Ft Point", 37.8111, -122.4777, 37.81147, -122.47805, 344.09, "9414290"],
    ["rockaway", "Rockaway", 37.6111, -122.4978, 37.61498, -122.5129, 287.22, "9414131"],
    ["sharp-park", "Pacifica Pier", 37.6331, -122.4955, 37.6356, -122.5099, 270, "9414131"],
    ["princeton-jetty", "Surfers Beach", 37.4998, -122.4712, 37.47911, -122.4735, 184.83, "9414131"],
    ["mavericks", "Maverick's", 37.4915, -122.505, 37.48944, -122.50636, 221.01, "9414131"]
  ])("keeps the %s pin, wave point and tide reference distinct", (id, alias, lat, lon, x, y, normal, stationId) => {
    const spot = NORCAL_SPOTS.find((s) => s.id === id)!;
    expect(spot).toMatchObject({ lat, lon, aliases: expect.arrayContaining([alias]) });
    expect(spot.sourceMap.cdipMop.modelPoint).toMatchObject({ lat: x, lon: y, shoreNormalDeg: normal });
    expect(spot.sourceMap.coopsTide.stationId).toBe(stationId);
    expect(spot.sourceMap.coopsTide.localSubordinateStation).toBeUndefined();
  });

  it("says a height scale is uncalibrated wherever one is applied", () => {
    // No scale here comes from measured break heights, so none may read like one.
    const honest = /uncalibrated|cold-start/i;
    for (const { id, sourceMap } of NORCAL_SPOTS) {
      const { modelPoint, notes } = sourceMap.cdipMop;
      if (modelPoint && modelPoint.nearshoreHeightScale !== 1) expect(notes, `${id} CDIP`).toMatch(honest);
      if (sourceMap.nwsWaveGrid.breakingHeightScale !== 1) {
        expect(sourceMap.nwsWaveGrid.notes, `${id} NWS`).toMatch(honest);
      }
    }
  });

  it("selects local high and low stations without moving the hourly curves", () => {
    const byStation = NORCAL_SPOTS.flatMap(({ id, sourceMap: { coopsTide: tide } }) => {
      const local = tide.localSubordinateStation;
      if (!local) return [];
      expect(local.referenceStationId).toBe(tide.stationId);
      expect(local.supportedPredictionInterval).toBe("hilo_only");
      return [[id, local.stationId]];
    });
    expect(Object.fromEntries(byStation)).toEqual({
      "obsf-north": "9414275", "obsf-central": "9414275", "obsf-south": "9414275",
      "steamer-lane": "9413745", "pleasure-point": "9413745", cowells: "9413745", jacks: "9413745"
    });
  });

  it("pins Marin and Santa Cruz spot identity, geometry, hazard office, marine zone, tide, and aliases", () => {
    const expandedSpotIds = new Set<string>(expectedSpotIds.slice(6, 11));
    expect(
      Object.fromEntries(
        NORCAL_SPOTS.filter((spot) => expandedSpotIds.has(spot.id)).map((spot) => [
          spot.id,
          {
            name: spot.name,
            aliases: spot.aliases,
            point: [spot.lat, spot.lon],
            timezone: spot.timezone,
            shoreNormalDeg: spot.shoreNormalDeg,
            nws: {
              office: spot.sourceMap.nwsWaveGrid.office,
              marineZone: spot.sourceMap.nwsWaveGrid.forecastZone
            },
            tide: {
              runtimeStation: spot.sourceMap.coopsTide.stationId,
              localSubordinateStation:
                spot.sourceMap.coopsTide.localSubordinateStation?.stationId ?? null
            }
          }
        ])
      )
    ).toEqual({
      "rodeo-beach": {
        name: "Rodeo Beach",
        aliases: ["Fort Cronkhite", "Fort Cronkite", "Rodeo Beach — Fort Cronkhite"],
        point: [37.8305, -122.5376],
        timezone: "America/Los_Angeles",
        shoreNormalDeg: 224,
        nws: { office: "MTR", marineZone: "PZZ545" },
        tide: { runtimeStation: "9414290", localSubordinateStation: null }
      },
      "steamer-lane": {
        name: "Steamer Lane",
        aliases: ["The Lane"],
        point: [36.9511, -122.0264],
        timezone: "America/Los_Angeles",
        shoreNormalDeg: 128,
        nws: { office: "MTR", marineZone: "PZZ535" },
        tide: { runtimeStation: "9413450", localSubordinateStation: "9413745" }
      },
      "pleasure-point": {
        name: "Pleasure Point",
        aliases: ["The Point"],
        point: [36.9545, -121.9725],
        timezone: "America/Los_Angeles",
        shoreNormalDeg: 158,
        nws: { office: "MTR", marineZone: "PZZ535" },
        tide: { runtimeStation: "9413450", localSubordinateStation: "9413745" }
      },
      cowells: {
        name: "Cowell's",
        aliases: ["Cowell Beach", "Cowell's Beach"],
        point: [36.9624, -122.0238],
        timezone: "America/Los_Angeles",
        shoreNormalDeg: 140,
        nws: { office: "MTR", marineZone: "PZZ535" },
        tide: { runtimeStation: "9413450", localSubordinateStation: "9413745" }
      },
      jacks: {
        name: "Jack's",
        aliases: ["38th Ave", "38th Avenue", "Jack's / 38th Ave", "Jacks"],
        point: [36.9616, -121.9662],
        timezone: "America/Los_Angeles",
        shoreNormalDeg: 165,
        nws: { office: "MTR", marineZone: "PZZ535" },
        tide: { runtimeStation: "9413450", localSubordinateStation: "9413745" }
      }
    });
  });

  it.each([
    ["montara", "Montara", [37.5442, -122.5168], 299, "SM337", [37.54602, -122.52094], 15.02, 299.01, "79,96"],
    ["poplar-beach", "Poplar", [37.4596, -122.4457], 260, "SM265", [37.4604, -122.46095], 15, 260.03, "80,92"],
    ["pescadero", "Pescadero", [37.2657, -122.413], 282.5, "SM141", [37.26681, -122.41929], 15.02, 282.5, "80,83"]
  ])(
    "pins %s to its named nearshore model and verified marine grid",
    (id, alias, [beachLat, beachLon], facing, pointId, [pointLat, pointLon], depth, normal, grid) => {
      const spot = NORCAL_SPOTS.find((candidate) => candidate.id === id)!;
      expect(spot).toMatchObject({
        aliases: expect.arrayContaining([alias]),
        lat: beachLat,
        lon: beachLon,
        timezone: "America/Los_Angeles",
        shoreNormalDeg: facing,
        offshoreWindFromDeg: { minDeg: facing - 225, maxDeg: facing - 135 },
        notes: expect.stringMatching(/uncalibrated/i)
      });
      expect(spot.sourceMap.cdipMop).toMatchObject({
        coverageStatus: "verified",
        modelPoint: {
          id: pointId,
          lat: pointLat,
          lon: pointLon,
          waterDepthM: depth,
          shoreNormalDeg: normal,
          relationship: "direct_nearshore_point",
          nearshoreHeightScale: 1
        }
      });
      expect(spot.sourceMap.nwsWaveGrid).toMatchObject({
        office: "MTR",
        forecastZone: "PZZ545",
        forecastGridData: `https://api.weather.gov/gridpoints/MTR/${grid}`,
        breakingHeightScale: 1
      });
      expect(spot.sourceMap.coopsTide).toMatchObject({
        stationId: "9414131",
        predictionVerified: true
      });
    }
  );
});
