import { windBearing } from "./point";
import { useLayoutEffect, useRef } from "react";
import type { CoastWindow, SwellComponent } from "@surf/contracts";
import { Flag, Moon, Sun } from "lucide-react";
import { cardinalDirection, surfHeightRange } from "../forecast-view";
import {
  clock,
  source,
  surfaceOf,
  hourOf,
  number,
  notices,
  tideReference,
  type Break,
  type Selection,
} from "./model";
import { Arrow } from "./Controls";
import { calendarDay, floored, waveSpan } from "./timetable";
import { inSession } from "./window-link";

const trendArrows = { rising: "↗", falling: "↘", steady: "→", unknown: "—" };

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
function mobileTableLimit() {
  const nav = document.querySelector("#nav nav");
  return nav && getComputedStyle(nav).position === "fixed"
    ? nav.getBoundingClientRect().top - 4
    : undefined;
}

// Keep a short clean spell selectable even if it falls between two 3h rows.
function tableHours(slots: number[], samples: Map<number, CoastWindow>, choice: Selection) {
  if (choice.stride === 1) return slots;
  const hours: number[] = [];
  let cleanStart: number | undefined;
  let covered = false;
  for (const time of slots) {
    const show =
      time === choice.at || hourOf(time) % choice.stride === 0 || inSession(choice.session, time);
    if (surfaceOf(samples.get(time)) === "clean") {
      cleanStart ??= time;
      if (show) covered = true;
    } else {
      if (cleanStart != null && !covered) hours.push(cleanStart);
      cleanStart = undefined;
      covered = false;
    }
    if (show) hours.push(time);
  }
  if (cleanStart != null && !covered) hours.push(cleanStart);
  return hours;
}

type Props = {
  hourNoticeCount?: number;
  outlookRetry: boolean;
  current: Break;
  slots: number[];
  choice: Selection;
  now: Date;
  select: (change: Partial<Selection>) => void;
  alerts: (b: Break, t: number) => void;
};
export function Table({
  hourNoticeCount,
  outlookRetry,
  current,
  slots,
  choice,
  now,
  select,
  alerts,
}: Props) {
  const { at, stride } = choice;
  const currentHour = floored(now);
  const { day, window: active, spot } = current;
  const tideLabel = "Tide at " + spot.sourceMap.coopsTide.name + " · ft MLLW";
  const samples = new Map(day?.windows.map((w) => [Date.parse(w.forecastAt), w]));
  const hours = tableHours(slots, samples, choice);
  const index = hours.indexOf(at);
  const frame = useRef<HTMLDivElement>(null);
  const lastView = useRef("");
  useLayoutEffect(() => {
    const box = frame.current,
      row = box?.querySelector("tr.on");
    if (!box || !row) return;
    // Center a new table on the chosen hour. Keep the rows still on subsequent taps.
    const view = [spot.id, choice.date, stride].join("/");
    const changed = view !== lastView.current;
    lastView.current = view;
    const reveal = (resize?: Event) => {
      const { top, bottom } = row.getBoundingClientRect(),
        bounds = box.getBoundingClientRect();
      const limit = mobileTableLimit() ?? window.innerHeight - 4;
      const visible = Math.min(limit, bounds.bottom) - bounds.top;
      const header = box.clientTop + (box.querySelector("thead")?.getBoundingClientRect().height ?? 40);
      const rowHeight = bottom - top;
      // A long shared forecast can place the table below the fold.
      // Pre-position its own scrollport for when the user reaches it.
      const height = visible < header + rowHeight ? box.clientHeight : visible;
      if (
        height >= header + rowHeight &&
        rowHeight > 0 &&
        ((!resize && changed) || top < bounds.top + header || bottom > bounds.top + height)
      ) {
        const preceding = Math.floor(Math.max(0, (height - header) / rowHeight - 1) / 2);
        box.scrollTop += top - bounds.top - header - preceding * rowHeight;
        // The last rows can hit the end of the table before clearing the viewport or mobile nav.
        // Leave the page alone on resize, including when mobile browser chrome moves.
        if (!resize && visible >= header + rowHeight) {
          const covered = row.getBoundingClientRect().bottom - limit;
          if (covered > 0) window.scrollBy(0, Math.ceil(covered));
        }
      }
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [at, index, choice.date, stride, spot.id, day?.generationId]);
  useLayoutEffect(() => {
    // A late retry button shifts the table. Compensate only if it covered a visible row.
    if (!outlookRetry) return;
    const limit = mobileTableLimit();
    const box = frame.current;
    const row = box?.querySelector("tr.on")?.getBoundingClientRect();
    if (limit == null || !box || !row || row.bottom > box.getBoundingClientRect().bottom) return;
    const shift = document.querySelector(".outlookRetry")?.getBoundingClientRect().height ?? 0;
    const covered = row.bottom - limit;
    if (covered > 0 && covered <= shift) window.scrollBy(0, Math.ceil(covered));
  }, [outlookRetry]);
  const repeated = slots.length === 25;
  return (
    <>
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
                ["Time"],
                ["Surf est.", "ft", "Surf estimate in feet"],
                ["Wind", "kt", "Wind in knots"],
                ["Tide", tideReference(spot) + " · ft", tideLabel],
                ["Peak", "s", "Peak period in seconds"],
                ["Swell 1"],
                ["Swell 2"],
                ["Weather"],
                ["Source"],
                ["NWS"],
              ].map(([label, unit, description]) => (
                <th scope="col" key={label} aria-label={description} title={description}>
                  {label === "Time" ? (
                    <>
                      <span className="sr">Time · </span>
                      <span>{at < currentHour ? "Replay" : calendarDay(at)}</span> · PT
                    </>
                  ) : label}
                  {unit && <span className="reference">{unit}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {hours.map((t) => {
              const linked = inSession(choice.session, t);
              const w = samples.get(t);
              const modeled =
                t < currentHour &&
                w &&
                (w.waveHeightFt != null ||
                  w.windSpeedKt != null ||
                  w.windGustKt != null ||
                  w.tideFt != null ||
                  w.peakPeriodSec != null ||
                  w.weatherSummary != null ||
                  w.regionalSwell?.primary != null ||
                  w.regionalSwell?.secondary != null);
              const wind = windBearing({ spot, window: w });
              const sun = day?.sunPhases;
              const dark =
                sun && (t < Date.parse(sun.firstLight) || t >= Date.parse(sun.lastLight));
              const count = notices([current], t, t + 3600000).length;
              const act = () => select({ at: t });
              const surface = surfaceOf(w);
              const trend = w?.tideTrend ?? "unknown";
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
                      aria-current={t === currentHour ? "time" : undefined}
                      aria-description={modeled ? "Model estimate" : undefined}
                    >
                      {sun && !repeat && (dark ? <Moon size={14} /> : <Sun size={14} />)}
                      <span>
                        <time dateTime={new Date(t).toISOString()}>{clock(t, repeat)}</time>
                        {modeled && (
                          <small className="second" aria-hidden="true">
                            Modeled
                          </small>
                        )}
                      </span>
                      {linked && <span className="sr">, in shared window</span>}
                    </button>
                  </th>
                  <td>
                    <div className={"surftd " + surface} title={w ? surface : "Missing"}>
                      <b>
                        {w?.waveHeightFt == null ? "—" : surfHeightRange(w.waveHeightFt).replace(" ft", "")}
                      </b>
                      <small className={t === at ? undefined : "sr"}>{w ? surface : "Missing"}</small>
                    </div>
                  </td>
                  <td>
                    {w?.windSpeedKt != null ? (
                      <>
                        {number(w.windSpeedKt)}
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
                        <small className="trend" title={trend}>
                          <span className="sr">{trend}</span>
                          <span aria-hidden="true">{trendArrows[trend]}</span>
                        </small>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    {w?.peakPeriodSec != null ? (
                      <>
                        {number(w.peakPeriodSec)}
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
      <div className="rowdetail" aria-live="polite">
        <div>
          <b>
            <time dateTime={new Date(at).toISOString()}>{clock(at, repeated)}</time> · Regional swell
          </b>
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
    </>
  );
}
