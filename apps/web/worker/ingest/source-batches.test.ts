import { describe, expect, it } from "vitest";
import {
  getOperationalObservedWaveSources,
  NORCAL_SPOTS
} from "@surf/forecast-core";
import {
  buildCoopsTideEventsUrl,
  buildCoopsTidePredictionsUrl,
  fetchCoopsTidePredictionsForSpots
} from "../adapters/coops";
import { fetchCdipMopForecastsForSpots } from "../adapters/cdip-mop";
import { buildNdbcRealtimeUrl, fetchNdbcRealtimeObservationsForStations } from "../adapters/ndbc";
import {
  buildNwsAlertsUrl,
  buildNwsPointUrl,
  fetchNwsContextForSpots
} from "../adapters/nws";
import { fetchNwsGridWaveForSpots } from "../adapters/nws-grid-wave";
import type { AdapterOutcome } from "../adapters/types";
import { normalizeIngestMessage, providerWindowStart, sourceProviderHorizon } from "./coordinator";
import { persistRawArtifacts } from "./raw-artifacts";
import { recordSourceRun } from "./source-runs";
import {
  canonicalSourceBatchSpotIds,
  NORCAL_SOURCE_BATCHES,
  SOURCE_BATCH_MAX_SPOTS,
  SOURCE_BATCH_SCHEMA_VERSION,
  sourceBatchKey,
  sourceBatchRunSuffix
} from "./source-batches";
import type { CaptureBuffer } from "./types";

const NOW = new Date("2026-08-03T01:02:03.456Z");
const HORIZON_HOURS = 168;

type ProviderRequest = Readonly<{ method: string; url: string }>;

function requestLabel(request: ProviderRequest): string {
  return `${request.method} ${request.url}`;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function countingWorstCaseFetcher(requests: ProviderRequest[], rejectSpectra = false): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push({ method, url });
    const parsed = new URL(url);

    if (parsed.hostname === "api.weather.gov" && parsed.pathname.startsWith("/points/")) {
      return Response.json({
        properties: {
          forecastHourly: `https://api.weather.gov/gridpoints/MTR/85,105/forecast/hourly?from=${parsed.pathname}`
        }
      });
    }
    if (parsed.hostname === "api.weather.gov" && parsed.pathname.endsWith("/forecast/hourly")) {
      return Response.json({ properties: { periods: [] } });
    }
    if (parsed.hostname === "api.weather.gov" && parsed.pathname === "/alerts/active") {
      return Response.json({ features: [] });
    }
    if (parsed.hostname.endsWith("cdip.ucsd.edu")) {
      if (rejectSpectra && url.includes("waveEnergyDensity")) return new Response(null, { status: 400 });
      const point = parsed.pathname.match(/(\w{5})_forecast/)![1]!;
      const modified = new Date("2026-08-03T00:50:00Z");
      const body =
        method === "HEAD"
          ? null
          : parsed.pathname.endsWith(".das")
            ? `Attributes { NC_GLOBAL { String history "Runtime arguments: model -s 202608030000";
                String MOP_output_site_definitions "${point}"; String MOP_initialization_file "WW3_forecast.INPUT";
                String date_modified "${modified.toISOString()}"; } }`
            : `Dataset {\n} cdip/model/MOP_alongshore/${point}_forecast.nc;\n` +
              `waveTime[1]\n${Date.parse("2026-08-03T03:00:00Z") / 1000}\n\n` +
              "waveHs[1]\n1.2\n\nwaveTp[1]\n10\n\nwaveDp[1]\n270\n\nwaveDm[1]\n270";
      return new Response(body, {
        status: 200,
        headers: method === "HEAD" ? { "Last-Modified": modified.toUTCString() } : { "content-type": "text/plain" }
      });
    }

    return new Response("upstream unavailable", { status: 500 });
  }) as typeof fetch;
}

function expectedRequestsForBatch(
  spots: (typeof NORCAL_SPOTS)[number][],
  end: Date
): ProviderRequest[] {
  const tideStations = [
    ...new Set(spots.map(({ sourceMap }) => sourceMap.coopsTide.stationId))
  ].sort();
  const operationalStations = [
    ...new Set(
      spots.flatMap((spot) =>
        getOperationalObservedWaveSources(spot).map(({ stationId }) => stationId)
      )
    )
  ].sort();

  const land = new Map([
    ["obsf-north", buildNwsAlertsUrl(37.7817, -122.5130)],
    ["stinson", buildNwsAlertsUrl(37.8997, -122.6435)],
    ["rodeo-beach", buildNwsAlertsUrl(37.8309, -122.5372)],
    ["pescadero", buildNwsAlertsUrl(37.2657, -122.4124)],
    ["fort-point", buildNwsAlertsUrl(37.8105, -122.4777)],
    ["rockaway", buildNwsAlertsUrl(37.6111, -122.4956)],
    ["sharp-park", buildNwsAlertsUrl(37.6331, -122.4939)],
    ["princeton-jetty", buildNwsAlertsUrl(37.5007, -122.4712)],
    ["mavericks", buildNwsAlertsUrl(37.4967, -122.4981)]
  ]);
  return [
    ...spots.flatMap(({id})=>land.has(id)?[{method:"GET",url:land.get(id)!}]:[]),
    ...[...new Set(spots.flatMap(({ id }) => {
      if (id.startsWith("obsf-")) return ["9414275"];
      if (["steamer-lane", "pleasure-point", "cowells", "jacks"].includes(id)) return ["9413745"];
      return [];
    }))].map((stationId) => ({ method: "GET", url: buildCoopsTideEventsUrl(stationId, NOW, end) })),
    ...tideStations.flatMap((stationId) => [
      { method: "GET", url: buildCoopsTidePredictionsUrl(stationId, NOW, end) },
      { method: "GET", url: buildCoopsTideEventsUrl(stationId, NOW, end) }
    ]),
    ...spots.flatMap((spot) => {
      const pointUrl = buildNwsPointUrl(spot.lat, spot.lon);
      return [
        { method: "GET", url: pointUrl },
        { method: "GET", url: `https://api.weather.gov/gridpoints/MTR/85,105/forecast/hourly?from=${new URL(pointUrl).pathname}` },
        { method: "GET", url: buildNwsAlertsUrl(spot.lat, spot.lon) }
      ];
    }),
    ...spots.filter((spot) => spot.id !== "fort-point").map((spot) => ({
      method: "GET",
      url: spot.sourceMap.nwsWaveGrid.forecastGridData
    })),
    ...spots.flatMap((spot) => {
      const point = spot.sourceMap.cdipMop.modelPoint;
      return point
        ? [
            { method: "GET", url: point.forecastAsciiUrl +
              ",metaWaterDepth,waveFrequency,waveBandwidth,waveFrequencyFlagPrimary,waveFrequencyFlagSecondary" +
              ",waveFlagPrimary,waveFlagSecondary,waveEnergyDensity,waveModelBinInputCoverage" },
            { method: "GET", url: point.forecastDasUrl },
            { method: "HEAD", url: point.forecastFileUrl }
          ]
        : [];
    }),
    ...operationalStations.map((stationId) => ({
      method: "GET",
      url: buildNdbcRealtimeUrl(stationId)
    }))
  ];
}

describe("configured source batches", () => {
  it("partitions the checked-in NorCal catalog exactly once into canonical stable batches", () => {
    const allBatchSpotIds = NORCAL_SOURCE_BATCHES.flatMap(({ spotIds }) => spotIds);

    expect(NORCAL_SOURCE_BATCHES.map(({ batchKey }) => batchKey)).toEqual([
      "spots.linda-mar.obsf-central.obsf-north.obsf-south",
      "spots.bolinas.rodeo-beach.steamer-lane.stinson",
      "spots.cowells.jacks.pleasure-point",
      "spots.montara.pescadero.poplar-beach",
      "spots.fort-point.rockaway.sharp-park",
      "spots.mavericks.princeton-jetty"
    ]);
    expect(new Set(allBatchSpotIds).size).toBe(NORCAL_SPOTS.length);
    expect([...allBatchSpotIds].sort()).toEqual(NORCAL_SPOTS.map(({ id }) => id).sort());
    for (const { batchKey, spotIds } of NORCAL_SOURCE_BATCHES) {
      expect(spotIds.length).toBeGreaterThan(0);
      expect(spotIds.length).toBeLessThanOrEqual(SOURCE_BATCH_MAX_SPOTS);
      expect(spotIds).toEqual([...spotIds].sort());
      expect(new Set(spotIds).size).toBe(spotIds.length);
      expect(batchKey).toBe(sourceBatchKey(spotIds));
      expect(sourceBatchRunSuffix("root-id", batchKey)).toBe(`root-id.${batchKey}`);
    }
  });

  it("normalizes reordered versioned messages and rejects ambiguous batch identities", () => {
    const configured = NORCAL_SOURCE_BATCHES[0]!;
    const base = {
      job: "source-batch",
      schemaVersion: SOURCE_BATCH_SCHEMA_VERSION,
      kind: "scheduled-ingest",
      ingestId: "ingest-123",
      batchKey: configured.batchKey,
      spotIds: [...configured.spotIds].reverse(),
      requestedAt: NOW.toISOString(),
      forecastGeneratedAt: NOW.toISOString(),
      region: "norcal"
    };

    for (const { spotIds, batchKey } of NORCAL_SOURCE_BATCHES) {
      const reordered = { ...base, batchKey, spotIds: [...spotIds].reverse() };
      expect(normalizeIngestMessage(reordered, "norcal")).toEqual({ ...base, batchKey, spotIds });
    }
    expect(() =>
      normalizeIngestMessage({ ...base, spotIds: [configured.spotIds[0], configured.spotIds[0]] }, "norcal")
    ).toThrow(/invalid spot IDs/i);
    expect(() =>
      normalizeIngestMessage({ ...base, spotIds: NORCAL_SPOTS.slice(0, 5).map(({ id }) => id) }, "norcal")
    ).toThrow(/invalid spot IDs/i);
    expect(() =>
      normalizeIngestMessage({ ...base, spotIds: ["not-a-spot"] }, "norcal")
    ).toThrow(/invalid spot IDs/i);
    expect(() =>
      normalizeIngestMessage({ ...base, batchKey: "spots.wrong" }, "norcal")
    ).toThrow(/mismatched batch key/i);
    const mixed = ["fort-point", "mavericks"];
    expect(() =>
      normalizeIngestMessage({ ...base, spotIds: mixed, batchKey: sourceBatchKey(mixed) }, "norcal")
    ).toThrow(/configured batch/i);
    const subset = [configured.spotIds[0]!];
    expect(() =>
      normalizeIngestMessage(
        { ...base, spotIds: subset, batchKey: sourceBatchKey(subset) },
        "norcal"
      )
    ).toThrow(/configured batch/i);
    expect(() =>
      normalizeIngestMessage({ ...base, schemaVersion: 2 }, "norcal")
    ).toThrow(/invalid/i);
    expect(canonicalSourceBatchSpotIds([...configured.spotIds].reverse())).toEqual(
      configured.spotIds
    );
  });

  it("reuses source-run and raw-artifact identities for reordered batch redelivery", async () => {
    const configured = NORCAL_SOURCE_BATCHES[0]!;
    const firstSuffix = sourceBatchRunSuffix(
      "ingest-123",
      sourceBatchKey(configured.spotIds)
    );
    const replaySuffix = sourceBatchRunSuffix(
      "ingest-123",
      sourceBatchKey([...configured.spotIds].reverse())
    );
    expect(replaySuffix).toBe(firstSuffix);

    const sourceRunWrites: unknown[][] = [];
    const sourceRunDb = {
      prepare() {
        return {
          bind(...values: unknown[]) {
            sourceRunWrites.push(values);
            return { run: async () => ({ success: true }) };
          }
        };
      }
    } as unknown as D1Database;
    const outcome: AdapterOutcome<never> = {
      sourceId: "ndbc:realtime2-standard-meteorological",
      provider: "test",
      capabilities: [],
      status: "success",
      rows: [],
      caveats: [],
      errors: [],
      fetchedAt: NOW.toISOString(),
      metadata: {}
    };
    const sourceRunOptions = {
      startedAt: NOW.toISOString(),
      completedAt: NOW.toISOString(),
      idSuffix: firstSuffix
    };
    const firstRun = await recordSourceRun(sourceRunDb, outcome, sourceRunOptions);
    const replayRun = await recordSourceRun(sourceRunDb, outcome, {
      ...sourceRunOptions,
      idSuffix: replaySuffix
    });

    expect(replayRun.id).toBe(firstRun.id);
    expect(JSON.parse(String(sourceRunWrites[1]?.[0]))).toEqual(
      JSON.parse(String(sourceRunWrites[0]?.[0]))
    );

    const artifactWrites: unknown[][] = [];
    const artifactDb = {
      prepare() {
        return {
          bind(...values: unknown[]) {
            artifactWrites.push(values);
            return { run: async () => ({ success: true }) };
          }
        };
      }
    } as unknown as D1Database;
    const objectKeys: string[] = [];
    const bucket = {
      put: async (key: string) => {
        objectKeys.push(key);
        return {};
      }
    } as unknown as R2Bucket;
    const captures: CaptureBuffer = {
      items: [
        {
          requestUrl: "https://provider.test/z-source",
          contentType: "application/json",
          capturedAt: NOW.toISOString(),
          body: new Uint8Array([1, 2, 3]).buffer
        },
        {
          requestUrl: "https://provider.test/a-source",
          contentType: "text/plain",
          capturedAt: NOW.toISOString(),
          body: new Uint8Array([4, 5, 6]).buffer
        }
      ],
      errors: []
    };

    await persistRawArtifacts(
      bucket,
      artifactDb,
      firstRun,
      captures,
      firstSuffix,
      NOW.toISOString()
    );
    await persistRawArtifacts(
      bucket,
      artifactDb,
      replayRun,
      { ...captures, items: [...captures.items].reverse() },
      replaySuffix,
      new Date(NOW.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString()
    );

    expect(objectKeys.slice(2)).toEqual(objectKeys.slice(0, 2));
    expect(new Set(objectKeys).size).toBe(2);
    const artifactIdentity = (write: unknown[] | undefined) =>
      JSON.parse(String(write?.[5])).map(
        ({ id, r2Key, requestUrl }: { id: string; r2Key: string; requestUrl: string }) =>
          ({ id, r2Key, requestUrl })
      );
    expect(artifactIdentity(artifactWrites[1])).toEqual(artifactIdentity(artifactWrites[0]));
    expect(artifactIdentity(artifactWrites[0]).map(({ requestUrl }: { requestUrl: string }) => requestUrl))
      .toEqual([
        "https://provider.test/a-source",
        "https://provider.test/z-source"
      ]);
  });

  it.each([
    ["2026-12-28T07:16:00Z", "2026-12-27T08:00:00.000Z"],
    ["2026-03-09T06:59:00Z", "2026-03-08T08:00:00.000Z"],
    ["2026-11-02T07:37:00Z", "2026-11-01T07:00:00.000Z"]
  ])("starts a local manual replay at Pacific midnight at %s", (at, midnight) => {
    const now = new Date(at);
    const zone = "America/Los_Angeles";
    expect(providerWindowStart(now, zone, "local", "manual-ingest").toISOString()).toBe(midnight);
    expect(providerWindowStart(now, zone, "local", "scheduled-ingest")).toBe(now);
    expect(providerWindowStart(now, zone, "production", "manual-ingest")).toBe(now);
  });

  it.each([
    ["normal", "2026-07-01T07:17:00.000Z", "2026-07-08T07:00:00.000Z", 168],
    ["spring-forward", "2026-03-08T08:17:00.000Z", "2026-03-15T07:00:00.000Z", 167],
    ["fall-back", "2026-11-01T07:17:00.000Z", "2026-11-08T08:00:00.000Z", 169]
  ])(
    "fetches CO-OPS through the exact seventh local-date boundary during %s",
    async (_label, nowAt, expectedEndAt, expectedHours) => {
      const spot = NORCAL_SPOTS.find(({ id }) => id === "obsf-central")!;
      const horizon = sourceProviderHorizon(new Date(nowAt), [spot]);
      const outcome = await fetchCoopsTidePredictionsForSpots([spot], {
        now: new Date(nowAt),
        horizonHours: horizon.hours,
        horizonEndAt: horizon.endAt,
        fetcher: async () => Response.json({
          predictions: [{ t: nowAt.slice(0, 10) + " 12:00", v: "1.2", type: "H" }]
        })
      });

      expect(horizon).toEqual({ endAt: expectedEndAt, hours: expectedHours });
      expect(outcome.metadata.windowEnd).toBe(expectedEndAt);
      expect(outcome.metadata.requestUrls).toHaveLength(3);
      for (const url of outcome.metadata.requestUrls) {
        const params = new URL(url).searchParams;
        const padded = params.get("interval") === "6";
        const date = expectedEndAt.replace(/[-:T]/g, "").slice(0, 8);
        expect(params.get("end_date")).toBe(date + " " + expectedEndAt.slice(11, 14) + (padded ? "06" : "00"));
      }
    }
  );

  it.each([false, true])("keeps each five-provider attempt under the request ceiling (spectral fallback %s)", async (fallback) => {
    const totals: number[] = [];

    for (const batch of NORCAL_SOURCE_BATCHES) {
      const spots = batch.spotIds.map((spotId) =>
        NORCAL_SPOTS.find(({ id }) => id === spotId)!
      );
      const stationIds = [
        ...new Set(
          spots.flatMap((spot) =>
            getOperationalObservedWaveSources(spot).map(({ stationId }) => stationId)
          )
        )
      ];
      const requests: ProviderRequest[] = [];
      const fetcher = countingWorstCaseFetcher(requests, fallback);
      const horizon = sourceProviderHorizon(NOW, spots);

      await fetchCoopsTidePredictionsForSpots(spots, {
        fetcher,
        now: NOW,
        horizonHours: horizon.hours,
        horizonEndAt: horizon.endAt
      });
      await fetchNwsContextForSpots(spots, { fetcher });
      await fetchNwsGridWaveForSpots(spots, {
        fetcher,
        now: NOW,
        horizonHours: HORIZON_HOURS,
        horizonEndAt: horizon.endAt
      });
      const cdip = await fetchCdipMopForecastsForSpots(spots, {
        fetcher,
        now: NOW,
        horizonHours: horizon.hours,
        horizonEndAt: horizon.endAt
      });
      expect(cdip.status, cdip.errors.join(", ")).toBe("success");
      await fetchNdbcRealtimeObservationsForStations(stationIds, { fetcher, now: NOW });

      const expected = expectedRequestsForBatch(spots, new Date(horizon.endAt));
      if (fallback) {
        for (const { sourceMap } of spots) {
          const point = sourceMap.cdipMop.modelPoint;
          if (point) expected.push(
            { method: "GET", url: point.forecastDasUrl },
            { method: "GET", url: point.forecastAsciiUrl }
          );
        }
      }
      expect(requests.map(requestLabel).sort(), batch.batchKey).toEqual(
        expected.map(requestLabel).sort()
      );
      expect(requests.length, batch.batchKey).toBeLessThan(50);
      totals.push(requests.length);
    }

    expect(totals).toEqual(fallback ? [46, 45, 32, 32, 37, 24] : [38, 39, 26, 26, 31, 20]);
  });
});
