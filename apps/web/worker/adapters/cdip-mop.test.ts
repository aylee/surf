import { estimateBreakingWaveHeight, getSpotProfile, NORCAL_SPOTS } from "@surf/forecast-core";
import { describe, expect, it } from "vitest";
import { capturingFetcher, CDIP_RAW_CAPTURE_LIMIT_BYTES } from "../ingest/raw-artifacts";
import type { CaptureBuffer } from "../ingest/types";
import {
  CDIP_MOP_SOURCE_ID,
  fetchCdipMopForecastsForSpots,
  parseCdipMopAscii
} from "./cdip-mop";
import type { SourceFetch } from "./types";

function asciiFixture(overrides: Partial<Record<"waveTime" | "waveHs" | "waveTp" | "waveDp" | "waveDm", string>> = {}) {
  const values = {
    waveTime: "1783652400, 1783663200",
    waveHs: "1.2, 1.5",
    waveTp: "15.384616, 9.871668",
    waveDp: "294.3, 299.1",
    waveDm: "-999.99, 285.0",
    ...overrides
  };
  const length = (value: string) => value.split(",").length;
  return `Dataset {
    Int32 waveTime[waveTime = ${length(values.waveTime)}];
    Float32 waveHs[waveTime = ${length(values.waveHs)}];
    Float32 waveTp[waveTime = ${length(values.waveTp)}];
    Float32 waveDp[waveTime = ${length(values.waveDp)}];
    Float32 waveDm[waveTime = ${length(values.waveDm)}];
} cdip/model/MOP_alongshore/SF043_forecast.nc;
---------------------------------------------
waveTime[${length(values.waveTime)}]
${values.waveTime}

waveHs[${length(values.waveHs)}]
${values.waveHs}

waveTp[${length(values.waveTp)}]
${values.waveTp}

waveDp[${length(values.waveDp)}]
${values.waveDp}

waveDm[${length(values.waveDm)}]
${values.waveDm}
`;
}

function dasFixture(cycle = "202607100000", point = "SF043", modified = "2026-07-10T01:55:58Z") {
  return `Attributes {
    NC_GLOBAL {
      String history "2026-07-10T01:55:58Z: dataset created; Net_model version 2.1. Runtime arguments: /project/f90_bin/net_model_gf -s ${cycle} -h 240 -g 3 -c norcal_alongshore_ref.nc -i WW3_forecast.INPUT -z forecast -e -b fc_full -S If date_modified is after date_created, contact CDIP for details of changes.";
      String MOP_initialization_file "WW3_forecast.INPUT";
      String MOP_output_site_definitions "${point}";
      String date_modified "${modified}";
    }
  }`;
}

const spectralMetadata = `
  waveTime { String units "seconds since 1970-01-01 00:00:00 UTC"; }
  waveHs { String units "meter"; Float32 _FillValue -999.99; }
  waveModelBinInputCoverage { String long_name "weighted frequency bin input data coverage"; }
  waveFrequency { String units "hertz"; }
  waveBandwidth { String units "hertz"; }
  metaWaterDepth { String units "meter"; }
  waveEnergyDensity { String units "meter^2 second"; String standard_name "sea_surface_wave_variance_spectral_density"; }
  waveFlagPrimary { Byte flag_values 1, 2, 3, 4, 9; String flag_meanings "good not_evaluated questionable bad missing"; }
  waveFlagSecondary { Byte flag_values 0, 1, 2; String flag_meanings "unspecified insufficient_input low_energy"; }
  waveFrequencyFlagPrimary { Byte flag_values 1, 2, 3, 4, 9; String flag_meanings "good not_evaluated questionable bad missing"; }
  waveFrequencyFlagSecondary { Byte flag_values 0, 1; String flag_meanings "unspecified out_of_range"; }
`;

function spectralFixture(depth = 10) {
  const bands = (fn: (i: number) => number) => Array.from({ length: 28 }, (_, i) => fn(i)).join(", ");
  const hz = bands((i) => (i + 4) / 100);
  const grid = (name: string, a: string, b: string) =>
    `${name}.${name}[2][28]\n[0], ${a}\n[1], ${b}\n\n` +
    `${name}.waveTime[2]\n1783652400, 1783663200\n\n${name}.waveFrequency[28]\n${hz}`;
  const coverage = bands(() => 0.975);
  return [
    asciiFixture({ waveHs: "2, 2" }).trim(),
    "waveFlagPrimary[2]\n1, 1", "waveFlagSecondary[2]\n0, 0",
    "waveFrequency[28]\n" + hz,
    "waveBandwidth[28]\n" + bands(() => 0.01),
    "waveFrequencyFlagPrimary[28]\n" + bands(() => 1),
    "waveFrequencyFlagSecondary[28]\n" + bands(() => 0),
    grid("waveEnergyDensity", bands((i) => i === 1 ? 25 : 0), bands((i) => i === 6 ? 25 : 0)),
    grid("waveModelBinInputCoverage", coverage, coverage),
    "metaWaterDepth, " + depth
  ].join("\n\n");
}

function successfulFetcher(text = asciiFixture(), metadata = ""): SourceFetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "HEAD") {
      return new Response(null, {
        headers: { "Last-Modified": "Fri, 10 Jul 2026 01:55:58 GMT" }
      });
    }
    const point = String(input).match(/\/([A-Z]{2}\d{3})_forecast\.nc/)![1]!;
    if (String(input).endsWith(".das")) return new Response(dasFixture(undefined, point).replace("NC_GLOBAL", metadata + " NC_GLOBAL"));
    return new Response(text.replace("SF043_forecast.nc", `${point}_forecast.nc`), {
      headers: { "Content-Type": "text/plain" }
    });
  }) as SourceFetch;
}

describe("CDIP MOP forecast adapter", () => {
  const options = {
    das: spectralMetadata + " NC_GLOBAL { Float32 geospatial_lat_min 37.7839; Float32 geospatial_lat_max 37.7839;" +
      ' String geospatial_lat_units "degrees_north"; Float32 geospatial_lon_min -122.51468;' +
      ' Float32 geospatial_lon_max -122.51468; String geospatial_lon_units "degrees_east"; }',
    point: getSpotProfile("obsf-north").sourceMap.cdipMop.modelPoint!
  };

  it("attests the forecast grid and keeps power independent of seasonal coverage", () => {
    const data = spectralFixture();
    const native = data
      .replaceAll(Array.from({ length: 28 }, (_, i) => (i + 4) / 100).join(", "), [
        .04, .045, .05, .055, .06, .065, .07, .075, .08, .085, .09, .095, .1013,
        .11, .12, .13, .14, .15, .16, .17, .18, .19, .2, .21, .22, .23, .24, .25
      ].join(", "))
      .replace(Array(28).fill(.01).join(", "), [...Array(12).fill(.005), .0075, ...Array(15).fill(.01)].join(", "))
      .replaceAll(", 25, ", ", 50, ");
    const spectrum = (text: string) => parseCdipMopAscii(text, options).samples[0]?.pointPower;
    expect(spectrum(native)?.grid).toBe("mop28-v1");
    expect(spectrum(native)?.energyPeriodSec).toBeCloseTo(1 / .045);
    for (const das of [spectralMetadata, options.das.replace("37.7839", "37.78"),
      options.das.replaceAll("-122.51468", "-122.51"), options.das.replace("degrees_east", "degrees_west")]) {
      const relocated = parseCdipMopAscii(native, { ...options, das }).samples[0]?.pointPower;
      expect(relocated?.grid).toBeUndefined();
      expect(relocated?.kwPerM).toBe(spectrum(native)?.kwPerM);
      expect(relocated?.energyPeriodSec).toBe(spectrum(native)?.energyPeriodSec);
    }
    expect(spectrum(data)?.grid).toBeUndefined();
    expect(spectrum(data)?.energyPeriodSec).toBeCloseTo(20);
    const changed = spectrum(native.replace("0.0075, 0.01", "0.0074, 0.01"));
    expect(changed?.grid).toBeUndefined();
    expect(changed?.kwPerM).toBe(spectrum(native)?.kwPerM);
  });

  it("keeps a missing mean direction independent and never shifts a later spectrum over a skipped hour", () => {
    const text = spectralFixture();
    const parsed = parseCdipMopAscii(text, options);
    expect(parsed.samples.map((s) => s.pointPower?.longPeriodPct)).toEqual([100, 0]);
    expect(parsed.samples[0]?.meanDirectionDeg).toBeNull();
    const skipped = parseCdipMopAscii(text.replace("294.3", "-999.99"), options);
    expect(skipped.samples).toEqual([parsed.samples[1]]);
  });

  it.each([
    ["waveFlagPrimary[2]\n1", "waveFlagPrimary[2]\n3"],
    ["waveFlagPrimary[2]\n1", "waveFlagPrimary[2]\nNaN"],
    ["waveFlagSecondary[2]\n0", "waveFlagSecondary[2]\n"],
    ["waveFlagSecondary[2]\n0", "waveFlagSecondary[2]\n2"],
    ["[0], 0.975", "[0], 0"],
    ["[0], 0.975", "[0], 1.01"],
    ["[0], 0, 25", "[0], -999, 25"],
    ["[0], 0, 25", "[0], 0, NaN"],
    ["[0], 0, 25", "[0], 0, "],
    ["[0], 0, 25", "[0], 0, 24"],
  ])("keeps valid adjacent readings if %s becomes %s", (from, to) => {
    const { samples } = parseCdipMopAscii(spectralFixture().replace(from, to), options);
    expect(samples.map((s) => s.significantHeightM)).toEqual([2, 2]);
    expect(samples.map((s) => s.pointPower?.longPeriodPct)).toEqual([undefined, 0]);
  });

  it.each([
    [".waveTime[2]\n1783652400", ".waveTime[2]\n1783652401"],
    [".waveFrequency[28]\n0.04", ".waveFrequency[28]\n0.03"],
    ["waveFrequencyFlagPrimary[28]\n1", "waveFrequencyFlagPrimary[28]\n9"],
    ["waveFrequencyFlagSecondary[28]\n0", "waveFrequencyFlagSecondary[28]\n1"],
    ["waveBandwidth[28]\n0.01", "waveBandwidth[28]\n0"],
    ["[1], 0.975", "[0], 0.975"],
    ["metaWaterDepth, 10", "metaWaterDepth, 15"],
    ["waveEnergyDensity[2][28]", "waveEnergyDensity[2][27]"],
  ])("keeps bulk waves with incompatible grid %s", (from, to) => {
    const text = spectralFixture().replace(from, to);
    expect(parseCdipMopAscii(text, options)).toEqual(parseCdipMopAscii(text));
  });

  it("requires the documented units and QC codes", () => {
    const text = spectralFixture();
    for (const bad of ["meter^2 second", "hertz", "good not_evaluated", "unspecified out_of_range"]) {
      const das = spectralMetadata.replace(bad, "unknown");
      expect(parseCdipMopAscii(text, { ...options, das })).toEqual(parseCdipMopAscii(text));
    }
  });

  it.each([
    ["waveEnergyDensity", "Float32 _FillValue 0.0"],
    ["waveModelBinInputCoverage", "Float32 missing_value 0.975"],
    ["waveModelBinInputCoverage", "Float32 scale_factor 100"],
    ["waveModelBinInputCoverage", 'String units "percent"'],
    ["waveFlagPrimary", "Int16 missing_value 1"],
    ["waveBandwidth", "Float32 _FillValue 0.01"],
  ])("drops optional power with incompatible %s metadata %s", (name, attribute) => {
    const text = spectralFixture();
    const das = spectralMetadata.replace(name + " {", name + " { " + attribute + ";");
    expect(parseCdipMopAscii(text, { ...options, das })).toEqual(parseCdipMopAscii(text));
  });

  it("uses the unscaled point flux at Cowell’s while keeping both height estimates", async () => {
    const result = await fetchCdipMopForecastsForSpots([getSpotProfile("cowells"), getSpotProfile("steamer-lane")], {
      now: new Date("2026-07-10T02:00Z"), fetcher: successfulFetcher(spectralFixture(15), spectralMetadata)
    });
    expect(result.rows.map((r) => r.nearshoreHeightM)).toEqual([1, 1, 2, 2]);
    expect(result.rows[0]?.pointPower).toMatchObject({ modelPointId: "SC149", longPeriodPct: 100 });
    expect(result.rows[2]?.pointPower).toEqual(result.rows[0]?.pointPower);
    expect(result.metadata.requestUrls[0]).toContain("waveEnergyDensity");
    expect(result.rows[0]?.sourceUrl).toBe(result.metadata.sourceFileUrls[0]);
  });

  it.each(["rejected", "oversize", "offline", "truncated", "DAP error"])("recovers a whole bulk read when spectra are %s", async (why) => {
    const calls: string[] = [];
    let bounded = false;
    const fallback = successfulFetcher();
    const result = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      now: new Date("2026-07-10T02:00Z"),
      fetcher: async (input, init) => {
        const url = String(input);
        if (url.includes("waveEnergyDensity")) {
          calls.push("extended");
          bounded = !!init?.signal;
          if (why === "DAP error") return new Response('Error { code = 3; message = "Missing variable"; };');
          if (why === "truncated") return new Response(asciiFixture().split("waveHs[2]")[0]);
          if (why === "offline") throw new Error("interrupted");
          return why === "oversize" ? new Response("x".repeat(65537)) : new Response(null, { status: 400 });
        }
        calls.push(url.endsWith(".das") ? "DAS" : init?.method ?? "bulk");
        return fallback(input, init);
      }
    });
    expect(bounded).toBe(true);
    expect(calls).toEqual([
      "DAS", "extended", "DAS", "bulk", "HEAD"
    ]);
    expect(result.status).toBe("success");
    expect(result.rows.map((r) => r.significantHeightM)).toEqual([1.2, 1.5]);
    expect(result.rows.every((r) => !r.pointPower)).toBe(true);
    expect(result.caveats).toContainEqual(expect.objectContaining({ code: "cdip_mop_power_unavailable" }));
  });

  it("archives the accepted bulk read when the optional body exceeds the capture limit", async () => {
    const captures: CaptureBuffer = { items: [], errors: [] };
    const bulk = successfulFetcher();
    const spot = getSpotProfile("obsf-north");
    const result = await fetchCdipMopForecastsForSpots([spot], {
      now: new Date("2026-07-10T03:00Z"),
      fetcher: capturingFetcher(async (input, init) => String(input).includes("waveEnergyDensity")
        ? new Response("x".repeat(CDIP_RAW_CAPTURE_LIMIT_BYTES + 1))
        : bulk(input, init), captures, CDIP_RAW_CAPTURE_LIMIT_BYTES),
    });
    expect(result.status).toBe("success");
    expect(result.rows).toHaveLength(2);
    expect(captures.items.map((item) => item.requestUrl)).toContain(spot.sourceMap.cdipMop.modelPoint!.forecastAsciiUrl);
    expect(captures.errors).toEqual([]);
    expect(result.caveats.some(c => c.code === "cdip_mop_power_unavailable")).toBe(true);
  });

  it("shares the retry when all four spectra fail and the files rotate", async () => {
    const spots = (["obsf-north", "obsf-central", "obsf-south", "linda-mar"] as const).map(getSpotProfile);
    const reads = new Map<string, number>();
    let calls = 0;
    const result = await fetchCdipMopForecastsForSpots(spots, {
      now: new Date("2026-07-10T03:00Z"),
      fetcher: async (input, init) => {
        calls++;
        const url = String(input);
        const id = url.match(/(\w{5})_forecast/)![1]!;
        if (url.endsWith(".das")) {
          const n = (reads.get(id) ?? 0) + 1;
          reads.set(id, n);
          return new Response(dasFixture(undefined, id, n === 1 ? undefined : "2026-07-10T02:30:00Z"));
        }
        if (url.includes("waveEnergyDensity")) return new Response(null, { status: 400 });
        if (init?.method === "HEAD") {
          return new Response(null, { headers: { "Last-Modified": "Fri, 10 Jul 2026 02:30:00 GMT" } });
        }
        return new Response(asciiFixture().replace("SF043", id));
      }
    });
    expect(result.status).toBe("success");
    expect(result.rows).toHaveLength(8);
    expect(result.rows.every(r => r.sourceUpdatedAt === "2026-07-10T02:30:00.000Z" && !r.pointPower)).toBe(true);
    // The other four providers use 26 external requests on this batch.
    expect(calls + 26).toBeLessThan(50);
  });

  it("locks direct public point mappings, explicit shared proxies, and unmapped Bolinas", () => {
    expect(
      Object.fromEntries(
        NORCAL_SPOTS.map((spot) => [
          spot.id,
          spot.sourceMap.cdipMop.modelPoint
            ? {
                point: spot.sourceMap.cdipMop.modelPoint.id,
                depth: spot.sourceMap.cdipMop.modelPoint.waterDepthM,
                scale: spot.sourceMap.cdipMop.modelPoint.nearshoreHeightScale,
                relationship: spot.sourceMap.cdipMop.modelPoint.relationship
              }
            : null
        ])
      )
    ).toEqual({
      "obsf-north": { point: "SF043", depth: 10, scale: 1, relationship: "direct_nearshore_point" },
      "obsf-central": { point: "SF029", depth: 10.01, scale: 1, relationship: "direct_nearshore_point" },
      "obsf-south": { point: "SF015", depth: 10.01, scale: 1, relationship: "direct_nearshore_point" },
      "linda-mar": { point: "SM371", depth: 15.01, scale: 0.6, relationship: "outside_cove_approach_proxy" },
      stinson: { point: "MA122", depth: 15, scale: 1, relationship: "direct_nearshore_point" },
      bolinas: null,
      "rodeo-beach": { point: "MA048", depth: 15, scale: 1, relationship: "direct_nearshore_point" },
      "steamer-lane": { point: "SC149", depth: 15, scale: 1, relationship: "direct_nearshore_point" },
      "pleasure-point": { point: "SC117", depth: 15, scale: 1, relationship: "direct_nearshore_point" },
      cowells: { point: "SC149", depth: 15, scale: 0.5, relationship: "outside_cove_approach_proxy" },
      jacks: { point: "SC117", depth: 15, scale: 1, relationship: "outside_cove_approach_proxy" },
      montara: { point: "SM337", depth: 15.02, scale: 1, relationship: "direct_nearshore_point" },
      "poplar-beach": { point: "SM265", depth: 15, scale: 1, relationship: "direct_nearshore_point" },
      pescadero: { point: "SM141", depth: 15.02, scale: 1, relationship: "direct_nearshore_point" },
      "fort-point": { point: "SF070", depth: 9.98, scale: 1, relationship: "direct_nearshore_point" },
      rockaway: { point: "SM391", depth: 15, scale: 1, relationship: "outside_cove_approach_proxy" },
      "sharp-park": { point: "SM406", depth: 15, scale: 1, relationship: "direct_nearshore_point" },
      "princeton-jetty": { point: "SM290", depth: 15, scale: 1, relationship: "outside_cove_approach_proxy" },
      mavericks: { point: "SM305", depth: 15.01, scale: 1, relationship: "direct_nearshore_point" }
    });
    expect(getSpotProfile("bolinas").sourceMap.cdipMop.coverageStatus).toBe("absent");
  });

  it("parses only the five bulk arrays and turns the documented fill value into null", () => {
    expect(parseCdipMopAscii(asciiFixture())).toEqual({
      declaredRowCount: 2,
      skippedRowCount: 0,
      missingMeanDirectionCount: 1,
      samples: [
        {
          epochSeconds: 1783652400,
          significantHeightM: 1.2,
          peakPeriodS: 15.384616,
          peakDirectionDeg: 294.3,
          meanDirectionDeg: null
        },
        {
          epochSeconds: 1783663200,
          significantHeightM: 1.5,
          peakPeriodS: 9.871668,
          peakDirectionDeg: 299.1,
          meanDirectionDeg: 285
        }
      ]
    });
  });

  it("can keep earlier native samples for a replay without moving the file clock", async () => {
    const spots = [getSpotProfile("obsf-north")];
    const now = new Date("2026-07-10T20:30:00Z");
    const windowStart = new Date("2026-07-10T00:00:00Z");
    const later = Date.parse("2026-07-10T21:00:00Z") / 1000;
    const fetcher = successfulFetcher(asciiFixture({ waveTime: "1783652400, " + later }));
    const standard = await fetchCdipMopForecastsForSpots(spots, { fetcher, now });
    expect(standard.rows.map((r) => r.forecastAt)).toEqual(["2026-07-10T21:00:00.000Z"]);
    const replay = await fetchCdipMopForecastsForSpots(spots, { fetcher, now, windowStart });
    expect(replay.rows.map((r) => r.forecastAt)).toEqual([
      "2026-07-10T03:00:00.000Z", "2026-07-10T21:00:00.000Z"
    ]);
    expect(replay.metadata.windowEnd).toBe(standard.metadata.windowEnd);
    expect(replay.rows[0]?.sourceUpdatedAt).toBe("2026-07-10T01:55:58.000Z");
    const retired = await fetchCdipMopForecastsForSpots(spots, {
      fetcher: successfulFetcher(), now, windowStart
    });
    expect(retired.rows).toEqual([]);
    for (const invalid of [new Date(NaN), new Date(now.getTime() + 1)]) {
      await expect(fetchCdipMopForecastsForSpots(spots, {
        fetcher, now, windowStart: invalid
      })).rejects.toThrow(/windowStart/);
    }
  });

  it("preserves source times and records the deterministic breaking transform", async () => {
    const outcome = await fetchCdipMopForecastsForSpots(
      [getSpotProfile("obsf-north"), getSpotProfile("linda-mar"), getSpotProfile("bolinas")],
      {
        fetcher: successfulFetcher(),
        now: new Date("2026-07-10T02:00:00Z"),
        horizonHours: 6
      }
    );

    expect(outcome.status).toBe("success");
    expect(outcome.sourceId).toBe(CDIP_MOP_SOURCE_ID);
    expect(outcome.rows).toHaveLength(4);
    const north = outcome.rows.find((row) => row.spotId === "obsf-north");
    const lindaMar = outcome.rows.find((row) => row.spotId === "linda-mar");
    const northExpected = estimateBreakingWaveHeight({
      significantHeightM: 1.2,
      peakPeriodSec: 15.384616,
      pointDepthM: 10,
      waveFromDirectionDeg: 294.3,
      shoreNormalDeg: 305.41
    });
    const lindaExpected = estimateBreakingWaveHeight({
      significantHeightM: 1.2,
      peakPeriodSec: 15.384616,
      pointDepthM: 15.01,
      waveFromDirectionDeg: 294.3,
      shoreNormalDeg: 295.98,
      exposureScale: 0.6
    });
    expect(north).toMatchObject({
      modelPointId: "SF043",
      sourceUpdatedAt: "2026-07-10T01:55:58.000Z",
      sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle",
      modelCycleAt: "2026-07-10T00:00:00.000Z",
      leadHour: 3,
      significantHeightM: 1.2,
      nearshoreHeightM: 1.2,
      exposureAdjustedPointHeightM: 1.2,
      experimentalBreakingHeightM: Number(northExpected.estimatedBreakingHeightM.toFixed(5)),
      shoalingFactor: Number(northExpected.shoalingFactor.toFixed(5)),
      breakerIndex: 0.78,
      transformMethod: "linear-energy-flux-snell-depth-limited",
      transformVersion: "bulk-hs-linear-shoaling-v1",
      nearshoreHeightScale: 1,
      heightSemantics: "modeled_significant_wave_height_not_breaking_face_height"
    });
    expect(lindaMar).toMatchObject({
      modelPointId: "SM371",
      significantHeightM: 1.2,
      exposureAdjustedPointHeightM: 0.72,
      nearshoreHeightM: 0.72,
      experimentalBreakingHeightM: Number(lindaExpected.estimatedBreakingHeightM.toFixed(5)),
      shoalingFactor: Number(lindaExpected.shoalingFactor.toFixed(5)),
      nearshoreHeightScale: 0.6,
      pointRelationship: "outside_cove_approach_proxy"
    });
    expect(outcome.metadata.unavailableSpotIds).toEqual(["bolinas"]);
    expect(outcome.caveats).toContainEqual(expect.objectContaining({ code: "cdip_mop_approach_proxy_scale" }));
    expect(outcome.caveats).toContainEqual(expect.objectContaining({ code: "cdip_mop_bolinas_unmapped" }));
  });

  it("scales a shared point separately for every break and keeps a missing hour missing", async () => {
    const mapped = NORCAL_SPOTS.filter((spot) => spot.sourceMap.cdipMop.modelPoint);
    const outcome = await fetchCdipMopForecastsForSpots(mapped, {
      fetcher: successfulFetcher(asciiFixture({ waveHs: "1.2, -999.99" })),
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });
    for (const spot of mapped) {
      const scale = spot.sourceMap.cdipMop.modelPoint!.nearshoreHeightScale;
      expect(
        outcome.rows.filter((row) => row.spotId === spot.id).map((row) => row.nearshoreHeightM),
        spot.id
      ).toEqual([Number((1.2 * scale).toFixed(5))]);
    }
  });

  it("does not report a provider failure for a batch with no mapped point", async () => {
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("bolinas")], {
      fetcher: async (input) => { throw new Error(`Unexpected request: ${String(input)}`); },
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });
    expect(outcome).toMatchObject({
      status: "success",
      rows: [],
      errors: [],
      caveats: [{ code: "cdip_mop_bolinas_unmapped" }],
      metadata: { configuredSpotIds: [], unavailableSpotIds: ["bolinas"] }
    });
  });

  it("rejects shape drift instead of misaligning the bulk arrays", () => {
    expect(() => parseCdipMopAscii(asciiFixture({ waveHs: "1.2" }))).toThrow(
      "bulk arrays declared different lengths"
    );
  });

  it.each([
    ["valid", 'String date_issued "2026-07-10T04:20:00Z";', "2026-07-10T04:20:00.000Z"],
    ["milliseconds", 'String date_issued "2026-07-10T04:20:00.125Z";', "2026-07-10T04:20:00.125Z"],
    ["missing", "", null],
    ["future", 'String date_issued "2026-07-10T04:30:01Z";', null],
    ["later than file", 'String date_issued "2026-07-10T04:21:01Z";', null],
    ["rollover", 'String date_issued "2026-02-29T01:00:00Z";', null],
    ["ambiguous", 'String date_issued "2026-07-10T04:20:00Z"; String date_issued "bad";', null],
    ["local time", 'String date_issued "2026-07-10T04:20:00";', null],
    ["wrong type", 'Int32 date_issued "2026-07-10T04:20:00Z";', null]
  ])("keeps pre-publication samples with %s issue metadata", async (_, declaration, expected) => {
    const das = dasFixture("202607070000", "SF043", "2026-07-10T04:21:00Z")
      .replace("NC_GLOBAL {", 'waveTime { String date_issued "2026-07-10T01:00:00Z"; } NC_GLOBAL {')
      .replace("String date_modified", declaration + " String date_modified");
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      now: new Date("2026-07-10T04:30:00Z"),
      fetcher: async (input) => String(input).endsWith(".das")
        ? new Response(das)
        : new Response(asciiFixture(), { headers: { "Last-Modified": "Fri, 10 Jul 2026 04:21:00 GMT" } })
    });
    expect(outcome.status).toBe("success");
    expect(outcome.rows.map((r) => r.leadHour)).toEqual([75, 78]);
    expect(outcome.rows[0]).toMatchObject({
      forecastAt: "2026-07-10T03:00:00.000Z",
      modelCycleAt: "2026-07-07T00:00:00.000Z",
      sourceUpdatedAt: "2026-07-10T04:21:00.000Z",
      sourceIssuedAt: expected
    });
  });

  it("discards the rotating pair and retries both reads once at the original cutoff", async () => {
    let attempt = 0;
    const calls: string[] = [];
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      now: new Date("2026-07-10T04:30:00Z"),
      fetcher: async (input, init) => {
        if (init?.method === "HEAD") {
          calls.push("HEAD");
          return new Response(null, { headers: { "Last-Modified": "Fri, 10 Jul 2026 04:21:00 GMT" } });
        }
        if (String(input).endsWith(".das")) {
          calls.push("DAS");
          return new Response(++attempt === 1 ? dasFixture() :
            dasFixture("202607070000", "SF043", "2026-07-10T04:21:00Z")
              .replace("String date_modified", 'String date_issued "2026-07-10T04:20:00Z"; String date_modified'));
        }
        calls.push("ASCII");
        return new Response(attempt === 1 ? asciiFixture({ waveHs: "4, 5" }) : asciiFixture());
      }
    });
    expect(calls).toEqual(["DAS", "ASCII", "HEAD", "DAS", "ASCII", "HEAD"]);
    expect(outcome.status).toBe("success");
    expect(outcome.rows).toHaveLength(2);
    expect(outcome.rows[0]).toMatchObject({
      significantHeightM: 1.2,
      modelCycleAt: "2026-07-07T00:00:00.000Z",
      sourceIssuedAt: "2026-07-10T04:20:00.000Z",
      sourceUpdatedAt: "2026-07-10T04:21:00.000Z"
    });
  });

  it("brackets the bulk read and rejects a rollover between DAS and the file HEAD", async () => {
    const calls: string[] = [];
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      now: new Date("2026-07-10T08:00:00Z"),
      fetcher: async (input, init) => {
        if (init?.method === "HEAD") {
          calls.push("HEAD");
          return new Response(null, { headers: { "Last-Modified": "Fri, 10 Jul 2026 07:55:58 GMT" } });
        }
        const metadata = String(input).endsWith(".das");
        calls.push(metadata ? "DAS" : "ASCII");
        return new Response(metadata ? dasFixture() : asciiFixture());
      }
    });
    expect(calls).toEqual(["DAS", "ASCII", "HEAD", "DAS", "ASCII", "HEAD"]);
    expect(outcome).toMatchObject({ status: "failure", rows: [] });
    expect(outcome.errors.join(" ")).toContain("date_modified");
  });

  it("preserves verified points when just one update disagrees with its DAS", async () => {
    const outcome = await fetchCdipMopForecastsForSpots(
      [getSpotProfile("obsf-north"), getSpotProfile("obsf-south")],
      {
        now: new Date("2026-07-10T02:00:00Z"),
        fetcher: async (input, init) => String(input).includes("SF015") && init?.method === "HEAD"
          ? new Response(null, { headers: { "Last-Modified": "Thu, 09 Jul 2026 19:55:58 GMT" } })
          : successfulFetcher()(input, init)
      }
    );
    expect(outcome.status).toBe("partial");
    expect(outcome.rows.map((row) => row.modelPointId)).toEqual(["SF043", "SF043"]);
    expect(outcome.metadata.sourceUpdatedAtBySpot).toEqual({ "obsf-north": "2026-07-10T01:55:58.000Z" });
    expect(outcome.errors.join(" ")).toContain("SF015");
  });

  it.each([
    ["other DAS point", dasFixture(undefined, "SF015"), asciiFixture(), "DAS expected"],
    ["other ASCII point", dasFixture(), asciiFixture().replace("SF043", "SF015"), "ASCII expected"],
    ["nowcast", dasFixture(), asciiFixture().replace("_forecast", "_nowcast"), "ASCII expected"],
    ["wrong input", dasFixture().replaceAll("WW3_forecast", "buoy"), asciiFixture(), "DAS expected"],
    ["no file clock", dasFixture().replace("String date_modified", "String date_created"), asciiFixture(), "date_modified"],
    [
      "duplicate site",
      dasFixture().replace("String date_modified", 'String MOP_output_site_definitions "SF043"; String date_modified'),
      asciiFixture(),
      "DAS expected"
    ]
  ])("refuses a mismatched forecast with %s", async (_, das, ascii, message) => {
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      now: new Date("2026-07-10T02:00:00Z"),
      fetcher: async (input) => String(input).endsWith(".das")
        ? new Response(das)
        : new Response(ascii, { headers: { "Last-Modified": "Fri, 10 Jul 2026 01:55:58 GMT" } })
    });
    expect(outcome).toMatchObject({ status: "failure", rows: [] });
    expect(outcome.errors.join(" ")).toContain(message);
  });

  it.each([
    "Fri, 10 Jul 2026 02:00:01 GMT",
    "2026-07-10T01:55:58",
    "Fri, 30 Feb 2026 01:55:58 GMT",
    "invalid"
  ])("does not trust or replace an invalid explicit Last-Modified %s", async (date) => {
    let calls = 0;
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      now: new Date("2026-07-10T02:00:00Z"),
      fetcher: async (input) => {
        calls++;
        return String(input).endsWith(".das")
          ? new Response(dasFixture())
          : new Response(asciiFixture(), { headers: { "Last-Modified": date } });
      }
    });
    expect(calls).toBe(2);
    expect(outcome).toMatchObject({ status: "failure", rows: [], caveats: [{ code: "cdip_mop_source_update_missing" }] });
  });

  it("keeps the runtime series start and offsets as storage keys", async () => {
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("stinson")], {
      fetcher: successfulFetcher(),
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });
    expect(outcome.metadata.modelCycleAtBySpot).toEqual({
      stinson: "2026-07-10T00:00:00.000Z"
    });
    expect(outcome.rows.map((row) => row.leadHour)).toEqual([3, 6]);
  });

  it.each([
    ["normal", "2026-07-01T07:17:00.000Z", "2026-07-08T07:00:00.000Z"],
    ["spring-forward", "2026-03-08T08:17:00.000Z", "2026-03-15T07:00:00.000Z"],
    ["fall-back", "2026-11-01T07:17:00.000Z", "2026-11-08T08:00:00.000Z"]
  ])("keeps the CDIP %s source window through the exact seventh local midnight", async (
    _label,
    nowAt,
    horizonEndAt
  ) => {
    const endMs = Date.parse(horizonEndAt);
    const times = [endMs - 3 * 60 * 60 * 1000, endMs]
      .map((value) => String(Math.floor(value / 1000)))
      .join(", ");
    const cycle = nowAt.replace(/[-:TZ.]/g, "").slice(0, 12);
    const fetcher: SourceFetch = async (input, init) => {
      if (init?.method === "HEAD") {
        return new Response(null, {
          headers: { "Last-Modified": new Date(nowAt).toUTCString() }
        });
      }
      if (String(input).endsWith(".das")) return new Response(dasFixture(cycle, "SF043", nowAt));
      return new Response(asciiFixture({ waveTime: times }));
    };
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      fetcher,
      now: new Date(nowAt),
      horizonHours: Math.ceil((endMs - Date.parse(nowAt)) / (60 * 60 * 1000)),
      horizonEndAt
    });

    expect(outcome.status).toBe("success");
    expect(outcome.metadata.windowEnd).toBe(horizonEndAt);
    expect(outcome.rows.map(({ forecastAt }) => forecastAt)).toEqual([
      new Date(endMs - 3 * 60 * 60 * 1000).toISOString(),
      horizonEndAt
    ]);
  });

  it("fails closed when DAS history omits or ambiguously repeats the series start", async () => {
    const fetcher: SourceFetch = async (input, init) => {
      if (init?.method === "HEAD") {
        return new Response(null, { headers: { "Last-Modified": "Fri, 10 Jul 2026 01:55:58 GMT" } });
      }
      if (String(input).endsWith(".das")) {
        return new Response(
          'Attributes { NC_GLOBAL { String history "Runtime arguments: model -h 240"; } }'
        );
      }
      return new Response(asciiFixture().replace("SF043", "MA122"));
    };
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("stinson")], {
      fetcher,
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });
    expect(outcome.status).toBe("failure");
    expect(outcome.rows).toEqual([]);
    expect(outcome.errors.join(" ")).toContain("exactly one runtime -s");
  });

  it("keeps primary MOP Hs when the experimental diagnostic is out of bounds", async () => {
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("obsf-north")], {
      fetcher: successfulFetcher(asciiFixture({ waveDp: "40, 40" })),
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });

    expect(outcome.status).toBe("success");
    expect(outcome.rows).toHaveLength(2);
    expect(outcome.rows[0]).toMatchObject({
      significantHeightM: 1.2,
      nearshoreHeightM: 1.2,
      experimentalBreakingHeightM: null,
      transformMethod: null
    });
    expect(outcome.caveats).toContainEqual(
      expect.objectContaining({ code: "cdip_mop_breaking_diagnostic_unavailable" })
    );
  });

  it("reports an upstream failure without manufacturing fallback rows", async () => {
    const fetcher: SourceFetch = async () => new Response("unavailable", { status: 503 });
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("stinson")], {
      fetcher,
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });
    expect(outcome.status).toBe("failure");
    expect(outcome.rows).toEqual([]);
    expect(outcome.errors.join(" ")).toContain("HTTP 503");
  });

  it("fails closed when source update metadata is absent", async () => {
    const fetcher: SourceFetch = async (input) =>
      new Response(String(input).endsWith(".das") ? dasFixture(undefined, "MA122") : asciiFixture().replace("SF043", "MA122"));
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("stinson")], {
      fetcher,
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });
    expect(outcome.status).toBe("failure");
    expect(outcome.rows).toEqual([]);
    expect(outcome.caveats).toContainEqual(expect.objectContaining({ code: "cdip_mop_source_update_missing" }));
  });

  it("bounds constrained ASCII payloads before buffering them", async () => {
    const fetcher: SourceFetch = async (input) => String(input).endsWith(".das")
      ? new Response(dasFixture(undefined, "MA122"))
      : new Response(asciiFixture(), {
        headers: {
          "Content-Length": String(64 * 1024 + 1),
          "Last-Modified": "Fri, 10 Jul 2026 01:55:58 GMT"
        }
      });
    const outcome = await fetchCdipMopForecastsForSpots([getSpotProfile("stinson")], {
      fetcher,
      now: new Date("2026-07-10T02:00:00Z"),
      horizonHours: 6
    });
    expect(outcome.status).toBe("failure");
    expect(outcome.rows).toEqual([]);
    expect(outcome.errors.join(" ")).toContain("exceeded 65536 bytes");
  });
});
