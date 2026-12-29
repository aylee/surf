import { describe, expect, it, vi } from "vitest";
import { oceanCsv } from "../test/ocean-grid";
import { fetchOceanGrid, parseOceanGrid } from "./ocean-grid";

const start = new Date("2026-12-29T18:00:00Z");
const now = new Date("2026-12-29T23:59:59Z");
const waveCsv = oceanCsv("waves", start);
const windCsv = oceanCsv("wind", start);

describe("ERDDAP Best ocean charts", () => {
  it("requests one bounded 5-day window from the latest six-hour boundary", async () => {
    for (const layer of ["waves", "wind"] as const) {
      const fetcher = vi.fn(async () => new Response(oceanCsv(layer, start, 41)));
      const { grid, url } = await fetchOceanGrid(layer, now, fetcher);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }));
      const dataset = layer === "waves" ? "ww3" : "ncep";
      const [first, second] = layer === "waves" ? ["Thgt", "Tdir"] : ["ugrd10m", "vgrd10m"];
      const bounds = "[(2026-12-29T18:00:00Z):" + (layer === "waves" ? 3 : 1) +
        ":(2027-01-03T18:00:00Z)]" + (layer === "waves" ? "[0]" : "") + "[(34.0):1:(41.0)][(231.0):1:(239.5)]";
      expect(decodeURIComponent(url)).toBe(
        "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/" + dataset + "_global.csv?" +
        first + bounds + "," + second + bounds
      );
      expect(grid.frames).toHaveLength(41);
      expect(grid.frames.at(-1)?.validAt).toBe("2027-01-03T18:00:00.000Z");
      expect(grid.fetchedAt).toBe(now.toISOString());
    }
  });

  it("maps total height to feet north-first, preserving missing peak direction and dry cells", () => {
    const body = waveCsv.replace("41,231,15,300", "41,231,2,NaN")
      .replace("41,231.5,15,301", "41,231.5,NaN,200");
    const { frames } = parseOceanGrid("waves", now, body);
    expect(frames).toHaveLength(17);
    const frame = frames[0]!;
    expect(frame.values).toHaveLength(270);
    expect(frame.values[0]).toBeCloseTo(6.56, 2);
    expect(frame.directions[0]).toBeNull();
    expect(frame.values[1]).toBeNull();
    expect(frame.directions[1]).toBeNull();
    expect(frame.values.at(-1)).toBeCloseTo(3.28, 2);
    expect(frame.directions.at(-1)).toBe(317);
  });

  it("derives true FROM bearings, knots, calm and missing pairs from eastward/northward m/s", () => {
    const body = windCsv.replace("41,231.5,2,0", "41,231.5,0,1")
      .replace("41,232,3,0", "41,232,0,-1")
      .replace("41,232.5,4,0", "41,232.5,-1,0")
      .replace("41,233,5,0", "41,233,0,0")
      .replace("41,233.5,6,0", "41,233.5,1,NaN")
      .replace("41,234,7,0", "41,234,-9.99e+8,1");
    const frame = parseOceanGrid("wind", now, body).frames[0]!;
    expect(frame.directions.slice(0, 7)).toEqual([270, 180, 0, 90, null, null, null]);
    expect(frame.values[0]).toBeCloseTo(1.94, 2);
    expect(frame.values.slice(4, 7)).toEqual([0, null, null]);
    expect(frame.values[18]).toBeCloseTo(2.75, 2);
    expect(frame.directions[18]).toBe(315);
  });

  it("rejects unit drift, malformed values, truncation, shifted or duplicated cells and bad dates", () => {
    for (const invalid of [
      waveCsv.replace("meters", "feet"),
      waveCsv.replace("Thgt", "shgt"),
      waveCsv.replace("34,231,1,300", "34,231,61,300"),
      waveCsv.replace("34,231,1,300", "34,231,-1,300"),
      waveCsv.replace("34,231,1,300", "34,231,1,361"),
      waveCsv.replace("34,231,1,300", "34,231,,300"),
      waveCsv.replace("34,231,1,300", "34,231,abc,300"),
      waveCsv.replace("34,231,1,300", "34,231.5,1,300"),
      waveCsv.replace("34,231,1,300", "34,231.1,1,300"),
      waveCsv.replace("Z,0,34", "Z,1,34"),
      waveCsv.replace("18:00:00Z", "19:00:00Z"),
      waveCsv.slice(0, waveCsv.lastIndexOf("\n", waveCsv.length - 2)),
      oceanCsv("waves", start, 16),
      oceanCsv("waves", new Date("2026-12-29T12:00:00Z")),
      oceanCsv("waves", start, 42),
      waveCsv.replaceAll(/,\d+,3\d\d\n/g, ",NaN,NaN\n")
    ]) expect(() => parseOceanGrid("waves", now, invalid)).toThrow();
  });

  it("uses a shorter bounded range on a lagging horizon and never follows redirects", async () => {
    const fetcher = vi.fn(async () => new Response(oceanCsv("waves", start, 33)))
      .mockResolvedValueOnce(new Response("out of range", { status: 404 }));
    const { grid, url } = await fetchOceanGrid("waves", now, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(grid.frames).toHaveLength(33);
    expect(url).toContain("2027-01-02T18:00:00Z");
    const redirect = vi.fn(async () => Response.redirect("https://example.invalid"));
    await expect(fetchOceanGrid("wind", now, redirect)).rejects.toThrow();
    expect(redirect).toHaveBeenCalledOnce();
  });

  it("rejects failed and oversized provider responses, including missing Content-Length", async () => {
    for (const response of [
      new Response(waveCsv, { status: 503 }),
      new Response(waveCsv, { headers: { "Content-Length": "2000000" } }),
      new Response("x".repeat(2_000_000))
    ]) await expect(fetchOceanGrid("waves", now, async () => response)).rejects.toThrow();
  });
});
