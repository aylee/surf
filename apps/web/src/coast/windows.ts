import { fetchSurf } from "../telemetry";
import { CoastResponseSchema, type CoastResponse } from "@surf/contracts";
import { daylightSessions, type Session, type SessionFilters } from "@surf/forecast-core";
import { checkDelayed, hoursOf, notices, type Break } from "./model";

export { sessionDefaults as defaultFilters } from "@surf/forecast-core";
export type Filters = SessionFilters;
export type Run = Session & { id: string; name: string; alerts: string[]; issue?: string };

type Exclusions = NonNullable<ReturnType<typeof daylightSessions>>["excludedHours"];
export type Miss = {
  name: string;
  checked: number;
  gaps: number;
  longest: number;
  excluded: Exclusions;
};

// Older public coast responses carry status but no clocks. Do not keep
// presenting their status indefinitely when someone is choosing a session.
const validUntil = new WeakMap<CoastResponse, number>();
export const recheckAt = (day?: CoastResponse) =>
  day ? (validUntil.get(day) ?? Infinity) : Infinity;

export async function loadDay(date: string, signal: AbortSignal) {
  const response = await fetchSurf("coast", "/api/coast?date=" + date, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Forecast unavailable");
  const day = CoastResponseSchema.parse(await response.json());
  if (day.date !== date) throw new Error("Wrong Pacific date");
  if (
    day.spots.some((spot) =>
      spot.windows.some(
        (w) =>
          (w.sourceStatus.wave === "fresh" && !w.sourceClocks?.wave) ||
          (w.sourceStatus.wind === "fresh" && !w.sourceClocks?.wind),
      ),
    )
  ) {
    validUntil.set(day, Date.now() + 60000);
  }
  return day;
}

export function findWindows(date: string, list: Break[], now: Date, filters: Filters) {
  const slots = hoursOf(date);
  const runs: Run[] = [];
  const misses: Miss[] = [];
  let gaps = 0,
    checked = 0,
    unavailable = 0;
  for (const item of list) {
    const { spot, day } = item;
    const scan = daylightSessions(day, spot.offshoreWindFromDeg, date, slots, now, filters);
    if (!scan) {
      unavailable++;
      continue;
    }
    checked += scan.checked;
    gaps += scan.gaps.length;
    if (!scan.sessions.length && scan.checked > 0) {
      misses.push({
        name: spot.name,
        checked: scan.checked,
        gaps: scan.gaps.length,
        longest: scan.longestMatchHours,
        excluded: scan.excludedHours,
      });
    }
    for (const session of scan.sessions) {
      const alerts = notices([item], session.start, session.end).map(
        ({ notice }) => notice.eventType || notice.headline,
      );
      if (checkDelayed(item)) alerts.push("NWS check delayed");
      runs.push({ ...session, id: spot.id, name: spot.name, alerts, issue: day?.generatedAt ?? undefined });
    }
  }
  return { date, misses, runs: runs.sort((a, b) => a.start - b.start), checked, unavailable, gaps };
}
