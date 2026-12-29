import { PointPowerSchema } from "@surf/contracts";
import { wavePowerCalculator } from "@surf/forecast-core";
import { z } from "zod";

export const POWER_QUERY_SUFFIX = "," + [
  "metaWaterDepth", "waveFrequency", "waveBandwidth", "waveFrequencyFlagPrimary",
  "waveFrequencyFlagSecondary", "waveFlagPrimary", "waveFlagSecondary",
  "waveEnergyDensity", "waveModelBinInputCoverage"
].join(",");

// Prove the live spectrum matches the support used by the offline climatology.
// A grid change must not silently make a seasonal comparison or erase valid power.
const centers = [
  .04, .045, .05, .055, .06, .065, .07, .075, .08, .085, .09, .095, .1013,
  .11, .12, .13, .14, .15, .16, .17, .18, .19, .2, .21, .22, .23, .24, .25
];
const BANDS = centers.length;
export const CdipPowerSchema = PointPowerSchema.pick({
  modelPointId: true, kwPerM: true, longPeriodPct: true
}).extend({
  energyPeriodSec: z.number().positive().max(40).optional().catch(undefined),
  grid: z.literal("mop28-v1").optional().catch(undefined)
});
export type CdipPower = z.infer<typeof CdipPowerSchema>;
export type PowerPoint = { id: string; waterDepthM: number; lat: number; lon: number };

// History prose can mention these names too. Accept one typed declaration only.
export function cdipAttribute(attributes: string, name: string, type: "String" | "Float32" = "String") {
  const declarations = [...attributes.matchAll(new RegExp('(?:^|;)\\s*(\\w+)\\s+' + name + '\\s+([^;]*)(?=;)', "g"))];
  if (declarations.length !== 1 || declarations[0]![1] !== type) return;
  const value = declarations[0]![2]!.trim();
  return type === "String" ? /^"([^"]+)"$/.exec(value)?.[1] : value;
}

// Read the actual single-point coordinates from the same CDIP metadata as
// the grid. A relocated station can keep its ID and depth.
function matchesPosition(das: string, point: PowerPoint) {
  const globals = [...das.matchAll(/\bNC_GLOBAL\s*\{([^{}]*)\}/g)];
  if (globals.length !== 1) return false;
  const fields = globals[0]![1]!;
  return (["lat", "lon"] as const).every((axis) => {
    const name = "geospatial_" + axis;
    return cdipAttribute(fields, name + "_units") === (axis === "lat" ? "degrees_north" : "degrees_east")
      && Number(cdipAttribute(fields, name + "_min", "Float32")) === point[axis]
      && Number(cdipAttribute(fields, name + "_max", "Float32")) === point[axis];
  });
}

const numeric = (line: string) => line.split(",").map((token) =>
  /^[+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?$/.test(token.trim()) ? Number(token) : NaN
);

function requireGrid(ok: boolean): asserts ok {
  if (!ok) throw new Error("Incompatible CDIP spectrum");
}

/** Read OPeNDAP grids from the same bounded ASCII body as the bulk data.
 * Keep the original time indices until after QC so a skipped bulk row cannot shift spectra. */
export function cdipPower(
  text: string,
  das: string,
  point: PowerPoint,
  times: number[],
  heights: number[]
): (CdipPower | undefined)[] {
  try {
    const check = (name: string, expected: Record<string, string>) => {
      const fields = [...das.matchAll(new RegExp(`\\b${name}\\s*\\{([^{}]*)\\}`, "g"))];
      requireGrid(fields.length === 1);
      const attributes = fields[0]![1]!.split(";").map((line) => line.trim());
      for (const [key, value] of Object.entries(expected)) {
        const matches = attributes.filter((line) => line.split(/\s+/)[1] === key);
        requireGrid(matches.length === 1 && matches[0] === (key === "flag_values"
          ? `Byte ${key} ${value}` : `String ${key} "${value}"`));
      }
      requireGrid(!/\b(scale_factor|add_offset)\b/.test(fields[0]![1]!));
      // Every accepted value is nonnegative. Reject metadata that could turn
      // a missing bin into a plausible reading, including a zero-energy bin.
      for (const line of attributes) {
        if (/\b(_FillValue|missing_value)\b/.test(line)) {
          requireGrid(numeric(line.split(/\s+/).slice(2).join(" ")).every((v) => v < 0));
        }
      }
      if (name === "waveModelBinInputCoverage") {
        requireGrid(!attributes.some((line) => line.split(/\s+/)[1] === "units"));
      }
    };
    check("waveTime", { units: "seconds since 1970-01-01 00:00:00 UTC" });
    check("waveHs", { units: "meter" });
    check("waveModelBinInputCoverage", { long_name: "weighted frequency bin input data coverage" });
    check("waveFrequency", { units: "hertz" });
    check("waveBandwidth", { units: "hertz" });
    check("metaWaterDepth", { units: "meter" });
    check("waveEnergyDensity", {
      units: "meter^2 second", standard_name: "sea_surface_wave_variance_spectral_density"
    });
    for (const key of ["waveFlagPrimary", "waveFrequencyFlagPrimary"]) {
      check(key, { flag_values: "1, 2, 3, 4, 9", flag_meanings: "good not_evaluated questionable bad missing" });
    }
    check("waveFlagSecondary", { flag_values: "0, 1, 2", flag_meanings: "unspecified insufficient_input low_energy" });
    check("waveFrequencyFlagSecondary", { flag_values: "0, 1", flag_meanings: "unspecified out_of_range" });
    const sections = new Map<string, string[]>();
    for (const block of text.split(/\r?\n\r?\n/)) {
      const [header, ...lines] = block.trim().split(/\r?\n/);
      if (!header) continue;
      requireGrid(!sections.has(header));
      sections.set(header, lines);
    }
    const n = times.length;
    const vector = (name: string, size: number) => {
      const lines = sections.get(`${name}[${size}]`);
      const values = numeric(lines?.join(" ") ?? "");
      // Reject misalignment globally. Check flags against their accepted
      // values per sample so one nonnumeric flag only drops its own time.
      requireGrid(values.length === size);
      return values;
    };
    const depths = [...text.matchAll(/^metaWaterDepth,\s*([^\s,]+)\s*$/gm)];
    requireGrid(depths.length === 1 && Number(depths[0]![1]) === point.waterDepthM);
    const hz = vector("waveFrequency", BANDS);
    const widths = vector("waveBandwidth", BANDS);
    const matched = matchesPosition(das, point) && centers.every((f, i) => f === hz[i] &&
      widths[i] === (i < 12 ? .005 : i === 12 ? .0075 : .01));
    requireGrid(vector("waveFrequencyFlagPrimary", BANDS).every((v) => v === 1));
    requireGrid(vector("waveFrequencyFlagSecondary", BANDS).every((v) => v === 0));
    const primary = vector("waveFlagPrimary", n);
    const secondary = vector("waveFlagSecondary", n);
    const grid = (name: string) => {
      requireGrid(vector(name + ".waveTime", n).every((t, i) => t === times[i]));
      requireGrid(vector(name + ".waveFrequency", BANDS).every((f, i) => f === hz[i]));
      const lines = sections.get(`${name}.${name}[${n}][${BANDS}]`);
      requireGrid(lines?.length === n);
      return lines.map((line, i) => {
        const prefix = `[${i}],`;
        requireGrid(line.startsWith(prefix));
        return numeric(line.slice(prefix.length));
      });
    };
    const spectra = grid("waveEnergyDensity");
    const coverage = grid("waveModelBinInputCoverage");
    const calculate = wavePowerCalculator(hz, widths, point.waterDepthM);
    return spectra.map((density, i) => {
      if (primary[i] !== 1 || secondary[i] !== 0 || coverage[i]!.length !== BANDS ||
          !coverage[i]!.every((v) => v > 0 && v <= 1)) return;
      const result = calculate(density, heights[i]!);
      if (!result) return;
      return {
        modelPointId: point.id,
        // Keep full precision until energy and the public power reading are derived.
        kwPerM: result.kwPerM,
        longPeriodPct: Number(result.longPeriodPct.toFixed(3)),
        energyPeriodSec: result.energyPeriodSec,
        ...(matched && { grid: "mop28-v1" as const })
      };
    });
  } catch {
    // Optional spectral data never invalidate a usable bulk forecast.
    return [];
  }
}
