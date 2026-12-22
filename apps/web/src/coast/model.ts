import {
  ageAlertCheck,
  ageRegionalSwell,
  type ApiSpot,
  type CoastResponse,
  type CoastSpot,
  type CoastWindow,
  type ForecastHazard,
} from "@surf/contracts";
import { localDateParts } from "../forecast-view";
import {
  forecastSlotTimestamps,
  localHourForTimestamp,
  nextLocalDateKey,
} from "../features/workbench/workbench-time";

export const zone = "America/Los_Angeles";
export const hoursOf = (date: string) => forecastSlotTimestamps(date, "1h", zone);
export type View = "atlas" | "table" | "graph";
export type Selection = {
  issue?: string;
  spot: string;
  date: string;
  at: number;
  view: View;
  compare: boolean;
  stride: 1 | 3;
};
export type Break = { spot: ApiSpot; day: CoastSpot | undefined; window: CoastWindow | undefined };

const formatter = new Intl.DateTimeFormat("en-US", { hour: "numeric", timeZone: zone });
const longTime = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: zone,
  timeZoneName: "short",
});
const timeZoneName = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  timeZone: zone,
  timeZoneName: "short",
});
export function clock(ms: number, repeat = false) {
  const label = formatter.format(ms).replace(/\s+/g, "").toLowerCase();
  return repeat
    ? label + " " + timeZoneName.formatToParts(ms).find((p) => p.type === "timeZoneName")?.value
    : label;
}
export const stamp = (iso?: string | null) =>
  iso && Number.isFinite(Date.parse(iso)) ? longTime.format(Date.parse(iso)) : "Unavailable";
export const number = (value: number | null | undefined, places = 0) =>
  value == null || !Number.isFinite(value) ? "—" : value.toFixed(places).replace(/\.0$/, "");
export const short = (name: string) =>
  name
    .replace("Ocean Beach ", "OB ")
    .replace(" / Pacifica", "")
    .replace(" — Wharf/Brighton", "")
    .replace("Pleasure Point", "Pleasure Pt.");
export function area(spot: ApiSpot) {
  if (spot.lat < 37) return "Santa Cruz";
  if (spot.lat < 37.7) return "San Mateo";
  if (spot.lat > 37.805) return "Marin";
  return "San Francisco";
}
export const source = (row?: CoastWindow) => {
  switch (row?.waveState?.semantics) {
    case "direct_nearshore":
      return "Nearshore";
    case "cove_proxy":
      return "Proxy";
    case "nws_fallback":
      return "NWS grid";
    default:
      return "No wave data";
  }
};
export function forecastDates(now: Date) {
  const dates = [localDateParts(now, zone).key];
  while (dates.length < 5) dates.push(nextLocalDateKey(dates.at(-1)!));
  return dates;
}
export function moveDay(at: number, date: string) {
  const slots = hoursOf(date);
  const hour = localHourForTimestamp(at, zone);
  return slots.find((slot) => localHourForTimestamp(slot, zone) >= hour) ?? slots.at(-1)!;
}
export function readSelection(search: string, now = new Date()): Selection {
  const q = new URLSearchParams(search);
  const requested = Date.parse(q.get("at") ?? "");
  const issue = q.get("issue") ?? "";
  const dates = forecastDates(now);
  const requestedDay =
    q.get("date") || (Number.isFinite(requested) ? localDateParts(new Date(requested), zone).key : "");
  const date = dates.includes(requestedDay) ? requestedDay : dates[0]!;
  const floor = Math.floor(requested / 3600000) * 3600000;
  const at = hoursOf(date).includes(floor) ? floor : moveDay(now.getTime(), date);
  const v = q.get("view");
  return {
    issue: Number.isFinite(Date.parse(issue)) ? new Date(issue).toISOString() : undefined,
    spot: q.get("spot") || "obsf-north",
    date,
    at,
    view:
      v === "graph" || v === "charts"
        ? "graph"
        : v === "table" || v === "compare" || (!v && q.has("spot"))
          ? "table"
          : "atlas",
    compare: v === "compare" || q.get("compare") === "1",
    stride: q.get("interval") === "1h" ? 1 : 3,
  };
}
export function selectionUrl(s: Selection) {
  const q = new URLSearchParams({
    spot: s.spot,
    view: s.view,
    interval: s.stride + "h",
    date: s.date,
    at: new Date(s.at).toISOString(),
  });
  if (s.compare) q.set("compare", "1");
  if (s.issue) q.set("issue", s.issue);
  return "?" + q;
}

export function resolveBreak(spots: ApiSpot[], id: string) {
  const key = id.trim().toLowerCase();
  return (
    spots.find((s) => s.id === key) ??
    spots.find((s) => [s.name, ...s.aliases].some((a) => a.toLowerCase() === key))
  );
}
export function coastAt(
  spots: ApiSpot[],
  data: CoastResponse | undefined,
  at: number,
  now: Date,
): Break[] {
  const byId = new Map(data?.spots.map((s) => [s.spotId, s]));
  return [...spots]
    .sort((a, b) => b.lat - a.lat || a.lon - b.lon)
    .map((spot) => {
      const original = byId.get(spot.id);
      const day = original && {
        ...original,
        alertCheck: original.alertCheck && ageAlertCheck(original.alertCheck, now),
        windows: original.windows.map((w) =>
          w.regionalSwell ? { ...w, regionalSwell: ageRegionalSwell(w.regionalSwell, now) } : w,
        ),
      };
      return { spot, day, window: day?.windows.find((w) => Date.parse(w.forecastAt) === at) };
    });
}
export type Notice = { notice: ForecastHazard; spots: string[] };
export function notices(list: Break[], start: number, end: number): Notice[] {
  const groups = new Map<string, Notice>();
  for (const { spot, day } of list)
    for (const notice of day?.hazards ?? []) {
      if (
        (notice.startsAt && Date.parse(notice.startsAt) >= end) ||
        (notice.endsAt && Date.parse(notice.endsAt) <= start)
      )
        continue;
      const key = JSON.stringify([notice.sourceId, notice.headline, notice.startsAt, notice.endsAt]);
      const entry = groups.get(key) ?? { notice, spots: [] as string[] };
      if (!entry.spots.includes(spot.name)) entry.spots.push(spot.name);
      groups.set(key, entry);
    }
  const priority = (n: Notice) =>
    /warning/i.test(n.notice.headline) ? 2 : /watch/i.test(n.notice.headline) ? 1 : 0;
  return Array.from(groups.values()).sort((a, b) => priority(b) - priority(a));
}
export const checkDelayed = (s: Break) =>
  s.day?.alertCheck?.status !== "succeeded" || s.day.alertCheck.freshness === "late";
export function windArrow(from: number) {
  return (from + 180) % 360;
}
