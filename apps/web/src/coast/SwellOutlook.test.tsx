// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type SwellOutlook } from "@surf/contracts";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { SurfApp } from "./SurfApp";
import { hoursOf, readSelection } from "./model";

const spotId = "obsf-north";
const today = "2026-12-29";
const now = new Date("2026-12-29T21:00Z");
const sourceUrl =
  "https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod/gfs.20261229/12/wave/station/bulls.t12z/gfswave.46026.bull";
function forecast(first = today): SwellOutlook {
  const iso = (hours: number) =>
    new Date(Date.parse(first + "T12:00Z") + hours * 3_600_000).toISOString();
  return {
    spotId,
    stationId: "46026",
    stationName: "San Francisco",
    source: "NOAA GFS-Wave",
    sourceUrl,
    issuedAt: iso(0),
    fetchedAt: iso(4),
    validFrom: iso(0),
    validThrough: iso(384),
    freshness: "fresh",
    timezone: "America/Los_Angeles",
    days: Array.from({ length: 16 }, (_, i) => ({
      date: iso(i * 24).slice(0, 10),
      expectedSamples: 24,
      samples: i === 0 ? 20 : i === 14 ? 0 : 24,
      swellSamples: i === 1 || i === 14 ? 0 : 12,
      peak:
        i === 1 || i === 14
          ? null
          : {
              at: iso(i * 24 + 5),
              heightFt: i === 0 ? 0.4 : 6.6,
              periodSec: 15.7,
              directionDeg: 307,
            },
    })),
  };
}

function open(read: () => Response, date = "") {
  const get = vi.fn(read);
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/spots")
      return Response.json({ spots: NORCAL_SPOTS.slice(0, 2), sourceNote: "Test" });
    if (path === "/api/swell-outlook/" + spotId) return get();
    if (path.startsWith("/api/coast?date=")) {
      const d = path.split("=")[1]!;
      const start = hoursOf(d)[0]!;
      // Offshore model data can still be available when the spot forecast is empty.
      return Response.json({
        date: d,
        timezone: "America/Los_Angeles",
        spots: [],
        interval: "1h",
        startAt: new Date(start).toISOString(),
        endAt: new Date(start + 86400000).toISOString(),
      });
    }
    return new Response(null, { status: 503 });
  });
  history.replaceState(null, "", "/?spot=" + spotId + "&view=graph" + (date && "&outlook=" + date));
  render(<SurfApp />);
  return get;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(now);
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

it("only accepts one valid calendar date on a forecast view", () => {
  for (const query of [
    "?outlook=2026-12-32",
    "?outlook=2026-12-29&outlook=2026-12-30",
    "?view=compare&outlook=2026-12-29",
    "?view=map&outlook=2026-12-29",
  ]) expect(readSelection(query, now).outlook).toBeUndefined();
  expect(readSelection("?view=graph&swell=1&outlook=2026-12-29", now)).toMatchObject({
    outlook: today,
    swell: true,
    date: today,
  });
});

it("opens the last offshore day from MCP without moving the break clock and shares the day", async () => {
  const read = open(() => Response.json(forecast()), "2027-01-13");
  const region = within(await screen.findByRole("region", { name: "Offshore swell outlook" }));
  const buttons = region.getAllByRole("button");
  expect(buttons).toHaveLength(16);
  expect(buttons[15]?.getAttribute("aria-pressed")).toBe("true");
  expect(region.getByText("7 ft at 16 s from NW")).toBeTruthy();
  expect(region.getByRole("link").getAttribute("href")).toBe(sourceUrl);
  expect(readSelection(location.search, now)).toMatchObject({
    date: today,
    at: +now,
    outlook: "2027-01-13",
  });
  fireEvent.keyDown(buttons[15]!, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(buttons[14]);
  expect(region.getByText("No model samples")).toBeTruthy();
  fireEvent.keyDown(buttons[14]!, { key: "Home" });
  expect(region.getByText("<1 ft at 16 s from NW")).toBeTruthy();
  expect(region.getByText(/Partial · 20 of 24 hours/)).toBeTruthy();
  fireEvent.click(buttons[1]!);
  expect(region.getByText("No separate swell reported")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Table" }));
  expect(readSelection(location.search, now)).toMatchObject({
    view: "table",
    at: +now,
    outlook: "2026-12-30",
  });
  expect(read).toHaveBeenCalledTimes(1);

  const writeText = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  fireEvent.click(screen.getByRole("button", { name: /Share an illustrated/ }));
  expect(screen.getByText(/opens the offshore swell outlook for Wed, Dec 30/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Copy forecast link" }));
  await screen.findByText("Copied");
  expect(new URL(writeText.mock.calls[0]![0]).searchParams.get("outlook")).toBe("2026-12-30");
});

it("loads only on demand, retries, rejects mismatches and ages by issue", async () => {
  const data = forecast();
  const read = open(() => new Response(null, { status: 503 }));
  const toggle = await screen.findByRole("button", { name: "16-day swell" });
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  for (const change of [
    { spotId: "bolinas" },
    { days: [] },
    { days: [{ ...data.days[0], peak: data.days[2]!.peak }, ...data.days.slice(1)] },
    { sourceUrl: "https://example.org/" },
    { issuedAt: "2026-12-28T00:00:00Z" },
  ]) {
    read.mockImplementation(() => Response.json({ ...data, ...change }));
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await screen.findByText(/Offshore swell unavailable/);
  }
  read.mockImplementation(() => Response.json({ ...data, issuedAt: "2026-12-28T18:00:00Z" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByText(/Late update/);
  expect(read).toHaveBeenCalledTimes(7);
  fireEvent.click(toggle);
  expect(screen.queryByText(/Late update/)).toBeNull();
  expect(readSelection(location.search, now).outlook).toBeUndefined();
});

it("keeps the same valid run visible on refresh failure and clears the warning on retry", async () => {
  const read = open(() => Response.json(forecast()), "2027-01-13");
  const region = within(await screen.findByRole("region", { name: "Offshore swell outlook" }));
  read.mockImplementation(() => new Response(null, { status: 503 }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh forecasts" }));
  await region.findByText(/Showing the previous outlook/);
  expect(region.getByText("7 ft at 16 s from NW")).toBeTruthy();
  read.mockImplementation(() => Response.json(forecast()));
  fireEvent.click(region.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(region.queryByText(/Showing the previous outlook/)).toBeNull());
  expect(read).toHaveBeenCalledTimes(3);
  read.mockImplementation(() => new Response(null, { status: 503 }));
  vi.setSystemTime(new Date("2026-12-30T08:05Z"));
  act(() => vi.advanceTimersByTime(60000));
  await screen.findByText(/Offshore swell unavailable/);
  expect(screen.queryByText("7 ft at 16 s from NW")).toBeNull();
});

it("refreshes at Pacific midnight and identifies a date that rolled off", async () => {
  vi.setSystemTime(new Date("2026-12-30T07:59:50Z"));
  const read = open(() => Response.json(forecast()), today);
  await screen.findByText("Tue, Dec 29");
  const tomorrow = "2026-12-30";
  // The next 12Z issue is still in the future at midnight PST.
  const next = forecast(tomorrow);
  next.issuedAt = next.validFrom = "2026-12-30T00:00:00Z";
  next.fetchedAt = "2026-12-30T04:00:00Z";
  next.validThrough = "2027-01-15T00:00:00Z";
  next.days.at(-1)!.samples = 16;
  read.mockImplementation(() => Response.json(next));
  act(() => vi.advanceTimersByTime(60000));
  await screen.findByText(/is outside this outlook/);
  expect(read).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Show today" }));
  fireEvent(window, new Event("pagehide")); // Flush a coalesced history write.
  expect(readSelection(location.search).outlook).toBe(tomorrow);
  expect(readSelection(location.search).date).toBe(tomorrow);
});
