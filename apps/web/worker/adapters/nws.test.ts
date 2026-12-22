import { getSpotProfile } from "@surf/forecast-core";
import { describe, expect, it } from "vitest";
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

  it("prefers updateTime for wind issue time and rejects a malformed alert set", async () => {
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
    expect(outcome.rows[0]?.hazards).toEqual([]);
    expect(outcome.metadata.alertsFetchFailedSpotIds).toEqual([spot.id]);
  });
});
