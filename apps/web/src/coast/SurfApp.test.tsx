// @vitest-environment jsdom
import { Sheet } from "./Evidence";
import { Forecast } from "./Forecast";
import { SharePanel } from "./SharePanel";
import { postcard } from "./postcard";
import { StrictMode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import {
  CoastResponseSchema,
  ForecastResponseSchema,
  SpotsResponseSchema,
  type CoastResponse,
  type ForecastHazard,
} from "@surf/contracts";
import {
  clock,
  tides,
  coastAt,
  hoursOf,
  forecastDates,
  moveDay,
  notices,
  readSelection,
  searchDate,
  selectionUrl,
  windArrow,
} from "./model";
import { curve, contiguous, stepPaths } from "./Charts";
import { defaultFilters, findWindows } from "./windows";
import { pinLabel } from "./Atlas";
import { SurfApp } from "./SurfApp";
import { useCoast } from "./useCoast";
import { outlook } from "./timetable";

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
      alertCheck: {
        checkedAt: iso(0),
        freshness: "fresh",
        freshnessMinutes: 0,
        status: "succeeded",
      },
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
// jsdom doesn't implement modal dialogs.
Object.assign(HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) {
    this.open = true;
  },
  close(this: HTMLDialogElement) {
    this.open = false;
  },
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.doUnmock("./mapkit-config.json");
  vi.unstubAllEnvs();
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
  it("trims empty final days but keeps wind and tide coverage, including zero", () => {
    const current = coastAt(catalog.spots, fixture(), at, now)[0]!;
    const days = forecastDates(now);
    const windows = days.map((_, i) => ({
      forecastAt: iso(i * 24),
      windSpeedKt: i === 5 ? 0 : null,
      tideFt: null as number | null,
      waveHeightFt: i < 5 ? 4 : null,
    }));
    const strip = () => outlook(days, date, at, current, now, { windows }).forecast;
    expect(strip()).toHaveLength(6);
    expect(strip()[5]?.height).toBeNull();
    windows[6]!.tideFt = 0;
    expect(strip()).toHaveLength(7);
    windows[6]!.tideFt = windows[5]!.windSpeedKt = null;
    expect(strip()).toHaveLength(5);
  });
  it("keeps a partial seventh day through every view without substituting a nearby hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
    const last = "2026-12-29";
    const coast = fixture();
    const slots = hoursOf(last).map((t) => new Date(t).toISOString());
    coast.date = last;
    coast.startAt = slots[0]!;
    coast.endAt = "2026-12-30T08:00:00.000Z";
    for (const spot of coast.spots) {
      spot.windows = spot.windows.slice(0, 8).map((w, i) => ({ ...w, forecastAt: slots[i]! }));
      spot.missingForecastAts = slots.slice(8);
    }
    vi.stubGlobal("fetch", async (url: string) => Response.json(url === "/api/spots" ? catalog : coast));
    history.replaceState(null, "", "/?view=graph&date=" + last + "&at=" + slots[10]);
    render(<SurfApp />);
    await screen.findByText(/Tentative forecast · Surf estimates for 8 of 24 hours · None at 10am/);
    const active = document.querySelector(".outlook [aria-pressed=true]")!;
    expect(active.getAttribute("aria-label")).toContain("size unavailable");
    expect(active.querySelector(".tick")).toBeNull();
    expect(active.querySelector("path")?.getAttribute("d")?.match(/M/g)).toHaveLength(8);
    for (const name of ["Table", "Compare", "Map", "Forecast"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(readSelection(location.search, now)).toMatchObject({ date: last, at: Date.parse(slots[10]!) });
      if (name === "Map" || name === "Compare")
        await waitFor(() => expect(document.querySelectorAll(".dates button")).toHaveLength(7));
    }
    expect(readSelection("?date=2026-12-30", now).unavailable).toBe(true);
  });
  it("never attributes a replacement hour to the linked issue", () => {
    for (const query of [
      "at=2026-12-23T24:00Z",
      "at=2026-12-23T19:60Z",
      "at=",
      "date=",
      "at=oops",
      "at=2026-12-21T22:00Z",
      "at=2027-02-01T23:30Z",
      "date=2026-11-01",
      "date=nope&at=" + iso(2),
      "date=&at=" + iso(2),
      "date=" + date + "&at=" + iso(28),
      "at=2026-12-23T08:00",
    ]) {
      expect(readSelection("?" + query + "&issue=" + iso(-1), now), query).toMatchObject({
        unavailable: true,
        at,
        date,
        issue: undefined,
      });
    }
    expect(readSelection("?date=2026-12-24&at=" + iso(1), now)).toMatchObject({
      unavailable: true,
      at: at + 86400000,
      date: "2026-12-24",
    });
    expect(readSelection("?issue=2026-12-23T18:00", now).issue).toBeUndefined();
    expect(readSelection("?at=2026-02-30T12:00Z", new Date("2026-03-02T12:00Z")).unavailable).toBe(
      true,
    );
    const second = new Date("2026-11-01T09:54:00Z");
    for (const q of ["", "?date=2026-11-01", "?at="]) {
      expect(readSelection(q, second).at).toBe(Date.parse("2026-11-01T09:00:00Z"));
    }
    expect(readSelection("?at=" + iso(2) + "&issue=" + iso(-1), now)).toMatchObject({
      unavailable: false,
      at: at + 7200000,
      issue: iso(-1),
    });
  });
  it("restores bad history entries and dismisses only that entry across tabs and reloads", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        Response.json(path.includes("/api/spots") ? catalog : fixture()),
      ),
    );
    const bad = "/?view=table&at=&issue=" + iso(-3);
    window.history.replaceState(null, "", bad);
    const view = render(<SurfApp />);
    const notice = /Requested time unavailable.*Dec 23, 10:00 AM PST/;
    await screen.findByText(notice);
    await screen.findByText(/Coastal Flood Warning/);
    const original = { state: history.state, url: location.search };
    expect(original.url).not.toContain("issue=");
    expect(screen.queryByText(/Forecast changed/)).toBeNull();
    fireEvent.click(within(screen.getByRole("navigation")).getByText("Map"));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(sessionStorage.getItem(original.state.surfNotice)).toBe("1");
    view.unmount();
    vi.resetModules();
    const { SurfApp: Reloaded } = await import("./SurfApp");
    render(<Reloaded />);
    const pop = (state: unknown, url: string) =>
      act(() => {
        history.replaceState(state, "", url);
        window.dispatchEvent(new PopStateEvent("popstate", { state }));
      });
    pop(original.state, original.url);
    expect(screen.queryByText(notice)).toBeNull();
    pop(null, bad);
    await screen.findByText(notice);
    fireEvent.click(await screen.findByRole("button", { name: "1h" }));
    fireEvent.click(screen.getByRole("button", { name: "11am" }));
    expect(screen.queryByText(notice)).toBeNull();
    expect(readSelection(location.search, now).at).toBe(at + 3600000);
  });
  it("draws continuous steps only across touching, valid samples", () => {
    const paths = stepPaths(
      [
        [0, 5],
        [20, 3],
        [40, 8],
        [60, null],
        [80, 7],
        [100, 4],
      ],
      20,
      (v) => 100 - v,
      (i) => [20, 32, 60, 80, 100, 100][i]!,
    );
    expect(paths.line).toBe("M0 95H20V97H32M40 92H60M80 93H100");
    expect(paths.fill).toBe(
      "M0 100V95H20V100ZM20 100V97H32V100ZM40 100V92H60V100ZM80 100V93H100V100Z",
    );
  });
  it("keeps Close and the underlying forecast available if a deferred panel fails", () => {
    function Unavailable(): never {
      throw new Error("Could not load panel");
    }
    const close = vi.fn();
    render(
      <>
        <main>Forecast at 10am</main>
        <Sheet title="Beach cam" close={close}>
          <Unavailable />
        </Sheet>
      </>,
      { onCaughtError: () => {} },
    );
    expect(screen.getByRole("alert").textContent).toContain("couldn’t load");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("Forecast at 10am")).toBeDefined();
  });
  it("keeps the daily chart uncluttered and a pinned hour recoverable with the keyboard", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : fixture()),
    );
    history.replaceState(null, "", "/?view=graph");
    render(<SurfApp />);
    expect(await screen.findByRole("button", { name: "Field guide" })).toBeDefined();
    expect(screen.getAllByText("Map")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Now" })).toBeNull();
    const nav = within(screen.getByRole("navigation"));
    expect(nav.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Forecast",
      "Compare",
      "Map",
    ]);
    expect(screen.queryByRole("combobox", { name: "Forecast hour" })).toBeNull();
    expect(screen.queryByRole("button", { name: /dawn/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Share forecast" })).toBeNull();
    const hour = screen.getByRole("slider", { name: "Forecast hour on charts" });
    fireEvent.keyDown(hour, { key: "ArrowRight" });
    expect(hour.getAttribute("aria-valuetext")).toBe("11am PST, clean");
    expect(screen.queryByRole("button", { name: "Now" })).toBeNull();
    const today = screen.getByRole("button", { name: /^Today,/ });
    today.focus();
    fireEvent.click(today);
    expect(document.activeElement).toBe(today);
    expect(hour.getAttribute("aria-valuetext")).toBe("10am PST, clean");
    expect(screen.queryByRole("button", { name: "Now" })).toBeNull();
  });

  it("keeps the grabbed hour under the label when dragging from midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : fixture()),
    );
    history.replaceState(null, "", "/?view=graph&at=" + iso(-10));
    render(<SurfApp />);
    const slider = await screen.findByRole("slider", { name: "Forecast hour on charts" });
    const label = slider.querySelector("time")!;
    // 10 pixels per hour. The 44px tag extends well beyond midnight's slot.
    Object.assign(slider, {
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => new DOMRect(100, 0, 240, 200),
    });
    const pointer = { pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, clientY: 12 };
    fireEvent.pointerDown(label, { ...pointer, clientX: 120 });
    expect(slider.getAttribute("aria-valuenow")).toBe("0");
    fireEvent.pointerUp(slider, { ...pointer, clientX: 180 });
    expect(slider.getAttribute("aria-valuenow")).toBe("6");
  });

  it("selects a one-hour clean window between table steps and keeps it on the cursor", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const coast = fixture();
    const rows = coast.spots[0]!.windows;
    rows.forEach((row, i) => {
      row.surfaceCondition = i === 10 ? "clean" : "choppy";
    });
    rows[10]!.waveHeightFt = 10.6;
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : coast),
    );
    history.replaceState(null, "", "/?view=table&interval=3h&at=" + iso(-1));
    const { container } = render(<SurfApp />);
    const clean = await screen.findByRole("button", { name: "10am" });
    expect(screen.queryByRole("group", { name: /surface conditions/ })).toBeNull();
    expect(clean.closest("tr")?.querySelector(".surftd.clean b")?.textContent).toBe("10+");
    const tile = container.querySelector('.outlook button[aria-pressed="true"]')!;
    expect(tile.querySelector(".day-marks i:nth-child(2) span:nth-child(3).clean")).toBeTruthy();
    expect(tile.getAttribute("aria-description")).toContain("10–11am clean");
    fireEvent.click(clean);
    expect(clean.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("tr.on time")?.getAttribute("datetime")).toBe(iso(0));
    expect(container.querySelector("tr.on .surftd.clean > .sr")?.textContent).toBe("clean");
    expect(tile.querySelector("b")?.textContent).toBe("10+ ft");
    expect(container.querySelector(".rowdetail time")?.textContent).toBe("10am");
    fireEvent.click(screen.getByRole("button", { name: "Graph" }));
    const hour = screen.getByRole("slider", { name: "Forecast hour on charts" });
    expect(hour.getAttribute("aria-valuetext")).toBe("10am PST, clean");
    expect(container.querySelector(".hour-tag")?.textContent).toBe("10am");
    fireEvent.keyDown(hour, { key: "ArrowRight" });
    expect(hour.getAttribute("aria-valuetext")).toBe("11am PST, choppy");
    expect(container.querySelector(".trackReading .condition")?.textContent).toBe("choppy");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(container.querySelector("tr.on time")?.textContent).toBe("11am");
    expect(container.querySelector("tr.on .surftd.choppy > .sr")?.textContent).toBe("choppy");
    expect(screen.queryByRole("button", { name: "Now" })).toBeNull();
  });

  it("keeps 3h rows sparse and only adds clean periods that would disappear", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const day = fixture();
    const windows = day.spots[0]!.windows;
    for (const [i, row] of windows.entries()) {
      row.surfaceCondition = [1, 2, 5, 7, 8, 11, 12, 22, 23].includes(i) ? "clean" : "fair";
    }
    windows[5]!.sourceStatus.wind = "stale";
    windows[16]!.windSpeedKt = null;
    windows[16]!.surfaceCondition = "clean";
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : day),
    );
    history.replaceState(null, "", "/?view=table&interval=3h&at=" + iso(-2));
    const { container } = render(<SurfApp />);
    await screen.findByRole("button", { name: "8am", pressed: true });
    const hours = () => [...container.querySelectorAll("tbody time")].map((el) => el.textContent);
    expect(hours()).toEqual([
      "12am", "1am", "3am", "6am", "8am", "9am", "12pm", "3pm", "6pm", "9pm", "10pm",
    ]);
    expect(container.querySelector(".outlook button")?.getAttribute("aria-description"))
      .toContain("7–9am clean, 9–11am fair, 11am–1pm clean, 1–4pm fair, 4–5pm unknown");
    expect(container.querySelectorAll(".surftd > .sr")).toHaveLength(hours().length);
    fireEvent.click(screen.getByRole("button", { name: "12pm" }));
    expect(hours()).toContain("7am");
    expect(hours()).not.toContain("8am");
    fireEvent.click(screen.getByRole("button", { name: "1h" }));
    expect(hours()).toHaveLength(24);
    expect(container.querySelectorAll(".surftd.unknown")).toHaveLength(2);
  });

  it("shows three real surface samples on a break card and returns the map to the live hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const day = fixture();
    const rows = day.spots[0]!.windows;
    rows[12]!.surfaceCondition = "fair";
    rows[16]!.sourceStatus.wind = "stale";
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : day),
    );
    history.replaceState(null, "", "/?view=map&at=" + iso(1));
    const { container } = render(<SurfApp />);
    const hour = await screen.findByRole("slider", { name: "Forecast hour" });
    expect(hour.getAttribute("aria-valuetext")).toBe("11am PST");
    const card = container.querySelector(".loc.current .loc-pick")!;
    expect(card.querySelector("img")?.getAttribute("src")).toContain("/prints/");
    expect(
      [...card.querySelectorAll(".day-samples span[title]")].map((e) => e.getAttribute("title")),
    ).toEqual(["8am · clean", "12pm · fair", "4pm · unknown"]);
    expect(card.textContent).toContain("3–4 ft @ 10 s");
    expect(card.textContent).toContain("0 kt Calm");
    expect(card.querySelector(".condition")?.textContent).toBe("clean");
    expect(container.querySelector(".legend")).toBeNull();
    const today = screen.getByRole("button", { name: "Today" });
    today.focus();
    fireEvent.click(today);
    expect(hour.getAttribute("aria-valuetext")).toBe("10am PST");
    expect(document.activeElement).toBe(today);
    expect(screen.queryByRole("button", { name: "Now" })).toBeNull();
  });

  it.each([
    [0.024, 0, "<0.1 kW/m"],
    [145.7, 50, "146 kW/m"],
  ] as const)("shows %s kW/m outside Cowell’s and only shades the actual long-period share", (kwPerM, longPeriodPct, reading) => {
    const spot = NORCAL_SPOTS.find((s) => s.id === "cowells")!;
    const day = { ...fixture().spots[0]!, spotId: spot.id };
    const window = day.windows[10]!;
    window.waveState = {
      semantics: "cove_proxy", calibrationStatus: "modeled_uncalibrated",
      validFrom: iso(0), validTo: iso(3), sourceResolutionHours: 3,
      modeledNearshoreHeightFt: 4, breakingSurfHeightFt: null, periodSec: 10, directionDeg: 270,
      pointPower: { modelPointId: "SC149", kwPerM, longPeriodPct },
    };
    const forecast = (index: number) => (
      <Forecast current={{ spot, window: day.windows[index], day }} slots={hoursOf(date)} at={hoursOf(date)[index]!} now={now}
        expanded setAt={vi.fn()} evidence={vi.fn()} history={vi.fn()} />
    );
    const { container, rerender } = render(forecast(10));
    expect(screen.getByText(/modeled on the approach to the break/)).toBeTruthy();
    expect(container.querySelector(".power b")?.textContent).toBe(reading);
    const path = (opacity: string) => container.querySelector(`.power path[opacity="${opacity}"]`)?.getAttribute("d");
    expect(path("0.1")).toMatch(/ 92V.+V92Z$/);
    if (longPeriodPct === 0) expect(path(".46")).toBe("");
    else expect(path(".46")).toMatch(/ 92V.+V92Z$/);
    rerender(forecast(11));
    expect(screen.getByText("CDIP SC149")).toBeTruthy();
    expect(screen.getByText(/modeled on the approach to the break/)).toBeTruthy();
    expect(screen.getByText(/Darker fill/)).toBeTruthy();
    expect(screen.getByText(/Wave power unavailable/)).toBeTruthy();
    expect(container.querySelector(".power b")?.textContent).toBe("—");
  });

  it("keeps seasonal power tied to the selected Pacific hour while a spectrum spans noon", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const data = fixture();
    const windows = data.spots[0]!.windows;
    for (let i = 0; i <= 6; i++) {
      const w = windows[10 + i]!;
      const first = Math.floor(i / 3) * 3;
      w.sourceClocks = { wave: { updatedAt: iso(-1), expectedCadenceMinutes: 360 } };
      w.waveState = {
        semantics: "direct_nearshore", calibrationStatus: "modeled_uncalibrated",
        validFrom: iso(first), validTo: iso(first + 3), sourceResolutionHours: 3,
        modeledNearshoreHeightFt: 4, breakingSurfHeightFt: null, periodSec: 10, directionDeg: 270,
        pointPower: {
          modelPointId: "SF043", kwPerM: 24.18, longPeriodPct: 45,
          energy: i === 5 ? undefined : { kj: 234.546, periodSec: 9.7 },
          seasonal: {
            month: i === 4 ? 1 : 12, part: i <= 1 || i === 3 ? "morning" : "afternoon",
            percentile: [82, 100, 0, 50, 70, 68, 71][i]!, samples: 4572,
          },
        },
      };
    }
    windows[16]!.sourceStatus.wave = "stale";
    vi.stubGlobal("fetch", async (path: string) => Response.json(path.includes("spots") ? catalog : data));
    history.replaceState(null, "", "/?view=graph&spot=obsf-north&at=" + iso(0));
    const { container } = render(<SurfApp />);
    const toggle = await screen.findByRole("button", { name: /Swell & energy/ });
    expect(toggle.textContent).toContain("24.2 kW/m · Seasonal rank 82%");
    expect(container.querySelectorAll(".trace")).toHaveLength(3);
    fireEvent.click(toggle);
    const note = screen.getByRole("region", { name: "Wave power at the model point" });
    const slider = screen.getByRole("slider", { name: "Forecast hour on charts" });
    const next = () => fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(note.textContent).toContain("82% of modeled December morning hours had this much power or less");
    expect(note.textContent).toContain("6am–noon PT · 2000–2024");
    expect(note.textContent).toContain("235 kJ across 1 m of crest over 9.7\u00a0s");
    expect(container.querySelector(".power b")?.textContent).toBe("24.2 kW/m");
    expect(screen.getByText("45% · 12s+")).toBeTruthy();
    fireEvent.click(within(note).getByText("How to read wave power"));
    expect(note.querySelector("details")?.open).toBe(true);
    expect(note.textContent).toContain("4,572 reconstructed hours");
    expect(note.textContent).toContain("energy period (Te)");
    next();
    expect(note.textContent).toContain(">99% of modeled December morning hours");
    next();
    expect(note.textContent).toContain("<1% of modeled December afternoon hours");
    expect(note.textContent).toContain("noon–6pm PT");
    for (const _mismatch of ["part", "month"]) {
      next();
      expect(note.textContent).toContain("Seasonal comparison unavailable");
      expect(note.textContent).toContain("235 kJ");
      expect(note.querySelector(".power-rank")).toBeNull();
    }
    next();
    expect(note.textContent).toContain("68% of modeled December afternoon hours");
    expect(note.textContent).not.toContain("kJ");
    next();
    expect(note.textContent).toContain("The wave forecast is out of date");
    expect(note.querySelector(".power-context")).toBeNull();
    expect(container.querySelector(".power b")?.textContent).toBe("—");
    fireEvent.click(toggle);
    expect(toggle.textContent).not.toMatch(/rank|kW/);
  });

  it("links the expanded power chart, keeps the hour and leaves a gap when its sample ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const day = fixture();
    const rows = day.spots[0]!.windows;
    for (const w of rows.slice(9, 12)) {
      w.sourceClocks = { wave: { updatedAt: iso(-1), expectedCadenceMinutes: 360 } };
      w.waveState = {
        semantics: "direct_nearshore", calibrationStatus: "modeled_uncalibrated",
        validFrom: iso(-2), validTo: iso(1), sourceResolutionHours: 3,
        modeledNearshoreHeightFt: 4, breakingSurfHeightFt: null, periodSec: 10, directionDeg: 270,
        pointPower: { modelPointId: "SF043", kwPerM: 24.18, longPeriodPct: 45.44 },
      };
    }
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("spots") ? catalog : day));
    history.replaceState(null, "", "/?spot=obsf-north&view=graph&at=" + iso(0));
    const { container } = render(<SurfApp />);
    const toggle = await screen.findByRole("button", { name: /Swell & energy/ });
    expect(container.querySelectorAll(".trace")).toHaveLength(3);
    expect(screen.queryByText("Wave power")).toBeNull();
    expect(toggle.textContent).toContain("24.2 kW/m");
    fireEvent.click(toggle);
    await waitFor(() => expect(readSelection(location.search, now).swell).toBe(true));
    expect(screen.getByText("CDIP SF043")).toBeTruthy();
    expect(container.querySelector(".power b")?.textContent).toBe("24.2 kW/m");
    expect(screen.getByText("45% · 12s+")).toBeTruthy();
    expect(screen.getByText(/Coastal Flood Warning/)).toBeTruthy();
    expect(container.querySelectorAll(".trace")).toHaveLength(6);
    const slider = screen.getByRole("slider", { name: "Forecast hour on charts" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(screen.getByText(/Wave power unavailable/)).toBeTruthy();
    expect(container.querySelector(".power b")?.textContent).toBe("—");
    expect(screen.queryByText("45% · 12s+")).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(location.search).not.toContain("swell="));
    expect(readSelection(location.search, now).at).toBe(at + 3600000);
    expect(screen.queryByText(/Coastal Flood Warning/)).toBeNull();
    expect(screen.getByText(/Beach Hazards Statement/)).toBeTruthy();
  });

  it("keeps the day warning and calls out only different hourly notice counts in the table", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : fixture()),
    );
    history.replaceState(null, "", "/?view=table");
    render(<SurfApp />);
    const banner = await screen.findByText(/Coastal Flood Warning/);
    expect(banner.textContent).not.toContain("10am");
    expect(screen.queryByRole("button", { name: /notices at/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "1h" }));
    fireEvent.click(screen.getByRole("button", { name: "11am" }));
    expect(screen.getByText(/Coastal Flood Warning/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "6 notices at 11am" }));
    const alerts = await screen.findByRole("dialog", { name: "NWS alerts" });
    expect(within(alerts).queryByText(/Coastal Flood Warning/)).toBeNull();
    expect(within(alerts).getAllByText(/Beach Hazards Statement/).length).toBeGreaterThan(0);
  });

  it("plots wind toward the same bearing in the chart and the table for a given hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const coast = fixture();
    const directions = [
      [9, 180, 0],
      [12, 202.5, 22.5],
      [15, 292.5, 112.5],
    ] as const;
    for (const [hour, from] of directions)
      Object.assign(coast.spots[0]!.windows[hour]!, { windSpeedKt: 12, windDirectionDeg: from });
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : coast),
    );
    history.replaceState(null, "", "/?view=graph&interval=3h");
    render(<SurfApp />);
    await screen.findByRole("slider", { name: "Forecast hour on charts" });
    const arrows = document.querySelectorAll(".winddir");
    for (const [hour, , toward] of directions)
      expect(arrows[hour / 3]?.querySelector("svg")?.style.transform).toBe(
        "rotate(" + toward + "deg)",
      );
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    for (const [hour, , toward] of directions) {
      const cell = screen.getByRole("button", { name: clock(Date.parse(iso(hour - 10))) });
      expect(
        cell.closest("tr")?.querySelector<SVGElement>("td:nth-child(3) svg")?.style.transform,
      ).toBe("rotate(" + toward + "deg)");
    }
  });

  it("opens the illustrated share card from the current break without moving the forecast", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : fixture()),
    );
    const query = "?view=graph&at=" + iso(1);
    const before = selectionUrl(readSelection(query, now));
    history.replaceState(null, "", "/" + query);
    render(<SurfApp />);
    const print = await screen.findByRole("button", { name: /Share an illustrated forecast for/ });
    await waitFor(() => expect(location.search).toBe(before));
    fireEvent.click(print);
    await screen.findByRole("dialog", { name: "Share forecast" });
    expect(screen.getByRole("button", { name: "Copy forecast link" })).toBeDefined();
    fireEvent.click(screen.getByText("Connect an agent"));
    expect(screen.getByText(/Forecast tools are read-only/)).toBeDefined();
    expect(screen.getByText("send_feedback").parentElement?.textContent).toContain(
      "missing or misleading",
    );
    expect(screen.getByRole("button", { name: "Copy MCP address" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Copy question" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Copy session search" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(location.search).toBe(before);
  });
  it("shares the latest public hour without comparing against a local issue", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const spot = catalog.spots[0]!;
    const choice = readSelection("?at=" + iso(0) + "&issue=" + iso(-2), now);
    const current = { spot, day: fixture().spots[0], window: undefined };
    render(<SharePanel current={current} choice={choice} now={now} offline={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy forecast link" }));
    await screen.findByText("Copied");
    const link = new URL(writeText.mock.calls[0]![0]);
    expect(link.origin).toBe(location.origin);
    expect(link.searchParams.get("spot")).toBe(spot.id);
    expect(link.searchParams.get("at")).toBe(iso(0));
    expect(link.searchParams.has("issue")).toBe(false);
  });
  it.each([
    ["Map", "graph"],
    ["Compare", "graph"],
    ["Graph", "graph"],
    ["Table", "table"],
  ] as const)(
    "shares a visible window from %s without changing the sender’s view",
    async (via, view) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      vi.stubGlobal("scrollTo", vi.fn());
      vi.stubGlobal("fetch", async (url: string) =>
        Response.json(url.includes("spots") ? catalog : fixture()),
      );
      const writeText = vi.fn();
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const linked = {
        ...readSelection("?view=graph&at=" + iso(1) + "&issue=" + iso(-2), now),
        session: {
          start: Date.parse(iso(1)),
          end: Date.parse(iso(3)),
          filters: { ...defaultFilters, wind: 12 },
        },
      };
      history.replaceState(null, "", "/" + selectionUrl(linked));
      render(<SurfApp />);
      await screen.findByRole("button", { name: "Clear shared window" });
      const other = via === "Map" || via === "Compare";
      fireEvent.click(screen.getByRole("button", { name: via }));
      const before = location.search;
      fireEvent.click(
        screen.getByRole("button", {
          name: other ? "Share forecast" : /Share an illustrated forecast/,
        }),
      );
      expect(screen.getByRole("dialog").textContent).toContain("Wed, Dec 23 · 11am–1pm PT");
      fireEvent.click(screen.getByRole("button", { name: "Copy forecast link" }));
      await screen.findByText("Copied");
      const url = new URL(writeText.mock.calls[0]![0]);
      expect(readSelection(url.search, now)).toMatchObject({ ...linked, view, compare: false });
      expect(location.search).toBe(before);
    },
  );
  it("labels elapsed selections as model replays and clears the label on reselecting Today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const coast = fixture();
    const empty = {
      waveHeightFt: null,
      peakPeriodSec: null,
      primaryDirectionDeg: null,
      windSpeedKt: null,
      surfaceCondition: "unknown",
      tideFt: null,
      tideTrend: null,
    };
    Object.assign(coast.spots[0]!.windows[6]!, empty);
    Object.assign(coast.spots[0]!.windows[9]!, empty, { windSpeedKt: 0 });
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : coast),
    );
    history.replaceState(null, "", "/?view=table&at=" + iso(-1));
    render(<SurfApp />);
    await screen.findByRole("columnheader", { name: "Surf estimate in feet" });
    expect(screen.getByRole("columnheader", { name: "Wind in knots" })).toBeDefined();
    expect(screen.getByRole("columnheader", { name: "Peak period in seconds" })).toBeDefined();
    expect(
      screen.getByRole("columnheader", { name: "Tide at San Francisco · ft MLLW" }),
    ).toBeTruthy();
    expect(screen.getByText("Replay")).toBeTruthy();
    expect(screen.queryByText(/Past hours show|Three-hour steps|Hourly tide at/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Today,/ }));
    expect(screen.queryByText("Replay")).toBeNull();
    const past = screen.getByRole("button", { name: "9am" });
    expect(past.getAttribute("aria-description")).toBe("Model estimate");
    expect(within(past).getByText("Modeled")).toBeTruthy();
    for (const name of ["6am", "10am"]) {
      const hour = screen.getByRole("button", { name });
      expect(hour.getAttribute("aria-description")).toBeNull();
      expect(within(hour).queryByText("Modeled")).toBeNull();
    }
  });

  it.each([false, true])(
    "clears the mobile nav without pulling back to a late hour after scrolling (moved=%s)",
    async (moved) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      let readingEarlier = false;
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.startsWith("/api/forecast/")) return new Response(null, { status: 503 });
        return Response.json(url.includes("spots") ? catalog : fixture());
      });
      let scrolled = 0;
      const scroll = vi.fn((_x: number, y: number) => {
        scrolled += y;
        readingEarlier = moved;
      });
      vi.stubGlobal("scrollBy", scroll);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.matches("#nav nav")) return new DOMRect(0, 782, 390, 62);
        const top = 446 + (document.querySelector(".outlookRetry") ? 44 : 0) - scrolled;
        if (this.matches(".outlookRetry")) return new DOMRect(0, 300, 390, 44);
        if (this.matches(".tablewrap")) return new DOMRect(0, top, 390, 552);
        if (this.matches("thead")) return new DOMRect(0, top, 390, 34);
        if (this.matches("tr.on")) return new DOMRect(0, top + (readingEarlier ? 800 : 350), 390, 50);
        return new DOMRect();
      });
      history.replaceState(null, "", "/?view=table&interval=1h&at=" + iso(10));
      render(<SurfApp />);
      screen.getByRole("navigation").style.position = "fixed";
      await screen.findByRole("button", { name: "8pm", pressed: true });
      await screen.findByRole("button", { name: /Other days unavailable/ });
      expect(scroll.mock.calls).toEqual(moved ? [[0, 68]] : [[0, 68], [0, 44]]);
      scrolled = 0;
      scroll.mockClear();
      fireEvent.resize(window);
      expect(scroll).not.toHaveBeenCalled();
    },
  );

  it("returns an expired or pinned link to live time via Today, even at the same hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : fixture()),
    );
    for (const query of ["at=", "at=" + iso(0) + "&issue=" + iso(-7)]) {
      history.replaceState(null, "", "/?view=table&" + query);
      const before = render(<SurfApp />);
      await screen.findByText(query === "at=" ? /Requested time unavailable/ : /Forecast changed/);
      fireEvent.click(await screen.findByRole("button", { name: /^Today,/ }));
      await waitFor(() => {
        expect(history.state?.surfLive).toBe(location.search);
        expect(history.state?.surfNotice).toBeUndefined();
        expect(location.search).not.toContain("issue=");
      });
      expect(screen.queryByText(/Requested time unavailable|Forecast changed/)).toBeNull();
      before.unmount();
      vi.setSystemTime(new Date(iso(1)));
      const after = render(<SurfApp />);
      await waitFor(() => expect(new URLSearchParams(location.search).get("at")).toBe(iso(1)));
      after.unmount();
      vi.setSystemTime(now);
    }
  });
  it("keeps the clock live after reload and Back but leaves the same link in a new tab fixed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : fixture()),
    );
    vi.stubGlobal("scrollTo", vi.fn());
    window.history.replaceState(null, "", "/?view=compare");
    const view = render(<SurfApp />);
    await waitFor(() => expect(history.state?.surfLive).toBe(location.search));
    const original = { state: history.state, url: location.search };
    view.unmount();
    vi.setSystemTime(new Date(iso(3)));
    const refreshed = render(<SurfApp />);
    const hour = () => new URLSearchParams(location.search).get("at");
    await waitFor(() => expect(hour()).toBe(iso(3)));
    fireEvent.click(within(screen.getByRole("navigation")).getByText("Forecast"));
    vi.setSystemTime(new Date(iso(4)));
    act(() => {
      history.replaceState(original.state, "", original.url);
      window.dispatchEvent(new PopStateEvent("popstate", { state: original.state }));
    });
    await waitFor(() => expect(hour()).toBe(iso(4)));
    vi.setSystemTime(new Date(iso(5)));
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(hour()).toBe(iso(5)));
    refreshed.unmount();
    history.replaceState(null, "", original.url);
    render(<SurfApp />);
    await screen.findByRole("button", { name: "Find windows" });
    expect(hour()).toBe(iso(0));
    expect(history.state?.surfLive).toBeUndefined();
  });
  it("does not choose between two answers or between an answer and a gap for one instant", () => {
    const data = fixture();
    const one = data.spots[0]!;
    const first = one.windows[0]!;
    one.windows[1]!.forecastAt = "2026-12-23T00:00:00-08:00";
    one.windows[1]!.waveHeightFt = 12;
    expect(CoastResponseSchema.safeParse(data).success).toBe(false);
    one.windows.splice(1, 1);
    one.missingForecastAts = [first.forecastAt];
    expect(CoastResponseSchema.safeParse(data).success).toBe(false);
    one.missingForecastAts = [];
    expect(CoastResponseSchema.safeParse(data).success).toBe(true);
  });
  it("shows a later warning before it starts and keeps the five-day outlook through a failed refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const day = fixture();
    const spot = day.spots[0]!;
    spot.hazards = [{ ...hazards[0]!, startsAt: iso(2), endsAt: iso(4) }];
    const detail = {
      spot: catalog.spots[0],
      generatedAt: spot.generatedAt,
      windows: Array.from({ length: 5 }, (_, i) => ({
        ...spot.windows[10],
        forecastAt: iso(i * 24),
      })),
      observation: null,
    };
    vi.spyOn(ForecastResponseSchema, "parse").mockReturnValue(detail as never);
    let online = true;
    vi.stubGlobal("fetch", async (url: string) => {
      if (!online) return new Response(null, { status: 502 });
      if (url.includes("/api/forecast/"))
        return Response.json({}, { headers: { ETag: '"same-issue"' } });
      return Response.json(url.includes("spots") ? catalog : day);
    });
    history.replaceState(null, "", "/?view=graph");
    render(<SurfApp />);
    fireEvent.click(await screen.findByRole("button", { name: /Later.*Coastal Flood Warning/ }));
    expect(within(screen.getByRole("dialog")).getByText(/10:00 AM PST · Rest of day/)).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    const size = () => [...document.querySelectorAll(".outlook b")].map((b) => b.textContent);
    await waitFor(() => expect(size().filter((s) => s?.includes("ft"))).toHaveLength(5));
    expect(size()).toHaveLength(5);
    const before = size();
    online = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh forecasts" }));
    await screen.findByText(/Showing the last available forecast/);
    expect(size()).toEqual(before);
    expect(screen.queryByText(/Other days unavailable/)).toBeNull();

    let resolve!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    fireEvent.click(document.querySelectorAll(".outlook button")[1]!);
    expect(screen.getByText(/Loading forecast…/)).toBeDefined();
    expect(
      screen.queryByText(/Alert check delayed|No turns available|No height for this hour/),
    ).toBeNull();
    expect(size()).toEqual(before);
    await act(async () => resolve(new Response(null, { status: 503 })));
    expect(screen.getByText(/Previous outlook shown · 10am PST/)).toBeDefined();
    expect(screen.getByText(/Alerts unknown/)).toBeDefined();
    expect(screen.queryByText(/Loading forecast…/)).toBeNull();
    expect(size()).toEqual(before);
    expect(screen.queryByText(/Alert check delayed/)).toBeNull();
  });
  it("chooses tomorrow only when today no longer has two full daylight hours", () => {
    const last = "2026-12-24T01:47:00Z";
    const atThree = new Date("2026-12-23T23:00:00Z");
    expect(searchDate(date, last, atThree)).toBe(date);
    expect(searchDate(date, last, new Date(+atThree + 1))).toBe("2026-12-24");
    expect(searchDate(date, last, new Date("2026-12-24T04:00:00Z"))).toBe("2026-12-24");
    expect(searchDate("2026-12-25", last, now)).toBe("2026-12-25");
    expect(searchDate(date, null, now)).toBe(date);
  });
  it("stops counting a cached morning at the first stale minute and preserves the original reading", () => {
    const data = fixture();
    const entry = data.spots[0]!;
    entry.sunPhases = {
      localDate: date,
      firstLight: iso(-1),
      sunrise: iso(0),
      sunset: iso(3),
      lastLight: iso(4),
    };
    for (const w of entry.windows)
      w.sourceClocks = {
        wave: { updatedAt: iso(-9), expectedCadenceMinutes: 360, graceMinutes: 180 },
        wind: { updatedAt: iso(-1), expectedCadenceMinutes: 60 },
      };
    const kept = coastAt(catalog.spots, data, at, new Date(at))[0]!;
    expect(findWindows(date, [kept], new Date(at), defaultFilters).runs).toHaveLength(1);
    const minute = new Date(at + 60000);
    const expired = coastAt(catalog.spots, data, at, minute)[0]!;
    expect(expired.window?.sourceStatus).toEqual({ wave: "stale", wind: "stale", tide: "fresh" });
    expect(expired.window?.sourceFreshnessMinutes).toBe(541);
    expect(findWindows(date, [expired], minute, defaultFilters).runs).toHaveLength(0);
    expect(kept.window?.sourceStatus.wave).toBe("fresh");
    expect(entry.windows[0]?.sourceStatus.wave).toBe("fresh");
  });
  it("keeps separate warning expiries, groups exact repeats and ages alerts", () => {
    const coast = fixture();
    const list = coastAt(catalog.spots, coast, at, new Date(iso(4)));
    expect(notices(list, at, at + 3600000)).toHaveLength(7);
    expect(notices(list, at, at + 3600000)[0]?.spots).toHaveLength(2);
    expect(notices(list, at + 3600000, at + 7200000)).toHaveLength(6);
    expect(list[0]?.day?.alertCheck?.freshness).toBe("late");
  });
  it("groups matching products once across zones, preserving priority and all shore links", () => {
    const coast = fixture();
    const warning = hazards[0]!;
    const beach = {
      ...warning,
      headline: "Beach Hazards Statement",
      eventType: "Beach Hazards Statement",
    };
    coast.spots[0]!.hazards = [
      { ...warning, headline: "Wind", eventType: "High Wind Watch", severity: "Severe" },
      { ...beach, shoreZone: "CAZ006" },
      { ...beach, shoreZone: "CAZ006" },
      warning,
    ];
    coast.spots[1]!.hazards = [beach, { ...beach, shoreZone: "CAZ505" }];
    const list = coastAt(catalog.spots, coast, at, now);
    const groups = notices(list, at, at + 3600000);
    expect(groups.map(({ notice: n }) => n.headline)).toEqual([
      "Coastal Flood Warning",
      "Beach Hazards Statement",
      "Wind",
    ]);
    expect(groups[1]?.zones).toEqual(["CAZ006", "CAZ505"]);
    expect(groups[1]?.spots).toEqual(catalog.spots.map((s) => s.name));
  });
  it("prints missing bearings as unknown and keeps refresh failures separate from the alert", () => {
    const current = coastAt(catalog.spots, fixture(), at, new Date(iso(4)))[0]!;
    expect(postcard(current, at, true)).toBeUndefined();
    current.window = {
      ...current.window!,
      primaryDirectionDeg: null,
      waveState: {
        semantics: "direct_nearshore",
        calibrationStatus: "modeled_uncalibrated",
        validFrom: iso(0),
        validTo: iso(1),
        sourceResolutionHours: 1,
        modeledNearshoreHeightFt: 4,
        breakingSurfHeightFt: null,
        periodSec: 10,
        directionDeg: null,
      },
    };
    expect(postcard(current, at, true)?.condition).toBe("Clean");
    current.window.sourceStatus.wind = "stale";
    const print = postcard(current, at, true);
    expect(print?.condition).toBe("Unknown");
    expect(print?.metrics[0][2]).toBe("Bearing unknown");
    expect(print?.advisories).toEqual([
      "NWS · Coastal Flood Warning +6",
      "Alert check delayed   /   Update unconfirmed",
    ]);
  });
  it("announces actual map measurements and missing swells", () => {
    const item = coastAt(catalog.spots, fixture(), at, now)[0]!;
    expect(pinLabel(item, "Wind")).toContain("0 knots calm");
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
  it("keeps the Ocean Beach turn off the SF curve and opens the nearest hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
    const coast = fixture();
    const day = coast.spots[0]!;
    const spot = catalog.spots[0]!;
    const turn = {
      eventAt: iso(0.9),
      stationId: "9414275",
      type: "low" as const,
      heightFtMllw: 2.3,
      sourceRunId: "test",
    };
    const sf = { ...turn, stationId: "9414290", eventAt: iso(1.5) };
    day.tideEvents = [turn, sf];
    const current = { spot, day, window: day.windows[10] };
    expect(tides(current).localTurns).toEqual([]);
    day.localTideEvents = [turn, sf];
    expect(tides(current)).toMatchObject({ localTurns: [turn], referenceTurns: [sf] });
    window.history.replaceState(null, "", "/?spot=obsf-north&view=graph&at=" + iso(0));
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("/api/spots") ? catalog : coast),
    );
    const { container } = render(<SurfApp />);
    const button = await screen.findByRole("button", {
      name: /Ocean Beach, outer coast low tide at 10:54am/,
    });
    expect(container.querySelector(".traces")?.textContent).toContain("SF tide");
    expect(container.querySelectorAll(".events button")).toHaveLength(1);
    const target = screen.getByRole("slider", { name: "Forecast hour on charts" });
    Object.assign(target, { scrollIntoView: vi.fn() });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    fireEvent.click(button);
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(target);
    await waitFor(() =>
      expect(Date.parse(new URL(location.href).searchParams.get("at")!)).toBe(Date.parse(iso(1))),
    );
  });

  it("opens one warning summary, keeps 10am at 3h, switches breaks and restores hourly URLs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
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
    const badge = screen.getByRole("button", { name: /Coastal Flood Warning.*7 NWS alerts/ });
    expect(badge.querySelector(".notice-badge")?.textContent).toBe("7");
    fireEvent.click(badge);
    expect(screen.getByRole("dialog").querySelectorAll(".alert")).toHaveLength(7);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "3h" }));
    expect(container.querySelectorAll("tbody tr")).toHaveLength(9);
    expect(selected()).toBe("10am");
    fireEvent.click(screen.getByRole("button", { name: "Select break, Ocean Beach North" }));
    const picker = within(screen.getByRole("dialog", { name: "Choose a break" }));
    const central = picker.getByRole("button", { name: /^Ocean Beach Central/ });
    expect(central.textContent).toContain("3–4");
    fireEvent.click(picker.getByRole("button", { name: "Favorite Ocean Beach Central" }));
    expect(central).toBe(picker.getByRole("button", { name: /^Ocean Beach Central/ }));
    fireEvent.click(central);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "1h" }));
    expect(container.querySelectorAll("tbody tr")).toHaveLength(24);
    expect(readSelection(location.search, now)).toMatchObject({
      at,
      spot: "obsf-central",
      stride: 1,
    });
    expect(nav.getByText("Forecast").getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("button", { name: "Share forecast" })).toBeNull();
    const outlook = screen.getByRole("region", { name: /Seven-day surf estimates/ });
    const card = screen.getByRole("button", { name: /Share an illustrated forecast for/ });
    fireEvent.click(screen.getByRole("button", { name: "Graph" }));
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("10am PST, clean");
    expect(screen.getByRole("region", { name: /Seven-day surf estimates/ })).toBe(outlook);
    expect(screen.getByRole("button", { name: /Share an illustrated forecast for/ })).toBe(card);
    expect(readSelection(location.search, now).view).toBe("graph");
    fireEvent.click(nav.getByText("Map"));
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("10am PST");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/spots",
      "/api/coast?date=" + date,
      "/api/forecast/obsf-north?interval=1h",
      "/api/forecast/obsf-central?interval=1h",
      "/surf/relief/obsf-central.bin",
    ]);
  });
  it("shows sources only from the same forecast issue as the page", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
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
  it("only loads future dates on demand and reuses a completed window search in Compare", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const today = fixture(),
      tomorrow = fixture();
    tomorrow.date = "2026-12-24";
    tomorrow.startAt = iso(14);
    tomorrow.endAt = iso(38);
    for (const [i, day] of [today, tomorrow].entries()) {
      for (const [j, s] of day.spots.entries()) {
        const h = 24 * i;
        s.windows = s.windows.map((w, index) => ({ ...w, forecastAt: iso(h + index - 10) }));
        s.sunPhases = {
          localDate: day.date,
          firstLight: iso(h - 4 + j),
          sunrise: iso(h - 2),
          lastLight: iso(h + 8),
          sunset: iso(h + 7),
        };
      }
    }
    let finish!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    window.history.replaceState(null, "", "/?view=compare");
    const fetch = vi.fn(async (url: string) =>
      url.includes(tomorrow.date)
        ? pending
        : Response.json(url.includes("spots") ? catalog : today),
    );
    vi.stubGlobal("fetch", fetch);
    const { container } = render(<SurfApp />);
    const open = await screen.findByRole("button", { name: "Find windows" });
    expect(screen.queryByRole("button", { name: /dawn/i })).toBeNull();
    expect(fetch.mock.calls.filter(([url]) => url.includes("/api/coast"))).toHaveLength(1);
    fireEvent.click(container.querySelectorAll(".breakname")[1]!);
    fireEvent.click(open);
    await waitFor(() =>
      expect(fetch.mock.calls.some(([url]) => url.includes("2026-12-25"))).toBe(true),
    );
    expect(fetch.mock.calls.filter(([url]) => url.includes(tomorrow.date))).toHaveLength(1);
    await act(() => finish(Response.json(tomorrow)));
    await waitFor(() => expect(document.querySelector(".total")?.textContent).not.toMatch(/Checking/));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: /Thu 24/ }));
    await waitFor(() =>
      expect(readSelection(location.search, now)).toMatchObject({
        date: tomorrow.date,
        at: Date.parse(iso(24)),
        spot: "obsf-central",
      }),
    );
    expect(fetch.mock.calls.filter(([url]) => url.includes(tomorrow.date))).toHaveLength(1);
    expect(fetch.mock.calls.some(([url]) => url.includes("/api/forecast"))).toBe(false);
  });
  it.each([200, 503, "invalid", "missing"])("rechecks only the incomplete day after a %s response", async (status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    window.history.replaceState(null, "", "/?view=compare");
    const reads = new Map<string, number>();
    let offline = false,
      recovered = false;
    let active = 0,
      peak = 0;
    const fetch = vi.fn(async (url: string) => {
      if (url.includes("spots")) return Response.json(catalog);
      const d = url.split("date=")[1]!;
      reads.set(d, (reads.get(d) ?? 0) + 1);
      peak = Math.max(++active, peak);
      await new Promise((resolve) => setTimeout(resolve, 4));
      active--;
      if (offline) return new Response(null, { status: 502 });
      if (status === 503 && d === "2026-12-25" && reads.get(d) === 1)
        return new Response(null, { status });
      const data = fixture();
      data.date = d;
      const slots = hoursOf(d);
      const time = (i: number) => new Date(slots[i]!).toISOString();
      data.startAt = time(0);
      data.endAt = new Date(slots[23]! + 3600000).toISOString();
      for (const s of data.spots) {
        s.sunPhases = {
          localDate: d,
          firstLight: time(7),
          sunrise: time(8),
          sunset: time(15),
          lastLight: time(17),
        };
        s.windows.forEach((w, i) => {
          w.forecastAt = time(i);
        });
      }
      if (recovered) {
        for (const s of data.spots) {
          s.generationId = "new-issue";
          s.generatedAt = iso(0);
          for (const w of s.windows) w.waveHeightFt = 8.1;
        }
      }
      if (typeof status === "string" && d === "2026-12-28" && reads.get(d) === 1) {
        Object.assign(data.spots[0]!, {
          status, generationId: null, generatedAt: null, windows: [], missingForecastAts: slots.map((_, i) => time(i)),
        });
      }
      if (d === "2026-12-29") {
        const last = data.spots[0]!.windows[14]!;
        last.sourceStatus.wave = "missing";
        last.waveHeightFt = null;
      }
      if (status === 200 && d === date && reads.get(d) === 1)
        data.spots[0]!.windows[12]!.sourceStatus.wave = "stale";
      return Response.json(data);
    });
    vi.stubGlobal("fetch", fetch);
    render(<SurfApp />);
    const open = await screen.findByRole("button", { name: "Find windows" });
    expect(reads.size).toBe(1);
    fireEvent.click(open);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(Array.from(reads.values())).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(peak).toBeLessThanOrEqual(2);
    const target = status === 503 ? "2026-12-25" : typeof status === "string" ? "2026-12-28" : date;
    const expectedReads = () => [...reads.keys()].map((d) => (d === target ? 2 : 1));
    fireEvent.click(retry);
    await waitFor(() => expect(reads.get(target)).toBe(2));
    await waitFor(() =>
      expect(document.querySelector(".total")?.textContent).not.toMatch(/Incomplete|Checking/),
    );
    expect(Array.from(reads.values())).toEqual(expectedReads());
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(open);
    await waitFor(() =>
      expect(document.querySelector(".total")?.textContent).not.toMatch(/Incomplete|Checking/),
    );
    expect(Array.from(reads.values())).toEqual(expectedReads());

    expect(document.querySelector(".total")?.textContent).toContain("Limited coverage on tentative days");
    expect(document.querySelector(".total button")).toBeNull();
    expect(screen.getByText(/1 hourly reading missing or stale/)).toBeTruthy();
    const before = document.querySelectorAll(".finder .run").length;
    expect(before).toBeGreaterThan(0);
    offline = true;
    fireEvent(window, new Event("online"));
    await waitFor(() =>
      expect(screen.getAllByText(/Refresh failed · Previous forecast/)).toHaveLength(7),
    );
    expect(document.querySelectorAll(".finder .run:disabled")).toHaveLength(before);
    expect(document.querySelector(".total")?.textContent).toMatch(/^0 windows · Incomplete/);
    offline = false;
    recovered = true;
    fireEvent.click(
      within(document.querySelector(".finder") as HTMLElement).getByRole("button", {
        name: "Retry",
      }),
    );
    await waitFor(() =>
      expect(document.querySelectorAll(".finder .run:enabled")).toHaveLength(before),
    );
    expect(screen.queryByText(/Previous forecast/)).toBeNull();
    vi.stubGlobal("scrollTo", vi.fn());
    const oldRun = document.querySelector(".finder section .run:enabled")!;
    vi.setSystemTime(at + 3600001);
    fireEvent.click(oldRun);
    expect(screen.getByText(/That window has started/)).toBeTruthy();
    await waitFor(() =>
      expect(document.querySelector(".finder section .run:enabled")).toBeTruthy(),
    );
    fireEvent.click(document.querySelector(".finder section .run:enabled")!);
    await waitFor(() =>
      expect(document.querySelector(".outlook [aria-pressed=true]")?.textContent).toContain("8–9"),
    );
    expect(readSelection(location.search, now).date).toBe(date);
    expect(readSelection(location.search, now).at).toBeGreaterThan(Date.now());
    expect(screen.queryByText(/Showing the last available forecast/)).toBeNull();
  });
  it.each([true, false])(
    "keeps clock and issue identity through Pacific midnight (auto=%s)",
    async (auto) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-24T07:59:00Z"));
      window.history.replaceState(
        null,
        "",
        auto ? "/?view=table" : "/?view=table&at=" + iso(13) + "&issue=" + iso(-1),
      );
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.includes("spots")) return Response.json(catalog);
        const page = fixture();
        page.date = url.split("date=")[1]!;
        return Response.json(page);
      });
      render(<SurfApp />);
      await waitFor(() => expect(location.search).toContain("date=" + date));
      vi.setSystemTime(new Date("2026-12-24T08:00:05Z"));
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => expect(location.search).toContain("date=2026-12-24"));
      expect(location.search).not.toContain("issue=");
      expect(readSelection(location.search, new Date()).at).toBe(Date.parse(iso(14)));
      expect(!!screen.queryByText(/Requested time unavailable/)).toBe(!auto);
    },
  );
  it("rechecks an older public response without clocks and never reuses a failed retry as a success", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    let reads = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("spots")) return Response.json(catalog);
      reads++;
      if (reads === 2 || reads === 3) return new Response(null, { status: 502 });
      const data = fixture();
      if (reads > 1) {
        for (const s of data.spots) for (const w of s.windows) w.sourceStatus.wave = "stale";
      }
      return Response.json(data);
    });
    const { result } = renderHook(() => useCoast(date, 0));
    await waitFor(() => expect(result.current.data).toBeDefined());
    const signal = new AbortController().signal;
    const read = (force = false) => result.current.readDay(date, signal, force);
    expect(await read()).toBe(result.current.data);
    expect(reads).toBe(1);
    await act(async () => {
      await expect(read(true)).rejects.toThrow();
    });
    await act(async () => {
      await expect(read()).rejects.toThrow();
    });
    expect(result.current.error).toBe(true);
    await act(async () => {
      await read();
    });
    expect(result.current.error).toBe(false);
    expect(result.current.data?.spots[0]!.windows[0]!.sourceStatus.wave).toBe("stale");
    vi.setSystemTime(new Date(+now + 61_000));
    await act(async () => {
      await read();
    });
    expect(reads).toBe(5);
  });
  it("rechecks other dates after a newer issue and refuses a late response for the prior one", async () => {
    const tomorrow = "2026-12-24";
    let newer = false;
    let reads = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("spots")) return Response.json(catalog);
      const f = fixture();
      f.date = url.split("date=")[1]!;
      if (f.date === tomorrow) reads++;
      if (newer) {
        f.spots[0]!.generationId = "new-issue";
        f.spots[0]!.generatedAt = iso(0);
      }
      return Response.json(f);
    });
    const { result, rerender } = renderHook((refresh: number) => useCoast(date, refresh), {
      initialProps: 0,
    });
    await waitFor(() => expect(result.current.data?.date).toBe(date));
    const read = (d: string, force = false) =>
      result.current.readDay(d, new AbortController().signal, force);
    await act(async () => {
      await read(tomorrow);
    });
    await act(async () => {
      await read(tomorrow);
    });
    expect(reads).toBe(1);
    newer = true;
    await act(async () => {
      await read(date, true);
    });
    await act(async () => {
      expect((await read(tomorrow)).spots[0]!.generationId).toBe("new-issue");
    });
    expect(reads).toBe(2);
    newer = false;
    await act(async () => {
      await expect(read(tomorrow, true)).rejects.toThrow("Superseded");
    });
    rerender(1);
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.data?.spots[0]?.generationId).toBe("new-issue");
  });
  it.each([true, false])(
    "retains the visible forecast and warnings when a background date succeeds and the selected date fails (new issue=%s)",
    async (changed) => {
      let retrying = false;
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.includes("spots")) return Response.json(catalog);
        const data = fixture();
        data.date = url.split("date=")[1]!;
        if (retrying && data.date === date) return new Response(null, { status: 503 });
        if (changed && retrying)
          for (const spot of data.spots) {
            spot.generatedAt = iso(0);
            spot.generationId = "later";
          }
        return Response.json(data);
      });
      const { result, rerender } = renderHook((refresh: number) => useCoast(date, refresh), {
        initialProps: 0,
      });
      await waitFor(() => expect(result.current.data?.date).toBe(date));
      const shown = result.current.data;
      retrying = true;
      if (!changed) rerender(1);
      const read = (d: string) => result.current.readDay(d, new AbortController().signal);
      await act(async () => {
        await read("2026-12-24");
      });
      await waitFor(() => expect(result.current.error).toBe(true));
      expect(result.current.data).toBe(shown);
      expect(result.current.data?.spots[0]?.hazards.length).toBeGreaterThan(0);
      await act(async () => {
        await expect(read(date)).rejects.toThrow();
      });
    },
  );
  it("keeps following the clock when returning through the Compare forecast action", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(
        url.includes("spots") ? catalog : { ...fixture(), date: url.split("date=")[1] || date },
      ),
    );
    history.replaceState(null, "", "/?view=compare");
    render(<SurfApp />);
    await screen.findByRole("button", { name: "Find windows" });
    fireEvent.click(
      within(document.querySelector(".compare") as HTMLElement).getByRole("button", {
        name: "Forecast",
      }),
    );
    expect(screen.queryByRole("button", { name: "Now" })).toBeNull();
    vi.setSystemTime(+now + 3600000);
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(readSelection(location.search, new Date()).at).toBe(at + 3600000));
  });
  it.each(["malformed", "wrong date", "truncated"])(
    "rejects a %s response without displacing a valid date",
    async (kind) => {
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.includes("spots")) return Response.json(catalog);
        if (url.endsWith(date)) return Response.json(fixture());
        return kind === "truncated"
          ? new Response("{")
          : Response.json(kind === "malformed" ? { foo: true } : fixture());
      });
      const { result, rerender } = renderHook((d: string) => useCoast(d, 0), {
        initialProps: String(date),
      });
      await waitFor(() => expect(result.current.data?.date).toBe(date));
      rerender("2026-12-24");
      await waitFor(() => expect(result.current.error).toBe(true));
      rerender(date);
      expect(result.current.error).toBe(false);
      expect(result.current.data?.date).toBe(date);
    },
  );
  it("shares a failed search read while the catalog is delayed and never prefetches", async () => {
    const tomorrow = "2026-12-24";
    let updating = false,
      reads = 0;
    let deliver!: (response: Response) => void;
    const hold = new Promise<Response>((resolve) => {
      deliver = resolve;
    });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("spots")) return updating ? hold : Response.json(catalog);
      if (url.endsWith(date)) return Response.json(fixture());
      if (!updating) return Response.json({ ...fixture(), date: tomorrow });
      if (++reads > 1) return new Promise<Response>(() => {});
      return new Response(null, { status: 503 });
    });
    const { result, rerender } = renderHook((n: number) => useCoast(date, n), {
      initialProps: 0,
    });
    await waitFor(() => expect(result.current.data?.date).toBe(date));
    const search = () => result.current.readDay(tomorrow, new AbortController().signal);
    await act(async () => {
      expect((await search()).date).toBe(tomorrow);
    });
    updating = true;
    rerender(1);
    await act(async () => {
      await result.current.readDay(date, new AbortController().signal);
    });
    expect(reads).toBe(0);
    await act(async () => {
      const results = await Promise.allSettled([search(), search()]);
      expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      deliver(Response.json(catalog));
    });
    expect(reads).toBe(1);
  });
  it("keeps a checked day when the finder times out before reaching it", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("spots") ? catalog : fixture()),
    );
    const { result } = renderHook(() => useCoast(date, 0));
    await waitFor(() => expect(result.current.data).toBeDefined());
    const checked = result.current.data;
    await act(async () => {
      await expect(result.current.readDay(date, AbortSignal.abort("timeout"))).resolves.toBe(
        checked,
      );
    });
    expect(result.current.error).toBe(false);
  });
  it("won't revive a timed-out retry on reopening the finder, even if queued", async () => {
    let reads = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("spots")) return Response.json(catalog);
      reads++;
      if (reads === 2)
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("cancelled")), {
            once: true,
          });
        });
      return Response.json(fixture());
    });
    const { result } = renderHook(() => useCoast(date, 0));
    await waitFor(() => expect(result.current.data).toBeDefined());
    for (const queued of [false, true]) {
      await act(async () => {
        const controller = new AbortController();
        if (queued) controller.abort("timeout");
        const attempt = result.current.readDay(date, controller.signal, true);
        if (!queued) controller.abort("timeout");
        await expect(attempt).rejects.toBeDefined();
      });
      expect(result.current.error).toBe(true);
      await act(async () => {
        await result.current.readDay(date, new AbortController().signal);
      });
      expect(reads).toBe(queued ? 4 : 3);
      expect(result.current.error).toBe(false);
    }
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
    await act(async () => {
      fireEvent.click(screen.getByText("Map"));
      await import("./Atlas");
    });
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
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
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
    fireEvent.click(nav.getByText("Compare"));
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
      fireEvent.click(nav.getByText("Map"));
    });
    expect(created).toHaveBeenCalledOnce();
    expect(created.mock.calls[0]![0].region.span.latitudeDelta).toBeCloseTo(0.597);
    expect(sdk.init).toHaveBeenCalledOnce();
    fireEvent.click(nav.getByText("Compare"));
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
      constructor(host: HTMLElement, options: {
        region: { center: { latitude: number; longitude: number }; span: { latitudeDelta: number } };
      }) {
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
    expect(container.querySelector(".chosen")?.getAttribute("aria-label")).toContain(
      "Central, Surf",
    );
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("11am PST");
    fireEvent.change(screen.getByLabelText("Map region"), { target: { value: "Santa Cruz" } });
    expect(map.region.center.latitude).toBeLessThan(37);
    fireEvent.click(screen.getByLabelText("Center selected break"));
    expect(map.region.center.latitude).toBeGreaterThan(37);
    expect(map.region.center.longitude).toBeCloseTo(catalog.spots[1]!.lon, 6);
    expect(map.region.span.latitudeDelta).toBeLessThan(0.2);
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
    let dockTop = 540;
    Object.defineProperty(container.querySelector(".strip")!, "offsetTop", { get: () => dockTop });
    vi.spyOn(container.querySelector<HTMLElement>("#map")!, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 840, 740));
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        asOf: now,
        stations: [
          {
            stationId: "46237",
            name: "San Francisco Bar",
            lat: 37.74,
            lon: -122.6,
            sourceUrl: "https://www.ndbc.noaa.gov/station_page.php?station=46237",
            status: "fresh",
            observedAt: iso(0),
            waveHeightFt: 5,
            dominantPeriodSec: 11,
            meanWaveDirectionDeg: 280,
            windStatus: "missing",
            windObservedAt: null,
            windSpeedKt: null,
            windDirectionDeg: null,
            windGustKt: null,
          },
          {
            stationId: "46026",
            name: "San Francisco",
            lat: 37.75,
            lon: -122.838,
            sourceUrl: "https://www.ndbc.noaa.gov/station_page.php?station=46026",
            status: "fresh",
            observedAt: iso(0),
            waveHeightFt: 6,
            dominantPeriodSec: 12,
            meanWaveDirectionDeg: 280,
            windStatus: "fresh",
            windObservedAt: iso(0),
            windSpeedKt: 8,
            windDirectionDeg: 300,
            windGustKt: null,
          },
        ],
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Buoys" }));
    });
    expect(project).toHaveBeenCalledWith({ latitude: 37.75, longitude: -122.838 });
    fireEvent.click(screen.getByRole("button", { name: /46026, Waves/ }));
    expect(selected()).toContain("46026, Waves 6 ft");
    // The user pans into the bay, then picks a wave-only buoy with a shorter dock.
    const panned = { ...map.region, center: { ...map.region.center, latitude: 37.741 } };
    map.region = panned;
    dockTop += 18;
    fireEvent.click(screen.getByRole("button", { name: /46237, Waves/ }));
    expect(selected()).toContain("46237, Waves 5 ft");
    expect(map.region).toBe(panned);
    expect(circle()?.getAttribute("cx")).toBe("450");
    expect(map.mapType).toBe("satellite");
    fireEvent.click(screen.getByRole("button", { name: "Breaks" }));
    expect(selected()).toContain("Central, Wind 12 knots");
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("11am PST");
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
    fireEvent.click(nav.getByText("Compare"));
    await act(async () => {
      fireEvent.click(nav.getByText("Map"));
    });
    expect(maps).toHaveLength(1);
    expect(screen.getByText(/Illustrative map/)).toBeTruthy();
  });

  it("reuses the loaded spot catalog across refreshes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        return Response.json(String(url).includes("/api/spots") ? catalog : fixture());
      }),
    );
    render(<SurfApp />);
    await screen.findByText(/Checked 10:53 AM/);
    expect(urls.filter((u) => u === "/api/spots")).toHaveLength(1);
    const coastBefore = urls.filter((u) => u.startsWith("/api/coast")).length;
    fireEvent.click(screen.getByRole("button", { name: "Refresh forecasts" }));
    await waitFor(() =>
      expect(urls.filter((u) => u.startsWith("/api/coast")).length).toBeGreaterThan(coastBefore),
    );
    expect(urls.filter((u) => u === "/api/spots")).toHaveLength(1);
  });
});
