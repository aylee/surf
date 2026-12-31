import { ageSourceFreshness, type CoastWindow, type ScoredForecastWindow } from "@surf/contracts";
import { relativeWind } from "@surf/forecast-core";
import { z } from "zod";
import { clock, hoursOf, moveDay, surfaceOf, tentative, type Break, zone } from "./model";

const dateLabel = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: zone,
});
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: zone });
export const calendarDay = (at: number) => monthDay.format(at);
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: zone });
const minutes = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  timeZone: zone,
});
export const dayLabel = (at: number) => dateLabel.format(at);
export const hourMs = 3600000;
export const zoneOf = (ms: number) => clock(ms, true).split(" ").at(-1);
const repeat = (ms: number) =>
  clock(ms) === "1am" && (clock(ms - hourMs) === "1am" || clock(ms + hourMs) === "1am");
const minuteLabel = (ms: number) => minutes.format(ms).replace(/\s/g, "").toLowerCase();
export function exact(iso?: string) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  return minuteLabel(ms) + (repeat(ms) ? " " + zoneOf(ms) : "");
}

export function waveSpan(
  state?: Pick<NonNullable<CoastWindow["waveState"]>, "validFrom" | "validTo"> | null,
) {
  if (!state) return;
  const start = Date.parse(state.validFrom),
    end = Date.parse(state.validTo);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
  return timeSpan(start, end);
}

function timeSpan(start: number, end: number) {
  // Disambiguate the repeated hour and intervals crossing the DST boundary.
  const offsetChanges = zoneOf(start) !== zoneOf(end);
  const format = (ms: number) => {
    const time = ms % hourMs === 0 ? clock(ms) : minuteLabel(ms);
    return offsetChanges || repeat(ms) ? time + " " + zoneOf(ms) : time;
  };
  const a = format(start),
    b = format(end);
  // A full Pacific day can be 23 hours. Equal clock labels alone would
  // make a long grid interval look empty.
  if (end - start >= 23 * hourMs) return weekday.format(start) + " " + a + "–" + weekday.format(end) + " " + b;
  // A long period can end in the same meridiem on the next day.
  const shorten = end - start < 12 * hourMs && /[ap]m$/.test(a) && a.slice(-2) === b.slice(-2);
  return (shorten ? a.slice(0, -2) : a) + "–" + b;
}
export const replayNote =
  "Past hours show model estimates. The original forecast and observed conditions may differ.";
export const floored = (now: Date) => Math.floor(now.getTime() / hourMs) * hourMs;

// Never carry a held forecast beyond its validity interval or fill an empty slot.
type Reading = Pick<
  ScoredForecastWindow,
  "forecastAt" | "waveHeightFt" | "windSpeedKt" | "tideFt" | "surfaceCondition" | "sourceFreshness"
>;
export type OutlookDetail = { windows: Reading[] };
const instant = z.iso.datetime({ offset: true });
const hourly = <T extends { forecastAt: string }>(rows?: T[]) =>
  new Map(
    rows?.filter((w) => instant.safeParse(w.forecastAt).success).map((w) => [Date.parse(w.forecastAt), w]),
  );

function forecastSurface(row: Reading | undefined, now: Date) {
  const wind = row?.sourceFreshness?.find((s) => s.capability === "wind");
  if (row?.windSpeedKt == null || !wind || !instant.safeParse(wind.updatedAt).success) return "unknown";
  return ageSourceFreshness(wind, now).status === "fresh" ? (row.surfaceCondition ?? "unknown") : "unknown";
}

// Read adjacent hours as one range, including runs that span two marks.
function describeSurface(hours: { time: number; surface: string }[]) {
  let start = 0;
  const ranges: string[] = [];
  hours.forEach(({ time, surface }, i) => {
    if (hours[i + 1]?.surface === surface) return;
    ranges.push(timeSpan(hours[start]!.time, time + hourMs) + " " + surface);
    start = i + 1;
  });
  return ranges.length === 1 ? "All day " + hours[0]!.surface : ranges.join(", ");
}

export function outlook(
  days: string[],
  date: string,
  at: number,
  current: Break,
  now: Date,
  detail?: OutlookDetail | null,
) {
  const issue = hourly(detail?.windows);
  const active = hourly(current.day?.windows);
  const forecast = days.map((d) => {
    const selected = date === d;
    const times = hoursOf(d);
    const target = selected ? at : moveDay(at, d);
    const samples = times.map((t) => (selected && current.day ? active : issue).get(t));
    // A previous issue can carry the height outlook during a day switch.
    // A loaded day can still identify a matched issue even if its own rows are missing.
    const surfaces = times.map((time) => {
      if (!current.day) return { time, surface: "unknown" };
      const surface = selected ? surfaceOf(active.get(time)) : forecastSurface(issue.get(time), now);
      return { time, surface };
    });
    const values = samples.map((w) => w?.waveHeightFt ?? null);
    return {
      date: d,
      selected,
      times,
      // Midnight, 8am and 4pm Pacific. Only the first band changes length on DST days.
      bands: [surfaces.slice(0, -16), surfaces.slice(-16, -8), surfaces.slice(-8)],
      conditions: describeSurface(surfaces),
      values,
      hasData: samples.some(
        (w) => w?.waveHeightFt != null || w?.windSpeedKt != null || w?.tideFt != null,
      ),
      covered: values.filter((v) => v != null).length,
      target,
      height: values[times.indexOf(target)] ?? null,
    };
  });
  // Legacy issues can end early. Newer issues may contain entirely empty
  // rows. Keep intermediate gaps, wind/tide-only days and direct links.
  while (detail && tentative(forecast.length - 1)) {
    const last = forecast.at(-1)!;
    if (last.selected || last.hasData) break;
    forecast.pop();
  }
  const max = Math.max(1, ...forecast.flatMap((d) => d.values.map((v) => v ?? 0)));
  return { forecast, max };
}

export function windRelation({ spot }: Break, row?: CoastWindow) {
  return relativeWind(spot.offshoreWindFromDeg, row);
}

export const hourName = (t: number, slots: number[]) => clock(t, slots.length > 24);
