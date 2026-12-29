import { useMemo } from "react";
import { ArrowUpRight, Waves, Wind } from "lucide-react";
import { BuoysResponseSchema, buoyStatus, type BuoyStation } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import { number, stamp } from "./model";
import { useMapFeed } from "./useMapFeed";

// Observation times are independent of the selected forecast date and of each other.
function ageStation(station: BuoyStation, now: Date): BuoyStation {
  return {
    ...station,
    status: station.status === "fresh" ? buoyStatus(station.observedAt, now) : station.status,
    windStatus:
      station.windStatus === "fresh" ? buoyStatus(station.windObservedAt, now) : station.windStatus,
  };
}

export function useBuoyStations(enabled: boolean, refresh: number, now: Date) {
  const { feed, retry } = useMapFeed(
    "buoys",
    enabled ? "/api/buoys" : undefined,
    refresh,
    BuoysResponseSchema.parse,
  );
  const stations = useMemo(() => {
    if (!feed) return [];
    const clock = new Date(Math.max(+now, Date.parse(feed.asOf)));
    return feed.stations.map((station) => ageStation(station, clock)).sort((a, b) => b.lat - a.lat);
  }, [feed, now]);
  return {
    asOf: feed?.asOf,
    stations,
    pending: feed === undefined,
    retry,
  };
}

export function stationValue(station: BuoyStation, wind: boolean) {
  const status = wind ? station.windStatus : station.status;
  const value = wind ? station.windSpeedKt : station.waveHeightFt;
  if (status === "missing" || value == null) return "—";
  if (status === "stale") return "Late";
  return wind ? number(value) + " kt" : number(value, 1) + " ft";
}

export function stationLabel(station: BuoyStation, wind: boolean) {
  const value = stationValue(station, wind);
  const at = wind ? station.windObservedAt : station.observedAt;
  return [
    station.name + " buoy " + station.stationId,
    (wind ? "Wind " : "Waves ") + (value === "—" ? "unavailable" : value),
    at && "observed " + stamp(at),
  ]
    .filter(Boolean)
    .join(", ");
}

type Report = ReturnType<typeof useBuoyStations>;
export function BuoyList({
  report,
  active,
  select,
}: {
  report: Report;
  active?: BuoyStation;
  select: (id: string) => void;
}) {
  return (
    <section className="side station-list" aria-label="Buoy observations">
      <header>
        <h2>Offshore buoys</h2>
        <p>Latest NOAA observations. Waves at the break can differ.</p>
      </header>
      <div className="loclist">
        {report.stations.map((station) => (
          <button
            key={station.stationId}
            aria-pressed={station === active}
            onClick={() => select(station.stationId)}
          >
            <span>
              {station.name}
              <small>NDBC {station.stationId}</small>
            </span>
            <span>
              <Waves size={16} aria-label="Waves" /> {stationValue(station, false)}
            </span>
            <span>
              <Wind size={16} aria-label="Wind" /> {stationValue(station, true)}
            </span>
          </button>
        ))}
      </div>
      {report.asOf && (
        <p>Checked {stamp(report.asOf)}. Readings over two hours old are marked late.</p>
      )}
    </section>
  );
}

function reading(station: BuoyStation, wind: boolean) {
  const value = stationValue(station, wind);
  if (value === "—") return "Unavailable";
  if (value === "Late") return value;
  const from = wind ? station.windDirectionDeg : station.meanWaveDirectionDeg;
  const period =
    !wind && station.dominantPeriodSec != null
      ? " @ " + number(station.dominantPeriodSec, 1) + " s"
      : "";
  const gust =
    wind && station.windGustKt != null ? ", gust " + number(station.windGustKt) + " kt" : "";
  return value + period + (from == null ? "" : " " + cardinalDirection(from)) + gust;
}

export function BuoyDock({ active, report }: { active?: BuoyStation; report: Report }) {
  return (
    <div className="buoy-dock" role="status">
      {active ? (
        <>
          <a href={active.sourceUrl} target="_blank" rel="noopener noreferrer">
            {active.name} · NOAA {active.stationId} <ArrowUpRight size={16} />
          </a>
          <div>
            <span>Waves</span>
            <b>{reading(active, false)}</b>
            {active.observedAt && <small>{stamp(active.observedAt)}</small>}
          </div>
          <div>
            <span>Wind</span>
            <b>{reading(active, true)}</b>
            {active.windObservedAt && <small>{stamp(active.windObservedAt)}</small>}
          </div>
        </>
      ) : report.pending ? (
        "Checking NOAA buoys…"
      ) : (
        <>
          No buoy readings available. <button onClick={report.retry}>Retry</button>
        </>
      )}
    </div>
  );
}
