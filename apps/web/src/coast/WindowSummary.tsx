import { X } from "lucide-react";
import { daylightSessions, type Session, type SessionFilters } from "@surf/forecast-core";
import { confidenceLabel } from "../forecast-view";
import { checkDelayed, clock, hoursOf, notices, number, source, stamp, type Break, type Selection } from "./model";
import { hourMs } from "./timetable";
import "./window-summary.css";

function criteria(f: SessionFilters) {
  return [
    Number.isFinite(f.size) ? f.minimum + " to <" + f.size + " ft" : f.minimum + " ft+",
    (f.direction === "offshore" ? "Offshore" : "Wind") + " <" + f.wind + " kt",
    Number.isFinite(f.gust) && "Gusts <" + f.gust + " kt",
    f.surface === "fair" ? "Fair or clean" : "Clean",
    f.duration + "h+ of daylight",
  ].filter(Boolean).join(" · ");
}

function uncertainty({ samples, gust }: Session) {
  const confidence = confidenceLabel(Math.min(...samples.map((w) => w.confidence)));
  const basis = [...new Set(samples.map(source))].join(" / ");
  return [
    basis + (samples.some((w) => w.waveState?.calibrationStatus.endsWith("_uncalibrated")) ? ", uncalibrated" : ""),
    confidence + " confidence",
    gust.maxKt == null ? "Gusts unknown" : "Gusts to " + number(gust.maxKt, 1) + " kt" +
      (gust.reportedHours === samples.length ? "" : " (" + gust.reportedHours + "/" + samples.length + "h reported)"),
  ].join(" · ");
}

type Props = {
  choice: Selection;
  current: Break;
  now: Date;
  pending: boolean;
  offline: boolean;
  clear: () => void;
};

export function WindowSummary({ choice, current, now, pending, offline, clear }: Props) {
  const { session, issue, date } = choice;
  const { day, spot } = current;
  if (!session || choice.spot !== spot.id) return null;
  const { start, end, filters } = session;
  const hours = (end - start) / hourMs;
  const issueDelta = issue && day?.generatedAt ? Date.parse(day.generatedAt) - Date.parse(issue) : NaN;
  const scan = !pending && !offline && issueDelta >= 0 && daylightSessions(
    day, spot.offshoreWindFromDeg, date, hoursOf(date), now, filters, session,
  );
  const full = scan && scan.sessions.find((run) => run.start === start && run.end === end);
  let status = "Can’t verify this window";
  let detail = "";
  if (+now > start) {
    status = +now >= end ? "Window ended" : "Window already started";
  } else if (pending) {
    status = "Rechecking forecast…";
  } else if (issueDelta < 0) {
    detail = "Available forecast predates this link";
  } else if (full) {
    status = issueDelta > 0 ? "Updated forecast still matches" : "Matches your filters";
    detail = uncertainty(full);
  } else if (scan) {
    const f = scan.excludedHours;
    const reasons = [
      f.belowMinimum && "Surf below " + filters.minimum + " ft",
      f.atOrAboveLimit && "Surf ≥ " + filters.size + " ft",
      f.windSpeed && "Wind ≥ " + filters.wind + " kt",
      f.gust && "Gusts ≥ " + filters.gust + " kt",
      f.gustUnavailable && "Gusts unreported",
      f.windDirection && "Wind isn’t offshore",
      f.surface && "Rougher surface",
      scan.checked + scan.gaps.length < hours && "Outside daylight",
    ].filter(Boolean);
    if (reasons.length) status = issueDelta > 0 ? "No longer matches" : "Outside your filters";
    if (scan.gaps.length) reasons.push("Missing or stale readings");
    if (scan.sessions.length) {
      const next = scan.sessions[0]!;
      reasons.push(clock(next.start) + "–" + clock(next.end) + " still matches");
    }
    detail = reasons.join(" · ");
  }
  const alerts = notices([current], start, end).length;
  return (
    <div className="window-summary">
      <div role="status">
        <strong>{clock(start)}–{clock(end)} PT · {hours}h</strong>{" "}
        <b title={day?.generatedAt ? "Forecast issued " + stamp(day.generatedAt) : undefined}>
          {status}
        </b>
        <p>{criteria(filters)}</p>
        <p>{[
          detail, alerts && alerts + (alerts === 1 ? " NWS alert" : " NWS alerts"),
          day && !pending && checkDelayed(current) && "NWS check delayed",
        ].filter(Boolean).join(" · ")}</p>
      </div>
      <button onClick={clear} aria-label="Clear shared window"><X size={18} /></button>
    </div>
  );
}
