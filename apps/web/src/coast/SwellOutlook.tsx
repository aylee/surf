import { SwellOutlookSchema, swellFreshness, type SwellOutlookDay } from "@surf/contracts";
import { ArrowUpRight } from "lucide-react";
import { cardinalDirection } from "../forecast-view";
import { number, stamp, zone } from "./model";
import { dayLabel } from "./timetable";
import { useMapFeed } from "./useMapFeed";
import "./swell-outlook.css";

type Props = {
  spotId: string;
  date: string;
  today: string;
  refresh: number;
  now: Date;
  select: (date: string) => void;
};
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: zone });
const noon = (date: string) => Date.parse(date + "T12:00Z");
const feet = (value: number) => value < 1 ? "<1" : number(value);
const reading = ({ peak, samples }: SwellOutlookDay) =>
  peak
    ? feet(peak.heightFt) +
      " ft at " +
      number(peak.periodSec) +
      " s from " +
      cardinalDirection(peak.directionDeg)
    : samples
      ? "No separate swell reported"
      : "No model samples";

export function SwellOutlook({ spotId, date, today, refresh, now, select }: Props) {
  const { feed, retry, refreshFailed } = useMapFeed(
    "swell",
    "/api/swell-outlook/" + encodeURIComponent(spotId),
    refresh,
    SwellOutlookSchema.parse,
  );
  const age = feed && swellFreshness(feed.issuedAt, now);
  if (feed === undefined)
    return (
      <p className="swell-status" role="status">
        Loading offshore swell…
      </p>
    );
  if (!feed || feed.spotId !== spotId || feed.days[0]?.date !== today || age === "expired") {
    return (
      <p className="swell-status" role="status">
        Offshore swell unavailable. <button onClick={retry}>Retry</button>
      </p>
    );
  }
  const { days } = feed;
  const selected = days.find((d) => d.date === date);
  const max = Math.max(1, ...days.map((d) => d.peak?.heightFt ?? 0));
  const late = age === "late" || feed.freshness === "late";
  return (
    <section className="swell-outlook" aria-label="Offshore swell outlook">
      <header>
        <h2>
          Offshore swell <small>ft</small>
        </h2>
        <span>
          {feed.stationName} · {feed.stationId}
        </span>
      </header>
      {refreshFailed && (
        <p className="swell-status" role="status">
          Refresh failed. Showing the previous outlook. <button onClick={retry}>Retry</button>
        </p>
      )}
      <div className="swell-days" role="group" aria-label="Daily peak swell, Pacific dates">
        {days.map((day, i) => {
          const { peak, expectedSamples, samples } = day;
          const at = noon(day.date);
          const label = weekday.format(at);
          const partial = samples > 0 && samples < expectedSamples;
          const summary = [
            dayLabel(at),
            reading(day),
            samples + " of " + expectedSamples + " hours",
          ].join(", ");
          return (
            <button
              key={day.date}
              aria-pressed={day === selected}
              aria-label={summary}
              title={summary}
              data-weekend={label === "Sat" || label === "Sun" || undefined}
              data-partial={partial || undefined}
              tabIndex={day === selected || (!selected && i === 0) ? 0 : -1}
              onClick={() => select(day.date)}
              onKeyDown={(event) => {
                const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
                const next =
                  event.key === "Home" ? 0 : event.key === "End" ? days.length - 1 : i + delta;
                if (!days[next] || i === next) return;
                event.preventDefault();
                event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
                select(days[next].date);
              }}
            >
              <b>{peak ? feet(peak.heightFt) : "—"}</b>
              <span className="swell-bar">
                {peak && <i style={{ height: (100 * peak.heightFt) / max + "%" }} />}
              </span>
              <span>{label}</span>
              <strong>{Number(day.date.slice(-2))}</strong>
            </button>
          );
        })}
      </div>
      {selected ? (
        <div className="swell-reading" aria-live="polite">
          <b>{dayLabel(noon(selected.date))}</b>
          <strong>{reading(selected)}</strong>
          {selected.samples > 0 && (
            <small>
              {selected.samples < selected.expectedSamples && "Partial · "}
              {selected.samples} of {selected.expectedSamples} hours modeled ·{" "}
              {selected.swellSamples} with swell
            </small>
          )}
        </div>
      ) : (
        <p className="swell-status" role="status">
          {date} is outside this outlook.{" "}
          <button onClick={() => select(today)}>Show today</button>
        </p>
      )}
      <p>
        The bars show each day’s largest swell component, excluding wind sea. Surf at the break
        can differ. Confidence drops beyond a week.
      </p>
      <p>
        <a href={feed.sourceUrl} target="_blank" rel="noreferrer">
          {feed.source} <ArrowUpRight aria-hidden size={14} />
        </a>
        {" · "}
        {late && <strong>Late update · </strong>}
        <time dateTime={feed.issuedAt}>Issued {stamp(feed.issuedAt)}</time>
      </p>
    </section>
  );
}
