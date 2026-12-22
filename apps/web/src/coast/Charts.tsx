import { useState, type CSSProperties } from "react";
import type { CoastWindow } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import { Arrow, Size, Condition } from "./Controls";
import { clock, number, stamp, type Break } from "./model";

type Sample = [number, number];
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

type Metric = {
  label: string;
  color: string;
  unit: string;
  read: (w: CoastWindow) => number | null;
  hold: boolean;
};
const metrics: Metric[] = [
  { label: "Surf estimate", unit: "ft", color: "#49dacb", read: (w) => w.waveHeightFt, hold: true },
  { label: "Wind", unit: "kt", color: "#ffa974", read: (w) => w.windSpeedKt, hold: false },
  { label: "Tide", unit: "ft", color: "#68abff", read: (w) => w.tideFt, hold: false },
  {
    label: "Swell 1",
    unit: "ft",
    color: "#c1a2ff",
    read: (w) => w.regionalSwell?.primary?.heightFt ?? null,
    hold: true,
  },
  {
    label: "Swell 2",
    unit: "ft",
    color: "#ff91b6",
    read: (w) => w.regionalSwell?.secondary?.heightFt ?? null,
    hold: true,
  },
];
const width = 1000,
  height = 100;
export function Charts({
  current,
  at,
  slots,
  onSelect,
}: {
  current: Break;
  at: number;
  slots: number[];
  onSelect: (n: number) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const chosen = slots.indexOf(at);
  const h = hover !== null && hover < slots.length ? hover : chosen;
  const day = current.day,
    events = day?.tideEvents ?? [],
    sun = day?.sunPhases;
  const windows = slots.map((t) => day?.windows.find((w) => Date.parse(w.forecastAt) === t));
  const w = windows[h],
    a = w?.regionalSwell?.primary,
    b = w?.regionalSwell?.secondary;
  const sub = [
    <>
      {number(w?.peakPeriodSec)}s {cardinalDirection(w?.primaryDirectionDeg ?? null)}
    </>,
    <>
      <Arrow from={w?.windDirectionDeg} /> {cardinalDirection(w?.windDirectionDeg ?? null)}
    </>,
    w?.tideTrend,
    [a, b].map((sw) =>
      sw ? (
        <>
          <Arrow from={sw.directionDeg} /> {cardinalDirection(sw.directionDeg)} {number(sw.periodSec)}s
        </>
      ) : (
        "—"
      ),
    ),
  ].flat();
  const start = slots[0]!,
    step = width / slots.length;
  const x = (ms: number) => ((ms - start) / 3600000) * step;
  const secondMidnight = start + slots.length * 3600000;
  const ticks = slots.flatMap((t, i) => (i % 3 === 0 && slots.length - i >= 2 ? [{ i, t }] : []));
  const axis = (
    <div className="axis">
      {ticks.map(({ i, t }) => (
        <span key={t} style={{ left: (i * 100) / slots.length + "%" }}>
          {clock(t).slice(0, -1)}
        </span>
      ))}
      <span style={{ right: 0 }}>12a</span>
    </div>
  );
  const nearest = (el: HTMLInputElement, clientX: number) => {
    const r = el.getBoundingClientRect();
    return Math.max(
      0,
      Math.min(slots.length - 1, Math.round(((clientX - r.left) * slots.length) / r.width)),
    );
  };
  return (
    <>
      <div className="inspect">
        <strong>{clock(slots[h]!, slots.length === 25)} PT</strong>
        <Condition row={w} />
        <span>{w?.weatherSummary}</span>
      </div>
      <section id="graphs" aria-label="Synchronized hourly conditions">
        {axis}
        {metrics.map(({ label, color, read, unit, hold }, k) => {
          const data: [number, number | null][] = windows.map((v, i) => [step * i, v ? read(v) : null]);
          if (k === 2) {
            for (const event of events) {
              const time = Date.parse(event.eventAt);
              if (time > start && time < secondMidnight && !slots.includes(time))
                data.push([x(time), event.heightFtMllw]);
            }
            data.sort(([a], [b]) => a - b);
          }
          const vals = data.flatMap(([, v]) => (v === null ? [] : [v]));
          const low = Math.floor(Math.min(0, ...vals)),
            high = Math.ceil(
              Math.max(
                1,
                ...vals,
                ...(k >= 3
                  ? windows.flatMap((v) =>
                      v ? [metrics[3]!.read(v) ?? 0, metrics[4]!.read(v) ?? 0] : [],
                    )
                  : []),
              ),
            );
          const y = (n: number) => 88 - ((n - low) / (high - low)) * 74;
          const val = w ? read(w) : null;
          const fill = `url(#fill-${k})`;
          return (
            <div className="trace" key={label} style={{ "--color": color } as CSSProperties}>
              <div className="readout">
                <label>{label}</label>
                <div>
                  {k === 0 ? (
                    <Size row={w} />
                  ) : val == null ? (
                    "—"
                  ) : (
                    <>
                      {number(val, k === 1 ? 0 : 1)}
                      <small> {unit}</small>
                    </>
                  )}
                </div>
                <small>{val == null ? "Unavailable" : sub[k]}</small>
              </div>
              <svg
                className="plot"
                viewBox="0 0 1000 100"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient id={"fill-" + k} x1="0" y1="0" x2="0" y2="1">
                    <stop stopColor={color} stopOpacity=".48" />
                    <stop offset="1" stopColor={color} stopOpacity=".04" />
                  </linearGradient>
                </defs>
                {sun && (
                  <path
                    d={`M0 0H${x(Date.parse(sun.firstLight))}V100H0Z M${x(Date.parse(sun.lastLight))} 0H1000V100H${x(Date.parse(sun.lastLight))}Z`}
                    fill="#080e1d"
                    opacity=".53"
                  />
                )}
                <path
                  d={
                    ticks.map(({ i }) => "M" + step * i + " 0V100").join(" ") +
                    ` M0 ${y(high)}H1000 M0 ${y(low)}H1000`
                  }
                  stroke="#334154"
                  vectorEffect="non-scaling-stroke"
                />
                {hold
                  ? data.map(([px, v], i) => {
                      if (v === null) return null;
                      const r = windows[i],
                        end = k === 0 ? r?.waveState?.validTo : r?.regionalSwell?.validTo;
                      const stop = Math.max(
                        px,
                        Math.min(px + step, end ? x(Date.parse(end)) : px + step),
                      );
                      const gap = i && data[i - 1]?.[1] === v ? -0.5 : 1;
                      return (
                        <g key={px}>
                          <rect
                            x={px + gap}
                            y={y(v)}
                            width={Math.max(0, stop - px - gap)}
                            height={90 - y(v)}
                            fill={fill}
                          />
                          <path
                            d={`M${px + gap} ${y(v)}H${stop}`}
                            stroke={color}
                            strokeWidth={2.6}
                            vectorEffect="non-scaling-stroke"
                          />
                        </g>
                      );
                    })
                  : contiguous(data).map((run) => {
                      const points: Sample[] = run.map(([px, v]) => [px, y(v)]);
                      const line = curve(points);
                      return (
                        <g key={run[0]![0]}>
                          <path d={line + `L${run.at(-1)![0]} 90H${run[0]![0]}Z`} fill={fill} />
                          <path
                            d={line}
                            stroke={color}
                            strokeWidth={2.5}
                            fill="none"
                            vectorEffect="non-scaling-stroke"
                          />
                          {points.map(([px, py]) => (
                            <circle
                              key={px}
                              cx={px}
                              cy={py}
                              r={0.1}
                              stroke={color}
                              strokeWidth={4}
                              vectorEffect="non-scaling-stroke"
                            />
                          ))}
                        </g>
                      );
                    })}
                <line
                  x1={h * step}
                  x2={h * step}
                  y2={height}
                  stroke="white"
                  strokeDasharray="3 4"
                  vectorEffect="non-scaling-stroke"
                />
                {val != null && (
                  <g>
                    <circle
                      cx={h * step}
                      cy={y(val)}
                      r={0.1}
                      stroke="white"
                      strokeWidth={9}
                      vectorEffect="non-scaling-stroke"
                    />
                    <circle
                      cx={h * step}
                      cy={y(val)}
                      r={0.1}
                      stroke={color}
                      strokeWidth={5}
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                )}
              </svg>
              <div className="extent">
                <span>{high}</span>
                <span>{low}</span>
              </div>
            </div>
          );
        })}
        <input
          type="range"
          min={0}
          max={slots.length - 1}
          data-chart=""
          value={chosen}
          aria-label="Inspect all charts by hour"
          aria-valuetext={clock(at, true)}
          onChange={(e) => {
            setHover(null);
            onSelect(slots[+e.currentTarget.value]!);
          }}
          onPointerLeave={() => setHover(null)}
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            e.currentTarget.focus();
            setHover(null);
            onSelect(slots[nearest(e.currentTarget, e.clientX)]!);
          }}
          onPointerMove={(e) => {
            const n = nearest(e.currentTarget, e.clientX);
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              setHover(null);
              onSelect(slots[n]!);
            } else if (e.pointerType === "mouse") setHover(n);
          }}
        />
        {axis}
      </section>
      <div className="caption">
        <span>Pacific time · Shaded night · Regional swells from NWS</span>
        <span>
          {current.spot.sourceMap.coopsTide.name} tide ·{" "}
          {events.map((t) => t.type + " " + stamp(t.eventAt)).join(" / ")}
        </span>
      </div>
    </>
  );
}
