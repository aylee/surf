import { powerBlockAt, type PointPower } from "@surf/contracts";
import { CdipPowerSchema, type PowerPoint } from "./adapters/cdip-power";
import reference from "./power-climate.json";

type Site = Omit<PowerPoint, "id">;
export type PowerPayload = { pointPower?: unknown; modelPointLat?: unknown; modelPointLon?: unknown };
type Block = { samples: number; limits: number[] };
const history: Record<string, Site & { blocks: (Block | null)[] }> = reference;

// Each limit marks the first value that rounds up to the next whole percentile.
// Count ties inclusively, including multiple cutoffs with the same value.
function seasonal(point: PowerPoint, kwPerM: number, at: number): PointPower["seasonal"] {
  const site = history[point.id];
  if (!site || site.waterDepthM !== point.waterDepthM || site.lat !== point.lat ||
      site.lon !== point.lon) return;
  const period = powerBlockAt(at);
  if (!period) return;
  const { month, part, index } = period;
  const block = site.blocks[index];
  if (!block || block.limits.length !== 100) return;
  const above = block.limits.findIndex((cutoff) => cutoff > kwPerM);
  return { month, part, samples: block.samples, percentile: above < 0 ? 100 : above };
}

/** Recompute context for the selected Pacific hour, even when the source is held. */
export function powerAt(row: PowerPayload, point: PowerPoint, at: number): PointPower | undefined {
  const sample = CdipPowerSchema.safeParse(row.pointPower).data;
  if (!sample || sample.modelPointId !== point.id) return;
  const { modelPointId, longPeriodPct, energyPeriodSec, grid } = sample;
  const kwPerM = Number(sample.kwPerM.toPrecision(6));
  const result: PointPower = { modelPointId, kwPerM, longPeriodPct };
  if (energyPeriodSec) {
    // kW/m × 1 m of crest × Te seconds = kJ transferred over that interval.
    result.energy = {
      kj: Number((sample.kwPerM * energyPeriodSec).toPrecision(6)),
      periodSec: Number(energyPeriodSec.toPrecision(6))
    };
  }
  if (grid === "mop28-v1" && row.modelPointLat === point.lat && row.modelPointLon === point.lon)
    result.seasonal = seasonal(point, kwPerM, at);
  return result;
}
