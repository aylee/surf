import {
  ageCoastSpot,
  CoastDateSchema,
  PRIMARY_SPOT_DAYS,
  SPOT_FORECAST_DAYS,
  type ApiSpot,
  type CoastResponse,
  type CoastSpot,
  type CoastWindow,
  type ForecastHazard,
} from "@surf/contracts";
import { localDateParts } from "../forecast-view";
import { forecastSlotTimestamps, nextLocalDateKey } from "./time";
import { readSession, writeSession, type LinkedSession } from "./window-link";

export const zone = "America/Los_Angeles";
const renderedDays = new Map<string, number[]>();
const hourNumber = new Intl.DateTimeFormat("en-US", {
  timeZone: zone,
  hour: "2-digit",
  hourCycle: "h23",
});
// A surface estimate depends on the wind sample for that exact hour.
export function surfaceOf(row?: CoastWindow) {
  return row?.sourceStatus.wind === "fresh" && row.windSpeedKt != null
    ? (row.surfaceCondition ?? "unknown")
    : "unknown";
}
export const hourOf = (at: number) => Number(hourNumber.format(at));
export function hoursOf(date: string) {
  let hours = renderedDays.get(date);
  if (!hours) {
    hours = forecastSlotTimestamps(date, "1h", zone);
    if (renderedDays.size >= 8) renderedDays.delete(renderedDays.keys().next().value!);
    renderedDays.set(date, hours);
  }
  return hours.slice();
}
export type View = "atlas" | "table" | "graph";
export type Selection = {
  swell?: boolean;
  outlook?: string;
  session?: LinkedSession;
  issue?: string;
  unavailable?: boolean;
  spot: string;
  date: string;
  at: number;
  view: View;
  compare: boolean;
  stride: 1 | 3;
};
export type Break = { spot: ApiSpot; day: CoastSpot | undefined; window: CoastWindow | undefined };

export function tideReference(spot: ApiSpot) {
  const { name } = spot.sourceMap.coopsTide;
  if (name === "San Francisco") return "SF";
  if (name === "Pillar Point Harbor") return "Pillar Pt";
  return name.split(",")[0]!;
}

export function tides({ spot, day }: Break) {
  const ref = spot.sourceMap.coopsTide;
  const local =
    ref.localSubordinateStation?.referenceStationId === ref.stationId
      ? ref.localSubordinateStation
      : undefined;
  const referenceTurns = (day?.tideEvents ?? []).filter((e) => e.stationId === ref.stationId);
  const localTurns = local
    ? (day?.localTideEvents ?? []).filter((e) => e.stationId === local.stationId)
    : [];
  return { ref, local, referenceTurns, localTurns };
}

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
  if (spot.lat > 37.82) return "Marin";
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
export const tentative = (dayIndex: number) => dayIndex >= PRIMARY_SPOT_DAYS;
export function forecastDates(now: Date) {
  const dates = [localDateParts(now, zone).key];
  while (dates.length < SPOT_FORECAST_DAYS) dates.push(nextLocalDateKey(dates.at(-1)!));
  return dates;
}
// The copied search asks for two complete hours, starting on the hour.
export function searchDate(date: string, lastLight: string | null | undefined, now: Date) {
  const [today, tomorrow] = forecastDates(now);
  const next = Math.ceil(+now / 3600000) * 3600000;
  if (today === date && lastLight && next + 7200000 > Date.parse(lastLight)) return tomorrow!;
  return date;
}
export function moveDay(at: number, date: string) {
  const slots = hoursOf(date);
  const hour = hourOf(at);
  return slots.find((slot) => hourOf(slot) >= hour) ?? slots.at(-1)!;
}
function absoluteTime(value: string) {
  // A local clock reads differently on another phone. Date.parse also
  // silently advances February 30 and 24:00 into the next day.
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/i.test(
      value,
    )
  )
    return NaN;
  const date = value.slice(0, 10);
  const noon = Date.parse(date + "T12:00:00Z");
  return Number.isFinite(noon) && new Date(noon).toISOString().startsWith(date)
    ? Date.parse(value)
    : NaN;
}
export function readSelection(search: string, now = new Date()): Selection {
  const q = new URLSearchParams(search);
  const requested = absoluteTime(q.get("at") ?? "");
  const issue = absoluteTime(q.get("issue") ?? "");
  const dates = forecastDates(now);
  const requestedDay =
    q.get("date") ??
    (Number.isFinite(requested) ? localDateParts(new Date(requested), zone).key : dates[0]!);
  const validDate = dates.includes(requestedDay);
  const date = validDate ? requestedDay : dates[0]!;
  const hour = (ms: number) => Math.floor(ms / 3600000) * 3600000;
  const validTime =
    validDate && Number.isFinite(requested) && hoursOf(date).includes(hour(requested));
  const unavailable = !validDate || (q.has("at") && !validTime);
  const at = validTime
    ? hour(requested)
    : date === dates[0]
      ? hour(now.getTime())
      : moveDay(now.getTime(), date);
  const v = q.get("view");
  // The offshore calendar is independent of the hour at the break. Retain
  // expired dates so a shared link can explain why its day has rolled off.
  const outlook = CoastDateSchema.safeParse(q.get("outlook")).data;
  const offshore =
    outlook && q.getAll("outlook").length === 1 &&
    v !== "map" && v !== "atlas" && v !== "compare" && q.get("compare") !== "1";
  return {
    ...(offshore && { outlook }),
    ...(q.get("swell") === "1" && { swell: true }),
    unavailable,
    session: validTime ? readSession(q, hoursOf(date)) : undefined,
    issue: !unavailable && Number.isFinite(issue) ? new Date(issue).toISOString() : undefined,
    spot: q.get("spot") || "obsf-north",
    date,
    at,
    view:
      v === "atlas" || v === "map"
        ? "atlas"
        : v === "table" || v === "compare" || (!v && q.has("spot"))
          ? "table"
          : "graph",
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
  if (s.swell) q.set("swell", "1");
  if (s.outlook) q.set("outlook", s.outlook);
  if (s.issue) q.set("issue", s.issue);
  if (s.session) writeSession(q, s.session);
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
  return prepareCoast(spots, data, now)(at);
}
export function prepareCoast(spots: ApiSpot[], data: CoastResponse | undefined, now: Date) {
  const byId = new Map(data?.spots.map((s) => [s.spotId, s]));
  const coast = [...spots]
    .sort((a, b) => b.lat - a.lat || a.lon - b.lon)
    .map((spot) => {
      const original = byId.get(spot.id);
      const day = original && ageCoastSpot(original, now);
      const windows = new Map(day?.windows.map((w) => [Date.parse(w.forecastAt), w]));
      return { spot, day, windows };
    });
  return (at: number): Break[] =>
    coast.map(({ spot, day, windows }) => ({ spot, day, window: windows.get(at) }));
}
export type Notice = { notice: ForecastHazard; spots: string[]; zones: string[] };
export function notices(list: Break[], start: number, end: number): Notice[] {
  const groups = new Map<string, Notice>();
  for (const { spot, day } of list)
    for (const notice of day?.hazards ?? []) {
      if (
        (notice.startsAt && Date.parse(notice.startsAt) >= end) ||
        (notice.endsAt && Date.parse(notice.endsAt) <= start)
      )
        continue;
      const key = JSON.stringify([
        notice.sourceId,
        notice.eventType,
        notice.severity,
        notice.headline,
        notice.startsAt,
        notice.endsAt,
      ]);
      const entry: Notice = groups.get(key) ?? { notice, spots: [], zones: [] };
      if (notice.shoreZone && !entry.zones.includes(notice.shoreZone))
        entry.zones.push(notice.shoreZone);
      if (!entry.spots.includes(spot.name)) entry.spots.push(spot.name);
      groups.set(key, entry);
    }
  const priority = ({ notice }: Notice) => {
    const label = notice.eventType || notice.headline;
    if (notice.severity?.toLowerCase() === "extreme") return 6;
    if (/\bwarning\b/i.test(label)) return 5;
    if (/\b(?:beach hazards|high surf|rip current)\b/i.test(label)) return 4;
    if (notice.severity?.toLowerCase() === "severe") return 3;
    if (/\bwatch\b/i.test(label)) return 2;
    return notice.severity?.toLowerCase() === "moderate" ? 1 : 0;
  };
  return Array.from(groups.values()).sort((a, b) => priority(b) - priority(a));
}
export function noticeLabel(items: Notice[]) {
  const first = items[0]?.notice;
  if (!first) return "";
  const label = first.eventType || first.headline.split(/\s+issued\b/i)[0];
  const headline = label && label.length <= 40 ? label : first.headline.match(/\bWarning\b/i)?.[0];
  return headline
    ? headline + (items.length > 1 ? " +" + (items.length - 1) : "")
    : items.length + " NWS " + (items.length === 1 ? "alert" : "alerts");
}
export const checkDelayed = (s: Break) =>
  s.day?.alertCheck?.status !== "succeeded" || s.day.alertCheck.freshness === "late";
export function windArrow(from: number) {
  return (from + 180) % 360;
}
