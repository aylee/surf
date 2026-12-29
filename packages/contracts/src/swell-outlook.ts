import { z } from "zod";
import { CoastDateSchema, COAST_TIMEZONE } from "./coast.ts";
import { SpotIdSchema } from "./index.ts";
import { SWELL_OUTLOOK_DAYS } from "./horizons.ts";

export const OffshorePartitionSchema = z.object({
  heightFt: z.number().positive().max(200),
  periodSec: z.number().positive().max(60),
  directionDeg: z.number().int().min(0).lt(360)
});

const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: COAST_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit"
});
function sampleDate(instant: string) {
  const parts = pacific.formatToParts(new Date(instant));
  return ["year", "month", "day"].map((name) => parts.find(({ type }) => type === name)?.value).join("-");
}

export const SwellOutlookDaySchema = z.object({
  date: CoastDateSchema,
  samples: z.number().int().min(0).max(25),
  expectedSamples: z.number().int().min(23).max(25),
  swellSamples: z.number().int().min(0).max(25),
  // One actual model partition. Never mix the height, period or bearing
  // of different partitions, even when those components peak hours apart.
  peak: OffshorePartitionSchema.extend({ at: z.iso.datetime() }).nullable()
}).refine(({ date, samples, expectedSamples, swellSamples, peak }) =>
  samples <= expectedSamples && swellSamples <= samples && (peak !== null) === (swellSamples > 0) &&
  (!peak || (Date.parse(peak.at) % 3_600_000 === 0 && sampleDate(peak.at) === date))
);
export type SwellOutlookDay = z.infer<typeof SwellOutlookDaySchema>;

export const SwellOutlookSchema = z.object({
  spotId: z.lazy(() => SpotIdSchema),
  stationId: z.string().regex(/^\d{5}$/),
  stationName: z.string().min(1).max(64),
  source: z.literal("NOAA GFS-Wave"),
  sourceUrl: z.url({ protocol: /^https$/, hostname: /^nomads\.ncep\.noaa\.gov$/ }),
  issuedAt: z.iso.datetime(),
  fetchedAt: z.iso.datetime(),
  validFrom: z.iso.datetime(),
  validThrough: z.iso.datetime(),
  freshness: z.enum(["fresh", "late"]),
  timezone: z.literal(COAST_TIMEZONE),
  days: z.array(SwellOutlookDaySchema).length(SWELL_OUTLOOK_DAYS)
}).refine(({ days }) => days.every(({ date }, i) =>
  Date.parse(date) === Date.parse(days[0]!.date) + i * 86_400_000
));
export type SwellOutlook = z.infer<typeof SwellOutlookSchema>;

// Age the six-hourly model cycle, even when an older file was just fetched.
export function swellFreshness(issuedAt: string, now: Date): "fresh" | "late" | "expired" {
  const hours = (now.getTime() - Date.parse(issuedAt)) / 3_600_000;
  if (!Number.isFinite(hours) || hours < 0 || hours > 36) return "expired";
  return hours > 18 ? "late" : "fresh";
}
