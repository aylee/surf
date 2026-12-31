import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  ChevronDown,
  CirclePlus,
  Crosshair,
  Clock,
  Flag,
  LocateFixed,
  Minus,
  Satellite,
  Waves,
  Wind,
  Star,
  ChartSpline,
} from "lucide-react";
import { trackView } from "../telemetry";
import { cardinalDirection, surfHeightRange } from "../forecast-view";
import {
  area,
  checkDelayed,
  clock,
  hourOf,
  number,
  short,
  source,
  surfaceOf,
  notices,
  tideReference,
  type Break,
} from "./model";
import { Arrow, Condition, Favorite, Size } from "./Controls";
import { BuoyDock, BuoyList, stationLabel, stationValue, useBuoyStations } from "./BuoyLayer";
import { OceanChart } from "./OceanChart";
import { regionalLand } from "./regional-land";
import { labels, parks, roads } from "./geography";
import { artFor } from "./field";
import { mapPin, windBearing } from "./point";
import { useAppleMap } from "./apple-map";

type Position = [number, number];
const origin = { lon: -122.51, lat: 37.76 };
const units = { lon: 7900, lat: 10000 };
const project = (lon: number, lat: number): Position => [
  (lon - origin.lon) * units.lon,
  (origin.lat - lat) * units.lat,
];
const path = (points: Position[]) =>
  "M" + points.map(([lon, lat]) => project(lon, lat).join(",")).join("L");
const regionalPath = path(regionalLand) + "Z";
// Keep space for two columns at full coast zoom. Reserve it even when
// zoomed in so panning never resizes the map beneath a finger.
export function pinLayout(
  total: number,
  count: number,
  height: number,
  { minTop, bottom }: { minTop: number; bottom: number },
  small: boolean,
) {
  const minHeight = minTop + bottom + 28 * Math.max(0, Math.ceil(total / 2) - 1);
  const maxTop = Math.max(height, minHeight) - bottom;
  const room = maxTop - minTop;
  const ideal = small ? 37 : 42;
  const columns = (count - 1) * ideal > room ? 2 : 1;
  const rows = Math.ceil(count / columns);
  const gap = rows <= 1 ? ideal : Math.min(ideal, room / (rows - 1));
  return {
    minHeight,
    minTop,
    maxTop,
    columns,
    gap,
    labelHeight: Math.min(small ? 31 : 35, Math.floor(gap) - 4),
  };
}

// At coast scale all six offshore stations fit from Bodega Bay to Monterey.
const buoyCenter = { x: -950, y: 2600, h: 19000, w: 15300 };
const regionCenters = {
  "Bay Area": { x: 0, y: 100, h: 3660, w: 2900 },
  "San Mateo": { x: 800, y: 3660, h: 4850, w: 2900 },
  "Santa Cruz": { x: 3980, y: 8070, h: 990, w: 1540 },
};
type Region = keyof typeof regionCenters;
function regionFor({ spot }: Break): Region {
  return spot.lat < 37 ? "Santa Cruz" : spot.lat < 37.57 ? "San Mateo" : "Bay Area";
}
const layers = [
  ["Surf", Waves],
  ["Wind", Wind],
  ["Swell", ChartSpline],
] as const;
type Layer = (typeof layers)[number][0];
type Props = {
  current: Break;
  list: Break[];
  slots: number[];
  at: number;
  setAt: (ms: number) => void;
  pick: (id: string) => void;
  now: Date;
  refresh: number;
  favorites: string[];
  toggle: (id: string) => void;
  dates: ReactNode;
  tentative: boolean;
  picker: ReactNode;
  flags: ReactNode;
};
// Use regional geography outside the detailed Bay Area / Santa Cruz shoreline tile.
function Basemap({
  width,
  height,
  x,
  y,
  scale,
  pins,
  wide,
}: {
  wide: boolean;
  pins: { top: number }[];
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
}) {
  const tr = `translate(${x} ${y}) scale(${scale})`;
  const mobile = width < 600;
  return (
    <svg className="geo" width={width} height={height} aria-hidden="true">
      <defs>
        <pattern
          id="streets"
          width={Math.max(8, scale * 61)}
          height={Math.max(11, scale * 92)}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(8)"
        >
          <path d="M0 0H1000 M0 0V1000" stroke="white" strokeWidth="2.6" opacity=".64" />
        </pattern>
        <pattern id="grid" width="94" height="94" patternUnits="userSpaceOnUse">
          <path d="M94 0H0V94" fill="none" stroke="#5b8181" strokeWidth=".9" opacity=".27" />
          <path d="M0 0h4M0 0v4" stroke="#5b8181" opacity=".48" />
        </pattern>
        <mask id="land" maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={height}>
          {wide ? (
            <path fill="white" transform={tr} d={regionalPath} />
          ) : (
            <image
              href="/surf/coast.svg"
              transform={tr}
              x={-14000}
              y={-10000}
              width={34000}
              height={25000}
            />
          )}
        </mask>
        <radialGradient id="water">
          <stop stopColor="#c4e4df" />
          <stop offset="1" stopColor="#9ec7cc" />
        </radialGradient>
      </defs>
      <rect width="100%" height="100%" fill="url(#water)" />
      <rect width="100%" height="100%" fill="url(#grid)" />
      <g mask="url(#land)">
        <rect width="100%" height="100%" fill="#f4f1e5" />
        {!wide && (
          <>
            <rect width="100%" height="100%" fill="url(#streets)" />
            <g transform={tr}>
              {parks.map((p, i) => (
                <path key={i} d={path(p) + "Z"} fill="#c6dac1" />
              ))}
              {roads.map((p, i) => (
                <g key={i} strokeLinejoin="round" fill="none">
                  <path d={path(p)} stroke="white" strokeWidth={4 / scale} />
                  <path d={path(p)} stroke="#e7d1a0" strokeWidth={1.5 / scale} />
                </g>
              ))}
            </g>
          </>
        )}
      </g>
      {!wide && (
        <path
          d={path([
            [-122.478, 37.81],
            [-122.481, 37.833],
          ])}
          transform={tr}
          stroke="#ca8b69"
          strokeWidth={2.5 / scale}
        />
      )}
      {!wide &&
        labels.map(([name, lon, lat, k = 0]) => {
          const [a, b] = project(lon, lat),
            px = x + a * scale,
            py = y + b * scale;
          if (
            px < 40 ||
            px > width - 40 ||
            py < 20 ||
            py > height - 175 ||
            (px < 365 && py < 93) ||
            (k === 0 && scale < 0.117 && name !== "Daly City") ||
            (mobile && (k === 2 || pins.some((pin) => Math.abs(pin.top - py) < 24)))
          )
            return null;
          return (
            <text key={name} x={px} y={py} textAnchor="middle" className={"label lab" + k}>
              {name}
            </text>
          );
        })}
    </svg>
  );
}
export function pinLabel(item: Break, layer: Layer) {
  const w = item.window;
  const swell = w?.regionalSwell?.primary;
  const direction = (deg?: number | null) =>
    deg == null ? "bearing unavailable" : "from " + cardinalDirection(deg);
  const reading =
    layer === "Wind"
      ? w?.windSpeedKt == null
        ? "unavailable"
        : number(w.windSpeedKt) +
          " knots " +
          (windBearing(item).calm ? "calm" : direction(w.windDirectionDeg))
      : layer === "Swell"
        ? swell
          ? number(swell.heightFt, 1) +
            " feet at " +
            number(swell.periodSec, 1) +
            " seconds " +
            direction(swell.directionDeg)
          : "unavailable"
        : surfHeightRange(w?.waveHeightFt ?? null);
  return [
    item.spot.name,
    layer + " " + reading,
    surfaceOf(w) + " surface",
  ].join(", ");
}
function pinReading(item: Break, layer: Layer) {
  const w = item.window,
    p = w?.regionalSwell?.primary;
  if (layer === "Wind")
    return (
      <>
        <Arrow from={windBearing(item).from} />
        {number(w?.windSpeedKt)}
        <small> kt</small>
      </>
    );
  if (layer === "Swell")
    return p ? (
      <>
        <Arrow from={p.directionDeg} />
        {number(p.heightFt, 1)}
        <small> ft </small>
        {number(p.periodSec)}
        <small>s</small>
      </>
    ) : (
      "—"
    );
  return <Size row={w} />;
}

// Clock samples, never a quality score or an average over a part of the day.
const SurfaceSamples = memo(function SurfaceSamples({ day }: { day: Break["day"] }) {
  return (
    <span className="day-samples">
      {[8, 12, 16].map((hour) => {
        const row = day?.windows.find((w) => hourOf(Date.parse(w.forecastAt)) === hour);
        const surface = surfaceOf(row);
        const time = hour === 8 ? "8am" : hour === 12 ? "12pm" : "4pm";
        return (
          <span key={hour} className={surface} title={time + " · " + surface}>
            <span aria-hidden="true">{time.slice(0, -1)}</span>
            <span className="sr">
              {time} {surface}
            </span>
          </span>
        );
      })}
    </span>
  );
});

function BreakCard({
  item,
  at,
  active,
  select,
  saved,
  toggle,
}: {
  item: Break;
  at: number;
  active: boolean;
  select: () => void;
  saved: boolean;
  toggle: (id: string) => void;
}) {
  const { spot, window: w } = item;
  const warnings = notices([item], at, at + 3600000);
  const late = w && [w.sourceStatus.wave, w.sourceStatus.wind].some((s) => s !== "fresh");
  const wind = windBearing(item);
  return (
    <div className={"loc " + (active ? "current" : "")}>
      <button className="loc-pick" onClick={select} aria-pressed={active}>
        <span className="spotlabel">
          <b>{spot.name}</b>
          <span className="spot-facts">
            <span>
              <Size row={w} /> @ {number(w?.peakPeriodSec)} s
            </span>
            <span>
              <Arrow from={wind.from} /> {number(w?.windSpeedKt)} kt {wind.label}
            </span>
          </span>
          <small>
            {source(w)}
            {late && " · Check inputs"}
            {!!warnings.length && (
              <>
                <Flag size={12} />
                {warnings.length}
                <span className="sr"> NWS notices</span>
              </>
            )}
            {item.day && checkDelayed(item) && " · NWS late"}
          </small>
        </span>
        <span className="loc-art">
          <img src={artFor(spot, true)} alt="" loading="lazy" />
          <SurfaceSamples day={item.day} />
        </span>
        <Condition row={w} />
      </button>
      <Favorite spot={spot} saved={saved} toggle={toggle} />
    </div>
  );
}

const modes = ["Breaks", "Buoys", "Ocean"] as const;
type Mode = (typeof modes)[number];

export function Atlas(props: Props) {
  const [mode, setMode] = useState<Mode>("Breaks");
  useEffect(() => {
    trackView(mode === "Breaks" ? "map" : mode === "Buoys" ? "buoys" : "ocean");
  }, [mode]);
  const buttons = useRef<HTMLDivElement>(null);
  const keyboard = useRef(false);
  useLayoutEffect(() => {
    if (keyboard.current)
      buttons.current
        ?.querySelector<HTMLElement>("[aria-pressed=true]")
        ?.focus({ preventScroll: true });
    keyboard.current = false;
  }, [mode]);
  const modePicker = (
    <div ref={buttons} className="map-mode" role="group" aria-label="Map content">
      {modes.map((name) => (
        <button
          key={name}
          aria-pressed={mode === name}
          onClick={(e) => {
            keyboard.current = e.detail === 0;
            setMode(name);
          }}
        >
          {name}
        </button>
      ))}
    </div>
  );
  if (mode === "Ocean")
    return (
      <OceanChart
        modePicker={modePicker}
        at={props.at}
        now={props.now}
        refresh={props.refresh}
        spot={props.current.spot}
      />
    );
  return <CoastMap {...props} observing={mode === "Buoys"} modePicker={modePicker} />;
}

function CoastMap({
  observing,
  modePicker,
  current,
  list,
  slots,
  at,
  setAt,
  pick,
  now,
  refresh,
  favorites,
  toggle,
  dates,
  tentative,
  picker,
  flags,
}: Props & { observing: boolean; modePicker: ReactNode }) {
  const { spot, window: w } = current;
  const wind = windBearing(current);
  const map = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [measured, setPinBounds] = useState<{ minTop: number; bottom: number; buoys: boolean }>();
  const pinBounds = measured ?? { minTop: 94, bottom: 201 };
  const [size, setSize] = useState({ width: 840, height: 740 });
  const [region, setRegion] = useState<Region>(() => regionFor(current));
  const [focus, setFocus] = useState<Position>();
  const [offset, setOffset] = useState<Position>([0, 0]);
  const [zoom, setZoom] = useState(1);
  const [only, setOnly] = useState(false);
  const [layer, setLayer] = useState<Layer>("Surf");
  const [stationId, selectStation] = useState<string>();
  const [showWind, chooseWind] = useState(false);
  const report = useBuoyStations(observing, refresh, now);
  const { stations } = report;
  const active =
    stations.find((s) => s.stationId === stationId) ??
    stations.find((s) => s.stationId === spot.sourceMap.observedWave[0]?.stationId) ??
    stations[0];
  const locations = useMemo(
    () =>
      observing
        ? stations.map((station) => ({
            spot: { id: station.stationId, lon: station.lon, lat: station.lat },
            station,
          }))
        : list,
    [observing, stations, list],
  );
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  function endDrag(e: { pointerId: number }) {
    if (drag.current?.id === e.pointerId) drag.current = null;
  }
  useLayoutEffect(() => {
    setFocus(undefined);
    setOffset([0, 0]);
    setZoom(1);
  }, [observing]);
  const centre = observing ? buoyCenter : regionCenters[region];
  const { width, height } = size;
  useLayoutEffect(() => {
    if (!map.current) return;
    // A cached SDK can resolve before the first ResizeObserver notification.
    const { width, height } = map.current.getBoundingClientRect();
    if (width && height) setSize({ width, height });
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(map.current);
    return () => observer.disconnect();
  }, []);
  const small = width < 700;
  // Preserve the initial MapKit framing when the controls have no measured layout yet.
  const available = measured
    ? height - measured.minTop - measured.bottom
    : height - (small ? 205 : 260);
  const centerY = measured ? measured.minTop + available / 2 : (height - (small ? 97 : 115)) / 2;
  const scale =
    Math.max(observing ? 0.003 : 0.02, Math.min(available / centre.h, width / centre.w)) * zoom;
  const [cx, cy] = focus ?? [centre.x, centre.y];
  const x = width * (focus ? 0.5 : 0.51) - cx * scale + offset[0],
    y = centerY - cy * scale + offset[1];
  const wide =
    observing ||
    x > 14000 * scale ||
    width - x > 20000 * scale ||
    y > 10000 * scale ||
    height - y > 15000 * scale;
  // The local map and MapKit share a viewport, including the space above the dock.
  const apple = useAppleMap(
    locations,
    {
      center: {
        latitude: origin.lat - (height / 2 - y) / scale / units.lat,
        longitude: origin.lon + (width / 2 - x) / scale / units.lon,
      },
      span: {
        latitudeDelta: height / scale / units.lat,
        longitudeDelta: width / scale / units.lon,
      },
    },
    width,
    height,
  );
  // Fit each mode once. Changing dock height must not erase a user's pan or zoom.
  useLayoutEffect(() => {
    apple.camera.current?.reset();
  }, [region, focus, offset, measured?.buoys]);
  // Controls follow the window breakpoint, while a sidebar can make the map much narrower.
  const hasApple = !!apple.points;
  useLayoutEffect(() => {
    if (!map.current || !controls.current || !strip.current?.offsetTop) return;
    // Labels are centered on their anchors. Reserve half a label plus a focus ring.
    const minTop = controls.current.offsetTop + controls.current.offsetHeight + 22;
    const bottom =
      Math.ceil(map.current.getBoundingClientRect().height) - strip.current.offsetTop + 22;
    const buoys = observing && !!active;
    setPinBounds((prev) =>
      prev?.minTop === minTop && prev.bottom === bottom && prev.buoys === buoys
        ? prev
        : { minTop, bottom, buoys },
    );
  }, [width, height, hasApple, observing, active, report.pending]);
  const pins = locations
    .map((item) => {
      const point = apple.points?.get(item.spot.id);
      if (point) return { item, ...point, top: 0 };
      const { lat, lon } = mapPin(item.spot);
      const [px, py] = project(lon, lat);
      return { item, x: x + px * scale, y: y + py * scale, top: 0 };
    })
    .filter(
      (p) =>
        p.x >= 0 &&
        p.x <= width &&
        p.y >= 0 &&
        p.y < height - pinBounds.bottom + 14 &&
        (observing || !only || favorites.includes(p.item.spot.id)),
    );
  const { minHeight, minTop, maxTop, columns, gap, labelHeight } = pinLayout(
    Math.max(list.length, locations.length),
    pins.length,
    height,
    pinBounds,
    small,
  );
  for (let col = 0; col < columns; col++) {
    const group = pins.filter((_, i) => i % columns === col);
    let last = minTop - gap;
    group.forEach((p, i) => {
      p.top = Math.max(last + gap, Math.min(p.y, maxTop - (group.length - i - 1) * gap));
      last = p.top;
    });
  }
  function chooseRegion(next: Region) {
    reset(next);
    if (regionFor(current) !== next) {
      const target = list.find((item) => regionFor(item) === next);
      if (target) pick(target.spot.id);
    }
  }
  function reset(next: Region, keepFavorites = false, center?: Position) {
    setRegion(next);
    setFocus(center);
    setOffset([0, 0]);
    // Show nearby breaks without fitting the entire region again.
    setZoom(center ? 4 : 1);
    if (!keepFavorites) setOnly(false);
  }
  function centerSelected() {
    const { lat, lon } = mapPin(spot);
    reset(regionFor(current), favorites.includes(spot.id), project(lon, lat));
  }
  function selectRow(item: Break) {
    const next = regionFor(item);
    if (next !== region || !pins.some((p) => p.item.spot.id === item.spot.id)) reset(next, only);
    pick(item.spot.id);
  }
  function scaleBy(mult: number) {
    if (apple.camera.current) return apple.camera.current.zoom(mult);
    const next = Math.max(0.52, Math.min(5, zoom * mult));
    setOffset(([a, b]) => [(a * next) / zoom, (b * next) / zoom]);
    setZoom(next);
  }
  const visible = only
    ? list.filter(({ spot }) => favorites.includes(spot.id))
    : pins.flatMap(({ item }) => ("station" in item ? [] : [item]));
  const focusedPin = focus && pins.find((p) => p.item.spot.id === spot.id);
  const selection = slots.indexOf(at);
  return (
    <div className="atlas">
      {observing ? (
        <BuoyList
          report={report}
          active={active}
          select={(id) => {
            selectStation(id);
            if (!pins.some((pin) => pin.item.spot.id === id)) reset(region, true);
          }}
        />
      ) : (
        <section className="side" aria-label="Breaks">
          <div className="hero" style={{ "--photo": "url(" + artFor(spot) + ")" } as CSSProperties}>
            <div className={tentative ? "area tentative" : "area"}>
              {area(spot)} · {tentative ? "Tentative" : "California"}
            </div>
            {picker}
            <div className="heroFacts">
              <b>
                <Size row={w} />
              </b>
              <Condition row={w} />
              <span>{source(w)}</span>
              {flags}
            </div>
          </div>
          <div className="spotdata">
            <div className="three">
              <div>
                <label>
                  <Wind size={19} />
                  Wind
                </label>
                <b>
                  {number(w?.windSpeedKt)}
                  <small> kt</small>
                </b>{" "}
                {wind.label} <Arrow from={wind.from} />
              </div>
              <div>
                <label>
                  <Waves size={19} />
                  Peak
                </label>
                <b>
                  {number(w?.peakPeriodSec)}
                  <small> s</small>
                </b>{" "}
                {cardinalDirection(w?.primaryDirectionDeg ?? null)}{" "}
                <Arrow from={w?.primaryDirectionDeg} />
              </div>
              <div>
                <label>
                  <Clock size={18} />
                  {tideReference(spot)} tide
                </label>
                <b>
                  {number(w?.tideFt, 1)}
                  <small> ft</small>
                </b>{" "}
                {w?.tideTrend === "rising" ? "↗" : w?.tideTrend === "falling" ? "↘" : ""}
              </div>
            </div>
          </div>
          <div className="lochead">
            <h2>
              {only ? "Favorites" : "In view"} <span>{visible.length}</span>
            </h2>
            <button
              aria-pressed={only}
              className={only ? "active" : ""}
              onClick={() => setOnly(!only)}
            >
              <Star size={16} /> Favorites
            </button>
          </div>
          <div className="loclist">
            {visible.map((item) => (
              <BreakCard
                key={item.spot.id}
                item={item}
                at={at}
                active={item.spot.id === spot.id}
                saved={favorites.includes(item.spot.id)}
                toggle={toggle}
                select={() => selectRow(item)}
              />
            ))}
            {!visible.length && (
              <p className="empty">
                No {only ? "favorite " : ""}breaks in view.{" "}
                <button onClick={centerSelected}>Recenter</button>
              </p>
            )}
          </div>
        </section>
      )}
      <div
        id="map"
        ref={map}
        style={{ minHeight }}
        className={hasApple ? "with-apple" : undefined}
        data-satellite={apple.satellite}
      >
        <div className="layers" ref={controls}>
          {observing ? (
            <>
              <button aria-pressed={!showWind} onClick={() => chooseWind(false)}>
                <Waves size={17} />
                Waves
              </button>
              <button aria-pressed={showWind} onClick={() => chooseWind(true)}>
                <Wind size={17} />
                Wind
              </button>
            </>
          ) : (
            layers.map(([name, Icon]) => (
              <button key={name} aria-pressed={layer === name} onClick={() => setLayer(name)}>
                <Icon size={17} />
                {name}
              </button>
            ))
          )}
          {apple.points && (
            <button
              className="satellite"
              aria-pressed={apple.satellite}
              title="Satellite imagery is independent of the forecast hour"
              onClick={() => apple.camera.current?.toggleSatellite()}
            >
              <Satellite size={17} />
              Satellite
            </button>
          )}
        </div>
        {!observing && (
          <button
            className="maptime"
            aria-label={"Show hour controls at " + clock(at, true)}
            onClick={() => {
              strip.current?.querySelector("input")?.focus({ preventScroll: true });
              strip.current?.scrollIntoView({ block: "center" });
            }}
          >
            {clock(at, slots.length === 25)} <ChevronDown size={16} />
          </button>
        )}
        <div className="zoom">
          <button aria-label="Zoom in" onClick={() => scaleBy(1.35)}>
            <CirclePlus size={20} />
          </button>
          <button aria-label="Zoom out" onClick={() => scaleBy(1 / 1.35)}>
            <Minus size={22} />
          </button>
          <button
            aria-label={observing ? "Show all buoys" : "Center selected break"}
            onClick={observing ? () => reset(region, true) : centerSelected}
          >
            <LocateFixed size={21} />
          </button>
        </div>
        <div
          id="canvas"
          role="group"
          aria-label={observing ? "Coastal buoy map" : "Coastal forecast map"}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.defaultPrevented || apple.host.current?.contains(e.target as Node)) return;
            const move: Record<string, Position> = {
              ArrowRight: [-65, 0],
              ArrowLeft: [65, 0],
              ArrowDown: [0, -65],
              ArrowUp: [0, 65],
            };
            const d = move[e.key];
            if (d) {
              e.preventDefault();
              if (apple.camera.current) apple.camera.current.pan(...d);
              else setOffset(([a, b]) => [a + d[0], b + d[1]]);
            }
          }}
          onPointerDown={(e) => {
            if (
              apple.points ||
              drag.current ||
              !e.isPrimary ||
              e.button !== 0 ||
              (e.target as Element).closest("button")
            )
              return;
            drag.current = { id: e.pointerId, x: e.clientX - offset[0], y: e.clientY - offset[1] };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            const start = drag.current;
            if (!apple.points && start && start.id === e.pointerId)
              setOffset([e.clientX - start.x, e.clientY - start.y]);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
        >
          <div ref={apple.host} className="apple-map" />
          {!apple.points && <Basemap wide={wide} {...size} pins={pins} x={x} y={y} scale={scale} />}
          <div className="compass">
            N<Crosshair size={17} />
          </div>
          {pins.map((p, i) => {
            const { item } = p;
            const buoy = "station" in item;
            const chosen = item.spot.id === (buoy ? active?.stationId : spot.id);
            const condition = buoy ? "buoy" : surfaceOf(item.window);
            const reserve = small ? 64 : 78;
            // A long swell label or a neighboring break can otherwise hide the centered dot.
            const clearPin =
              focusedPin && columns === 1 && Math.abs(p.top - focusedPin.y) < labelHeight / 2 + 9;
            const right = Math.min(
              width - (p.top < 222 ? reserve : 8),
              clearPin ? focusedPin.x - 12 : width,
            );
            // Both columns share a fixed gutter beside the zoom controls.
            const column = Math.min(small ? 141 : 194, (width - reserve - 20) / 2);
            const onRight = columns === 2 && i % 2 === 1;
            const left =
              columns === 2
                ? 8
                : Math.max(
                    7,
                    Math.min(
                      right - (small ? 141 : 194),
                      p.x - (small ? 143 : 190) + (region === "Santa Cruz" ? 18 : 0),
                    ),
                  );
            const anchor = Math.min(62, column / 2);
            return (
              <div key={item.spot.id}>
                <svg width={width} height={height} aria-hidden="true" className="wire">
                  <path
                    d={`M${onRight ? right - anchor : left + anchor} ${p.top}L${p.x} ${p.y}`}
                    fill="none"
                    stroke="#1c4142"
                    strokeWidth={1.25}
                  />
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={chosen ? 5 : 3.5}
                    stroke="white"
                    strokeWidth={1.5}
                    fill={chosen ? "#086760" : "#1c4142"}
                  />
                </svg>
                <button
                  className={`pin ${condition} ${chosen ? "chosen" : ""}`}
                  style={{
                    top: p.top,
                    ...(onRight ? { right: width - right } : { left }),
                    height: labelHeight,
                    maxWidth: columns === 2 ? column : undefined,
                  }}
                  onClick={() => (buoy ? selectStation(item.spot.id) : pick(item.spot.id))}
                  aria-pressed={chosen}
                  aria-label={buoy ? stationLabel(item.station, showWind) : pinLabel(item, layer)}
                >
                  {!buoy && <i />}
                  <span>
                    {buoy
                      ? item.station.stationId
                      : short(item.spot.name)
                          .replace(" State Beach", "")
                          .replace(" Beach", "")
                          .replace("Steamer Lane", "Steamer")
                          .replace("Princeton Jetty", small ? "The Jetty" : "Princeton Jetty")}
                  </span>
                  <strong>
                    {buoy ? stationValue(item.station, showWind) : pinReading(item, layer)}
                  </strong>
                </button>
              </div>
            );
          })}
        </div>
        <div className="strip" ref={strip}>
          <div className="under">
            {modePicker}
            {!observing && (
              <label className="map-region">
                <select
                  aria-label="Map region"
                  value={region}
                  onChange={(e) => chooseRegion(e.target.value as Region)}
                >
                  {Object.keys(regionCenters).map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </select>
                <ChevronDown aria-hidden="true" size={15} />
              </label>
            )}
          </div>
          {observing ? (
            <BuoyDock active={active} report={report} />
          ) : (
            <div className="dock">
              <div>
                {dates}
                <span>
                  {clock(at, slots.length === 25)} <small>PT</small>
                </span>
              </div>
              <label className="slider">
                <input
                  type="range"
                  min="0"
                  max={slots.length - 1}
                  value={selection}
                  aria-label="Forecast hour"
                  aria-valuetext={clock(at, true)}
                  onChange={(e) => setAt(slots[Number(e.target.value)]!)}
                  style={{ "--at": (100 * selection) / (slots.length - 1) + "%" } as CSSProperties}
                />
              </label>
              <div className="hours">
                {slots.map((t, i) =>
                  (i % (small ? 4 : 3) === 0 && slots.length - 1 - i >= (small ? 3 : 2)) ||
                  i === slots.length - 1 ? (
                    <button
                      key={t}
                      aria-label={"Set hour to " + clock(t, true)}
                      style={{ left: (100 * i) / (slots.length - 1) + "%" }}
                      onClick={() => setAt(t)}
                    >
                      {clock(t).slice(0, -1)}
                    </button>
                  ) : null,
                )}
              </div>
            </div>
          )}
        </div>
        {!apple.points && (
          <div className="credit">
            Illustrative map · {wide ? "Natural Earth" : "CDT / NOAA CUSP"}
          </div>
        )}
      </div>
    </div>
  );
}
