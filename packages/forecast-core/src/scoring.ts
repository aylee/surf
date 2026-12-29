import type {
  CalibrationStatus,
  ForecastWindowInput,
  QualityLabel,
  SourceCapability,
  SpotProfile,
  SurfScore
} from "@surf/contracts";
import {
  calmWind,
  circularDistanceDeg,
  distanceToCircularWindowDeg,
  directionInCircularWindow,
  surfaceConditionForWind
} from "./surface";

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function directionWindowScore(value: number, bestMin: number, bestMax: number): number {
  return clampScore(100 - distanceToCircularWindowDeg(value, bestMin, bestMax) * 2.2);
}

function swellDirectionScore(spot: SpotProfile, value: number): number {
  if (directionInCircularWindow(value, spot.bestSwellDeg.minDeg, spot.bestSwellDeg.maxDeg)) return 100;
  if (directionInCircularWindow(value, spot.workableSwellDeg.minDeg, spot.workableSwellDeg.maxDeg)) return 65;
  return clampScore(45 - circularDistanceDeg(value, spot.shoreNormalDeg));
}

function rangeScore(value: number, min: number, max: number): number {
  if (value >= min && value <= max) return 100;
  const distance = value < min ? min - value : value - max;
  return clampScore(100 - distance * 22);
}

const FUN_MINIMUM = 56;

function qualityLabel(score: number): QualityLabel {
  if (score >= 86) return "excellent";
  if (score >= 72) return "good";
  if (score >= FUN_MINIMUM) return "fun";
  if (score >= 38) return "fair";
  return "poor";
}

function sourceScore(
  activeCapabilities: SourceCapability[],
  freshnessMinutes: number,
  forecastLeadHours = 0,
  usesColdStartTransform = false,
  calibrationStatus: CalibrationStatus = "unavailable"
): number {
  const usesColdStartCalibration =
    usesColdStartTransform ||
    calibrationStatus === "proxy_uncalibrated" ||
    calibrationStatus === "cold_start_uncalibrated";
  const hasWave =
    activeCapabilities.includes("forecast_wave_nearshore") ||
    activeCapabilities.includes("forecast_wave_offshore");
  const coverage =
    (hasWave ? 45 : 0) +
    (activeCapabilities.includes("wind") ? 25 : 0) +
    (activeCapabilities.includes("tide") ? 20 : 0) +
    (activeCapabilities.includes("observed_wave") ? 10 : 0);
  const freshnessPenalty = Math.min(15, freshnessMinutes / 120);
  const leadPenalty = Math.min(25, forecastLeadHours / 5);
  const transformPenalty = usesColdStartCalibration ? 15 : 0;
  const directModelCalibrationPenalty = calibrationStatus === "modeled_uncalibrated" ? 5 : 0;
  const score = clampScore(
    coverage - freshnessPenalty - leadPenalty - transformPenalty - directModelCalibrationPenalty
  );
  if (usesColdStartCalibration) return Math.min(74, score);
  // Direct nearshore guidance has stronger physical support than a cold-start
  // proxy, but it is not a calibrated breaking-surf estimate. Keep that
  // distinction visible without borrowing the NWS fallback penalty.
  return calibrationStatus === "modeled_uncalibrated" ? Math.min(89, score) : score;
}

export function scoreSpotWindow(spot: SpotProfile, input: ForecastWindowInput): SurfScore {
  const source = sourceScore(
    input.activeCapabilities,
    input.sourceFreshnessMinutes,
    input.forecastLeadHours,
    input.usesColdStartTransform,
    input.calibrationStatus
  );
  const hasWave =
    input.waveHeightFt !== null && input.peakPeriodSec !== null && input.primaryDirectionDeg !== null;
  if (!hasWave) {
    return {
      spotId: spot.id,
      forecastAt: input.forecastAt,
      ratingStatus: "unknown",
      qualityLabel: "unknown",
      score: 0,
      confidence: 0,
      waveScore: 0,
      windScore: 0,
      tideScore: 0,
      sourceScore: source,
      explanation: "No surf call: a sourced wave height, period, and direction are required."
    };
  }

  const waveDirectionScore = swellDirectionScore(spot, input.primaryDirectionDeg!);
  const periodScore = rangeScore(input.peakPeriodSec!, spot.bestPeriodSec.min, spot.bestPeriodSec.max);
  // Size is reported separately. A clean one-foot wave is not downgraded merely for being small.
  const waveScore = clampScore(waveDirectionScore * 0.6 + periodScore * 0.4);

  let weightedScore = waveScore * 0.5;
  let scoreWeight = 0.5;
  const excessKt = Math.max(0, (input.windSpeedKt ?? 0) - spot.maxOkWindKt);
  const windSpeedScore = input.windSpeedKt === null ? 0
    : input.windSpeedKt <= spot.maxGoodWindKt ? 100 : clampScore(70 - excessKt * 8);
  let windScore = 0;
  const calm = calmWind(input.windSpeedKt);
  if (input.windSpeedKt !== null && (calm || input.windDirectionDeg !== null)) {
    const windDirectionScore = calm ? 100 : directionWindowScore(
      input.windDirectionDeg!,
      spot.offshoreWindFromDeg.minDeg,
      spot.offshoreWindFromDeg.maxDeg
    );
    windScore = clampScore(windDirectionScore * 0.55 + windSpeedScore * 0.45);
    if (excessKt > 0) windScore = Math.min(windScore, windSpeedScore);
    weightedScore += windScore * 0.3;
    scoreWeight += 0.3;
  }

  let tideScore = 0;
  if (input.tideFt !== null) {
    tideScore = rangeScore(input.tideFt, spot.bestTideFt.min, spot.bestTideFt.max);
    weightedScore += tideScore * 0.2;
    scoreWeight += 0.2;
  }

  // Height can still be published without a wind reading. Never normalize
  // the remaining components into a favorable call when wind is unknown.
  const surface = surfaceConditionForWind(spot, input);
  const missingWind = surface === "unknown" && excessKt === 0;
  const windLimited = surface === "choppy" || excessKt > 0;
  const ceiling = windLimited ? Math.min(FUN_MINIMUM - 1, windSpeedScore) : 100;
  const score = missingWind ? 0 : Math.min(ceiling, clampScore(weightedScore / scoreWeight));
  const confidence = source;

  return {
    spotId: spot.id,
    forecastAt: input.forecastAt,
    ratingStatus: "scored",
    qualityLabel: missingWind ? "unknown" : qualityLabel(score),
    score,
    confidence,
    waveScore,
    windScore,
    tideScore,
    sourceScore: source,
    explanation: missingWind
      ? "Missing wind speed or direction. Zero marks unavailable overall quality. Swell and tide scores are separate."
      : `Swell organization ${waveScore}, wind ${windScore}, tide ${tideScore}. ${windLimited ? "Wind limits the overall rating. " : ""}Size is reported separately. Source confidence ${source}.`
  };
}
