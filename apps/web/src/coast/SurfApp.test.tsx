// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import {
  ForecastResponseSchema,
  SpotsResponseSchema,
  type CoastResponse,
  type ForecastHazard,
} from "@surf/contracts";
import {
  clock,
  coastAt,
  hoursOf,
  moveDay,
  notices,
  readSelection,
  selectionUrl,
  windArrow,
} from "./model";
import { curve, contiguous } from "./Charts";
import { pinLabel } from "./Atlas";
import { SurfApp } from "./SurfApp";

const catalog = SpotsResponseSchema.parse({ spots: NORCAL_SPOTS.slice(0, 2), sourceNote: "test" });
const date = "2026-12-23",
  at = Date.parse(date + "T18:00:00Z");
const now = new Date(at + 53 * 60000);
const iso = (delta: number) => new Date(at + delta * 3600000).toISOString();
const hazards: ForecastHazard[] = Array.from({ length: 7 }, (_, i) => ({
  sourceId: "nws",
  sourceRunId: "sample",
  startsAt: iso(-1),
  endsAt: iso(i + 1),
  headline: i === 0 ? "Coastal Flood Warning" : "Beach Hazards Statement",
}));
function fixture(): CoastResponse {
  return {
    date,
    timezone: "America/Los_Angeles",
    startAt: iso(-10),
    endAt: iso(14),
    interval: "1h",
    spots: catalog.spots.map((spot) => ({
      spotId: spot.id,
      generatedAt: iso(-1),
      generationId: "same-issue",
      status: "available",
      hazards,
      alertCheck: { checkedAt: iso(0), freshness: "fresh", freshnessMinutes: 0, status: "succeeded" },
      sunPhases: null,
      tideEvents: [],
      missingForecastAts: [],
      windows: hoursOf(date).map((t) => ({
        forecastAt: new Date(t).toISOString(),
        waveState: null,
        regionalSwell: null,
        windSpeedKt: 0,
        windGustKt: null,
        windDirectionDeg: 0,
        weatherSummary: null,
        surfaceCondition: "clean",
        confidence: 77,
        waveHeightFt: 4,
        peakPeriodSec: 10,
        primaryDirectionDeg: 270,
        tideTrend: "falling",
        tideFt: 1,
        sourceFreshnessMinutes: 0,
        sourceStatus: { wave: "fresh", wind: "fresh", tide: "fresh" },
      })),
    })),
  };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});
describe("One clock across surfaces", () => {
  it("keeps the instant through DST folds, skips nonexistent hours and excludes minutes from slots", () => {
    const fall = hoursOf("2026-11-01");
    expect(fall).toHaveLength(25);
    expect(fall.slice(1, 3).map((t) => clock(t, true))).toEqual(["1am PDT", "1am PST"]);
    const selected = readSelection(
      "?spot=obsf-central&interval=1h&at=2026-11-01T01%3A00%3A00-08%3A00",
      new Date(fall[0]!),
    );
    expect(selected.at).toBe(fall[2]);
    expect(readSelection(selectionUrl(selected), new Date(fall[0]!))).toEqual(selected);
    const spring = hoursOf("2026-03-08");
    expect(spring).toHaveLength(23);
    expect(clock(moveDay(Date.parse("2026-03-07T10:00Z"), "2026-03-08"))).toBe("3am");
    expect(readSelection("?at=2026-12-23T18:53Z", now).at).toBe(at);
    expect(windArrow(0)).toBe(180);
  });
  it("keeps separate warning expiries, groups exact repeats and ages alerts", () => {
    const coast = fixture();
    const list = coastAt(catalog.spots, coast, at, new Date(iso(4)));
    expect(notices(list, at, at + 3600000)).toHaveLength(7);
    expect(notices(list, at, at + 3600000)[0]?.spots).toHaveLength(2);
    expect(notices(list, at + 3600000, at + 7200000)).toHaveLength(6);
    expect(list[0]?.day?.alertCheck?.freshness).toBe("late");
  });
  it("announces actual map measurements and missing swells", () => {
    const item = coastAt(catalog.spots, fixture(), at, now)[0]!;
    expect(pinLabel(item, "Wind")).toContain("0 knots from N");
    expect(pinLabel(item, "Surf")).toContain("3–4 ft");
    expect(pinLabel(item, "Swell")).toContain("Swell unavailable");
  });
  it("stops a continuous curve at gaps and preserves extrema", () => {
    const points = contiguous([
      [0, 0],
      [3, 3],
      [6, 0],
      [9, null],
      [12, 0],
    ]);
    expect(points).toHaveLength(2);
    expect(curve(points[0]!)).toBe("M0,0C1 1 2 3 3 3C4 3 5 1 6 0");
    expect(curve(points[1]!)).toBe("M12,0");
  });
  it("opens one warning summary, keeps 10am at 3h, switches breaks and restores hourly URLs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
    // jsdom doesn't implement modal dialogs.
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) {
        this.open = true;
      },
      close(this: HTMLDialogElement) {
        this.open = false;
      },
    });
    window.history.replaceState(null, "", "/?spot=obsf-north&interval=1h&issue=" + iso(-2));
    const fetch = vi.fn(async (url: string) =>
      Response.json(url.includes("/api/spots") ? catalog : fixture()),
    );
    vi.stubGlobal("fetch", fetch);
    const { container } = render(<SurfApp />);
    const nav = within(await screen.findByRole("navigation"));
    const selected = () => container.querySelector("tr.on th")?.textContent;
    await screen.findByText(/Forecast changed since/);
    expect(selected()).toBe("10am");
    fireEvent.click(screen.getByRole("button", { name: /Coastal Flood Warning.*7 NWS alerts/ }));
    expect(screen.getByRole("dialog").querySelectorAll(".alert")).toHaveLength(7);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "3h" }));
    expect(container.querySelectorAll("tbody tr")).toHaveLength(9);
    expect(selected()).toBe("10am");
    fireEvent.change(screen.getByRole("combobox", { name: "Select break" }), {
      target: { value: "obsf-central" },
    });
    fireEvent.click(screen.getByRole("button", { name: "1h" }));
    expect(container.querySelectorAll("tbody tr")).toHaveLength(24);
    expect(readSelection(location.search, now)).toMatchObject({ at, spot: "obsf-central", stride: 1 });
    fireEvent.click(nav.getByText("Charts"));
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("10am PST");
    fireEvent.click(nav.getByText("Atlas"));
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("10am PST");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("shows sources only from the same forecast issue as the page", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) {
        this.open = true;
      },
    });
    window.history.replaceState(null, "", "/?spot=obsf-north&interval=1h");
    // The body matches the page exactly; only the ETag names another issue.
    vi.spyOn(ForecastResponseSchema, "parse").mockReturnValue({
      spot: catalog.spots[0],
      generatedAt: iso(-1),
      windows: [],
      observation: null,
    } as never);
    let etag = '"another-issue"';
    const fetch = vi.fn(async (url: string) =>
      url.includes("/api/forecast/")
        ? Response.json({}, { headers: { ETag: etag } })
        : Response.json(url.includes("/api/spots") ? catalog : fixture()),
    );
    vi.stubGlobal("fetch", fetch);
    render(<SurfApp />);
    fireEvent.click(await screen.findByRole("button", { name: "Sources" }));
    await screen.findByText(/Matching issue unavailable/);
    expect(fetch.mock.calls.filter(([url]) => url.includes("/api/forecast/"))).toHaveLength(2);
    cleanup();
    etag = 'W/"same-issue"';
    render(<SurfApp />);
    fireEvent.click(await screen.findByRole("button", { name: "Sources" }));
    await waitFor(() => expect(screen.queryByText("Checking sources…")).toBeNull());
    expect(screen.queryByText(/Matching issue unavailable/)).toBeNull();
  });
  it("keeps the last good forecast on screen when a refresh fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    window.history.replaceState(null, "", "/?spot=obsf-north&interval=1h");
    let online = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        online
          ? Response.json(url.includes("/api/spots") ? catalog : fixture())
          : new Response("bad gateway", { status: 502 }),
      ),
    );
    const { container } = render(<SurfApp />);
    await screen.findByRole("navigation");
    await waitFor(() => expect(container.querySelectorAll("tbody tr")).toHaveLength(24));
    online = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh forecasts" }));
    await screen.findByText(/Showing the last available forecast/);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(24);
  });
});
