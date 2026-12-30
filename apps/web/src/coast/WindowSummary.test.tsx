// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpotsResponseSchema, type CoastResponse } from "@surf/contracts";
import { NORCAL_SPOTS, sessionDefaults } from "@surf/forecast-core";
import { SurfApp } from "./SurfApp";
import { hoursOf, readSelection, selectionUrl, type Selection } from "./model";
import { hourMs } from "./timetable";

const now = new Date("2026-12-29T17:45:00Z");
const date = "2027-01-02";
const start = Date.parse("2027-01-02T18:00:00Z");
const issue = new Date(+now - hourMs).toISOString();
const filters = { ...sessionDefaults, wind: 12, minimum: 2, size: 6 };
const choice: Selection = {
  spot: "bolinas", view: "graph", stride: 1, date, at: start, compare: false, issue,
  session: { start, end: start + 7 * hourMs, filters },
};
const catalog = SpotsResponseSchema.parse({
  spots: NORCAL_SPOTS.filter((spot) => spot.id === choice.spot), sourceNote: "Test",
});
function coast(d: string): CoastResponse {
  const slots = hoursOf(d);
  const iso = (i: number) => new Date(slots[0]! + i * hourMs).toISOString();
  return {
    date: d, timezone: "America/Los_Angeles", startAt: iso(0), endAt: iso(slots.length), interval: "1h",
    spots: [{
      spotId: "bolinas", status: "available", generationId: "original", generatedAt: issue,
      hazards: [16, 17].map((i) => ({
        startsAt: iso(i), endsAt: iso(i + 1), sourceId: "nws", sourceRunId: null, headline: "Alert " + i,
      })),
      alertCheck: { checkedAt: now.toISOString(), freshnessMinutes: 0, status: "succeeded", freshness: "fresh" },
      missingForecastAts: [], tideEvents: [],
      sunPhases: { localDate: d, firstLight: iso(7), lastLight: iso(18), sunrise: iso(8), sunset: iso(17) },
      windows: slots.map((_, i) => ({
        forecastAt: iso(i), waveHeightFt: i < 16 ? 5.999 : 4.55, peakPeriodSec: 12,
        primaryDirectionDeg: 270, windDirectionDeg: 0, windGustKt: i === 15 ? null : 21,
        windSpeedKt: i < 10 || i >= 17 ? 12 : 11.999,
        tideFt: 1, tideTrend: "rising", surfaceCondition: "fair", weatherSummary: null,
        confidence: 51, sourceFreshnessMinutes: 0, regionalSwell: null,
        sourceStatus: { wave: "fresh", wind: "fresh", tide: "fresh" },
        waveState: {
          semantics: "nws_fallback", calibrationStatus: "cold_start_uncalibrated",
          validFrom: iso(i), validTo: iso(i + 1), sourceResolutionHours: 1,
          modeledNearshoreHeightFt: null, breakingSurfHeightFt: i < 16 ? 5.999 : 4.55, periodSec: 12, directionDeg: 270,
        },
      })),
    }],
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubGlobal("scrollTo", vi.fn());
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

function open(search = selectionUrl(choice)) {
  let data = coast(date), fail = false;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/spots") return Response.json(catalog);
    if (url.startsWith("/api/coast?date=") && !fail) {
      const key = url.split("=")[1]!;
      return Response.json(key === date ? data : coast(key));
    }
    return new Response(null, { status: 503 });
  });
  history.replaceState(null, "", "/" + search);
  render(<SurfApp />);
  return (change?: (day: CoastResponse) => void) => {
    data = coast(date);
    fail = !change;
    change?.(data);
    fireEvent.click(screen.getByRole("button", { name: "Refresh forecasts" }));
  };
}

it("highlights seven linked hours, keeps the exclusive end clear and follows a scrub into Table", async () => {
  open();
  await screen.findByText("Matches your filters");
  const summary = document.querySelector(".window-summary")!;
  expect(summary.textContent).toContain("10am–5pm PT · 7h");
  expect(summary.textContent).toContain("2 to <6 ft · Wind <12 kt · Fair or clean · 2h+ of daylight");
  expect(summary.textContent).toContain("NWS grid, uncalibrated");
  expect(summary.textContent).toContain("Gusts to 21 kt (6/7h reported)");
  expect(summary.textContent).toContain("1 NWS alert");
  const bands = document.querySelectorAll(".linked-hours");
  expect(bands).toHaveLength(3);
  expect(Number(bands[0]?.getAttribute("width"))).toBeCloseTo(7000 / 24);
  const slider = screen.getByRole("slider", { name: "Forecast hour on charts" });
  expect(slider.getAttribute("aria-valuetext")).toContain("in shared window");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  fireEvent.click(screen.getByRole("button", { name: "Table" }));
  expect(document.querySelectorAll("tr[data-window]")).toHaveLength(7);
  expect(document.querySelector("tr[data-window].on th")?.textContent).toContain("11am");
  expect(document.querySelector("tr[data-window] ~ tr:not([data-window]) th")?.textContent).toContain("5pm");
  expect(readSelection(location.search, now)).toMatchObject({
    ...choice, at: start + hourMs, view: "table",
  });
  fireEvent.click(screen.getByRole("button", { name: "Clear shared window" }));
  expect(document.querySelector("tr[data-window]")).toBeNull();
  expect(readSelection(location.search, now).session).toBeUndefined();
});

it("rechecks just the linked hours on update, including missing data and a failed refresh", async () => {
  const refresh = open();
  await screen.findByText("Matches your filters");
  refresh((day) => {
    day.spots[0]!.generatedAt = new Date(+now - 2 * hourMs).toISOString();
  });
  await screen.findByText(/Available forecast predates this link/);
  expect(screen.queryByText("Updated forecast still matches")).toBeNull();
  refresh((day) => {
    const spot = day.spots[0]!;
    spot.generatedAt = now.toISOString();
    spot.generationId = "replacement";
    spot.windows[9]!.windSpeedKt = 8;
    spot.windows[17]!.windSpeedKt = 8;
  });
  await screen.findByText("Updated forecast still matches");
  refresh((day) => {
    const spot = day.spots[0]!;
    spot.generatedAt = new Date(+now + 1000).toISOString();
    spot.generationId = "changed";
    spot.windows[14]!.windSpeedKt = 12;
  });
  await screen.findByText("No longer matches");
  expect(document.querySelector(".window-summary")?.textContent).toContain("Wind ≥ 12 kt");
  refresh((day) => {
    const spot = day.spots[0]!;
    spot.generatedAt = new Date(+now + 2000).toISOString();
    spot.generationId = "stale";
    spot.windows[14]!.sourceStatus.wind = "stale";
  });
  await screen.findByText("Can’t verify this window");
  expect(document.querySelector(".window-summary")?.textContent).toContain("Missing or stale");
  refresh();
  await waitFor(() => expect(document.querySelector(".window-summary")?.textContent).not.toContain("Missing or stale"));
  expect(screen.getByText("Can’t verify this window")).toBeTruthy();
});

it("brings a 12 kt Compare search into the same forecast, including its original issue", async () => {
  open("?view=compare&spot=bolinas");
  fireEvent.click(await screen.findByRole("button", { name: "Find windows" }));
  for (const [key, value] of [["Wind", "12"], ["Minimum surf", "2"], ["Upper limit", "6"]] as const) {
    fireEvent.change(screen.getByRole("combobox", { name: key }), { target: { value } });
  }
  await waitFor(() => expect(document.querySelectorAll(".finder .run:enabled")).toHaveLength(7));
  fireEvent.click(document.querySelectorAll(".finder .run:enabled")[4]!);
  await screen.findByText("Matches your filters");
  expect(readSelection(location.search, now)).toMatchObject(choice);
  fireEvent.click(screen.getByRole("button", { name: /^Today,/ }));
  expect(document.querySelector(".window-summary")).toBeNull();
  expect(readSelection(location.search, now).issue).toBeUndefined();
});
