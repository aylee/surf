import { useEffect, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Pause, Play, Waves, Wind } from "lucide-react";
import {
  OCEAN_GRID,
  OceanGridSchema,
  oceanFreshness,
  type ApiSpot,
  type OceanGrid,
  type OceanLayer,
} from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import { Arrow } from "./Controls";
import { number, stamp, windArrow } from "./model";
import { regionalLand } from "./regional-land";
import { useMapFeed } from "./useMapFeed";
import "./ocean-chart.css";

type Frame = OceanGrid["frames"][number];
const { rows, cols, west, north, step } = OCEAN_GRID;
// North-up equirectangular projection at the grid's central latitude.
const dy = 50;
const dx = dy * Math.cos(((north - ((rows - 1) * step) / 2) * Math.PI) / 180);
const project = (lon: number, lat: number) =>
  [((lon - west) / step + 0.5) * dx, ((north - lat) / step + 0.5) * dy] as const;
const coast = regionalLand.map(([lon, lat]) => project(lon, lat));
const landPath = "M" + coast.map((point) => point.join(",")).join("L") + "Z";
const cities = [
  ["Eureka", -124.16, 40.8],
  ["Mendocino", -123.8, 39.31],
  ["San Francisco", -122.42, 37.77],
  ["Monterey", -121.89, 36.6],
] as const;
// The wind field includes land. Mask inland centers and shorten arrows
// near shore so the coast never cuts off an arrowhead.
function waterAt(px: number, py: number) {
  let land = false,
    room = 1;
  let [a, b] = coast.at(-1)!;
  for (const [x, y] of coast) {
    const crosses = (y > py) !== (b > py);
    if (crosses && px < x + ((a - x) * (py - y)) / (b - y)) land = !land;
    const u = x - a,
      v = y - b;
    const t = Math.min(1, Math.max(0, ((px - a) * u + (py - b) * v) / (u * u + v * v || 1)));
    room = Math.min(room, Math.hypot(px - a - t * u, py - b - t * v) / 14);
    a = x;
    b = y;
  }
  return { land, room };
}

const steps: Record<string, number> = {
  ArrowUp: -cols,
  ArrowDown: cols,
  ArrowLeft: -1,
  ArrowRight: 1,
};
const cells = Array.from({ length: rows * cols }, (_, i) => {
  const lon = west + (i % cols) * step,
    lat = north - Math.floor(i / cols) * step;
  const [x, y] = project(lon, lat);
  return {
    i,
    lon,
    lat,
    x,
    y,
    ...waterAt(x, y),
    name: lat.toFixed(1) + "°N " + Math.abs(lon).toFixed(1) + "°W",
  };
});
function offshore(spot: ApiSpot) {
  const [x, y] = project(spot.lon - step, spot.lat);
  const distance = (p: (typeof cells)[number]) =>
    p.land ? Infinity : Math.hypot(x - p.x, y - p.y);
  return cells.reduce((best, point) => (distance(point) < distance(best) ? point : best)).i;
}

const layers = {
  waves: {
    name: "Waves",
    unit: "ft",
    increment: 4,
    title: "Significant wave height",
    source: "PacIOOS WaveWatch III",
    Icon: Waves,
  },
  wind: {
    name: "Wind",
    unit: "kt",
    increment: 6,
    title: "Wind at 10 m",
    source: "NOAA GFS",
    Icon: Wind,
  },
};
// Same scale at every valid time. Interpolate only the swatch color, never the readings.
const palette = ["#203863", "#1c697c", "#229a98", "#8bceb1", "#eed47b", "#e9915c", "#d26756"];
function shade(level: number) {
  const position = Math.min(level, palette.length - 1);
  const i = Math.min(Math.floor(position), palette.length - 2);
  const component = (n: number, k: number) => parseInt(palette[n]!.slice(k, k + 2), 16);
  return (
    "rgb(" +
    [1, 3, 5]
      .map((k) =>
        Math.round(component(i, k) + (position - i) * (component(i + 1, k) - component(i, k))),
      )
      .join(",") +
    ")"
  );
}

function Field({
  frame,
  layer,
  cursor,
  inspect,
}: {
  frame: Frame;
  layer: OceanLayer;
  cursor: number;
  inspect: (i: number) => void;
}) {
  const { increment, unit, title } = layers[layer];
  const current = cells[cursor]!;
  return (
    <div className="ocean-field">
      <svg
        viewBox={`0 0 ${dx * cols} ${dy * rows}`}
        role="grid"
        tabIndex={0}
        aria-label={title + " offshore, " + unit}
        aria-activedescendant={"ocean-cell-" + cursor}
        aria-describedby="ocean-help"
        onKeyDown={(event) => {
          const delta = steps[event.key];
          if (!delta) return;
          event.preventDefault();
          const next = cells[cursor + delta];
          if (next && !next.land && Math.abs(next.lon - current.lon) <= step) inspect(next.i);
        }}
      >
        <rect width="100%" height="100%" fill="#dbe4e4" />
        {Array.from({ length: rows }, (_, row) => (
          <g key={row} role="row">
            {cells.slice(row * cols, (row + 1) * cols).map(({ i, x, y, land, room, name }) => {
              const value = frame.values[i];
              const from = frame.directions[i];
              const level = value == null ? null : value / increment;
              const bearing = from == null ? "" : " from " + cardinalDirection(from);
              return (
                <g
                  key={i}
                  id={"ocean-cell-" + i}
                  role="gridcell"
                  aria-disabled={land}
                  aria-selected={cursor === i}
                  aria-label={
                    name +
                    ", " +
                    (land
                      ? "land"
                      : value == null
                        ? "unavailable"
                        : number(value, 1) + " " + unit + bearing)
                  }
                  transform={`translate(${x} ${y})`}
                  onClick={() => {
                    if (!land) inspect(i);
                  }}
                >
                  <rect
                    x={-dx / 2}
                    y={-dy / 2}
                    width={dx + 0.25}
                    height={dy + 0.25}
                    fill={land || level == null ? "transparent" : shade(level)}
                  />
                  {!land && level != null && level > 0 && from != null && (
                    <path
                      d="M0 11V-11 M-7 -3L0 -11 7 -3"
                      transform={
                        "rotate(" + windArrow(from) + ")" + (room < 1 ? " scale(" + room + ")" : "")
                      }
                      fill="none"
                      stroke={level < 1.7 ? "#fff" : "#13383d"}
                      strokeWidth="3.3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                </g>
              );
            })}
          </g>
        ))}
        <g aria-hidden="true" pointerEvents="none">
          <path d={landPath} fill="#f6f2e4" stroke="#fff9e9" strokeWidth="2" />
          {cities.map(([name, lon, lat]) => {
            const [x, y] = project(lon, lat);
            return (
              <g key={name} transform={`translate(${x} ${y})`}>
                <circle r="4.6" fill="#283f3d" stroke="#f6f2e4" strokeWidth="2" />
                <text x="9" y="6">
                  {name}
                </text>
              </g>
            );
          })}
          <circle
            cx={current.x}
            cy={current.y}
            r="18"
            fill="none"
            stroke="#112e36"
            strokeWidth="6"
          />
          <circle
            cx={current.x}
            cy={current.y}
            r="18"
            fill="none"
            stroke="white"
            strokeWidth="3.5"
          />
        </g>
      </svg>
      <div className="ocean-scale">
        <span>{unit}</span>
        <div>
          <div style={{ background: "linear-gradient(to right," + palette.join(",") + ")" }} />
          <div>
            {palette.map((_, i) => (
              <span key={i}>
                {i * increment}
                {i === palette.length - 1 && "+"}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

type Props = {
  modePicker: ReactNode;
  spot: ApiSpot;
  at: number;
  now: Date;
  refresh: number;
};

export function OceanChart({ modePicker, spot, at, now, refresh }: Props) {
  const [layer, choose] = useState<OceanLayer>("waves");
  const [target, setTarget] = useState(at);
  const [cursor, setCursor] = useState(() => offshore(spot));
  const [playing, play] = useState(false);
  const { feed, retry } = useMapFeed(layer, "/api/ocean/" + layer, refresh, OceanGridSchema.parse);
  // The Worker rejects future grids. A slow device or a minute tick can trail its clock.
  const clock = feed ? new Date(Math.max(+now, Date.parse(feed.fetchedAt))) : now;
  const freshness = feed && oceanFreshness(feed.fetchedAt, clock);
  const frames = feed?.layer === layer && freshness !== "late" ? feed.frames : undefined;
  const delta = (frame: Frame) => Math.abs(Date.parse(frame.validAt) - target);
  const index =
    frames?.reduce((best, frame, i) => (delta(frame) < delta(frames[best]!) ? i : best), 0) ?? 0;
  const frame = frames?.[index];
  const value = frame?.values[cursor];
  const from = frame?.directions[cursor];
  const { unit, title, source } = layers[layer];
  const peak = frames?.reduce((max, frame) => Math.max(max, frame.values[cursor] ?? -1), -1) ?? -1;

  function seek(i: number) {
    play(false);
    if (frames?.[i]) setTarget(Date.parse(frames[i].validAt));
  }
  useEffect(() => {
    if (!playing) return;
    const next = frames?.[index + 1];
    if (!next) {
      play(false);
      return;
    }
    const timeout = setTimeout(() => setTarget(Date.parse(next.validAt)), 700);
    const pause = () => {
      if (document.hidden) play(false);
    };
    document.addEventListener("visibilitychange", pause);
    return () => {
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", pause);
    };
  }, [playing, frames, index]);
  return (
    <section className="ocean-view" aria-label="Regional ocean chart">
      <div className="ocean-toolbar">
        {modePicker}
        <div role="group" aria-label="Offshore model">
          {(["waves", "wind"] as const).map((name) => {
            const { Icon } = layers[name];
            return (
              <button
                key={name}
                aria-pressed={layer === name}
                onClick={() => {
                  seek(index);
                  choose(name);
                }}
              >
                <Icon size={16} />
                {layers[name].name}
              </button>
            );
          })}
        </div>
      </div>
      {frame && frames && feed ? (
        <>
          <div className="ocean-reading">
            <p className="eyebrow">Offshore model{freshness === "aging" && " · Late update"}</p>
            <h2>{title}</h2>
            <div aria-live={playing ? "off" : "polite"}>
              <b>
                {value == null ? "—" : number(value, 1)} <small>{unit}</small>
              </b>
              <span>
                {from != null && value ? (
                  <>
                    <Arrow from={from} /> From {cardinalDirection(from)} {number(from)}°
                  </>
                ) : value == null ? (
                  "Unavailable"
                ) : (
                  "No bearing"
                )}
              </span>
            </div>
            <p>{cells[cursor]!.name}</p>
          </div>
          <Field
            frame={frame}
            layer={layer}
            cursor={cursor}
            inspect={(point) => {
              play(false);
              setCursor(point);
            }}
          />
          <div className="ocean-time">
            <button
              aria-label={playing ? "Pause ocean forecast" : "Play ocean forecast"}
              onClick={() => {
                if (index === frames.length - 1) seek(0);
                play(!playing);
              }}
            >
              {playing ? (
                <Pause size={18} fill="currentColor" />
              ) : (
                <Play size={18} fill="currentColor" />
              )}
            </button>
            <time dateTime={frame.validAt}>{stamp(frame.validAt)}</time>
            <button aria-label="Previous 3 hours" disabled={!index} onClick={() => seek(index - 1)}>
              <ChevronLeft />
            </button>
            <button
              aria-label="Next 3 hours"
              disabled={index === frames.length - 1}
              onClick={() => seek(index + 1)}
            >
              <ChevronRight />
            </button>
            <input
              type="range"
              min="0"
              max={frames.length - 1}
              value={index}
              aria-label="Ocean forecast time"
              aria-valuetext={stamp(frame.validAt)}
              onChange={(event) => seek(Number(event.target.value))}
            />
          </div>
          <div className="ocean-about">
            <p id="ocean-help">
              Tap a cell or use the arrow keys. Arrows show where{" "}
              {layer === "waves" ? "the peak waves travel" : "the wind blows"}.
            </p>
            <h3>
              At this point{" "}
              {peak >= 0 && (
                <small>
                  Peak {number(peak, 1)} {unit}
                </small>
              )}
            </h3>
            <div className="ocean-series" aria-hidden="true">
              {frames.map(({ validAt, values }, i) => (
                <span key={validAt} data-current={i === index}>
                  {values[cursor] != null && (
                    <i style={{ height: (100 * values[cursor]) / (peak || 1) + "%" }} />
                  )}
                </span>
              ))}
            </div>
            <div className="ocean-bounds">
              <span>{stamp(frames[0]!.validAt)}</span>
              <span>{stamp(frames.at(-1)!.validAt)}</span>
            </div>
            <p>
              <a href={layer === "waves"
                ? "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ww3_global.html"
                : "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ncep_global.html"}>
                <strong>{source}</strong>
              </a>{layer === "wind" && " via PacIOOS"}
            </p>
            <p>
              0.5° grid · 3-hour steps. Offshore conditions can differ from the surf at a break.
            </p>
            <p>
              {freshness === "aging" && <b>Update delayed · </b>}Fetched {stamp(feed.fetchedAt)}
            </p>
            <p>
              Coastline by <a href="https://www.naturalearthdata.com/">Natural Earth</a>
            </p>
          </div>
        </>
      ) : (
        <div className="ocean-missing" role="status">
          <h2>Offshore model</h2>
          {feed === undefined ? (
            "Loading " + source + "…"
          ) : (
            <>
              <p>
                {source} {freshness === "late" ? "has expired" : "is unavailable"}.
              </p>
              <button onClick={retry}>Retry</button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
