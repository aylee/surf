import type { CoastSpot, CoastWindow, SpotProfile } from "@surf/contracts";
import { relativeWind } from "./surface";

const hour = 3600000;
export type SessionFilters = {
  duration: number;
  wind: number;
  gust: number;
  direction: "any" | "offshore";
  minimum: number;
  size: number;
  surface: "fair" | "clean";
};
export const sessionDefaults: SessionFilters = {
  duration: 2,
  wind: 10,
  gust: Infinity,
  direction: "any",
  minimum: 0,
  size: Infinity,
  surface: "fair",
};

type Sample = CoastWindow & { waveHeightFt: number; windSpeedKt: number };
export type Session = {
  start: number;
  end: number;
  samples: Sample[];
  gust: { maxKt: number | null; reportedHours: number };
};

function usable(w?: CoastWindow): w is Sample {
  return (
    !!w &&
    w.sourceStatus.wave === "fresh" &&
    w.sourceStatus.wind === "fresh" &&
    Number.isFinite(w.waveHeightFt) &&
    Number.isFinite(w.windSpeedKt) &&
    w.surfaceCondition !== null &&
    w.surfaceCondition !== "unknown"
  );
}

// A filter search promises a minimum duration. Only count full hours still
// ahead. The separate recommendation score may use partial civil-light hours.
export function daylightSessions(
  day: CoastSpot | undefined,
  sector: SpotProfile["offshoreWindFromDeg"],
  date: string,
  slots: readonly number[],
  now: Date,
  filters: SessionFilters,
  range?: Pick<Session, "start" | "end">,
) {
  if (
    !Number.isInteger(filters.duration) ||
    filters.duration < 1 ||
    filters.duration > 6 ||
    !(
      filters.minimum >= 0 &&
      filters.size > filters.minimum &&
      filters.wind > 0 &&
      filters.gust > 0
    )
  )
    return null;
  const sun = day?.sunPhases;
  const first = Date.parse(sun?.firstLight ?? ""),
    last = Date.parse(sun?.lastLight ?? "");
  if (
    day?.status !== "available" ||
    sun?.localDate !== date ||
    !(last > first && first >= slots[0]! && last <= slots.at(-1)! + hour)
  )
    return null;
  const byTime = new Map<number, CoastWindow | undefined>();
  for (const w of day.windows) {
    const t = Date.parse(w.forecastAt);
    byTime.set(t, byTime.has(t) ? undefined : w);
  }
  for (const t of day.missingForecastAts) byTime.delete(Date.parse(t));
  const sessions: Session[] = [];
  const gaps: number[] = [];
  let checked = 0;
  let longestMatchHours = 0;
  const excludedHours = {
    belowMinimum: 0,
    atOrAboveLimit: 0,
    windSpeed: 0,
    gust: 0,
    gustUnavailable: 0,
    windDirection: 0,
    surface: 0,
  };
  let samples: Sample[] = [];
  function flush() {
    longestMatchHours = Math.max(longestMatchHours, samples.length);
    if (samples.length >= filters.duration) {
      const start = Date.parse(samples[0]!.forecastAt);
      const readings = samples.flatMap((w) =>
        w.windGustKt != null && Number.isFinite(w.windGustKt) ? [w.windGustKt] : [],
      );
      sessions.push({
        start,
        end: start + samples.length * hour,
        samples,
        gust: {
          maxKt: readings.length ? Math.max(...readings) : null,
          reportedHours: readings.length,
        },
      });
    }
    samples = [];
  }
  for (const t of slots) {
    if (t < now.getTime() || t < first || t + hour > last) continue;
    // Recheck a linked interval on its own even if the latest qualifying run grew.
    if (range && (t < range.start || t + hour > range.end)) continue;
    if (samples.length && t !== Date.parse(samples.at(-1)!.forecastAt) + hour) flush();
    const w = byTime.get(t);
    if (!usable(w) || (filters.direction === "offshore" && relativeWind(sector, w) === "Unknown")) {
      gaps.push(t);
      flush();
      continue;
    }
    checked++;
    // Count each reason independently. A single hour may fail multiple filters.
    const failed = {
      belowMinimum: w.waveHeightFt < filters.minimum,
      atOrAboveLimit: w.waveHeightFt >= filters.size,
      windSpeed: w.windSpeedKt >= filters.wind,
      gust: w.windGustKt !== null && Number.isFinite(w.windGustKt) && w.windGustKt >= filters.gust,
      gustUnavailable: Number.isFinite(filters.gust) && !Number.isFinite(w.windGustKt),
      windDirection: filters.direction === "offshore" && relativeWind(sector, w) !== "Offshore",
      surface: w.surfaceCondition !== "clean" && w.surfaceCondition !== filters.surface,
    };
    let rejected = false;
    for (const reason of Object.keys(failed) as (keyof typeof failed)[]) {
      if (failed[reason]) {
        excludedHours[reason]++;
        rejected = true;
      }
    }
    if (rejected) flush();
    else samples.push(w);
  }
  flush();
  return { sessions, checked, gaps, longestMatchHours, excludedHours };
}
