import { useEffect, useRef } from "react";
import type { SwellComponent } from "@surf/contracts";
import { Flag, Moon, Sun } from "lucide-react";
import { localHourForTimestamp } from "../features/workbench/workbench-time";
import { cardinalDirection } from "../forecast-view";
import { clock, short, source, zone, number, notices, type Break, type Selection } from "./model";
import { Arrow, Size } from "./Controls";

function Component({ swell }: { swell?: SwellComponent | null }) {
  if (!swell) return <td aria-label="Swell unavailable">—</td>;
  return (
    <td>
      <div className="swell">
        <span>
          {number(swell.heightFt, 1)}
          <small> ft</small>
        </span>
        <span>
          {number(swell.periodSec, 1)}
          <small> s</small>
        </span>
        <Arrow from={swell.directionDeg} />
        <small>{cardinalDirection(swell.directionDeg)}</small>
      </div>
    </td>
  );
}
type Props = {
  list: Break[];
  current: Break;
  slots: number[];
  choice: Selection;
  select: (change: Partial<Selection>) => void;
  alerts: (b: Break, t: number) => void;
};
export function Table({ list, current, slots, choice, select, alerts }: Props) {
  const { compare, at, stride } = choice;
  const rows = compare
    ? list.map((item) => ({ item, t: at }))
    : slots
        .filter((t) => t === at || localHourForTimestamp(t, zone) % stride === 0)
        .map((t) => ({
          item: {
            ...current,
            window: current.day?.windows.find((w) => Date.parse(w.forecastAt) === t),
          },
          t,
        }));
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = frame.current,
      row = box?.querySelector("tr.on");
    if (!box || !row) return;
    const { top, bottom } = row.getBoundingClientRect(),
      bounds = box.getBoundingClientRect();
    if (top < bounds.top + 48 || bottom > bounds.bottom)
      box.scrollTop += top - bounds.top - box.clientHeight / 2;
  }, [compare, at, stride, current.spot.id]);
  return (
    <>
      <div
        ref={frame}
        className="tablewrap"
        tabIndex={0}
        role="region"
        aria-label="Forecast table, scroll for all measurements"
      >
        <table>
          <thead>
            <tr>
              {[
                compare ? "Break" : "Time · PT",
                "Surf est.",
                "Wind",
                "Tide",
                "Peak",
                "Regional swell 1",
                "Regional swell 2",
                "Weather",
                "Source",
                "NWS",
              ].map((title) => (
                <th key={title} scope="col">
                  {title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ item, t }) => {
              const { spot, day, window: w } = item;
              const selected = spot.id === current.spot.id && t === at;
              const sun = day?.sunPhases;
              const dark = sun && (t < Date.parse(sun.firstLight) || t >= Date.parse(sun.lastLight));
              const count = notices([item], t, t + 3600000).length;
              const act = () => select({ spot: spot.id, at: t });
              const cond = w?.surfaceCondition ?? "unknown";
              return (
                <tr
                  key={spot.id + t}
                  className={`${selected ? "on" : ""} ${dark ? "night" : ""}`}
                  onClick={act}
                >
                  <th scope="row">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        act();
                      }}
                      aria-pressed={selected}
                    >
                      {compare ? (
                        <>
                          <span className="fullName">{spot.name}</span>
                          <span className="shortName">{short(spot.name)}</span>
                        </>
                      ) : (
                        <>
                          {sun && (dark ? <Moon size={15} /> : <Sun size={15} />)}
                          {clock(t, slots.length > 24)}
                        </>
                      )}
                    </button>
                  </th>
                  <td>
                    <div className={"surftd " + cond}>
                      <Size row={w} />
                      <small>{w ? cond : "Missing"}</small>
                    </div>
                  </td>
                  <td>
                    {w?.windSpeedKt != null ? (
                      <>
                        {number(w.windSpeedKt)}
                        <small> kt</small> <Arrow from={w.windDirectionDeg} />{" "}
                        <small>{cardinalDirection(w.windDirectionDeg)}</small>
                        {w.windGustKt != null && <small> G{number(w.windGustKt)}</small>}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    {w?.tideFt != null ? (
                      <>
                        {number(w.tideFt, 1)}
                        <small> ft</small>{" "}
                        <span title={w.tideTrend ?? undefined}>
                          {w.tideTrend === "rising"
                            ? "↗"
                            : w.tideTrend === "falling"
                              ? "↘"
                              : w.tideTrend === "steady"
                                ? "→"
                                : ""}
                        </span>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    {w?.peakPeriodSec != null ? (
                      <>
                        {number(w.peakPeriodSec)}
                        <small> s</small> <Arrow from={w.primaryDirectionDeg} />{" "}
                        <small>{cardinalDirection(w.primaryDirectionDeg)}</small>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <Component swell={w?.regionalSwell?.primary} />
                  <Component swell={w?.regionalSwell?.secondary} />
                  <td className="wx">{w?.weatherSummary ?? "—"}</td>
                  <td className="wx">
                    {source(w)}
                    {w &&
                      Object.entries(w.sourceStatus).map(
                        ([field, state]) =>
                          state === "stale" && (
                            <div key={field} className="late">
                              Late {field}
                            </div>
                          ),
                      )}
                    {w?.regionalSwell?.freshness === "late" && <div className="late">Late swell</div>}
                  </td>
                  <td>
                    {count ? (
                      <button
                        className="warn"
                        onClick={(e) => {
                          e.stopPropagation();
                          alerts(item, t);
                        }}
                        aria-label={`${count} alerts at ${spot.name} ${clock(t)}`}
                      >
                        <Flag size={15} />
                        {count}
                      </button>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="caption">
        <span>
          {compare
            ? "Select a break to inspect it in Table or Charts."
            : stride === 3
              ? "Every third hour plus your selection."
              : "Hourly wind and tide. Wave estimates hold between model updates."}{" "}
          Arrows point downwind and down-wave. Bearings show origin.
        </span>
        <span>Separate NWS regional swells · Tide in ft MLLW</span>
      </div>
    </>
  );
}
