import { z } from "zod";
import { freshnessVerdict } from "./index.ts";

export const NDBC_EXPECTED_CADENCE_MINUTES = 60;
export const NDBC_GRACE_MINUTES = 60;
const status = z.enum(["fresh", "stale", "missing"]);
const bearing = z.number().min(0).max(360).nullable();

export function buoyStatus(at: string | null, now: Date): z.infer<typeof status> {
  const ageMinutes = (now.getTime() - Date.parse(at ?? "")) / 60_000;
  if (!Number.isFinite(ageMinutes) || ageMinutes < 0) return "missing";
  return freshnessVerdict({
    ageMinutes,
    expectedCadenceMinutes: NDBC_EXPECTED_CADENCE_MINUTES,
    graceMinutes: NDBC_GRACE_MINUTES
  }) === "late" ? "stale" : "fresh";
}

// Wind and waves from a single station can be reported at different times.
export const BuoyStationSchema = z.object({
  stationId: z.string().regex(/^\d{5}$/),
  name: z.string().min(1).max(90),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  sourceUrl: z.string(),
  observedAt: z.iso.datetime().nullable(),
  status,
  waveHeightFt: z.number().nonnegative().nullable(),
  dominantPeriodSec: z.number().positive().nullable(),
  meanWaveDirectionDeg: bearing,
  windObservedAt: z.iso.datetime().nullable(),
  windStatus: status,
  windSpeedKt: z.number().nonnegative().nullable(),
  windGustKt: z.number().nonnegative().nullable(),
  windDirectionDeg: bearing
}).refine((station) =>
  station.sourceUrl === `https://www.ndbc.noaa.gov/station_page.php?station=${station.stationId}` &&
  (station.status === "missing" ? station.observedAt === null && station.waveHeightFt === null &&
    station.dominantPeriodSec === null && station.meanWaveDirectionDeg === null :
    station.observedAt !== null && station.waveHeightFt !== null) &&
  (station.windStatus === "missing" ? station.windObservedAt === null && station.windSpeedKt === null &&
    station.windDirectionDeg === null && station.windGustKt === null :
    station.windObservedAt !== null && station.windSpeedKt !== null)
);

export const BuoysResponseSchema = z.object({
  asOf: z.iso.datetime(),
  stations: z.array(BuoyStationSchema).max(20)
}).refine(({ stations }) => new Set(stations.map(({ stationId }) => stationId)).size === stations.length);

export type BuoyStation = z.infer<typeof BuoyStationSchema>;
export type BuoysResponse = z.infer<typeof BuoysResponseSchema>;
