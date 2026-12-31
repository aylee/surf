// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { morningPath, NORCAL_SPOTS } from "@surf/forecast-core";
import type { BuoyStation, CoastWindow, OceanGrid, OceanLayer } from "@surf/contracts";
import { Atlas, pinLabel, pinLayout } from "./Atlas";
import { CoastView } from "./CoastView";
import { Sheet } from "./Evidence";
import { Guide } from "./Guide";
import { Forecast } from "./Forecast";
import { History } from "./History";
import { Similar } from "./Similar";
import { TerrainView } from "./TerrainView";
import { coastAt, hoursOf } from "./model";
import { catalogPoint, mapPin, offsetFrom, samplePoint } from "./point";
import { decodeGrid, edge, shadeRelief } from "./relief";
import { elevationAt, project } from "./terrain";

vi.mock("./apple-map", () => ({
  useAppleMap: () => ({ camera: { current: null }, host: { current: null } }),
}));
vi.mock("./scene", () => ({
  mountScene: () => ({
    exaggeration: 4,
    resize() {},
    draw() {},
    destroy() {},
  }),
}));

const noop = () => {};
const css = readFileSync(resolve(import.meta.dirname, "atlas.css"), "utf8");
const slots = hoursOf("2026-12-23");
const at = slots[7]!;
const row: CoastWindow = {
  forecastAt: new Date(at).toISOString(),
  waveHeightFt: 4,
  primaryDirectionDeg: 270,
  peakPeriodSec: 10,
  windSpeedKt: 15,
  windDirectionDeg: 270,
  windGustKt: null,
  surfaceCondition: "choppy",
  tideFt: null,
  tideTrend: null,
  confidence: 72,
  weatherSummary: null,
  waveState: null,
  regionalSwell: null,
  sourceStatus: { wind: "fresh", wave: "fresh", tide: "missing" },
  sourceFreshnessMinutes: 0,
};
const list = coastAt(NORCAL_SPOTS, undefined, at, new Date(at)).map((b) => ({ ...b, window: row }));
const site = (id: string) => list.find((b) => b.spot.id === id)!;
const bytes = (id: string) =>
  readFileSync(resolve(import.meta.dirname, "../../public/surf/relief", id + ".bin"));
function sample(id: string) {
  const spot = NORCAL_SPOTS.find((s) => s.id === id)!;
  const model = spot.sourceMap.cdipMop.modelPoint!;
  return samplePoint(spot, {
    sourceId: "cdip:mop-forecast",
    provider: "CDIP",
    sourceUrl: model.forecastFileUrl,
    sourceUpdatedAt: row.forecastAt,
    derivation: "cdip_mop_point_hs",
    rawSignificantHeightFt: 4,
    estimatedBreakingHeightFt: null,
    breakingHeightScale: 1,
    modelPointId: model.id,
    pointRelationship: model.relationship,
  })!;
}

beforeEach(() => {
  class Observer {
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal(
    "fetch",
    async (url: string) => new Response(bytes(url.split("/").at(-1)!.slice(0, -4))),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the Bolinas area pin on the ocean side of Wharf/Brighton without moving the forecast", () => {
  const { spot } = site("bolinas");
  const { east, north } = offsetFrom(spot, mapPin(spot));
  const grid = decodeGrid(Uint8Array.from(bytes(spot.id)).buffer);
  expect(elevationAt(grid, 0, 0)).toBeGreaterThan(0);
  expect(elevationAt(grid, east, north)).toBeLessThan(0);
  // Open water due south, not an inland low point or the lagoon.
  const column = Math.round((edge - 1) / 2 + east / 20);
  for (let y = Math.round((edge - 1) / 2 - north / 20); y < edge; y++)
    expect(grid[y * edge + column]).toBeLessThan(0);
  const image = shadeRelief(grid, 80, east, north);
  const center = 4 * (40 * 80 + 40);
  expect(image[center + 2]).toBeGreaterThan(image[center]!);
  expect(catalogPoint(spot)).toBeNull();
  expect(spot).toMatchObject({ lat: 37.909, lon: -122.687 });
  for (const { spot: other } of list)
    if (other.id !== spot.id) expect(mapPin(other)).toMatchObject({ lat: other.lat, lon: other.lon });
  const alternate = { ...spot, lon: -122.69 };
  expect(mapPin(alternate)).toMatchObject({ lat: alternate.lat, lon: alternate.lon });
});

it("shows the same Bolinas pin in the guide, relief and Apple Maps without a model point", async () => {
  render(
    <Guide
      current={site("bolinas")}
      at={at}
      atlas={noop}
      setAt={noop}
      catalog={list.map((s) => s.spot)}
      history
      select={noop}
    />,
  );
  expect(screen.getByRole("heading", { name: "Reading the break" })).toBeTruthy();
  expect(screen.queryByText("Loading wave history…")).toBeNull();
  const link = screen.getByRole("link", { name: /Apple Maps/ }) as HTMLAnchorElement;
  expect(new URL(link.href).searchParams.get("ll")).toBe("37.903,-122.685");
  expect(screen.getByText(/37\.9030° N, 122\.6850° W/)).toBeTruthy();
  const marker = (await screen.findByText("Area")).parentElement!;
  const grid = decodeGrid(Uint8Array.from(bytes("bolinas")).buffer);
  const spot = site("bolinas").spot;
  const { east, north } = offsetFrom(spot, mapPin(spot));
  const projected = project(grid, { bearing: 137, tilt: 36, zoom: 1 }, 4, false, east, north)!;
  expect(parseFloat(marker.style.left)).toBeCloseTo(projected.left);
  expect(parseFloat(marker.style.top)).toBeCloseTo(projected.top);
  expect(screen.queryByRole("button", { name: /CDIP/ })).toBeNull();
});

function touches(element: HTMLElement) {
  element.setPointerCapture = noop;
  // Touchscreen browsers implicitly capture all contacts, including secondary fingers.
  element.hasPointerCapture = () => true;
  return (type: string, id: number, x: number) =>
    fireEvent(
      element,
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "touch",
        pointerId: id,
        isPrimary: id === 1,
        clientX: x,
        clientY: 40,
      }),
    );
}

describe("Coastal bearings", () => {
  it.each([
    [0, 0, "Calm", "calm"],
    [0.4, 270, "Calm", "calm"],
    [null, 0, "—", "unavailable"],
    [12, 0, "N", "from 0 degrees"],
    [12, null, "—", "unavailable"],
  ] as const)(
    "agrees in the legend and rose at %s knots from %s",
    (windSpeedKt, windDirectionDeg, label, reading) => {
      const current = {
        ...site("obsf-central"),
        window: { ...row, windSpeedKt, windDirectionDeg },
      };
      const { container } = render(
        <CoastView current={current} at={at} atlas={noop} setAt={noop} />,
      );
      const rose = screen.getByRole("img", { name: /Wave peak/ });
      expect(rose.getAttribute("aria-label")).toContain("Wind " + reading);
      expect(rose.querySelectorAll("g")).toHaveLength(label === "N" ? 2 : 1);
      expect(container.querySelector(".bearings")?.textContent).toContain("Wind " + label);
      if (label === "Calm") expect(pinLabel(current, "Wind")).toContain("knots calm");
    },
  );
});

describe("CDIP markers on the bundled NOAA terrain", () => {
  it("discloses dry terrain at SM371 without moving the model point", async () => {
    const dry: string[] = [];
    for (const spot of NORCAL_SPOTS) {
      if (!spot.sourceMap.cdipMop.modelPoint) continue;
      const { east, north } = sample(spot.id);
      const height = elevationAt(decodeGrid(Uint8Array.from(bytes(spot.id)).buffer), east, north);
      expect(Number.isFinite(height)).toBe(true);
      if (height != null && height >= 0) dry.push(spot.id);
    }
    expect(dry).toEqual(["linda-mar"]);
    const point = sample("linda-mar");
    expect(point).toMatchObject({
      id: "SM371",
      lat: 37.59555,
      lon: -122.52342,
      depth: 15.01,
      proxy: true,
    });
    render(
      <CoastView
        current={site("linda-mar")}
        at={at}
        atlas={noop}
        setAt={noop}
        point={point}
        explore
      />,
    );
    await screen.findByText(/NOAA grid is above its zero reference/);
    expect(screen.getByText(/SM371 is about/).textContent).toContain("model depth");
    expect(screen.queryByRole("button", { name: /CDIP/ })).toBeNull();
  });

  const props = {
    grid: decodeGrid(Uint8Array.from(bytes("jacks")).buffer),
    layer: { from: 270, period: 12, height: 3 },
    initial: 139,
    floor: false,
    point: sample("jacks"),
    fallback: noop,
  };
  it("suspends the base scene while the field guide is playing", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) {
        this.open = true;
      },
      close(this: HTMLDialogElement) {
        this.open = false;
      },
    });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
      frames.set(++id, fn);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
    function frame(ms: number) {
      const fs = Array.from(frames.values());
      frames.clear();
      for (const paint of fs) paint(ms);
      expect(frames.size).toBe(1);
    }
    function View({ guide }: { guide: boolean }) {
      return (
        <>
          <TerrainView {...props} />
          {guide && (
            <Sheet title="Guide" close={noop}>
              <TerrainView {...props} />
            </Sheet>
          )}
        </>
      );
    }
    const ui = render(<View guide={false} />);
    frame(100);
    ui.rerender(<View guide />);
    frame(150);
    frame(200);
    ui.rerender(<View guide={false} />);
    frame(250);
    ui.unmount();
    expect(frames.size).toBe(0);
  });
  it("withdraws the sample marker for an unavailable hour", async () => {
    const scene = (
      <CoastView
        current={site("jacks")}
        at={at}
        atlas={noop}
        setAt={noop}
        point={props.point}
        explore
      />
    );
    const view = render(scene);
    fireEvent.click(await screen.findByText("CDIP SC117"));
    expect(screen.getByText("SC117")).toBeTruthy();
    view.rerender(
      <CoastView current={site("jacks")} at={at + 3600000} atlas={noop} setAt={noop} explore />,
    );
    expect(view.container.querySelector(".landpin")).toBeNull();
    expect(screen.getByText("Forecast area").getAttribute("aria-pressed")).toBe("false");
    view.rerender(scene);
    expect(screen.getByText("SC117")).toBeTruthy();
  });
  it("offers a keyboard route to reframe a selected point beyond the visible grid", () => {
    render(
      <>
        <style>{css}</style>
        <TerrainView {...props} />
      </>,
    );
    const canvas = screen.getByLabelText(/3D coastal relief/);
    fireEvent.click(screen.getByText("CDIP SC117"));
    fireEvent.click(screen.getByLabelText("Face north"));
    for (let i = 0; i < 6; i++) fireEvent.click(screen.getByLabelText("Zoom in on terrain"));
    for (let i = 0; i < 10; i++) fireEvent.keyDown(canvas, { key: "ArrowUp" });
    expect(screen.queryByText("SC117")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show SC117" }));
    expect(document.activeElement).toBe(canvas);
    expect(parseFloat(getComputedStyle(canvas).outlineOffset)).toBeLessThan(0);
    expect(screen.getByText("SC117")).toBeTruthy();
  });
  it("ignores moves and loss of implicit capture from a second touch", () => {
    const { container } = render(<TerrainView {...props} />);
    const canvas = container.querySelector("canvas")!;
    const touch = touches(canvas);
    const angle = () => container.querySelector<SVGSVGElement>(".north svg")!.style.transform;
    const first = angle();
    touch("pointerdown", 1, 40);
    touch("pointerdown", 2, 200);
    touch("pointermove", 2, 205);
    expect(angle()).toBe(first);
    touch("lostpointercapture", 2, 205);
    touch("pointermove", 1, 80);
    const moved = angle();
    expect(moved).not.toBe(first);
    touch("pointercancel", 1, 80);
    touch("pointermove", 1, 90);
    expect(angle()).toBe(moved);
  });
});

function MapTest({ now = new Date(at) }: { now?: Date }) {
  const [id, pick] = useState("obsf-central");
  return (
    <>
      <style>{css}</style>
      <Atlas
        current={site(id)}
        list={list}
        slots={slots}
        at={at}
        pick={pick}
        favorites={["bolinas", "linda-mar", "jacks"]}
        setAt={noop}
        toggle={noop}
        now={now}
        refresh={0}
        dates={null}
        tentative={false}
        flags={null}
        picker={null}
      />
    </>
  );
}
const station: BuoyStation = {
  stationId: "46026",
  name: "San Francisco",
  lat: 37.75,
  lon: -122.838,
  sourceUrl: "https://www.ndbc.noaa.gov/station_page.php?station=46026",
  status: "fresh",
  observedAt: new Date(at - 60 * 60_000).toISOString(),
  waveHeightFt: 7.2,
  dominantPeriodSec: 13,
  meanWaveDirectionDeg: 270,
  windStatus: "fresh",
  windObservedAt: new Date(at).toISOString(),
  windSpeedKt: 14,
  windGustKt: 19,
  windDirectionDeg: 180,
};
it("keeps real-time offshore waves and wind separate from forecasts and ages each clock", async () => {
  const bar = {
    ...station,
    stationId: "46237",
    name: "Bar",
    lon: -122.6318,
    sourceUrl: "https://www.ndbc.noaa.gov/station_page.php?station=46237",
    windStatus: "missing",
    windObservedAt: null,
    windSpeedKt: null,
    windDirectionDeg: null,
    windGustKt: null,
  };
  const read = vi.fn(async () => Response.json({ asOf: new Date(at), stations: [station, bar] }));
  vi.stubGlobal("fetch", read);
  const { rerender } = render(<MapTest />);
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Buoys" }));
  fireEvent.click(await screen.findByRole("button", { name: /46026, Waves 7.2 ft/ }));
  expect(screen.getByRole("link", { name: /San Francisco · NOAA 46026/ })).toBeTruthy();
  expect(read).toHaveBeenCalledWith("/api/buoys", expect.objectContaining({ cache: "no-store" }));
  expect(screen.queryByRole("slider")).toBeNull();
  expect(screen.queryByLabelText("Coastal forecast map")).toBeNull();
  const chart = within(screen.getByLabelText("Coastal buoy map"));
  expect(
    chart.getByRole("button", { name: /46026, Waves 7.2 ft, observed Dec 23, 6:00 AM PST/ }),
  ).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("7.2 ft @ 13 s W");
  fireEvent.click(screen.getByRole("button", { name: "Wind" }));
  fireEvent.click(chart.getByRole("button", { name: /46237, Wind unavailable/ }));
  expect(screen.getByRole("link").getAttribute("href")).toBe(bar.sourceUrl);
  expect(screen.getByRole("status").textContent).toContain("WindUnavailable");
  fireEvent.click(
    chart.getByRole("button", { name: /46026, Wind 14 kt, observed Dec 23, 7:00 AM PST/ }),
  );
  rerender(<MapTest now={new Date(at + 61 * 60_000)} />);
  expect(screen.getByRole("status").textContent).toContain("WavesLate");
  expect(screen.getByRole("status").textContent).toContain("14 kt S, gust 19 kt");
  rerender(<MapTest now={new Date(at + 121 * 60_000)} />);
  expect(chart.getByRole("button", { name: /46026, Wind Late/ })).toBeTruthy();
  expect(screen.getByRole("status").textContent).not.toContain("14 kt");
  expect(read).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Breaks" }));
  expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("7am PST");
  expect(screen.getByLabelText("Coastal forecast map")).toBeTruthy();
});

it("rejects a mismatched station URL and retries the buoy feed without disturbing breaks", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        asOf: new Date(at),
        stations: [{ ...station, sourceUrl: "https://example.org" }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ asOf: new Date(at), stations: [station] }));
  vi.stubGlobal("fetch", read);
  render(<MapTest />);
  fireEvent.click(screen.getByRole("button", { name: "Buoys" }));
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.queryByRole("link")).toBeNull();
  fireEvent.click(retry);
  expect((await screen.findByRole("link")).getAttribute("href")).toBe(station.sourceUrl);
  expect(read).toHaveBeenCalledTimes(2);
});

function grid(layer: OceanLayer): OceanGrid {
  return {
    layer,
    fetchedAt: new Date(at - 3 * 3600_000).toISOString(),
    frames: Array.from({ length: 17 }, (_, i) => ({
      validAt: new Date(at + (i - 1) * 3 * 3600_000).toISOString(),
      values: Array.from({ length: 270 }, (_, n) => (n === 0 && i === 2 ? null : i * 2.5)),
      directions: Array.from({ length: 270 }, (_, n) =>
        n === 0 && i === 2 ? null : layer === "wind" ? 180 : 270,
      ),
    })),
  };
}

it("inspects actual grid cells and steps through forecast frames without changing the break time", async () => {
  const read = vi.fn(async (path: string) =>
    Response.json(grid(path.endsWith("/wind") ? "wind" : "waves")),
  );
  vi.stubGlobal("fetch", read);
  const { container } = render(<MapTest />);
  fireEvent.click(screen.getByRole("button", { name: "Ocean" }));
  const field = await screen.findByRole("grid");
  const time = screen.getByRole("slider", { name: "Ocean forecast time" }) as HTMLInputElement;
  expect(read.mock.calls.map(([path]) => path)).toEqual(["/api/ocean/waves"]);
  expect(time.max).toBe("16");
  expect(time.value).toBe("1");
  expect(time.getAttribute("aria-valuetext")).toContain("7:00 AM PST");
  expect(screen.getByRole("button", { name: "Play ocean forecast" })).toBeTruthy();
  const corner = container.querySelector("#ocean-cell-0")!;
  expect(corner.getAttribute("aria-label")).toBe("41.0°N 129.0°W, 2.5 ft from W");
  expect(corner.querySelector("path")?.getAttribute("transform")).toBe("rotate(90)");
  fireEvent.click(corner);
  expect(field.getAttribute("aria-activedescendant")).toBe(corner.id);
  fireEvent.keyDown(field, { key: "ArrowLeft" });
  expect(field.getAttribute("aria-activedescendant")).toBe(corner.id);
  fireEvent.click(screen.getByRole("button", { name: "Next 3 hours" }));
  expect(time.value).toBe("2");
  expect(corner.querySelector("path")).toBeNull();
  expect(screen.getByText("Unavailable")).toBeTruthy();
  fireEvent.keyDown(field, { key: "ArrowDown" });
  expect(field.getAttribute("aria-activedescendant")).toBe("ocean-cell-18");
  expect(screen.getByText("40.5°N 129.0°W")).toBeTruthy();
  fireEvent.change(time, { target: { value: "14" } });
  fireEvent.click(screen.getByRole("button", { name: "Wind" }));
  await screen.findByRole("grid", { name: /Wind at 10 m/ });
  const windTime = screen.getByRole("slider") as HTMLInputElement;
  expect(windTime.value).toBe("14");
  expect(container.querySelector("#ocean-cell-18 path")?.getAttribute("transform")).toBe(
    "rotate(0)",
  );
  expect(read.mock.calls.map(([path]) => path)).toEqual(["/api/ocean/waves", "/api/ocean/wind"]);
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "Play ocean forecast" }));
  act(() => vi.advanceTimersByTime(800));
  expect(windTime.value).toBe("15");
  fireEvent.click(screen.getByRole("button", { name: "Pause ocean forecast" }));
  act(() => vi.advanceTimersByTime(1600));
  expect(windTime.value).toBe("15");
  fireEvent.click(screen.getByRole("button", { name: "Play ocean forecast" }));
  act(() => vi.advanceTimersByTime(800));
  expect(windTime.value).toBe("16");
  expect(screen.getByRole("button", { name: "Play ocean forecast" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Breaks" }));
  expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("7am PST");
});

it("accepts a new ocean field between ticks even if the device clock is slow", async () => {
  const fresh = { ...grid("waves"), fetchedAt: new Date(at + 10_000).toISOString() };
  vi.spyOn(Date, "now").mockReturnValue(at + 5_000);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(fresh)));
  render(<MapTest />);
  fireEvent.click(screen.getByRole("button", { name: "Ocean" }));
  expect(await screen.findByRole("grid")).toBeTruthy();
});

it("keeps other modes reachable when an ocean layer fails and expires old data in an open tab", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(grid("wind")))
    .mockResolvedValueOnce(Response.json(grid("waves")));
  vi.stubGlobal("fetch", read);
  const { rerender } = render(<MapTest />);
  fireEvent.click(screen.getByRole("button", { name: "Ocean" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.queryByRole("grid")).toBeNull();
  fireEvent.click(retry);
  await screen.findByRole("grid");
  expect(read).toHaveBeenCalledTimes(3);
  rerender(<MapTest now={new Date(at + 4 * 3600_000)} />);
  expect(screen.getByText(/Update delayed/)).toBeTruthy();
  rerender(<MapTest now={new Date(at + 10 * 3600_000)} />);
  expect(screen.queryByRole("grid")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("expired");
  fireEvent.click(screen.getByRole("button", { name: "Breaks" }));
  expect(screen.getByLabelText("Coastal forecast map")).toBeTruthy();
});

it("keeps map labels apart even with all breaks in view and satellite attribution", () => {
  for (const [width, height, minTop, bottom] of [
    [320, 418, 78, 217],
    [390, 457, 78, 217],
    [667, 418, 95, 227],
    [700, 500, 95, 251],
    [900, 645, 95, 251],
  ] as const) {
    let reserved;
    for (let count = 1; count <= list.length; count++) {
      const plan = pinLayout(list.length, count, height, { minTop, bottom }, width < 700);
      const { columns, gap, labelHeight, minHeight, maxTop } = plan;
      reserved ??= minHeight;
      expect(minHeight).toBe(reserved);
      expect(labelHeight).toBeGreaterThanOrEqual(24);
      expect((Math.ceil(count / columns) - 1) * gap).toBeLessThanOrEqual(maxTop - minTop + 1e-6);
      expect(gap - labelHeight).toBeGreaterThanOrEqual(4);
      expect(maxTop + bottom).toBe(Math.max(height, minHeight));
    }
  }
});
it("moves focus and the viewport to the hour slider from the landscape shortcut", () => {
  const { container } = render(<MapTest />);
  const strip = container.querySelector<HTMLElement>(".strip")!;
  const scroll = vi.fn();
  strip.scrollIntoView = scroll;
  fireEvent.click(screen.getByLabelText(/Show hour controls at/));
  expect(document.activeElement).toBe(screen.getByRole("slider", { name: "Forecast hour" }));
  expect(scroll).toHaveBeenCalledWith({ block: "center" });
});
it("preserves the surface color on the selected pin", () => {
  const { container } = render(<MapTest />);
  const dot = container.querySelector(".pin.chosen i")!;
  const other = container.querySelector(".pin.choppy:not(.chosen) i")!;
  expect(getComputedStyle(dot).getPropertyValue("--c")).toBeTruthy();
  expect(getComputedStyle(dot).backgroundColor).toBe(getComputedStyle(other).backgroundColor);
});
it("centers the selected break above the hour controls after a pan", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 390, 545),
  );
  const { container } = render(<MapTest />);
  const rows = within(container.querySelector<HTMLElement>(".loclist")!);
  fireEvent.click(rows.getByText(site("bolinas").spot.name));
  const chosen = () => container.querySelector<HTMLElement>(".pin.chosen")!;
  const pin = () => chosen().previousElementSibling!.querySelector("circle")!;
  const center = () => fireEvent.click(screen.getByLabelText("Center selected break"));
  center();
  expect(chosen().getAttribute("aria-label")).toContain("Bolinas");
  fireEvent.click(screen.getByRole("button", { name: "Swell" }));
  expect(parseFloat(chosen().style.left) + 141).toBeLessThan(195 - 6);
  expect(Number(pin().getAttribute("cx"))).toBeCloseTo(195);
  expect(Number(pin().getAttribute("cy"))).toBeCloseTo(224);
  fireEvent.keyDown(screen.getByLabelText("Coastal forecast map"), { key: "ArrowRight" });
  expect(Number(pin().getAttribute("cx"))).toBeCloseTo(130);
  center();
  expect(Number(pin().getAttribute("cx"))).toBeCloseTo(195);
  fireEvent.change(screen.getByLabelText("Map region"), { target: { value: "Santa Cruz" } });
  expect(chosen().getAttribute("aria-label")).toContain("Cowell's");
  expect(screen.getByRole("button", { name: /Steamer Lane, Swell/ })).toBeTruthy();
});

it("keeps a single drag owner on the fallback map", () => {
  const { container } = render(<MapTest />);
  const touch = touches(screen.getByLabelText("Coastal forecast map"));
  const x = () => container.querySelector(".wire circle")!.getAttribute("cx");
  const first = x();
  touch("pointerdown", 1, 50);
  touch("pointerdown", 2, 100);
  touch("pointermove", 2, 140);
  expect(x()).toBe(first);
  touch("lostpointercapture", 2, 140);
  touch("pointermove", 1, 65);
  expect(Number(x()) - Number(first)).toBeCloseTo(15);
});
it("reveals favorites across the coast without resetting the filter on a narrow map", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 390, 490),
  );
  const { container } = render(<MapTest />);
  const selected = () => container.querySelector(".pin.chosen");
  const zoom = screen.getByLabelText("Zoom in");
  fireEvent.click(zoom);
  fireEvent.click(zoom);
  const favorites = screen.getByRole("button", { name: "Favorites" });
  fireEvent.click(favorites);
  const rows = within(container.querySelector<HTMLElement>(".loclist")!);
  expect(rows.queryAllByText(/NWS late/)).toHaveLength(0);
  for (const id of ["bolinas", "jacks"]) {
    const name = site(id).spot.name;
    fireEvent.click(rows.getByText(name));
    expect(selected()?.getAttribute("aria-label")).toContain(name);
    expect(favorites.getAttribute("aria-pressed")).toBe("true");
  }
});

it("groups Fort Point with the city and keeps Ocean Beach comparisons distinct", () => {
  const { container } = render(
    <History spot={site("fort-point").spot} catalog={list.map((s) => s.spot)} month={0} choose={noop} select={noop} />,
  );
  expect(screen.getByRole("heading", { name: "San Francisco · January" })).toBeTruthy();
  const region = within(container.querySelector<HTMLElement>(".seasonrows")!);
  expect(region.getAllByRole("button")).toHaveLength(4);
  expect(region.getByRole("button", { name: /Fort Point/ }).hasAttribute("disabled")).toBe(true);
  expect(region.getAllByRole("button", { name: /OB / })).toHaveLength(3);
});

it("keeps one comparison per CDIP point with a separate choice for each shared break", () => {
  const select = vi.fn();
  const { container } = render(
    <History
      spot={site("steamer-lane").spot}
      catalog={list.map((r) => r.spot)}
      month={0}
      choose={noop}
      select={select}
    />,
  );
  const region = within(container.querySelector<HTMLElement>(".seasonrows")!);
  expect(container.querySelectorAll(".seasonshared strong")).toHaveLength(2);
  expect(region.getByRole("button", { name: /Steamer/ }).hasAttribute("disabled")).toBe(true);
  for (const id of ["cowells", "pleasure-point", "jacks"]) {
    const label = id === "cowells" ? /Cowell/ : id === "jacks" ? /Jack/ : /Pleasure/;
    fireEvent.click(region.getByRole("button", { name: label }));
    expect(select).toHaveBeenLastCalledWith(id);
  }
});

it.each([
  ["obsf-north", /CDIP reading is unavailable/],
  ["bolinas", /No CDIP point is mapped/],
] as const)("distinguishes a missing CDIP hour from an unmapped break at %s", (id, reason) => {
  const w: CoastWindow = {
    ...row,
    waveState: {
      semantics: "nws_fallback",
      calibrationStatus: "cold_start_uncalibrated",
      validFrom: row.forecastAt,
      validTo: new Date(at + 3 * 3600000).toISOString(),
      sourceResolutionHours: 3,
      modeledNearshoreHeightFt: null,
      breakingSurfHeightFt: 4,
      periodSec: 10,
      directionDeg: 270,
    },
  };
  render(
    <Forecast
      expanded
      current={{ ...site(id), window: w }}
      slots={slots}
      at={at}
      now={new Date(at)}
      setAt={noop}
      evidence={noop}
      history={noop}
    />,
  );
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.getByText(/Wave power unavailable/)).toBeTruthy();
});

it.each([
  [117, "cowells", "SC149", true],
  [1900, "cowells", "SC149", true],
  [117, "jacks", "SC117", false],
  [117, "rockaway", "SM391", false],
  [117, "princeton-jetty", "SM290", false],
] as const)(
  "distinguishes an unscaled cove match at %i cm from the forecast for %s",
  async (cm, spotId, pointId, adjusted) => {
    const data = readFileSync(resolve(import.meta.dirname, "../../public" + morningPath));
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("fetch", async () => new Response(Uint8Array.from(data)));
    const anchor = {
      cm,
      id: pointId,
      tenths: 143,
      from: 204,
      depthM: 15,
      proxy: true,
      validFrom: new Date(at).toISOString(),
      validTo: new Date(at + 3 * 3600000).toISOString(),
      sourceUpdatedAt: new Date(at - 3600000).toISOString(),
    };
    const spot = site(spotId).spot;
    render(
      <Similar
        spot={spot}
        estimate={1.92}
        anchor={anchor}
        at={at}
        catalog={list.map((s) => s.spot)}
        select={noop}
      />,
    );
    const guide = await screen.findByText(/unscaled height at the model point/);
    expect(guide.closest("details")).toBeNull();
    expect(guide.textContent).toContain("1–2 ft " + (adjusted ? "at " : "on the approach to ") + spot.name);
    expect(screen.getByText(new RegExp(pointId + " · Unscaled"))).toBeTruthy();
    expect(guide.textContent?.includes("local adjustment")).toBe(adjusted);
    if (spotId === "cowells") expect(Boolean(screen.queryByText(/Fewer than/))).toBe(cm === 1900);
  },
);
