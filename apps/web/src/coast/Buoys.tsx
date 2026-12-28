import type { ApiSpot, ForecastResponse, WaveObservationSummary } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import { number, stamp } from "./model";
import { hourMs, exact } from "./timetable";
import { Arrow } from "./Controls";

export function stations(detail?: ForecastResponse | null) {
  const obs = detail?.observations?.length
    ? detail.observations
    : detail?.observation
      ? [detail.observation]
      : [];
  const byStation = new Map<string, WaveObservationSummary[]>();
  for (const o of obs) {
    const history = byStation.get(o.stationId) ?? [];
    if (!history.some((v) => v.observedAt === o.observedAt)) history.push(o);
    byStation.set(o.stationId, history);
  }
  return Array.from(byStation.values(), (history) =>
    history.sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)),
  );
}

function History({
  values,
  range,
  ceiling,
}: {
  values: WaveObservationSummary[];
  range: [number, number];
  ceiling: number;
}) {
  const [first, last] = range;
  const points = values.flatMap((v) =>
    v.waveHeightFt == null
      ? []
      : [
          {
            t: Date.parse(v.observedAt),
            x: 3 + (144 * (Date.parse(v.observedAt) - first)) / Math.max(last - first, 1),
            y: 36 - (31 * v.waveHeightFt) / ceiling,
            ft: v.waveHeightFt,
          },
        ],
  );
  return (
    <svg aria-hidden="true" viewBox="0 0 150 40">
      <line x1="0" y1="36" x2="150" y2="36" stroke="#dce5ec" />
      {points.map(({ x, y, t }, i) => {
        const prev = points[i - 1];
        return (
          <g key={t}>
            {prev && prev.t - t <= 1.5 * hourMs && (
              <line
                x1={prev.x}
                x2={x}
                y1={prev.y}
                y2={y}
                stroke="currentColor"
                strokeWidth="1.75"
              />
            )}
            <circle cx={x} cy={y} r={i === 0 ? 3 : 1.75} fill="currentColor" />
          </g>
        );
      })}
    </svg>
  );
}

export function Buoys({
  detail,
  spot,
  now,
}: {
  detail?: ForecastResponse | null;
  spot: ApiSpot;
  now: Date;
}) {
  const groups = stations(detail);
  const values = groups.flat();
  const times = values.map((o) => Date.parse(o.observedAt));
  const range: [number, number] = [Math.min(...times), Math.max(...times)];
  const ceiling = Math.max(1, ...values.map((o) => o.waveHeightFt ?? 0));
  if (!values.length) return null;
  return (
    <div className="buoys">
      <div className="heading">
        <h2>Offshore stations</h2>
        <span>At publication</span>
      </div>
      <p>
        {stamp(new Date(range[0]).toISOString())} – {stamp(new Date(range[1]).toISOString())}
      </p>
      {groups.map((history) => {
        const o = history[0]!;
        const station = spot.sourceMap.observedWave?.find((s) => s.stationId === o.stationId);
        const age = Math.floor((now.getTime() - Date.parse(o.observedAt)) / 60000);
        return (
          <div key={o.stationId} className="stationhistory">
            <div>
              <b>{station?.name ?? o.stationId}</b>
              <span>
                {exact(o.observedAt)} ·{" "}
                {age >= 0
                  ? (age < 60 ? age + "m" : Math.floor(age / 60) + "h") + " ago"
                  : "Check time"}
              </span>
            </div>
            <History values={history} range={range} ceiling={ceiling} />
            <div>
              <b>
                {o.waveHeightFt == null ? "—" : number(o.waveHeightFt, 1) + " ft"}{" "}
                {o.dominantPeriodSec != null && "@ " + number(o.dominantPeriodSec, 1) + " s"}
              </b>
              <span>
                {o.waterTempF != null && number(o.waterTempF) + "°F · "}
                <Arrow from={o.meanWaveDirectionDeg} />
                {cardinalDirection(o.meanWaveDirectionDeg ?? null)}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
