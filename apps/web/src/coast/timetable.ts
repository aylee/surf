import type { CoastWindow } from "@surf/contracts";
import { relativeWind } from "@surf/forecast-core";
import { clock, hoursOf, moveDay, tentative, type Break, zone } from "./model";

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

export function timeSpan(start: number, end: number) {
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
type Reading = Pick<CoastWindow, "forecastAt" | "waveHeightFt" | "windSpeedKt" | "tideFt">;
const hourly = (rows?: Reading[]) =>
  new Map(rows?.map((w) => [Date.parse(w.forecastAt), w]));

export function outlook(
  days: string[],
  date: string,
  at: number,
  current: Break,
  detail?: { windows: Reading[] } | null,
) {
  const issue = hourly(detail?.windows);
  const active = current.day ? hourly(current.day.windows) : issue;
  const forecast = days.map((d) => {
    const selected = date === d;
    const times = hoursOf(d);
    const target = selected ? at : moveDay(at, d);
    const samples = times.map((t) => (selected ? active : issue).get(t));
    const values = samples.map((w) => w?.waveHeightFt ?? null);
    return {
      date: d,
      selected,
      times,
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
