import {
  freshnessVerdict,
  sourceFreshnessVerdict,
  type AlertCheck,
  type CoastSpot,
  type CoastWindow,
  type ForecastResponse,
  type RegionalSwell,
  type ScoredForecastWindow,
  type SourceFreshness,
  type WaveObservationSummary,
  type WaveState
} from "./index.ts";

export const NWS_GRID_WAVE_EXPECTED_CADENCE_MINUTES = 720;
export const NWS_GRID_WAVE_GRACE_MINUTES = 240;
export const ALERT_CHECK_EXPECTED_CADENCE_MINUTES = 60;
export const ALERT_CHECK_GRACE_MINUTES = 60;

export function timestampAgeMinutes(value: string | null | undefined, now: Date): number | null {
  const elapsedMs = now.getTime() - Date.parse(value ?? "");
  return Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs / 60_000)) : null;
}

export function ageSourceFreshness(source: SourceFreshness, now: Date): SourceFreshness {
  if (!source.updatedAt) return source;
  const freshnessMinutes = timestampAgeMinutes(source.updatedAt, now);
  const aged = { ...source, freshnessMinutes };
  const verdict = sourceFreshnessVerdict(aged);
  return {
    ...aged,
    status: freshnessMinutes === null ? "missing" : verdict === null ? source.status : verdict === "late" ? "stale" : "fresh"
  };
}

export function ageRegionalSwell(swell: RegionalSwell, now: Date): RegionalSwell {
  const freshnessMinutes = timestampAgeMinutes(swell.sourceUpdatedAt, now);
  return {
    ...swell,
    freshnessMinutes,
    freshness: freshnessVerdict({
      ageMinutes: freshnessMinutes,
      expectedCadenceMinutes: NWS_GRID_WAVE_EXPECTED_CADENCE_MINUTES,
      graceMinutes: NWS_GRID_WAVE_GRACE_MINUTES
    })
  };
}

export function ageAlertCheck(check: AlertCheck, now: Date): AlertCheck {
  const freshnessMinutes = timestampAgeMinutes(check.checkedAt, now);
  return {
    ...check,
    freshnessMinutes,
    freshness: freshnessVerdict({
      ageMinutes: freshnessMinutes,
      expectedCadenceMinutes: ALERT_CHECK_EXPECTED_CADENCE_MINUTES,
      graceMinutes: ALERT_CHECK_GRACE_MINUTES
    })
  };
}

/** A point estimate belongs only to its native CDIP interval, including replayed hours. */
export function currentWaveState<T extends WaveState | null | undefined>(
  state: T, forecastAt: string, fresh: boolean
): T {
  if (!state?.pointPower) return state;
  const at = Date.parse(forecastAt);
  if (fresh && state.semantics !== "nws_fallback" &&
      Date.parse(state.validFrom) <= at && at < Date.parse(state.validTo)) return state;
  return { ...state, pointPower: undefined };
}

function ageCoastWindow(w: CoastWindow, now: Date): CoastWindow {
  if (!w.sourceClocks && !w.regionalSwell && !w.waveState?.pointPower) return w;
  const sourceStatus = { ...w.sourceStatus };
  let sourceFreshnessMinutes = w.sourceFreshnessMinutes;
  for (const key of ["wave", "wind", "tide"] as const) {
    const clock = w.sourceClocks?.[key];
    if (!clock) continue;
    const ageMinutes = timestampAgeMinutes(clock.updatedAt, now);
    if (ageMinutes !== null)
      sourceFreshnessMinutes = Math.max(sourceFreshnessMinutes ?? 0, ageMinutes);
    if (sourceStatus[key] === "fresh" && freshnessVerdict({ ...clock, ageMinutes }) === "late") {
      sourceStatus[key] = "stale";
    }
  }
  return {
    ...w,
    waveState: currentWaveState(w.waveState, w.forecastAt, sourceStatus.wave === "fresh" && !!w.sourceClocks?.wave),
    sourceStatus,
    sourceFreshnessMinutes,
    regionalSwell: w.regionalSwell && ageRegionalSwell(w.regionalSwell, now)
  };
}

export function ageCoastSpot(spot: CoastSpot, now: Date): CoastSpot {
  return {
    ...spot,
    alertCheck: spot.alertCheck && ageAlertCheck(spot.alertCheck, now),
    windows: spot.windows.map((window) => ageCoastWindow(window, now))
  };
}

function ageObservation(observation: WaveObservationSummary, now: Date): WaveObservationSummary {
  const age = timestampAgeMinutes(observation.observedAt, now);
  return age === null ? observation : { ...observation, sourceFreshnessMinutes: age };
}

export function ageForecastResponse(forecast: ForecastResponse, now: Date): ForecastResponse {
  const ageWindow = <T extends ScoredForecastWindow>(window: T): T => {
    const sourceFreshness = window.sourceFreshness?.map((source) => ageSourceFreshness(source, now));
    const ages = sourceFreshness?.flatMap((source) =>
      source.freshnessMinutes === null ||
      (source.capability === "observed_wave" && !window.activeCapabilities.includes("observed_wave"))
        ? []
        : [source.freshnessMinutes]
    ) ?? [];
    return {
      ...window,
      waveState: currentWaveState(window.waveState, window.forecastAt,
        !!sourceFreshness?.some((s) => s.sourceId === "cdip:mop-forecast" && s.status === "fresh")),
      sourceFreshness,
      sourceFreshnessMinutes: ages.length > 0 ? Math.max(...ages) : window.sourceFreshnessMinutes,
      regionalSwell: window.regionalSwell && ageRegionalSwell(window.regionalSwell, now)
    };
  };
  return {
    ...forecast,
    windows: forecast.windows.map(ageWindow),
    recommendations: forecast.recommendations?.map((recommendation) => ({
      ...recommendation,
      representative: ageWindow(recommendation.representative)
    })),
    observations: forecast.observations?.map((observation) => ageObservation(observation, now)),
    observation: forecast.observation && ageObservation(forecast.observation, now),
    alertCheck: forecast.alertCheck && ageAlertCheck(forecast.alertCheck, now)
  };
}
