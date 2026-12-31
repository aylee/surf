import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, ChevronRight, Map as MapIcon } from "lucide-react";
import { mapPin, offsetFrom, windBearing, type SamplePoint } from "./point";
import { elevationAt } from "./terrain";
import { TerrainView } from "./TerrainView";
import { cardinalDirection } from "../forecast-view";
import { useAppleMap } from "./apple-map";
import { decodeGrid, shadeRelief } from "./relief";
import { number, clock, hoursOf, type Break } from "./model";

export function useGrid(id: string) {
  const [grid, setGrid] = useState<Float32Array | null>();
  useEffect(() => {
    const request = new AbortController();
    setGrid(undefined);
    fetch("/surf/relief/" + encodeURIComponent(id) + ".bin", { signal: request.signal })
      .then((r) => {
        if (!r.ok) throw new Error("Relief unavailable");
        return r.arrayBuffer();
      })
      .then(decodeGrid)
      .then((g) => {
        if (!request.signal.aborted) setGrid(g);
      })
      .catch(() => {
        if (!request.signal.aborted) setGrid(null);
      });
    return () => request.abort();
  }, [id]);
  return grid;
}
function ReliefMap({ grid, east, north }: { grid: Float32Array; east: number; north: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const pixels = shadeRelief(grid, canvas.width, east, north);
    ctx.putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);
  }, [grid, east, north]);
  return (
    <canvas ref={ref} width="768" height="768" aria-label="Coastal terrain and seabed, north up" />
  );
}

function Bearing({ peak, wind }: { peak?: number | null; wind: ReturnType<typeof windBearing> }) {
  const series = [
    { name: "Wave peak", value: peak, fill: "#8deddf", distance: 88 },
    { name: "Wind", value: wind.from, calm: wind.calm, fill: "#ffca79", distance: 68 },
  ];
  return (
    <svg
      className="compass-rose"
      viewBox="-120 -120 240 240"
      role="img"
      aria-label={series
        .map(
          ({ name, value, calm }) =>
            name +
            (calm
              ? " calm"
              : value == null
                ? " unavailable"
                : " from " + number(value) + " degrees"),
        )
        .join(", ")}
    >
      <circle r={88} fill="#012931" fillOpacity=".34" stroke="#fff" strokeOpacity=".8" />
      <circle r={52} stroke="white" strokeOpacity=".6" fill="none" strokeDasharray="1 4" />
      {Array.from({ length: 36 }, (_, i) => (
        <path
          key={i}
          d={i % 9 ? "M0 -87v4" : "M0 -88v10"}
          stroke="white"
          transform={"rotate(" + i * 10 + ")"}
        />
      ))}
      {["N", "E", "S", "W"].map((dir, i) => (
        <text
          key={dir}
          textAnchor="middle"
          dominantBaseline="central"
          x={[0, 103, 0, -103][i]}
          y={[-103, 0, 103, 0][i]}
        >
          {dir}
        </text>
      ))}
      {series.map(({ value, fill, distance, name }) =>
        value == null ? null : (
          <g key={name} transform={"rotate(" + value + ")"} fill={fill} stroke={fill}>
            <path d={`M0 -${distance}V-29`} strokeWidth="2.25" strokeLinecap="round" />
            <path d="M0 -15 L-4 -31 0 -28 4 -31Z" />
            <circle cy={-distance} r="3" />
          </g>
        ),
      )}
      <circle r="4.25" fill="white" stroke="#0d383b" strokeWidth="1.8" />
    </svg>
  );
}

type Props = {
  point?: SamplePoint;
  current: Break;
  at: number;
  atlas?: () => void;
  setAt: (at: number) => void;
  explore?: boolean;
};
export function CoastView(props: Props) {
  return <Place key={props.current.spot.id} {...props} />;
}
function Place({ current, at, atlas, setAt, point, explore = false }: Props) {
  const { spot, window: w } = current;
  const grid = useGrid(spot.id);
  const wind = windBearing(current);
  const elevation = grid && point ? elevationAt(grid, point.east, point.north) : undefined;
  const marker = elevation != null && elevation < 0 ? point : undefined;
  const [orbit, setOrbit] = useState(explore);
  const [failed, setFailed] = useState(false);
  const [bottom, lower] = useState(false);
  const [line, choose] = useState(0);
  const mode3d = !!grid && !failed && orbit;
  const unsupported = useCallback(() => {
    setFailed(true);
    setOrbit(false);
  }, []);
  const slots = current.day?.sunPhases ? hoursOf(current.day.sunPhases.localDate) : [];
  const selected = line === 1 ? w?.regionalSwell?.primary : w?.regionalSwell?.secondary;
  const layer =
    line === 0
      ? { from: w?.primaryDirectionDeg, period: w?.peakPeriodSec, height: w?.waveHeightFt }
      : { from: selected?.directionDeg, period: selected?.periodSec, height: selected?.heightFt };
  const initial =
    spot.id === "linda-mar"
      ? 318
      : spot.id === "bolinas"
        ? 137
        : spot.shoreNormalDeg > 255
          ? 229
          : spot.shoreNormalDeg < 184
            ? 139
            : 223;
  const pin = mapPin(spot);
  const area = offsetFrom(spot, pin);
  const list = useMemo(() => [current], [current]);
  const [local, setLocal] = useState(false);
  const apple = useAppleMap(
    list,
    {
      center: { latitude: pin.lat, longitude: pin.lon },
      span: { latitudeDelta: 0.016, longitudeDelta: 0.021 },
    },
    400,
    300,
    true,
    !explore,
  );
  const satellite = !!apple.points && (!local || !grid);
  return (
    <section className="coastview">
      <div className="heading">
        <h2>{mode3d ? "Coastal relief" : "At the break"}</h2>
        <div className="perspective">
          {grid && !failed && (
            <button aria-pressed={mode3d} onClick={() => setOrbit(!orbit)}>
              <Box size={17} /> {mode3d ? "2D" : "3D coast"}
            </button>
          )}
          {atlas && (
            <button className="textlink" onClick={atlas}>
              <MapIcon size={16} /> Map <ChevronRight size={16} />
            </button>
          )}
        </div>
      </div>
      <div className="coast-picture" hidden={mode3d} data-apple={satellite}>
        {grid && !satellite && <ReliefMap grid={grid} {...area} />}
        <div className="sat" ref={apple.host} />
        <Bearing peak={w?.primaryDirectionDeg} wind={wind} />
      </div>
      {mode3d && grid ? (
        <>
          <TerrainView
            point={marker}
            {...{ grid, area, layer, initial, floor: bottom, fallback: unsupported }}
          />
          {point && (
            <p className="pointinfo">
              {point.proxy ? "Proxy · " : ""}
              {point.id} is about {point.away} of the area pin, at a model depth of{" "}
              {number(point.depth, 1)} m.
              {!marker && (
                <strong>
                  {" "}
                  {elevation == null
                    ? "Outside this map."
                    : "The NOAA grid is above its zero reference here. The model marker is hidden."}
                </strong>
              )}
            </p>
          )}
          <div className="seafloor">
            <button aria-pressed={!bottom} onClick={() => lower(false)}>
              Surface
            </button>
            <button aria-pressed={bottom} onClick={() => lower(true)}>
              Seabed
            </button>
          </div>
          {!bottom && (
            <div className="wavemode">
              <select
                aria-label="Wave layer"
                value={line}
                onChange={(e) => choose(+e.target.value)}
              >
                <option value="0">Wave peak</option>
                <option value="1">NWS swell 1</option>
                <option value="2">NWS swell 2</option>
              </select>
              <b>
                {layer.height != null && layer.from != null && layer.period != null
                  ? number(layer.height, 1) +
                    " ft · " +
                    number(layer.period, 1) +
                    " s · " +
                    cardinalDirection(layer.from)
                  : "Unavailable"}
              </b>
            </div>
          )}
          {!bottom && slots.includes(at) && (
            <label className="coast-hour">
              {clock(at, true)}
              <input
                type="range"
                aria-label="Terrain forecast hour"
                min={0}
                max={slots.length - 1}
                value={slots.indexOf(at)}
                onChange={(e) => setAt(slots[+e.target.value]!)}
                aria-valuetext={clock(at, true)}
              />
            </label>
          )}
          <p className="surveynote">
            {bottom
              ? "Seabed contours every 5 m. "
              : "Animated lines illustrate direction and period. "}
            <a href="https://doi.org/10.25921/ds9v-ky35" target="_blank" rel="noreferrer">
              NOAA CUDEM
            </a>{" "}
            · 20 m grid. Fixed 0 m NAVD88 shoreline. No tide adjustment or surf simulation.
          </p>
        </>
      ) : (
        <>
          <div className="bearings">
            <span>
              Peak <b>{cardinalDirection(w?.primaryDirectionDeg ?? null)}</b>
            </span>
            <span>
              Wind <b>{wind.label}</b>
            </span>
            <small>{clock(at, true)}</small>
          </div>
          <div className="mapcredit">
            {satellite
              ? "Satellite"
              : grid
                ? "NOAA relief · NAVD88"
                : grid === null
                  ? "Map unavailable"
                  : "Loading relief…"}
            {apple.points && grid && (
              <button onClick={() => setLocal(!local)}>{satellite ? "Relief" : "Satellite"}</button>
            )}
          </div>
          {failed && <p>3D unavailable. Showing the coastal map.</p>}
        </>
      )}
    </section>
  );
}
