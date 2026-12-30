import { getSpotProfile } from "@surf/forecast-core";
import { describe, expect, it } from "vitest";
import { ktToMs, msToKt } from "../wind-units";
import { buildNwsAlertsUrl, fetchNwsContextForSpots } from "./nws";

const spot = getSpotProfile("linda-mar");
const hourlyUrl = "https://api.weather.gov/gridpoints/MTR/79,98/forecast/hourly";

describe("NWS point context", () => {
  it.each([503, 500])("checks and preserves independent alerts after a %i wind failure", async (status) => {
    const urls: string[] = [];
    const outcome = await fetchNwsContextForSpots([spot], {
      fetcher: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("/points/")) return Response.json({ properties: { forecastHourly: hourlyUrl } });
        if (url === hourlyUrl) return new Response(null, { status });
        return Response.json({ features: [
          { properties: { event: "Coastal Flood Warning", headline: "Warning text from NWS", ends: null, expires: "2026-12-21T20:00:00Z" } },
          { properties: { event: "High Surf Advisory", ends: "2026-12-21T22:00:00Z", expires: "2026-12-21T19:00:00Z" } }
        ] });
      }
    });
    expect(urls).toContain(buildNwsAlertsUrl(spot.lat, spot.lon));
    expect(outcome.status).toBe("partial");
    expect(outcome.metadata.alertsFetchSucceededSpotIds).toEqual([spot.id]);
    expect(outcome.rows[0]?.windForecasts).toEqual([]);
    expect(outcome.rows[0]?.hazards).toMatchObject([
      { headline: "Warning text from NWS", expiresAt: null, productExpiresAt: "2026-12-21T20:00:00.000Z" },
      { event: "High Surf Advisory", expiresAt: "2026-12-21T22:00:00.000Z", productExpiresAt: "2026-12-21T19:00:00.000Z" }
    ]);
  });

  it("keeps a valid future warning beside a malformed alert and confines forecast links to NWS", async () => {
    const requests: string[] = [];
    const outcome = await fetchNwsContextForSpots([spot], {
      fetcher: async (input, init) => {
        expect(init?.redirect).toBe("manual");
        const url = String(input);
        requests.push(url);
        if (url.includes("/points/")) return Response.json({ properties: { forecastHourly: "https://example.org/untrusted" } });
        return Response.json({ features: [
          { properties: { event: "Flood", effective: "2026-12-22T02:00Z", ends: "2026-12-21T00:00Z" } },
          { properties: { event: "High Surf Warning", effective: "2026-12-21T00:00Z",
             onset: "2026-12-23T00:00Z", ends: "2026-12-24T00:00Z" } }
        ] });
      }
    });
    expect(requests).toHaveLength(2);
    expect(requests.every(url=>new URL(url).origin==="https://api.weather.gov")).toBe(true);
    expect(outcome.rows[0]).toMatchObject({
      alertsFetchSucceeded: false, windForecasts: [],
      hazards: [{event:"High Surf Warning", onsetAt:"2026-12-23T00:00:00.000Z", effectiveAt:"2026-12-21T00:00:00.000Z"}]
    });
  });

  it("prefers updateTime for wind issue time and flags an incomplete alert set", async () => {
    const outcome = await fetchNwsContextForSpots([spot], {
      fetcher: async (input) => {
        const url = String(input);
        if (url.includes("/points/")) return Response.json({ properties: { forecastHourly: hourlyUrl } });
        if (url.includes("/alerts/")) return Response.json({ features: [{ properties: { event: "Surf" } }, null] });
        return Response.json({ properties: {
          updateTime: "2026-12-21T03:00:00Z",
          updated: "2026-12-21T02:00:00Z",
          generatedAt: "2026-12-21T01:00:00Z",
          periods: [{ startTime: "2026-12-21T04:00:00Z", endTime: "2026-12-21T05:00:00Z", windSpeed: "8 mph", windDirection: "N" }]
        } });
      }
    });
    expect(outcome.rows[0]?.windForecasts[0]).toMatchObject({
      issuedAt: "2026-12-21T03:00:00.000Z", periodEndAt: "2026-12-21T05:00:00.000Z", windDirectionDeg: 0
    });
    expect(outcome.rows[0]?.hazards).toMatchObject([{ event: "Surf" }]);
    expect(outcome.metadata.alertsFetchFailedSpotIds).toEqual([spot.id]);
  });
});

describe("adjacent NWS shoreline zones", () => {
  const ids = ["stinson", "obsf-north", "rodeo-beach", "pescadero", "linda-mar"];
  const spots = ids.map((id) => getSpotProfile(id));
  const feature = (id: string, event: string, ...codes: unknown[]) => ({
    id, properties: { event, geocode: { UGC: codes }, ends: null }
  });
  const point = feature("gale", "Gale Warning", "PZZ545");
  const land = [buildNwsAlertsUrl(37.8997,-122.6435),buildNwsAlertsUrl(37.7817,-122.513),buildNwsAlertsUrl(37.8309,-122.5372),buildNwsAlertsUrl(37.2657,-122.4124)];
  const beach = feature("surf", "Beach Hazards Statement", "CAZ006", "CAZ505");

  async function read(shore: object | number, marine: object | number = { features: [point] }) {
    const requests: string[] = [];
    const outcome = await fetchNwsContextForSpots(spots, {
      fetcher: async (input, init) => {
        const url = String(input);
        requests.push(url);
        if (init?.redirect !== "manual") throw Error("unsafe redirect");
        if (url.includes("/points/")) return Response.json({ properties: { forecastHourly: hourlyUrl } });
        if (url === hourlyUrl) return Response.json({ properties: { periods: [{
          startTime: "2026-12-28T15:00Z", endTime: "2026-12-28T16:00Z", windSpeed: "8 mph"
        }] } });
        const body = land.includes(url) ? shore : marine;
        return typeof body === "number" ? new Response(null, { status: body }) : Response.json(body);
      }
    });
    return { ...outcome, requests };
  }

  it("checks the right county at each new shore and keeps the water point for wind", async () => {
    const additions = ["fort-point", "rockaway", "sharp-park", "princeton-jetty", "mavericks"].map(getSpotProfile);
    const water = additions.map((s) => buildNwsAlertsUrl(s.lat, s.lon));
    const result = await fetchNwsContextForSpots(additions, {
      fetcher: async (input) => {
        const url = String(input);
        if (url.includes("/points/")) return Response.json({ properties: { forecastHourly: hourlyUrl } });
        if (url === hourlyUrl) return Response.json({ properties: { periods: [{
          startTime: "2026-12-28T15:00Z", endTime: "2026-12-28T16:00Z", windSpeed: "8 mph"
        }] } });
        return Response.json({ features: water.includes(url) ? [] : [
          feature("sf", "Flood Watch", "CAC075"), feature("sm", "Flood Watch", "CAC081")
        ] });
      }
    });
    expect(result.status).toBe("success");
    for (const row of result.rows) {
      const sf = row.spotId === "fort-point";
      expect(row.hazards).toMatchObject([{ providerId: sf ? "sf" : "sm", shoreZone: sf ? "CAZ006" : "CAZ509" }]);
      expect(row.windForecasts).toHaveLength(1);
    }
    expect(result.rows).toHaveLength(additions.length);
  });

  it("pairs four marine points with their land references, keeping their wind grids and matching UGCs", async () => {
    const outcome = await read({ features: [
      beach, feature("gale", "Gale Warning", "CAZ006"), feature("rain", "Flood Watch", "CAZ509"),
      feature("elsewhere", "High Wind Watch", "CAZ502")
    ] });
    expect(outcome.status).toBe("success");
    expect(outcome.requests.filter((s) => land.includes(s))).toEqual(land);
    expect(outcome.requests.filter(s=>s.includes("/alerts/active"))).toHaveLength(9);
    expect(outcome.metadata.requestUrls).toContain(outcome.requests[0]);
    expect(outcome.metadata.shoreZones).toEqual({
      "obsf-north": "CAZ006", stinson: "CAZ505", "rodeo-beach": "CAZ505", pescadero: "CAZ509"
    });
    for (const s of spots) expect(outcome.requests).toContain(buildNwsAlertsUrl(s.lat, s.lon));
    expect(outcome.rows.map((r) => r.hazards.map((h) => [h.providerId, h.shoreZone]))).toEqual([
      [["gale", undefined], ["surf", "CAZ505"]],
      [["gale", undefined], ["surf", "CAZ006"]],
      [["gale", undefined], ["surf", "CAZ505"]],
      [["gale", undefined], ["rain", "CAZ509"]],
      [["gale", undefined]]
    ]);
  });

  it.each([503, { }, { features: [null] }, { features: [feature("a", "Watch")] },
    { features: [beach], pagination: { next: "not a complete result" } }])(
    "keeps valid alerts and fails only the affected checks on incomplete shore data (%j)", async (body) => {
      const outcome = await read(body);
      expect(outcome.status).toBe("partial");
      expect(outcome.metadata.alertsFetchSucceededSpotIds).toEqual(["linda-mar"]);
      expect(outcome.metadata.alertsFetchFailedSpotIds).toEqual(ids.slice(0, 4));
      expect(outcome.rows.every((r) => r.hazards[0]?.event === "Gale Warning")).toBe(true);
    }
  );

  it.each(["CAZ006", "CAC075"])("keeps a positive %s match beside a malformed UGC", async (code) => {
    const out = await read({ features: [feature("surf", "High Surf Warning", code, null)] }, { features: [] });
    expect(out.status).toBe("partial");
    expect(out.metadata.alertsFetchFailedSpotIds).toEqual(ids.slice(0, 4));
    expect(out.rows.flatMap((r) => r.hazards)).toMatchObject([
      { spotId: "obsf-north", shoreZone: "CAZ006", event: "High Surf Warning", providerId: "surf" }
    ]);
  });

  it("never treats malformed or unrelated UGCs as a shore match", async () => {
    const out = await read({ features: [
      feature("bad", "High Surf Warning", null, "CAZ006?"),
      feature("other", "Flood Watch", "CAZ502", null)
    ] }, { features: [] });
    expect(out.metadata.alertsFetchFailedSpotIds).toEqual(ids.slice(0, 4));
    expect(out.rows.flatMap((r) => r.hazards)).toEqual([]);
  });

  it("includes county products and keeps distinct idless alerts through a merge", async()=>{
    const watch = feature("","Flash Flood Watch","CAC075");
    const update = { ...watch, properties:{...watch.properties, onset:"2026-12-28T16:00:00Z",headline:"Second"} };
    const out=await read({features:[
      feature("marin","High Wind Watch","CAC041"),watch,update,update,
      feature("san-mateo","High Wind Warning","CAC081")
    ]},{features:[{...watch, properties:{...watch.properties, headline:"First", onset:"2026-12-28T15:00:00Z"}}]});
    expect(out.rows[0]!.hazards.map(h=>h.providerId)).toEqual([undefined,"marin"]);
    expect(out.rows[1]!.hazards.map(h=>h.headline)).toEqual(["First",null,"Second"]);
    expect(out.rows[3]!.hazards.map(h=>h.providerId)).toEqual([undefined,"san-mateo"]);
    expect(out.rows[4]!.hazards).toHaveLength(1);
  });

  it("preserves the shore statement on point failure and valid siblings on a malformed feature", async () => {
    const failed = await read({ features: [beach] }, 503);
    expect(failed.metadata.alertsFetchFailedSpotIds).toEqual(ids);
    expect(failed.rows[0]?.hazards).toMatchObject([{ shoreZone: "CAZ505", providerId: "surf" }]);
    const partial = await read({ features: [feature("broken", "", "CAZ006"), beach] });
    expect(partial.metadata.alertsFetchFailedSpotIds).toEqual(["obsf-north"]);
    expect(partial.rows[1]?.hazards[1]?.event).toBe("Beach Hazards Statement");
  });
});

describe("quantitative NWS hourly wind", () => {
  const qv = (value: unknown, unitCode = "wmoUnit:km_h-1") => ({ unitCode, value });
  const read = async (values: [unknown, unknown][], hourly = true) => {
    const requests: [string, string | null][] = [];
    const outcome = await fetchNwsContextForSpots([spot], {
      fetcher: async (url, init) => {
        requests.push([String(url), new Headers(init?.headers).get("Feature-Flags")]);
        if (String(url).includes("/points/")) {
          return Response.json({ properties: { [hourly ? "forecastHourly" : "forecast"]: hourlyUrl } });
        }
        if (String(url).includes("/alerts/")) return Response.json({ features: [] });
        const time = (i: number) => new Date(Date.UTC(2026, 11, 28, 15 + i)).toISOString();
        return Response.json({ properties: {
          units: "us", updateTime: "2026-12-28T04:06:35Z",
          periods: values.map(([windSpeed, windGust], i) => ({
            startTime: time(i), endTime: time(i + 1), windSpeed, windGust, windDirection: "SSE"
          }))
        } });
      }
    });
    return { requests, outcome, winds: outcome.rows[0]!.windForecasts };
  };

  it("requests the flag only for the hourly product, including real Cowell's speeds and gusts", async () => {
    const { requests, outcome, winds } = await read([
      [qv(12.964), qv(33.336)], [qv(14.816), qv(35.188)], [qv(0), qv(null)],
      [qv(5, "wmoUnit:m_s-1"), qv(12, "wmoUnit:kt")], [qv(10, "wmoUnit:mi_h-1"), null]
    ]);
    expect(requests.filter(([, flag]) => flag)).toEqual([[hourlyUrl, "forecast_wind_speed_qv"]]);
    expect(outcome.status).toBe("success");
    expect(winds[0]).toMatchObject({
      forecastAt: "2026-12-28T15:00:00.000Z", issuedAt: "2026-12-28T04:06:35.000Z",
      windDirectionDeg: 158, sourceUrl: hourlyUrl
    });
    expect(winds.map(w => [w.windSpeedKt, w.gustKt])).toEqual([
      [7, 18], [8, 19], [0, null], [18000 / 1852, 12], [16093.44 / 1852, null]
    ]);
    const legacy = await read([["5 to 10 mph", "15 mph"]], false);
    expect(legacy.requests.every(([, flag]) => !flag)).toBe(true);
    expect(legacy.winds[0]).toMatchObject({ windSpeedKt: 7.5 * 1609.344 / 1852, gustKt: 15 * 1609.344 / 1852 });
  });

  it("keeps the same strict gust limit for text and quantitative mph", async () => {
    const mph = qv(23, "wmoUnit:mi_h-1");
    const legacy = await read([["23 mph", "23 mph"]], false);
    const current = await read([[mph, mph]]);
    for (const speed of ["windSpeedKt", "gustKt"] as const) {
      const knots = legacy.winds[0]![speed];
      expect(knots).toBe(current.winds[0]![speed]);
      expect(msToKt(ktToMs(knots), knots)).toBeLessThan(20);
      expect(knots).toBeGreaterThan(19.98);
    }
  });

  it("preserves strict knot limits through quantitative parsing and SI storage", async () => {
    const { winds } = await read([
      [qv(9.999, "wmoUnit:kt"), qv(10.001, "wmoUnit:kt")],
      [qv(18.518148), qv(18.52)],
      [qv(5.14393, "wmoUnit:m_s-1"), qv(5.144444444444444, "wmoUnit:m_s-1")],
      [qv(11.506643700787402, "wmoUnit:mi_h-1"), qv(11.507794480235425, "wmoUnit:mi_h-1")]
    ]);
    const stored = (kt: number | null) => msToKt(ktToMs(kt), kt);
    expect(winds.map((w) => [stored(w.windSpeedKt), stored(w.gustKt)])).toEqual([
      [9.999, 10.001], [9.999, 10], [9.999, 10], [9.999, 10]
    ]);
  });

  it("keeps missing periods explicit without counting unparseable speeds as success", async () => {
    const invalid = [qv(null), qv("8"), qv(-1), qv(8, "other"), { ...qv(14), minValue: 12 },
      "5", "12 to 9 mph", "12 to -9 mph", "10 mph gusting to 50 mph", "8 km/h", "8 knots"];
    const { outcome, winds } = await read(invalid.map(v => [v, v]));
    expect(outcome.status).toBe("partial");
    expect(outcome.errors[0]).toContain("No valid NWS wind speeds");
    expect(winds).toHaveLength(invalid.length);
    expect(winds.every(w => w.windSpeedKt === null && w.gustKt === null)).toBe(true);
    const mixed = await read([[qv(0), qv(null)], [qv(null), qv(18.52)]]);
    expect(mixed.outcome.status).toBe("partial");
    expect(mixed.winds[1]).toMatchObject({ windSpeedKt: null, gustKt: 10 });
  });
});
