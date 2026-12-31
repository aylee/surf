import { surfHeightRange } from "../forecast-view";
import { clock, tentative, type Break, zone } from "./model";
import { dayLabel, outlook, type OutlookDetail } from "./timetable";

const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: zone });
type Props = {
  current: Break;
  now: Date;
  date: string;
  at: number;
  days: string[];
  detail: OutlookDetail | null | undefined;
  select: (date: string) => void;
};

export function Outlook({ current, days, date, at, now, detail, select }: Props) {
  const { forecast, max } = outlook(days, date, at, current, now, detail);
  const index = forecast.findIndex((d) => d.selected);
  const active = forecast[index];
  const length = forecast.length === 5 ? "Five" : forecast.length === 6 ? "Six" : "Seven";
  return (
    <>
      <section
        className="outlook"
        aria-label={length + "-day surf estimates at " + clock(at) + " Pacific"}
      >
        {forecast.map(({ date, target, times, values, height, selected, covered, bands, conditions }, i) => {
          const label = height == null ? "—" : surfHeightRange(height);
          const coverage =
            covered < times.length
              ? `, surf estimates for ${covered} of ${times.length} hours`
              : "";
          const note = (tentative(i) ? ", tentative" : "") + coverage;
          return (
            <button
              data-tentative={tentative(i) || undefined}
              key={date}
              aria-pressed={selected}
              aria-description={(i === 0 && selected ? "Follow the current hour. " : "") + conditions}
              title={dayLabel(target) + " at " + clock(target, true) + " · " + label + note + " · " + conditions}
              aria-label={
                (i === 0 ? "Today, " : "") +
                dayLabel(target) +
                ", " +
                clock(target, times.length > 24) +
                ", " +
                (height == null ? "size unavailable" : label) +
                note
              }
              onClick={() => select(date)}
            >
              <span className="day-label">
                {i === 0 ? "Today" : <>{weekday.format(target)} <em>{Number(date.slice(-2))}</em></>}
              </span>
              <b>
                {label.replace(" ft", "")}
                {(height != null || selected) && <small> ft</small>}
              </b>
              <svg aria-hidden="true" viewBox={`0 0 ${times.length} 32`} preserveAspectRatio="none">
                <path
                  d={values
                    .map((v, i) => (v == null ? "" : `M${i} 32V${31 - (v / max) * 28}h1V32Z`))
                    .join("")}
                />
                {height != null && (
                  <rect
                    className="tick"
                    x={times.indexOf(target)}
                    y={30 - 28 * (height / max)}
                    width="1"
                    height={2 + 28 * (height / max)}
                  />
                )}
              </svg>
              <span className="day-marks" aria-hidden="true">
                {bands.map((band) => (
                  <i key={band[0]!.time} style={{ flex: band.length }}>
                    {band.map(({ time, surface }) => <span key={time} className={surface} />)}
                  </i>
                ))}
              </span>
            </button>
          );
        })}
      </section>
      {active &&
        current.day?.status === "available" &&
        (tentative(index) || (active.covered < active.times.length && active.height == null)) && (
          <p className="outlook-coverage">
            {tentative(index) && "Tentative forecast"}
            {active.covered < active.times.length && (
              <>
                {tentative(index) && " · "}Surf estimates for {active.covered} of{" "}
                {active.times.length} hours
                {active.height == null && " · None at " + clock(at, active.times.length > 24)}
              </>
            )}
          </p>
        )}
    </>
  );
}
