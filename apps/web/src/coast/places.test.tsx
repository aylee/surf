// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { morningPath, NORCAL_SPOTS } from "@surf/forecast-core";
import type { CoastWindow } from "@surf/contracts";
import { Atlas, pinLabel, pinLayout } from "./Atlas";
import { CoastView } from "./CoastView";
import { Sheet } from "./Evidence";
import { Guide } from "./Guide";
import { Forecast } from "./Forecast";
import { History } from "./History";
import { Similar } from "./Similar";
import { TerrainView } from "./TerrainView";
import { coastAt, hoursOf } from "./model";
import { samplePoint } from "./point";
import { decodeGrid } from "./relief";
import { elevationAt } from "./terrain";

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the field guide when no historical point exists, even with an archive link", () => {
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

function MapTest() {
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
        switchView={noop}
        evidence={noop}
        dates={null}
        flags={null}
        picker={null}
      />
    </>
  );
}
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
  for (const id of ["bolinas", "jacks"]) {
    const name = site(id).spot.name;
    fireEvent.click(rows.getByText(name));
    expect(selected()?.getAttribute("aria-label")).toContain(name);
    expect(favorites.getAttribute("aria-pressed")).toBe("true");
  }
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
      expand={noop}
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
    const guide = await screen.findByText(/unscaled height outside the cove/);
    expect(guide.closest("details")).toBeNull();
    expect(guide.textContent).toContain("1–2 ft at " + spot.name);
    expect(screen.getByText(new RegExp(pointId + " · Unscaled"))).toBeTruthy();
    expect(guide.textContent?.includes("local adjustment")).toBe(adjusted);
    if (spotId === "cowells") expect(Boolean(screen.queryByText(/Fewer than/))).toBe(cm === 1900);
  },
);
