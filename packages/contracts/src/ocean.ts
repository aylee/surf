import { z } from "zod";
import { freshnessVerdict } from "./index.ts";

// Centers in degrees, flattened from NW across each row down to SE.
export const OCEAN_GRID = { west: -129, north: 41, step: 0.5, cols: 18, rows: 15 } as const;
const CELLS = OCEAN_GRID.rows * OCEAN_GRID.cols;
const STEP_MS = 3 * 60 * 60 * 1000;
export const OCEAN_REFRESH_HOURS = 6;
const OCEAN_EXPECTED_CADENCE_MINUTES = OCEAN_REFRESH_HOURS * 60;
const OCEAN_GRACE_MINUTES = OCEAN_EXPECTED_CADENCE_MINUTES;

export const OceanLayerSchema = z.enum(["waves", "wind"]);
export type OceanLayer = z.infer<typeof OceanLayerSchema>;
export const OceanGridSchema = z.object({
  layer: OceanLayerSchema,
  // The Best time series supplies validity times, not a single model run.
  fetchedAt: z.iso.datetime(),
  frames: z.array(z.object({
    validAt: z.iso.datetime(),
    values: z.array(z.number().nonnegative().nullable()).length(CELLS),
    directions: z.array(z.number().min(0).max(360).nullable()).length(CELLS)
  })).min(17).max(41)
}).refine(({ frames }) => {
  const first = Date.parse(frames[0]!.validAt);
  return first % STEP_MS === 0 && frames.every((frame, index) =>
    Date.parse(frame.validAt) === first + index * STEP_MS &&
    frame.values.some((value) => value !== null) &&
    frame.directions.every((direction, i) => direction === null || frame.values[i] !== null)
  );
}, "Expected consecutive 3-hour ocean fields on the regional grid");
export type OceanGrid = z.infer<typeof OceanGridSchema>;

export function oceanFreshness(fetchedAt: string, now: Date) {
  const elapsed = now.getTime() - Date.parse(fetchedAt);
  if (elapsed < 0) return "late";
  return freshnessVerdict({
    ageMinutes: elapsed / 60_000,
    expectedCadenceMinutes: OCEAN_EXPECTED_CADENCE_MINUTES,
    graceMinutes: OCEAN_GRACE_MINUTES
  });
}
