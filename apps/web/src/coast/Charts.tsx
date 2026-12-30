import { windBearing } from "./point";
import { useId, useRef, type CSSProperties, type PointerEvent } from "react";
import type { CoastWindow } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import { Arrow, Size, Condition } from "./Controls";
import { clock, number, surfaceOf, tideReference, tides, type Break } from "./model";
import { calendarDay, hourMs, zoneOf } from "./timetable";
import { inSession, type LinkedSession } from "./window-link";

type Sample = [number, number];

export const powerReading = (value: number) =>
  value < 0.05 ? "<0.1" : number(value, value >= 100 ? 0 : 1);

// A single filled path avoids hairline seams between adjacent hours at fractional zoom.
export function stepPaths(
  data: [number, number | null][],
  step: number,
  y: (n: number) => number,
  end: (index: number) => number,
) {
  const baseline = y(0);
  let fill = "",
    line = "",
    last = -Infinity;
  data.forEach(([left, v], i) => {
    if (v == null) return;
    const right = Math.min(left + step, end(i));
    if (!(right > left)) return;
    const top = y(v);
    fill += `M${left} ${baseline}V${top}H${right}V${baseline}Z`;
    line += (Math.abs(left - last) < 1e-8 ? "V" : `M${left} `) + top + "H" + right;
    last = right;
  });
  return { fill, line };
}

function Steps({
  color,
  surf,
  data,
  step,
  y,
  end,
}: {
  color: string;
  surf: boolean;
  data: [number, number | null][];
  step: number;
  y: (n: number) => number;
  end: (index: number) => number;
}) {
  const { fill, line } = stepPaths(data, step, y, end);
  return line ? (
    <>
      <path d={fill} fill={color} opacity={surf ? 0.2 : 0.1} />
      <path
        d={line}
        fill="none"
        stroke={color}
        strokeWidth={1.8}
        vectorEffect="non-scaling-stroke"
      />
    </>
  ) : null;
}
// Shape-preserving Hermite slopes. Zero at extrema, harmonic mean on monotone runs.
export function curve(points: Sample[]) {
  const delta = points.slice(1).map(([x, y], i) => (y - points[i]![1]) / (x - points[i]![0]));
  const slopes = points.map((_, i) => {
    if (!i) return delta[0] ?? 0;
    if (i === points.length - 1) return delta[i - 1]!;
    const a = delta[i - 1]!,
      b = delta[i]!;
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  return points.reduce((path, [x, y], i) => {
    if (!i) return "M" + x + "," + y;
    const [a, b] = points[i - 1]!,
      k = (x - a) / 3;
    return path + `C${a + k} ${b + k * slopes[i - 1]!} ${x - k} ${y - k * slopes[i]!} ${x} ${y}`;
  }, "");
}
export function contiguous(series: [number, number | null][]) {
  const runs: Sample[][] = [];
  let run: Sample[] = [];
  for (const [x, value] of series) {
    if (value === null) {
      run = [];
      continue;
    }
    if (!run.length) runs.push(run);
    run.push([x, value]);
  }
  return runs;
}

const tracks = [
  { name: "Surf est.", color: "#166d72", unit: "ft", read: (w: CoastWindow) => w.waveHeightFt },
  { name: "Wind", color: "#446771", unit: "kt", read: (w: CoastWindow) => w.windSpeedKt },
  { name: "Tide", color: "#386592", unit: "ft", read: (w: CoastWindow) => w.tideFt },
  {
    name: "Wave power",
    color: "#116760",
    unit: "kW/m",
    read: (w: CoastWindow) => w.waveState?.pointPower?.kwPerM ?? null,
  },
  {
    name: "Swell 1",
    swell: "primary" as const,
    color: "#235369",
    unit: "ft",
    read: (w: CoastWindow) => w.regionalSwell?.primary?.heightFt ?? null,
  },
  {
    name: "Swell 2",
    swell: "secondary" as const,
    color: "#80604f",
    unit: "ft",
    read: (w: CoastWindow) => w.regionalSwell?.secondary?.heightFt ?? null,
  },
];

type Props = {
  current: Break;
  at: number;
  slots: number[];
  onSelect: (n: number) => void;
  expanded: boolean;
  replay: boolean;
  session?: LinkedSession;
};

export function Charts({ current, at, slots, onSelect, expanded, session, replay }: Props) {
  const { day, window: selected } = current;
  const windReading = windBearing(current);
  const windInfo = useId();
  const powerInfo = useId();
  const { ref, referenceTurns } = tides(current);
  const sun = day?.sunPhases;
  const byTime = new Map(day?.windows.map((w) => [Date.parse(w.forecastAt), w]));
  const rows = slots.map((t) => byTime.get(t));
  const selectedPower = selected?.waveState?.pointPower;
  const showPower = expanded && rows.some((r) => r?.waveState?.pointPower);
  const firstWind = rows.findIndex((r) => r?.windSpeedKt != null || r?.windGustKt != null);
  const count = slots.length,
    index = slots.indexOf(at),
    step = 1000 / count;
  const start = slots[0]!;
  const x = (t: number) => step * ((t - start) / hourMs);
  const choose = (i: number) => {
    const t = slots[Math.min(count - 1, Math.max(0, i))];
    if (t != null && t !== at) onSelect(t);
  };
  const finger = useRef<{
    id: number;
    x: number;
    y: number;
    mode: "tap" | "drag" | "scroll";
    offset: number;
  } | null>(null);
  function scrub(e: PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - box.left - (finger.current?.offset ?? 0);
    choose(Math.floor((x * count) / box.width));
  }
  const ticks = slots.flatMap((t, i) => (i % 3 === 0 && count - i >= 3 ? [{ t, i }] : []));
  const cursor = ((index + 0.5) * 100) / count + "%";
  const repeated = count === 25 && clock(at) === "1am";
  const maxSwell = Math.max(
    1,
    ...rows.flatMap((r) => [
      r?.regionalSwell?.primary?.heightFt ?? 0,
      r?.regionalSwell?.secondary?.heightFt ?? 0,
    ]),
  );
  return (
    <section
      className="traces"
      aria-label="Synchronized hourly conditions"
      style={{ "--cursor": cursor } as CSSProperties}
    >
      {tracks.slice(0, expanded ? tracks.length : 3).map(({ name, read, color, unit, swell }, k) => {
        const power = unit === "kW/m";
        if (power && !showPower) return null;
        const value = selected && read(selected);
        const part = swell && selected?.regionalSwell?.[swell];
        const data: [number, number | null][] = rows.map((r, i) => [
          (i + (k === 2 ? 0.5 : 0)) * step,
          r ? read(r) : null,
        ]);
        if (k === 2) {
          for (const e of referenceTurns) {
            const t = Date.parse(e.eventAt);
            if (t > start && x(t) + step / 2 < 1000 && !slots.includes(t))
              data.push([x(t) + step / 2, e.heightFtMllw]);
          }
          data.sort(([a], [b]) => a - b);
        }
        const vals = data.flatMap(([, v]) => (v == null ? [] : [v]));
        const wind = k === 1;
        if (wind) {
          for (const row of rows) if (row?.windGustKt != null) vals.push(row.windGustKt);
        }
        const low = Math.floor(Math.min(0, ...vals));
        const high = Math.ceil(Math.max(swell ? maxSwell : 1, ...vals));
        const y = (v: number) => 92 - ((v - low) / (high - low)) * (wind ? 60 : 77);
        const end = (i: number) => {
          const until = k === 0 || power ? rows[i]?.waveState?.validTo : rows[i]?.regionalSwell?.validTo;
          return until ? x(Date.parse(until)) : Infinity;
        };
        return (
          <div key={name} className={power ? "trace power" : "trace"} style={{ "--color": color } as CSSProperties}>
            <div className="trackReading" id={wind ? windInfo : power ? powerInfo : undefined}>
              <span
                title={k === 2 ? "Hourly tide at " + ref.name + " in feet above MLLW" : undefined}
              >
                {k === 2 ? tideReference(current.spot) + " tide" : name}
                {wind && value != null && (
                  <span className="windfrom">
                    <Arrow from={windReading.from} />
                    {windReading.label}
                  </span>
                )}
              </span>
              <b>
                {k === 0 ? (
                  <Size row={selected} />
                ) : value == null ? (
                  "—"
                ) : (
                  <>
                    {power ? powerReading(value) : number(value, wind ? 0 : 1)}
                    <small> {unit}</small>
                  </>
                )}
              </b>
              {k === 0 ? (
                <Condition row={selected} />
              ) : (
                <small>
                  {wind && (value != null || selected?.windGustKt != null) ? (
                    <span className="gustlabel">
                      Gust{" "}
                      {selected?.windGustKt != null ? number(selected.windGustKt) + " kt" : "—"}
                    </span>
                  ) : value == null ? (
                    "No data"
                  ) : k === 2 ? (
                    (selected?.tideTrend ?? "—")
                  ) : power && selectedPower ? (
                    <span className="long-power">
                      {number(selectedPower.longPeriodPct)}% · 12s+
                    </span>
                  ) : (
                    <>
                      <Arrow from={part?.directionDeg} />
                      {cardinalDirection(part?.directionDeg ?? null)} {number(part?.periodSec)}s
                    </>
                  )}
                </small>
              )}
            </div>
            <div className="plot" aria-hidden="true">
              <svg viewBox="0 0 1000 100" preserveAspectRatio="none">
                {session && (
                  <rect
                    className="linked-hours"
                    x={x(session.start)}
                    width={x(session.end) - x(session.start)}
                    height="100"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {sun && (
                  <path
                    d={`M0 0H${x(Date.parse(sun.firstLight)) + step / 2}V100H0Z M${x(Date.parse(sun.lastLight)) + step / 2} 0H1000V100H${x(Date.parse(sun.lastLight)) + step / 2}Z`}
                    fill="currentColor"
                    opacity=".039"
                  />
                )}
                <path
                  d={
                    ticks.map(({ i }) => "M" + (i + 0.5) * step + " 0V100").join(" ") +
                    " M0 " +
                    y(0) +
                    "H1000"
                  }
                  stroke="currentColor"
                  opacity=".10"
                  vectorEffect="non-scaling-stroke"
                />
                {wind ? (
                  data.map(([left, v], i) => {
                    const gust = rows[i]?.windGustKt;
                    const x = left + step * 0.2;
                    return (
                      <g key={i}>
                        {gust != null && (
                          <g className="gust">
                            {v != null && gust > v && (
                              <rect
                                x={x}
                                y={y(gust)}
                                width={step * 0.6}
                                height={y(v) - y(gust)}
                                fill={color}
                                opacity=".14"
                                rx="1"
                              />
                            )}
                            <rect
                              x={x}
                              width={step * 0.6}
                              y={y(gust) - 1.2}
                              height={2.4}
                              rx="2"
                              fill={color}
                              opacity={i === index ? 1 : 0.78}
                            />
                          </g>
                        )}
                        {v != null && (
                          <rect
                            x={x}
                            width={step * 0.6}
                            y={y(v)}
                            height={Math.max(2, 92 - y(v))}
                            fill={color}
                            opacity={i === index ? 0.98 : 0.54}
                            rx="1"
                          />
                        )}
                      </g>
                    );
                  })
                ) : k === 2 ? (
                  contiguous(data).map((run) => {
                    const path = curve(run.map(([px, v]) => [px, y(v)]));
                    const end = run.at(-1)![0];
                    return (
                      <g key={end}>
                        <path
                          d={path + (run.length === 1 ? "h4" : "")}
                          stroke={color}
                          strokeWidth={1.8}
                          fill="none"
                          vectorEffect="non-scaling-stroke"
                        />
                      </g>
                    );
                  })
                ) : (
                  <>
                    <Steps {...{ color, data, step, y, end }} surf={k === 0} />
                    {power && (
                      <path
                        d={stepPaths(rows.map((r, i) => {
                          const p = r?.waveState?.pointPower;
                          return [i * step, p?.longPeriodPct ? (p.kwPerM * p.longPeriodPct) / 100 : null];
                        }), step, y, end).fill}
                        fill={color}
                        opacity=".46"
                      />
                    )}
                  </>
                )}
              </svg>
              {wind && firstWind !== 0 && (
                <span
                  className="wind-gap"
                  style={{ width: firstWind < 0 ? "100%" : (firstWind * 100) / count + "%" }}
                >
                  <span>
                    No <span>wind </span>data
                  </span>
                </span>
              )}
              {wind &&
                ticks.map(({ i, t }) => (
                  <span
                    key={t}
                    className="winddir"
                    style={{ left: ((i + 0.5) * 100) / count + "%" }}
                  >
                    <Arrow from={windBearing({ spot: current.spot, window: rows[i] }).from} />
                  </span>
                ))}
              {k === 0 && (
                <div className="surfacebar">
                  {rows.map((r, i) => (
                    <i key={i} className={surfaceOf(r)} />
                  ))}
                </div>
              )}
              {vals.length > 0 && (
                <div className="scale">
                  <span style={{ top: y(high) + "%" }}>
                    {high}
                    <small> {unit}</small>
                  </span>
                  <span style={{ top: y(low) + "%" }}>{low}</span>
                </div>
              )}
              {value != null && <i className="dot" style={{ top: y(value) + "%" }} />}
            </div>
          </div>
        );
      })}
      <div className="axis-date">
        <span>{replay ? "Replay" : calendarDay(at)}</span> · {repeated ? zoneOf(at) : "PT"}
      </div>
      <div className="timeaxis" aria-hidden="true">
        {[...ticks, { t: slots[count - 1]!, i: count - 1 }].map(({ i, t }) => {
          const distance = Math.abs(i - index);
          if (distance <= 2) return null;
          return (
            <span
              key={t}
              className={i % 6 && i !== count - 1 ? "minor" : undefined}
              data-distance={distance}
              style={{ left: ((i + 0.5) * 100) / count + "%" }}
            >
              {clock(t).slice(0, -1)}
            </span>
          );
        })}
      </div>
      <div
        className="scrubber"
        role="slider"
        aria-label="Forecast hour on charts"
        aria-valuetext={
          clock(at, true) + ", " + surfaceOf(selected) + (inSession(session, at) ? ", in shared window" : "")
        }
        aria-describedby={showPower ? windInfo + " " + powerInfo : windInfo}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={index}
        tabIndex={0}
        onKeyDown={(e) => {
          const keys: Record<string, number> = {
            ArrowLeft: index - 1,
            ArrowRight: index + 1,
            ArrowDown: index - 1,
            ArrowUp: index + 1,
            Home: 0,
            End: count - 1,
            PageUp: index + 3,
            PageDown: index - 3,
          };
          const i = keys[e.key];
          if (i != null) {
            e.preventDefault();
            choose(i);
          }
        }}
        onPointerDown={(e) => {
          if (finger.current || !e.isPrimary || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const mode = e.pointerType === "mouse" ? "drag" : "tap";
          // The time label spans several hours on a phone. Keep the cursor
          // under the same part of the label while dragging from it.
          const label = e.target instanceof HTMLTimeElement ? e.target.getBoundingClientRect() : null;
          const offset = label ? e.clientX - label.left - label.width / 2 : 0;
          finger.current = { id: e.pointerId, x: e.clientX, y: e.clientY, mode, offset };
          if (mode === "drag") scrub(e);
        }}
        onPointerMove={(e) => {
          const start = finger.current;
          if (start?.id !== e.pointerId || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          if (start.mode === "tap") {
            const dx = Math.abs(e.clientX - start.x),
              dy = Math.abs(e.clientY - start.y);
            if (Math.max(dx, dy) < 8) return;
            start.mode = dx > dy ? "drag" : "scroll";
          }
          if (start.mode === "drag") scrub(e);
        }}
        onPointerUp={(e) => {
          if (finger.current?.id !== e.pointerId) return;
          if (finger.current && finger.current.mode !== "scroll") scrub(e);
          finger.current = null;
        }}
        onLostPointerCapture={(e) => {
          if (finger.current?.id === e.pointerId) finger.current = null;
        }}
        onPointerCancel={(e) => {
          if (finger.current?.id === e.pointerId) finger.current = null;
        }}
      >
        <time aria-hidden="true" className="hour-tag" dateTime={new Date(at).toISOString()}>
          {clock(at)}
        </time>
        <span />
      </div>
    </section>
  );
}
