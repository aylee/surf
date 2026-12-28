import type { ForecastResponse } from "@surf/contracts";
import { surfHeightRange } from "../forecast-view";
import { clock, type Break, zone } from "./model";
import { dayLabel, outlook } from "./timetable";

const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: zone });
type Props = {
  current: Break;
  date: string;
  at: number;
  days: string[];
  detail: ForecastResponse | null | undefined;
  select: (date: string, at: number) => void;
};

export function Outlook({ current, days, date, at, detail, select }: Props) {
  const { forecast, max } = outlook(days, date, at, current, detail);
  return (
    <section
      className="outlook"
      aria-label={"Five-day surf estimates at " + clock(at) + " Pacific"}
    >
      {forecast.map(({ date, target, times, values, height, selected }) => {
        const label = height == null ? "—" : surfHeightRange(height);
        return (
          <button
            key={date}
            aria-pressed={selected}
            title={dayLabel(target) + " at " + clock(target, true) + " · " + label}
            aria-label={
              dayLabel(target) +
              ", " +
              clock(target, times.length > 24) +
              ", " +
              (height == null ? "size unavailable" : label)
            }
            onClick={() => select(date, target)}
          >
            <span>
              {weekday.format(target)} {Number(date.slice(-2))}
            </span>
            <b>
              {label.replace(" ft", "")}
              {height != null && <small> ft</small>}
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
          </button>
        );
      })}
    </section>
  );
}
