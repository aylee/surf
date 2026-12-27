// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  localStorage.clear();
  vi.doUnmock("./mapkit-config.json");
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

describe("Optional Apple basemap", () => {
  const script = () =>
    document.querySelector<HTMLScriptElement>('script[src^="https://cdn.apple-mapkit.com/"]');
  async function openAtlas(token = "synthetic", domain = location.hostname) {
    // Each test gets a new page-level loader, including its Strict Mode remount.
    vi.resetModules();
    vi.doMock("./mapkit-config.json", () => ({ default: { token, domain } }));
    const { SurfApp } = await import("./SurfApp");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
    const coast = fixture();
    coast.spots[1]!.windows[11]!.windSpeedKt = 12;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => Response.json(url.includes("/api/spots") ? catalog : coast)),
    );
    window.history.replaceState(null, "", "/?view=table");
    const view = render(
      <StrictMode>
        <SurfApp />
      </StrictMode>,
    );
    await screen.findByText(/Coastal Flood Warning/);
    expect(script()).toBeNull();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(now);
    fireEvent.click(screen.getByText("Atlas"));
    expect(view.container.querySelector(".geo")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Satellite" })).toBeNull();
    return view;
  }

  it.each([
    ["   ", location.hostname],
    ["synthetic", "other.example"],
  ])("never contacts Apple with token '%s' on configured domain '%s'", async (token, domain) => {
    await openAtlas(token, domain);
    expect(script()).toBeNull();
    expect(screen.getByText(/Illustrative map/)).toBeTruthy();
  });

  it.each(["script", "authorization", "constructor", "timeout"])(
    "keeps working on %s failure",
    async (failure) => {
      const { container } = await openAtlas();
      expect(script()?.dataset.libraries).toBe("map");
      const sdk = Object.assign(new EventTarget(), {
        init: vi.fn(),
        Map: class {
          constructor() {
            throw new Error("unavailable");
          }
        },
      });
      vi.stubGlobal("mapkit", sdk);
      await act(async () => {
        if (failure === "script") script()!.dispatchEvent(new Event("error"));
        else if (failure === "timeout") {
          await vi.advanceTimersByTimeAsync(10000);
        } else {
          window.surfMapKitLoaded!();
          sdk.dispatchEvent(
            new Event(failure === "authorization" ? "error" : "configuration-change"),
          );
        }
      });
      expect(script()).toBeNull();
      expect(container.querySelector(".geo")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Wind" }));
      expect(container.querySelector(".pin")?.getAttribute("aria-label")).toContain("0 knots");
    },
  );

  it("places pins above the measured forecast dock on a narrow desktop map", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(377, 72, 444, 778),
    );
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("strip") ? 580 : 14;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(46);
    const { container } = await openAtlas("");
    const canvas = screen.getByRole("group", { name: "Coastal forecast map" });
    for (let i = 0; i < 4; i++) fireEvent.keyDown(canvas, { key: "ArrowUp" });
    const pins = container.querySelectorAll<HTMLElement>(".pin");
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(parseFloat(pin.style.top)).toBeLessThanOrEqual(558);
  });

  it("ignores a stale mount and frames a warm map at the actual mobile size", async () => {
    await openAtlas();
    const nav = within(screen.getByRole("navigation"));
    fireEvent.click(nav.getByText("Table"));
    const created = vi.fn(),
      destroy = vi.fn();
    const sdk = Object.assign(new EventTarget(), {
      init: vi.fn(),
      Map: class extends EventTarget {
        constructor(_host: HTMLElement, options: unknown) {
          super();
          created(options);
        }
        convertCoordinateToPointOnPage = () => ({ x: 150, y: 180 });
        destroy = destroy;
      },
    });
    vi.stubGlobal("mapkit", sdk);
    await act(async () => {
      window.surfMapKitLoaded!();
      sdk.dispatchEvent(new Event("configuration-change"));
    });
    expect(created).not.toHaveBeenCalled();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 390, 530),
    );
    await act(async () => {
      fireEvent.click(nav.getByText("Atlas"));
    });
    expect(created).toHaveBeenCalledOnce();
    expect(created.mock.calls[0]![0].region.span.latitudeDelta).toBeCloseTo(0.597);
    expect(sdk.init).toHaveBeenCalledOnce();
    fireEvent.click(nav.getByText("Table"));
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("shares Surf's interactive pins, follows camera motion and recovers from a late SDK error", async () => {
    const { container } = await openAtlas();
    const token = vi.fn();
    let shift = 0;
    const destroy = vi.fn();
    const project = vi.fn(() => ({ x: 465 + shift, y: 316 }));
    const maps: MockMap[] = [];
    class MockMap extends EventTarget {
      constructor(host: HTMLElement, options: { region: { center: { latitude: number } } }) {
        super();
        this.region = options.region;
        host.textContent = "Mock legal links";
        maps.push(this);
      }
      center = { latitude: 37, longitude: -122 };
      region;
      mapType = "standard";
      cameraDistance = 1350;
      convertCoordinateToPointOnPage = project;
      convertPointOnPageToCoordinate = vi.fn(() => ({ latitude: 37, longitude: -121 }));
      destroy = destroy;
    }
    const sdk = Object.assign(new EventTarget(), {
      init: vi.fn(({ authorizationCallback }) => authorizationCallback(token)),
      Map: MockMap,
    });
    vi.stubGlobal("mapkit", sdk);
    vi.stubGlobal("scrollY", 66);
    const host = container.querySelector<HTMLElement>(".apple-map")!;
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(65, 50, 840, 740));
    expect(script()?.dataset.callback).toBe("surfMapKitLoaded");
    window.surfMapKitLoaded!();
    expect(token).toHaveBeenCalledWith("synthetic");
    expect(maps).toHaveLength(0);
    fireEvent.change(screen.getByRole("slider"), { target: { value: "11" } });
    fireEvent.click(screen.getByRole("button", { name: /Ocean Beach Central, Surf 3–4 ft/ }));
    await act(async () => {
      sdk.dispatchEvent(new Event("configuration-change"));
    });
    const map = maps[0]!;
    expect(container.querySelector(".geo")).toBeNull();
    expect(screen.queryByText(/Illustrative map/)).toBeNull();
    expect(project).toHaveBeenCalledWith({ latitude: 37.782, longitude: -122.514 });
    const circle = () => container.querySelector(".wire circle");
    expect(circle()?.getAttribute("cx")).toBe("400");
    expect(circle()?.getAttribute("cy")).toBe("200");
    const frame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", frame.mockReturnValue(123));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    map.dispatchEvent(new Event("region-change-start"));
    shift = 25;
    act(() => frame.mock.calls[0]![0]());
    expect(circle()?.getAttribute("cx")).toBe("425");
    shift = 50;
    act(() => {
      map.dispatchEvent(new Event("region-change-end"));
    });
    expect(circle()?.getAttribute("cx")).toBe("450");
    expect(cancelAnimationFrame).toHaveBeenCalledWith(123);
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(map.convertPointOnPageToCoordinate).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("group", { name: "Coastal forecast map" }), {
      key: "ArrowRight",
    });
    expect(map.convertPointOnPageToCoordinate).toHaveBeenCalledWith(
      expect.objectContaining({ x: 580 }),
    );
    expect(map.center.longitude).toBe(-121);
    fireEvent.click(screen.getByLabelText("Zoom in"));
    expect(map.cameraDistance).toBeCloseTo(1000);
    const satellite = screen.getByRole("button", { name: "Satellite", pressed: false });
    fireEvent.click(satellite);
    expect(map.mapType).toBe("satellite");
    expect(satellite.getAttribute("aria-pressed")).toBe("true");
    expect(map.center.longitude).toBe(-121);
    expect(map.cameraDistance).toBeCloseTo(1000);
    expect(circle()?.getAttribute("cx")).toBe("450");
    expect(container.querySelector(".chosen")?.getAttribute("aria-label")).toContain("Central, Surf");
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("11am PST");
    fireEvent.change(screen.getByLabelText("Map region"), { target: { value: "Santa Cruz" } });
    expect(map.region.center.latitude).toBeLessThan(37);
    fireEvent.click(screen.getByLabelText("Center selected break"));
    expect(map.region.center.latitude).toBeGreaterThan(37);
    fireEvent.click(screen.getAllByLabelText("Favorite Ocean Beach Central")[0]!);
    fireEvent.click(screen.getByText("Favorites"));
    fireEvent.click(screen.getByText("Swell"));
    expect(container.querySelector(".pin")?.getAttribute("aria-label")).toContain(
      "Swell unavailable",
    );
    fireEvent.click(screen.getByRole("button", { name: "Wind" }));
    const selected = () => container.querySelector(".chosen")?.getAttribute("aria-label");
    expect(selected()).toContain("Central, Wind 12 knots");
    expect(container.querySelectorAll(".pin")).toHaveLength(1);
    expect(map.mapType).toBe("satellite");
    fireEvent.click(satellite);
    expect(map.mapType).toBe("standard");
    expect(satellite.getAttribute("aria-pressed")).toBe("false");
    expect(selected()).toContain("Central, Wind 12 knots");
    expect(container.querySelectorAll(".pin")).toHaveLength(1);
    fireEvent.click(satellite);
    expect(maps).toHaveLength(1);
    act(() => {
      sdk.dispatchEvent(new Event("error"));
    });
    expect(screen.getByText(/Illustrative map/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Satellite" })).toBeNull();
    expect(host.textContent).toBe("");
    expect(selected()).toContain("Central, Wind 12 knots");
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("11am PST");
    expect(destroy).toHaveBeenCalledOnce();
    const nav = within(screen.getByRole("navigation"));
    fireEvent.click(nav.getByText("Table"));
    await act(async () => {
      fireEvent.click(nav.getByText("Atlas"));
    });
    expect(maps).toHaveLength(1);
    expect(screen.getByText(/Illustrative map/)).toBeTruthy();
  });
});
