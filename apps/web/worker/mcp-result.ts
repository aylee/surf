import { z } from "zod";

const MAX_RESULT_BYTES = 96 * 1024;
const encoder = new TextEncoder();
const bytes = (value: object) => encoder.encode(JSON.stringify(value)).length;
export const verbosityInput = z.enum(["standard", "minimal"]).default("standard").describe(
  "Use minimal only with structuredContent. Text becomes a one-line summary, alerts are shared by index, and displayed measurements are rounded to two decimals after filtering.",
);
export type Verbosity = z.output<typeof verbosityInput>;
type Refusal =
  | "forecast_result_too_large" | "outside_forecast_dates" | "too_many_samples"
  | "crosses_pacific_midnight" | "forecast_unavailable" | "no_point_match"
  | "history_unavailable" | "invalid_height_range" | "feedback_unavailable" | "swell_outlook_unavailable";
export type ToolOutcome = Refusal | "ok" | "degraded";
export type ResultObserver = (outcome: ToolOutcome, resultBytes: number) => void;
type Facts = Record<string, unknown>;

// Leave criteria, source evidence, times, counts and station coordinates alone.
// min/max here are the two displayed ranges in find_windows.
const readings = new Set([
  "waveHeightFt", "peakPeriodSec", "primaryDirectionDeg", "periodSec", "directionDeg",
  "powerKwPerM", "power12sPct", "kwPerM", "longPeriodPct", "kj", "windSpeedKt", "windGustKt",
  "windDirectionDeg", "tideFt", "heightFt", "heightFtMllw", "maxKt", "min", "max",
  "dominantPeriodSec", "averagePeriodSec", "meanWaveDirectionDeg", "waterTempF",
  "modeledNearshoreHeightFt", "breakingSurfHeightFt", "fromDeg",
]);
function presentation(content: Facts): Facts {
  return JSON.parse(JSON.stringify(content, (key, value) =>
    typeof value === "number" && readings.has(key) ? Number(value.toFixed(2)) : value,
  ));
}

export function toolResults(observe: ResultObserver) {
  function refusal(code: Refusal, message: string) {
    const error = {
      isError: true,
      structuredContent: { code, message },
      content: [{ type: "text" as const, text: message }],
    };
    observe(code, bytes(error));
    return error;
  }

  function success(
    facts: Facts,
    options: {
      verbosity: Verbosity;
      summary: string;
      degraded?: boolean;
      shared?: () => Facts;
      fallbackText?: (tabular: boolean) => string;
    },
  ) {
    const { verbosity, summary, degraded, shared, fallbackText } = options;
    function fit(structuredContent: Facts, text: string) {
      const result = { structuredContent, content: [{ type: "text" as const, text }] };
      const size = bytes(result);
      if (size > MAX_RESULT_BYTES) return;
      observe(degraded ? "degraded" : "ok", size);
      return result;
    }
    if (verbosity === "minimal") {
      const compact = fit(presentation(shared?.() ?? facts), summary + " · See structuredContent.");
      if (compact) return compact;
    } else {
      const detailed = fit(facts, JSON.stringify(facts));
      if (detailed) return detailed;
      // Text-only clients must get the facts or a clear request to split the call.
      if (shared && fallbackText) {
        const text = fallbackText(false);
        const grouped = shared();
        const compact = fit(grouped, text) ?? fit(facts, text) ?? fit(grouped, fallbackText(true));
        if (compact) return compact;
      }
    }
    return refusal("forecast_result_too_large", "Request fewer spots or hours.");
  }
  return { success, refusal };
}
