import { describe, expect, it, vi } from "vitest";
import { swellFreshness } from "@surf/contracts";
import { bulletin } from "../test/gfs-wave";
import { bulletinUrl, fetchBulletin, GFS_POINTS, parseBulletin } from "./gfs-wave";

const point = GFS_POINTS[0];
const issue = "2026-12-29T12:00:00.000Z";
const text = bulletin(point, issue);

describe("GFS-Wave station partitions", () => {
  it("keeps one unstarred partition intact through UTC month and year rollover", () => {
    const rows = parseBulletin(bulletin(point, issue, (i) => {
      if (i === 0) return ["* 3.50 6.0 70", "0.90 19.8 65", "1.80 14.5 77"];
      if (i === 1) return ["* 1.50 8.8 270"];
      if (i === 2) return [];
      return ["1.00 8.5 " + ([0, 90, 180, 270, 360][i % 5] ?? 0)];
    }), point, issue);
    expect(rows).toHaveLength(385);
    // NOAA classic 77° TO corresponds to a compact bulletin of 257° FROM.
    expect(rows[0]).toEqual({ heightFt: 1.8 / 0.3048, periodSec: 14.5, directionDeg: 257 });
    expect(rows.slice(1, 3)).toEqual([null, null]);
    expect(rows.slice(-5).map((row) => row?.directionDeg)).toEqual([180, 270, 0, 90, 180]);
  });

  it("checks the declared count even with six displayed partitions and an overflow field", () => {
    const overflow = bulletin(point, issue, () => Array<string>(6).fill("0.45 9.5 0"))
      .replace("4.80  6   |", "4.80  7 1 |");
    expect(parseBulletin(overflow, point, issue)[0]?.directionDeg).toBe(180);
    expect(() => parseBulletin(overflow.replace("7 1 |", "7 2 |"), point, issue)).toThrow();
  });

  it("rejects another station, cycle, order, unit, missing column or damaged partition", () => {
    for (const bad of [
      text.replace("46026", "46012"), text.replace("37.75N", "37.77N"),
      text.replace("12 UTC", "06 UTC"), text.replace("29 13 |", "29 12 |"),
      text.replace("(s)", "(m)"), text.replace("1.80 14.5 77", ""),
      text.replace("14.5", " NaN"), text.replace("14.5 77", "14.5 361"),
      text.replace("1.80", "5.00"), text.replace("1.80", "0.00"),
      text.replace("14.5", "0.0"), text.replace("1.80", "**1.80"),
      text.split("\n").filter((_, index) => index !== 72).join("\n"),
      text.replace("probable.", "unlikely."), text.slice(0, -2)
    ]) expect(() => parseBulletin(bad, point, issue)).toThrow();
  });

  it("uses a fixed NOAA host, rejects redirects and bounds declared and streaming bytes", async () => {
    const request = vi.fn(async () => new Response(text));
    expect((await fetchBulletin(point, issue, request))?.samples).toHaveLength(385);
    expect(request).toHaveBeenCalledWith(
      "https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod/gfs.20261229/12/wave/station/bulls.t12z/gfswave.46026.bull",
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) })
    );
    expect(bulletinUrl(point, "2027-01-01T00:00:00.000Z")).toContain("20270101/00/wave/station/bulls.t00z");
    expect(await fetchBulletin(point, issue, async () => new Response(null, { status: 404 }))).toBeNull();
    expect(await fetchBulletin(point, issue, async () =>
      new Response("<title>Request for Future Data</title>", { status: 403 }))).toBeNull();
    for (const response of [
      new Response("Forbidden", { status: 403 }),
      Response.redirect("https://example.org"), new Response(text, { status: 206 }),
      new Response(text, { headers: { "Content-Length": "65537" } }),
      new Response(text + " ".repeat(65537))
    ]) await expect(fetchBulletin(point, issue, async () => response)).rejects.toThrow();
  });

  it("ages from model issue including the exact 18 and 36 hour boundaries", () => {
    const age = (hours: number) => swellFreshness(issue, new Date(Date.parse(issue) + hours * 3_600_000));
    expect([-1, 0, 18, 18.01, 36, 36.01, NaN].map(age))
      .toEqual(["expired", "fresh", "fresh", "late", "late", "expired", "expired"]);
  });
});
