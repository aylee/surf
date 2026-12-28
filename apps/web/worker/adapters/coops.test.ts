import { getSpotProfile } from "@surf/forecast-core";
import { describe, expect, it } from "vitest";
import { fetchCoopsTidePredictionsForSpots } from "./coops";

const station = getSpotProfile("linda-mar");
const predict = (values: [string, string][]) => fetchCoopsTidePredictionsForSpots([station], {
  now: new Date("2026-12-28T15:53Z"),
  horizonHours: 2,
  fetcher: async (url) => Response.json({ predictions: String(url).includes("interval=hilo") ? [] :
    values.map(([t, v]) => ({ t: "2026-12-28 " + t, v })) })
});

describe("CO-OPS phase at the selected instant", () => {
  it("turns with the reference station even when the hourly heights are still lower", async () => {
    const outcome = await predict([
      ["14:54", "2.68"], ["15:00", "2.551"], ["15:06", "2.501"],
      ["15:54", "2.452"], ["16:00", "2.461"], ["16:06", "2.474"],
      ["16:54", "2.702"], ["17:00", "2.766"], ["17:06", "2.85"]
    ]);
    const params = new URL(outcome.metadata.requestUrls[0]!).searchParams;
    expect(params.get("begin_date")).toBe("20261228 14:54");
    expect(params.get("end_date")).toBe("20261228 17:06");
    expect(outcome.rows.map((r) => r.tideTrend)).toEqual(["falling", "rising", "rising"]);
    expect(outcome.rows.map((r) => r.tideFtMllw)).toEqual([2.551, 2.461, 2.766]);
  });
  it("distinguishes ties and reversals from missing six-minute neighbors", async () => {
    const outcome = await predict([
      ["14:54", "1"], ["15:00", "1.01"], ["15:06", "1.01"],
      ["15:54", "-0.12"], ["16:00", "-0.13"], ["16:06", "-0.12"],
      ["16:48", "1.20"], ["17:00", "1.21"], ["17:06", "1.22"]
    ]);
    expect(outcome.rows.map((r) => r.tideTrend)).toEqual(["steady", "steady", "unknown"]);
  });
  it("never invents a center value from blanks, neighboring values or conflicting duplicates", async () => {
    const outcome = await predict([
      ["15:00", " "], ["15:54", "0.01"], ["16:06", "0.03"],
      ["17:00", "0.2"], ["17:00", "0.3"], ["17:00", "0.2"]
    ]);
    expect(outcome.rows).toEqual([]);
    expect(outcome.status).toBe("failure");
  });
});

describe("CO-OPS local high and low predictions", () => {
  const spots = [getSpotProfile("obsf-central"), getSpotProfile("obsf-north"), getSpotProfile("rodeo-beach")];
  function collect(local: () => Response) {
    return fetchCoopsTidePredictionsForSpots(spots, {
      now: new Date("2026-12-28T14:00Z"),
      fetcher: async (url) => {
        const p = new URL(String(url)).searchParams;
        if (p.get("station") === "9414275") return local();
        const predictions = p.get("interval") === "6" ? [{ t: "2026-12-28 15:00", v: "2.55" }] :
          [{ t: "2026-12-28 16:34", v: "2.385", type: "L" }];
        return Response.json({ predictions });
      }
    });
  }

  it("shares local turns across Ocean Beach and keeps Rodeo on its own reference", async () => {
    const result = await collect(() => Response.json({
      predictions: [{ t: "2026-12-28 15:59", v: "2.385", type: "L" }]
    }));
    expect(result.status).toBe("success");
    expect(result.rows.map(r => r.stationId)).toEqual(Array(3).fill("9414290"));
    expect(result.metadata.requestUrls).toHaveLength(3);
    expect(result.metadata.requestUrls.filter(u => u.includes("station=9414275"))).toEqual([
      expect.stringContaining("interval=hilo")
    ]);
    expect(result.events.filter(e => e.stationId === "9414275").map(e => e.spotId))
      .toEqual(["obsf-central", "obsf-north"]);
    expect(result.events.filter(e => e.stationId === "9414290")).toHaveLength(3);
  });

  it("preserves the hourly series and reference turns when local predictions fail", async () => {
    for (const response of [
      new Response(null, { status: 503 }),
      Response.json({ predictions: [] }),
      Response.json({ predictions: [
        null, { t: "2026-12-28 15:59", v: " ", type: "H" },
        { t: "2026-12-28 15:59", v: "1", type: "L" },
        { t: "2026-12-28 15:59", v: "2", type: "L" }
      ] })
    ]) {
      const result = await collect(() => response);
      expect(result.status).toBe("partial");
      expect(result.rows).toHaveLength(3);
      expect(result.events.map(e => e.stationId)).toEqual(Array(3).fill("9414290"));
    }
  });
});
