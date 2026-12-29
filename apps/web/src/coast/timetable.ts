import type { CoastWindow, ForecastResponse } from "@surf/contracts";
import { relativeWind } from "@surf/forecast-core";
import { clock, hoursOf, moveDay, type Break, zone } from "./model";

const dateLabel = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: zone,
});
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: zone });
const minutes = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  timeZone: zone,
});
export const dayLabel = (at: number) => dateLabel.format(at);
export const hourMs = 3600000;
const zoneOf = (ms: number) => clock(ms, true).split(" ").at(-1);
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
  return (/[ap]m$/.test(a) && a.slice(-2) === b.slice(-2) ? a.slice(0, -2) : a) + "–" + b;
}
export const replayNote =
  "Past hours show model estimates. The original forecast and observed conditions may differ.";
export const floored = (now: Date) => Math.floor(now.getTime() / hourMs) * hourMs;

// Never carry a held forecast beyond its validity interval or fill an empty slot.
export const hourly = (
  slots: number[],
  data?: Pick<CoastWindow, "forecastAt" | "waveHeightFt">[],
) => {
  const byTime = new Map(data?.map((w) => [Date.parse(w.forecastAt), w.waveHeightFt]));
  return slots.map((t) => byTime.get(t) ?? null);
};

export function outlook(
  days: string[],
  date: string,
  at: number,
  current: Break,
  detail?: ForecastResponse | null,
) {
  const forecast = days.map((d) => {
    const selected = date === d;
    const times = hoursOf(d);
    const target = selected ? at : moveDay(at, d);
    const values = hourly(times, selected && current.day ? current.day.windows : detail?.windows);
    return {
      date: d,
      selected,
      times,
      values,
      target,
      height: values[times.indexOf(target)] ?? null,
    };
  });
  const max = Math.max(1, ...forecast.flatMap((d) => d.values.map((v) => v ?? 0)));
  return { forecast, max };
}

export function windRelation({ spot }: Break, row?: CoastWindow) {
  return relativeWind(spot.offshoreWindFromDeg, row);
}

export const hourName = (t: number, slots: number[]) => clock(t, slots.length > 24);
