import { z } from "zod";
import {
  AlertCheckSchema,
  ForecastHazardSchema,
  POWER_PARTS,
  RegionalSwellSchema,
  ScoredForecastWindowSchema,
  SpotIdSchema,
  SunPhasesSchema,
  TideEventSchema
} from "./index.ts";

export const COAST_TIMEZONE = "America/Los_Angeles";
const powerClock = new Intl.DateTimeFormat("en-US", {
  timeZone: COAST_TIMEZONE, month: "numeric", hour: "numeric", hourCycle: "h23"
});

/** Six-hour Pacific blocks indexed from January overnight through December evening. */
export function powerBlockAt(at: number) {
  if (!Number.isFinite(new Date(at).getTime())) return;
  const local = powerClock.formatToParts(at);
  const month = Number(local.find((p) => p.type === "month")?.value);
  const block = Math.floor(Number(local.find((p) => p.type === "hour")?.value) / 6);
  const part = POWER_PARTS[block];
  if (part) return { month, part, index: (month - 1) * POWER_PARTS.length + block };
}

export const CoastDateSchema = z.iso.date().refine(
  (date) => date >= "2000-01-01" && date <= "2099-12-31",
  "Date must be a Pacific calendar date between 2000 and 2099"
);
const instant = z.iso.datetime({ offset: true });
// The public day projection carries only the clocks used to age cached inputs.
// Older pages lack these fields and retain their shipped status.
const clock = z.object({
  updatedAt: instant,
  expectedCadenceMinutes: z.number().positive(),
  graceMinutes: z.number().nonnegative().optional()
});
const sourceStatus = z.enum(["fresh", "stale", "missing", "unknown"]);

export const CoastWindowSchema = z.lazy(() =>
  ScoredForecastWindowSchema.pick({
    waveHeightFt: true,
    peakPeriodSec: true,
    primaryDirectionDeg: true,
    windSpeedKt: true,
    windDirectionDeg: true,
    tideFt: true,
    confidence: true,
    sourceFreshnessMinutes: true
  }).extend({
    forecastAt: instant,
    windGustKt: z.number().nonnegative().nullable(),
    tideTrend: z.enum(["rising", "falling", "steady", "unknown"]).nullable(),
    surfaceCondition: z.enum(["clean", "fair", "choppy", "unknown"]).nullable(),
    weatherSummary: z.string().nullable(),
    waveState: ScoredForecastWindowSchema.shape.waveState.unwrap(),
    regionalSwell: RegionalSwellSchema.nullable(),
    sourceClocks: z.object({
      wave: clock.optional(),
      wind: clock.optional(),
      tide: clock.optional()
    }).optional(),
    sourceStatus: z.object({ wave: sourceStatus, wind: sourceStatus, tide: sourceStatus })
  })
);

export const CoastSpotSchema = z.object({
  spotId: z.lazy(() => SpotIdSchema),
  generationId: z.string().nullable(),
  generatedAt: instant.nullable(),
  status: z.enum(["available", "missing", "invalid"]),
  windows: z.array(CoastWindowSchema).max(25),
  missingForecastAts: z.array(instant).max(25),
  hazards: z.array(z.lazy(() => ForecastHazardSchema)).max(50),
  alertCheck: z.lazy(() => AlertCheckSchema).nullable(),
  sunPhases: z.lazy(() => SunPhasesSchema).nullable(),
  tideEvents: z.array(z.lazy(() => TideEventSchema)),
  localTideEvents: z.array(z.lazy(() => TideEventSchema)).max(8).optional()
}).refine((day) => {
  const hours = [...day.windows.map((w) => w.forecastAt), ...day.missingForecastAts];
  return new Set(hours.map((at) => Date.parse(at))).size === hours.length;
}, "Each hour must have one reading or one gap");

export const CoastResponseSchema = z.object({
  date: CoastDateSchema,
  timezone: z.literal(COAST_TIMEZONE),
  interval: z.literal("1h"),
  startAt: instant,
  endAt: instant,
  spots: z.array(CoastSpotSchema).refine((spots) =>
    new Set(spots.map((spot) => spot.spotId)).size === spots.length, "Duplicate coast spot")
});

export type CoastWindow = z.infer<typeof CoastWindowSchema>;
export type CoastSpot = z.infer<typeof CoastSpotSchema>;
export type CoastResponse = z.infer<typeof CoastResponseSchema>;
