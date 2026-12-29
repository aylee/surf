import { BuoysResponseSchema, buoyStatus, type BuoyStation } from "@surf/contracts";
import { getOperationalObservedWaveSources, NORCAL_SPOTS } from "@surf/forecast-core";
import { msToKt } from "./wind-units";

const pairs = NORCAL_SPOTS.flatMap((spot) =>
  getOperationalObservedWaveSources(spot).map((source) => ({ spotId: spot.id, source }))
);
const stations = new Map(pairs.map(({ source }) => [source.sourceId, source]));
const mappings = JSON.stringify(pairs.map(({ spotId, source }) => [spotId, source.sourceId]));

type Observation = {
  source_id: string;
  wave_at: string | null;
  wave_created: string | null;
  wave_height_m: number | null;
  peak_period_s: number | null;
  primary_direction_deg: number | null;
  wind_at: string | null;
  wind_created: string | null;
  wind_speed_ms: number | null;
  wind_direction_deg: number | null;
  gust_ms: number | null;
};

// The same station appears in several source batches. Seek one reading per
// mapping using each table's primary key, then choose the newest of each
// instrument independently. Never substitute a station or forecast value.
export async function readBuoys(db: D1Database, now: Date) {
  const asOf = now.toISOString();
  const { results } = await db.prepare(
    `with mapped as (
       select value ->> 0 as spot, value ->> 1 as source from json_each(?)
     )
     select mapped.source as source_id, w.observed_at as wave_at, w.created_at as wave_created, w.wave_height_m, w.peak_period_s,
            w.primary_direction_deg, v.observed_at as wind_at, v.created_at as wind_created, v.wind_speed_ms, v.wind_direction_deg, v.gust_ms
     from mapped
     left join wave_observations w on w.rowid = (
       select rowid from wave_observations
       where spot_id = mapped.spot and source_id = mapped.source and observed_at <= ? and wave_height_m >= 0
       order by observed_at desc limit 1
     )
     left join wind_observations v on v.rowid = (
       select rowid from wind_observations
       where spot_id = mapped.spot and source_id = mapped.source and observed_at <= ? and wind_speed_ms >= 0
       order by observed_at desc limit 1
     )
     order by mapped.spot`
  ).bind(mappings, asOf, asOf).all<Observation>();

  const readings = Array.from(stations.values(), ({ stationId, name, lat, lon, sourceId }): BuoyStation => {
    const active = results.filter((row) => row.source_id === sourceId);
    const latest = (at: "wave_at" | "wind_at", created: "wave_created" | "wind_created") =>
      active.filter((row) => row[at]).sort((a, b) =>
        (b[at] ?? "").localeCompare(a[at] ?? "") || (b[created] ?? "").localeCompare(a[created] ?? "")
      )[0];
    const wave = latest("wave_at", "wave_created");
    const wind = latest("wind_at", "wind_created");
    const observedAt = wave?.wave_at ?? null;
    const windObservedAt = wind?.wind_at ?? null;
    return {
      stationId, name, lat, lon,
      sourceUrl: `https://www.ndbc.noaa.gov/station_page.php?station=${stationId}`,
      observedAt,
      status: buoyStatus(observedAt, now),
      waveHeightFt: wave?.wave_height_m == null ? null : wave.wave_height_m * 3.28084,
      dominantPeriodSec: wave?.peak_period_s ?? null,
      meanWaveDirectionDeg: wave?.primary_direction_deg ?? null,
      windObservedAt,
      windStatus: buoyStatus(windObservedAt, now),
      windSpeedKt: msToKt(wind?.wind_speed_ms ?? null),
      windDirectionDeg: wind?.wind_direction_deg ?? null,
      windGustKt: msToKt(wind?.gust_ms ?? null)
    };
  });
  return BuoysResponseSchema.parse({ asOf, stations: readings });
}
