import { windBearing } from "./point";
import { useLayoutEffect, useRef } from "react";
import type { CoastWindow, SwellComponent } from "@surf/contracts";
import { Flag, Moon, Sun } from "lucide-react";
import { cardinalDirection } from "../forecast-view";
import {
  clock,
  source,
  hourOf,
  number,
  notices,
  tideReference,
  type Break,
  type Selection,
} from "./model";
import { Arrow, Size } from "./Controls";
import { floored, replayNote, waveSpan } from "./timetable";
import { inSession } from "./window-link";

function Swell({ part }: { part?: SwellComponent | null }) {
  return part ? (
    <span className="swell">
      {number(part.heightFt, 1)} ft @ {number(part.periodSec, 1)} s
      <small>
        <Arrow from={part.directionDeg} /> {cardinalDirection(part.directionDeg)}
      </small>
    </span>
  ) : (
    <span aria-label="Swell unavailable">—</span>
  );
}
function Basis({ row }: { row?: CoastWindow }) {
  const late = Object.entries(row?.sourceStatus ?? {}).flatMap(([k, v]) =>
    v === "stale" ? [k] : [],
  );
  if (row?.regionalSwell?.freshness === "late") late.push("swell");
  const span = waveSpan(row?.waveState);
  return (
    <>
      <span>
        {source(row)}
        {span && <small className="wavespan"> {span}</small>}
      </span>
      {late.length > 0 && <small className="late">Late {late.join(", ")}</small>}
    </>
  );
}
type Props = {
  hourNoticeCount?: number;
  current: Break;
  slots: number[];
  choice: Selection;
  now: Date;
  select: (change: Partial<Selection>) => void;
  alerts: (b: Break, t: number) => void;
};
export function Table({ hourNoticeCount, current, slots, choice, now, select, alerts }: Props) {
  const { at, stride } = choice;
  const { day, window: active, spot } = current;
  const samples = new Map(day?.windows.map((w) => [Date.parse(w.forecastAt), w]));
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = frame.current,
      row = box?.querySelector("tr.on");
    if (!box || !row) return;
    const reveal = () => {
      const { top, bottom } = row.getBoundingClientRect(),
        bounds = box.getBoundingClientRect();
      const nav = document.querySelector("#nav nav");
      const limit =
        nav && getComputedStyle(nav).position === "fixed"
          ? nav.getBoundingClientRect().top
          : window.innerHeight;
      const visible = Math.min(limit - 4, bounds.bottom) - bounds.top;
      const header = box.querySelector("thead")?.getBoundingClientRect().height ?? 40;
      const rowHeight = bottom - top;
      // A stacked mobile summary can place the table below the fold.
      // Pre-position its own scrollport for when the user reaches it.
      const height = visible < header + rowHeight ? box.clientHeight : visible;
      if (
        height >= header + rowHeight &&
        rowHeight > 0 &&
        (top < bounds.top + header || bottom > bounds.top + height)
      ) {
        const preceding = Math.floor(Math.max(0, (height - header) / rowHeight - 1) / 2);
        box.scrollTop += top - bounds.top - header - preceding * rowHeight;
      }
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [at, stride, spot.id, day?.generationId]);
  const repeated = slots.length === 25;
  return (
    <>
      <div className="rowdetail" aria-live="polite">
        <div>
          <b>Regional swell</b>
          <span>{active?.weatherSummary}</span>
        </div>
        <div>
          <Swell part={active?.regionalSwell?.primary} />
          <Swell part={active?.regionalSwell?.secondary} />
        </div>
        <div>
          <Basis row={active} />
          {active?.windGustKt != null && <span>Gust {number(active.windGustKt)} kt</span>}
          {hourNoticeCount != null && (
            <button className="checkhour" onClick={() => alerts(current, at)}>
              {hourNoticeCount} {hourNoticeCount === 1 ? "notice" : "notices"} at{" "}
              {clock(at, repeated)}
            </button>
          )}
        </div>
      </div>
      <div
        ref={frame}
        className="tablewrap"
        role="region"
        aria-label="Hourly surf forecast, Pacific time"
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              {[
                "Time",
                "Surf est.",
                "Wind",
                "Tide",
                "Peak",
                "Swell 1",
                "Swell 2",
                "Weather",
                "Source",
                "NWS",
              ].map((label) => (
                <th scope="col" key={label}>
                  {label}
                  {label === "Tide" && (
                    <span className="reference" title={spot.sourceMap.coopsTide.name}>
                      {tideReference(spot)}
                    </span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {slots
              .filter((t) => t === at || hourOf(t) % stride === 0 || inSession(choice.session, t))
              .map((t) => {
                const linked = inSession(choice.session, t);
                const w = samples.get(t);
                const wind = windBearing({ spot, window: w });
                const sun = day?.sunPhases;
                const dark =
                  sun && (t < Date.parse(sun.firstLight) || t >= Date.parse(sun.lastLight));
                const count = notices([current], t, t + 3600000).length;
                const act = () => select({ at: t });
                const surface = w?.surfaceCondition ?? "unknown";
                const repeat = repeated && clock(t) === "1am";
                return (
                  <tr
                    key={t}
                    data-window={linked || undefined}
                    className={(t === at ? "on " : "") + (dark ? "night" : "")}
                    onClick={act}
                  >
                    <th scope="row">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          act();
                        }}
                        aria-pressed={t === at}
                      >
                        {sun && !repeat && (dark ? <Moon size={14} /> : <Sun size={14} />)}
                        {clock(t, repeat)}
                        {linked && <span className="sr">, in shared window</span>}
                      </button>
                    </th>
                    <td>
                      <div className={"surftd " + surface}>
                        <b>
                          <Size row={w} />
                        </b>
                        <small>{w ? surface : "Missing"}</small>
                      </div>
                    </td>
                    <td>
                      {w?.windSpeedKt != null ? (
                        <>
                          {number(w.windSpeedKt)}
                          <small> kt</small>
                          <small className="second">
                            <Arrow from={wind.from} /> {wind.label}
                            {w.windGustKt != null && <span> G{number(w.windGustKt)}</span>}
                          </small>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {w?.tideFt != null ? (
                        <>
                          {number(w.tideFt, 1)}
                          <small> ft</small>
                          <small className="second">{w.tideTrend ?? "—"}</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {w?.peakPeriodSec != null ? (
                        <>
                          {number(w.peakPeriodSec)}
                          <small> s</small>
                          <small className="second">
                            <Arrow from={w.primaryDirectionDeg} />{" "}
                            {cardinalDirection(w.primaryDirectionDeg)}
                          </small>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      <Swell part={w?.regionalSwell?.primary} />
                    </td>
                    <td>
                      <Swell part={w?.regionalSwell?.secondary} />
                    </td>
                    <td>{w?.weatherSummary ?? "—"}</td>
                    <td>
                      <Basis row={w} />
                    </td>
                    <td>
                      {count ? (
                        <button
                          className="warn"
                          aria-label={count + " alerts at " + spot.name + " " + clock(t, repeat)}
                          onClick={(e) => {
                            e.stopPropagation();
                            alerts(current, t);
                          }}
                        >
                          <Flag size={14} />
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
      <p className="caption">
        {slots[0]! < floored(now) && replayNote + " "}
        {stride === 3 && (
          <>Three-hour steps plus the selected hour{choice.session && " and shared window"}. </>
        )}Hourly tide at{" "}
        {spot.sourceMap.coopsTide.name} in ft MLLW. Arrows show travel. Source times show how long a
        height sample repeats. Regional swells are separate from the local estimate.
      </p>
    </>
  );
}
