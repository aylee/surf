// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SpotsResponseSchema, type CoastSpot, type SourceFreshness } from "@surf/contracts";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { hoursOf, type Break } from "./model";
import { Outlook } from "./Outlook";
import { outlook } from "./timetable";

const spot = SpotsResponseSchema.parse({ spots: [NORCAL_SPOTS[0]], sourceNote: "test" }).spots[0]!;
const day: CoastSpot = {
  spotId: spot.id, generatedAt: null, generationId: null, status: "available",
  windows: [], missingForecastAts: [], hazards: [], alertCheck: null, sunPhases: null, tideEvents: [],
};
const current: Break = { spot, day, window: undefined };
const now = new Date("2026-03-07T18:00Z");
const wind: SourceFreshness = {
  capability: "wind", sourceId: "demo", sourceRunId: null, updatedAt: now.toISOString(),
  freshnessMinutes: 0, status: "fresh", expectedCadenceMinutes: 60, graceMinutes: 10,
};

function sample(forecastAt: string, surfaceCondition: "clean" | "choppy" | "fair") {
  return { forecastAt, surfaceCondition, windSpeedKt: 0, waveHeightFt: null, tideFt: null, sourceFreshness: [wind] };
}

afterEach(cleanup);

it.each([
  ["2026-03-07", "2026-03-08", "-07:00"],
  ["2026-10-31", "2026-11-01", "-08:00"],
])("samples the Pacific clock on a DST change after %s", (date, next, offset) => {
  const windows = [
    sample(next + "T16:00:00" + offset, "fair"),
    sample(next + "T08:00:00" + offset, "clean"),
    sample(next + "T12:00:00" + offset, "choppy"),
  ];
  const view = outlook([date, next], date, hoursOf(date)[10]!, current, now, { windows });
  const { bands, times } = view.forecast[1]!;
  expect(bands.map((band) => band.length)).toEqual([times.length - 16, 8, 8]);
  expect(bands.flat().map((s) => s.time)).toEqual(hoursOf(next));
  expect(bands[1]![0]!.surface).toBe("clean");
  expect(bands[1]![4]!.surface).toBe("choppy");
  expect(bands[2]![0]!.surface).toBe("fair");
});

it("keeps the two 1am readings distinct in the marks and their description", () => {
  const date = "2026-10-31";
  const next = "2026-11-01";
  const windows = [
    sample(next + "T01:00:00-07:00", "clean"),
    sample(next + "T01:00:00-08:00", "fair"),
  ];
  const view = outlook([date, next], date, hoursOf(date)[10]!, current, now, { windows });
  const { bands, conditions } = view.forecast[1]!;
  expect(bands[0]!.slice(1, 3).map((s) => s.surface)).toEqual(["clean", "fair"]);
  expect(conditions).toContain("1am PDT–1am PST clean, 1am PST–2am fair");
});

it("never fills coast gaps from detail or colors a previous issue, even with valid heights", () => {
  const date = "2026-03-07";
  const at = hoursOf(date)[8]!;
  const windows = [{ ...sample(new Date(at).toISOString(), "clean"), waveHeightFt: 6 }];
  for (const active of [current, { ...current, day: undefined }]) {
    const tile = outlook([date], date, at, active, now, { windows }).forecast[0]!;
    expect(tile.height).toBe(active.day ? null : 6);
    expect(tile.conditions).toBe("All day unknown");
  }
});

it("keeps matched conditions on other days when the selected day has no rows", () => {
  const date = "2026-03-07";
  const next = "2026-03-08";
  const windows = [sample(next + "T11:00:00-07:00", "clean")];
  const missing: Break = {
    ...current,
    day: { ...day, status: "missing", generationId: "matched", generatedAt: now.toISOString() },
  };
  const view = outlook([date, next], date, hoursOf(date)[11]!, missing, now, { windows });
  expect(view.forecast[0]?.conditions).toBe("All day unknown");
  expect(view.forecast[1]?.conditions).toContain("11am–12pm clean");
  const pending = { ...current, day: undefined };
  const loading = outlook([date, next], date, hoursOf(date)[11]!, pending, now, { windows });
  expect(loading.forecast[1]?.conditions).toBe("All day unknown");
});

it("does not turn a date-only forecast into 4pm on the previous Pacific day", () => {
  const date = "2026-03-07";
  const next = "2026-03-08";
  const windows = [{ ...sample(next, "clean"), waveHeightFt: 6 }];
  const view = outlook([date, next], next, hoursOf(next)[15]!, current, now, { windows });
  expect(view.forecast[0]?.conditions).toBe("All day unknown");
  expect(view.forecast[0]?.height).toBeNull();
  expect(view.forecast[0]?.covered).toBe(0);
});

it("does not color wind with an absent or malformed source clock", () => {
  const date = "2026-03-07";
  const next = "2026-03-08";
  const windows = [null, date, "2026-03-07 00:00:00Z"].map((updatedAt, i) => ({
    ...sample(new Date(hoursOf(next)[i + 6]!).toISOString(), "clean"),
    sourceFreshness: [{ ...wind, updatedAt }],
  }));
  const asOf = new Date("2026-03-07T00:15Z");
  const view = outlook([date, next], date, hoursOf(date)[10]!, current, asOf, { windows });
  expect(view.forecast[1]?.conditions).toBe("All day unknown");
});

it("keeps fixed samples while scrubbing and loses color when the wind clock expires", () => {
  const [date, next] = ["2026-03-07", "2026-03-08"] as const;
  const windows = [
    { ...sample(next + "T08:00:00-07:00", "clean"), waveHeightFt: 3 },
    { ...sample(next + "T12:00:00-07:00", "fair"), windSpeedKt: null },
    { ...sample(next + "T16:00:00-07:00", "choppy"), sourceFreshness: undefined },
  ];
  const renderAt = (hour: number, clock = now) => (
    <Outlook current={current} at={hoursOf(date)[hour]!} now={clock} date={date} days={[date, next]}
      detail={{ windows }} select={() => {}} />
  );
  const { container, rerender } = render(renderAt(8));
  const button = within(container).getAllByRole("button")[1]!;
  const marks = () => button.querySelectorAll(".day-marks i span:not(.unknown)");
  expect(button.getAttribute("aria-description")).toContain("8–9am clean");
  expect(marks()).toHaveLength(1);
  rerender(renderAt(12));
  expect(marks()).toHaveLength(1);
  rerender(renderAt(12, new Date(now.getTime() + 71 * 60_000)));
  expect(marks()).toHaveLength(0);
  expect(button.getAttribute("aria-description")).toBe("All day unknown");
});
