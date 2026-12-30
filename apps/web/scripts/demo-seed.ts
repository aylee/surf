import {
  ForecastResponseSchema,
  OCEAN_GRID,
  OceanGridSchema,
  PRIMARY_SPOT_DAYS,
  SPOT_FORECAST_DAYS,
  type ForecastResponse,
  type ForecastWindowInput,
  type OceanGrid,
  type OceanLayer,
  type ScoredForecastWindow,
  type SourceCapability,
  type SourceFreshness,
  type SpotId,
  type TideEvent
} from "@surf/contracts";
import {
  getOperationalObservedWaveSources,
  intervalOverlapsCivilLight,
  NORCAL_SPOTS,
  scoreSpotWindow,
  selectCanonicalRecommendationWindows,
  surfaceConditionForWind,
  type NorcalSpotProfile
} from "@surf/forecast-core";
import {
  CDIP_MOP_EXPECTED_CADENCE_MINUTES,
  CDIP_MOP_GRACE_MINUTES,
  CDIP_MOP_SOURCE_ID
} from "../worker/adapters/cdip-mop";
import {
  COOPS_TIDE_EXPECTED_CADENCE_MINUTES,
  COOPS_TIDE_GRACE_MINUTES,
  COOPS_TIDE_SOURCE_ID
} from "../worker/adapters/coops";
import { GFS_CYCLE_MS, GFS_HOURS, GFS_POINTS, GfsSamples } from "../worker/adapters/gfs-wave";
import {
  NWS_POINT_EXPECTED_CADENCE_MINUTES,
  NWS_POINT_GRACE_MINUTES,
  NWS_POINT_SOURCE_ID,
  shoreZones
} from "../worker/adapters/nws";
import {
  NWS_GRID_WAVE_EXPECTED_CADENCE_MINUTES,
  NWS_GRID_WAVE_GRACE_MINUTES,
  NWS_GRID_WAVE_SOURCE_ID
} from "../worker/adapters/nws-grid-wave";
import { oceanGridStartMs } from "../worker/adapters/ocean-grid";
import { powerAt } from "../worker/power-climate";
import {
  DISPLAY_HORIZON_HOURS,
  localDateForTime,
  solarPhasesForDates,
  stableHourlyForecastTimes,
  stableThreeHourForecastTimes,
  threeHourValidityFor
} from "../worker/time";

const HOUR_MS = 60 * 60 * 1000;
const FORECAST_READ_MODEL_SCHEMA_VERSION = 1;
const DEMO_SOURCE_NOTE =
  "Offline demo fixture (deterministic synthetic data). Run pnpm ingest:local for live NOAA and CDIP feeds.";
const DEMO_CAVEAT = "Offline demo fixture — synthetic data, not live NOAA or CDIP measurements.";

export type DemoSpotMaterialization = {
  spotId: SpotId;
  generationId: string;
  sourceIssueFingerprint: string;
  generatedAt: string;
  threeHour: ForecastResponse;
  hourly: ForecastResponse;
};

export type DemoSeed = {
  generatedAt: string;
  forecasts: DemoSpotMaterialization[];
  buoyWaves: Array<{
    spotId: SpotId;
    sourceId: string;
    observedAt: string;
    waveHeightM: number;
    peakPeriodS: number;
    meanPeriodS: number;
    primaryDirectionDeg: number;
    waterTempC: number;
  }>;
  buoyWinds: Array<{
    spotId: SpotId;
    sourceId: string;
    observedAt: string;
    windSpeedMs: number;
    windDirectionDeg: number;
    gustMs: number;
  }>;
  oceanGrids: Array<{ layer: OceanLayer; grid: OceanGrid }>;
  swellOutlooks: Array<{
    stationId: string;
    issuedAt: string;
    fetchedAt: string;
    samples: Array<{ heightFt: number; periodSec: number; directionDeg: number } | null>;
  }>;
  nwsAlertRun: {
    id: string;
    sourceId: string;
    checkedAt: string;
    metadataJson: string;
  };
};

function round(value: number, digits = 2): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function stableHash(value: string): string {
  // Deterministic 256-bit hex fingerprint using pure JS so demo generation works
  // identically in Node and workerd without requiring nodejs_compat.
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5];
  return seeds
    .map((seed, lane) => {
      let hash = seed >>> 0;
      for (let i = 0; i < value.length; i += 1) {
        hash ^= (value.charCodeAt(i) + lane * 31) & 0xff;
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return hash.toString(16).padStart(8, "0");
    })
    .join("");
}

function spotExposureMultiplier(spot: NorcalSpotProfile): number {
  if (spot.id === "mavericks") return 2.3;
  if (spot.id.startsWith("obsf")) return 1.25;
  if (spot.id === "montara" || spot.id === "pescadero" || spot.id === "steamer-lane") return 1.1;
  if (spot.id === "cowells" || spot.id === "bolinas" || spot.id === "fort-point") return 0.65;
  if (spot.id === "linda-mar" || spot.id === "princeton-jetty" || spot.id === "jacks") return 0.8;
  return 0.95;
}

function midpointDeg(minDeg: number, maxDeg: number): number {
  const span = ((maxDeg - minDeg) % 360 + 360) % 360;
  return Math.round((minDeg + span / 2) % 360);
}

function localHourOf(iso: string, timeZone: string): number {
  const part = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    hourCycle: "h23"
  })
    .formatToParts(new Date(iso))
    .find((entry) => entry.type === "hour")?.value;
  return Number(part ?? 0);
}

function buildDemoForecastForSpot(
  spot: NorcalSpotProfile,
  spotIndex: number,
  anchor: Date
): DemoSpotMaterialization {
  const generatedAt = anchor.toISOString();
  const hourlySlots = stableHourlyForecastTimes(anchor, DISPLAY_HORIZON_HOURS, spot.timezone);
  const threeHourSlots = stableThreeHourForecastTimes(anchor, DISPLAY_HORIZON_HOURS, spot.timezone);
  const localDates = [...new Set(hourlySlots.map((slot) => localDateForTime(slot, spot.timezone)))].sort();
  const sunPhases = solarPhasesForDates(localDates, {
    lat: spot.lat,
    lon: spot.lon,
    timeZone: spot.timezone
  });
  const cdipPoint = spot.sourceMap.cdipMop.modelPoint;
  const hasNwsWave = spot.sourceMap.nwsWaveGrid.coverageStatus === "verified";
  const multiplier = spotExposureMultiplier(spot);
  const offshoreDir = midpointDeg(spot.offshoreWindFromDeg.minDeg, spot.offshoreWindFromDeg.maxDeg);
  const onshoreDir = (offshoreDir + 180) % 360;
  const idealSwellDir = midpointDeg(spot.bestSwellDeg.minDeg, spot.bestSwellDeg.maxDeg);
  const baseMs = Date.parse(hourlySlots[0]!);
  const tentativeDate = localDates[SPOT_FORECAST_DAYS - 1];
  const waveSourceId = cdipPoint ? CDIP_MOP_SOURCE_ID : NWS_GRID_WAVE_SOURCE_ID;
  const waveCapabilities: SourceCapability[] = [
    "forecast_wave_nearshore",
    "observed_wave",
    "tide",
    "wind"
  ];
  const freshnessBase: SourceFreshness[] = [
    {
      capability: "forecast_wave_nearshore",
      sourceId: waveSourceId,
      sourceRunId: "demo-wave-run",
      updatedAt: new Date(anchor.getTime() - 25 * 60_000).toISOString(),
      freshnessMinutes: 25,
      expectedCadenceMinutes: cdipPoint
        ? CDIP_MOP_EXPECTED_CADENCE_MINUTES
        : NWS_GRID_WAVE_EXPECTED_CADENCE_MINUTES,
      graceMinutes: cdipPoint ? CDIP_MOP_GRACE_MINUTES : NWS_GRID_WAVE_GRACE_MINUTES,
      status: "fresh"
    },
    {
      capability: "wind",
      sourceId: NWS_POINT_SOURCE_ID,
      sourceRunId: "demo-nws-run",
      updatedAt: new Date(anchor.getTime() - 15 * 60_000).toISOString(),
      freshnessMinutes: 15,
      expectedCadenceMinutes: NWS_POINT_EXPECTED_CADENCE_MINUTES,
      graceMinutes: NWS_POINT_GRACE_MINUTES,
      status: "fresh"
    },
    {
      capability: "tide",
      sourceId: COOPS_TIDE_SOURCE_ID,
      sourceRunId: "demo-coops-run",
      updatedAt: new Date(anchor.getTime() - 30 * 60_000).toISOString(),
      freshnessMinutes: 30,
      expectedCadenceMinutes: COOPS_TIDE_EXPECTED_CADENCE_MINUTES,
      graceMinutes: COOPS_TIDE_GRACE_MINUTES,
      status: "fresh"
    }
  ];

  const makeWindow = (forecastAt: string, interval: "1h" | "3h"): ScoredForecastWindow => {
    const hourOffset = (Date.parse(forecastAt) - baseMs) / HOUR_MS;
    const localHour = localHourOf(forecastAt, spot.timezone);
    const localDate = localDateForTime(forecastAt, spot.timezone);
    const validity = threeHourValidityFor(forecastAt, spot.timezone);
    const waveBucketOffset = (Date.parse(validity.validFrom) - baseMs) / HOUR_MS;
    // Demonstrate honest missing data on Fort Point's late tentative Day 7 (no NWS wave grid).
    const missingLateWave =
      !hasNwsWave && localDate === tentativeDate && localHour >= 18;

    const swellEnvelope =
      1 +
      0.35 * Math.sin((waveBucketOffset - 18) / 28) +
      0.15 * Math.cos((waveBucketOffset + spotIndex * 4) / 48);
    const waveHeightFt = missingLateWave
      ? null
      : round(Math.max(1.2, 3.4 * multiplier * swellEnvelope), 2);
    const peakPeriodSec = missingLateWave
      ? null
      : round(12.5 + 2.2 * Math.sin((waveBucketOffset + 6) / 36), 1);
    const primaryDirectionDeg = missingLateWave
      ? null
      : Math.round((idealSwellDir + Math.sin(waveBucketOffset / 24) * 14 + 360) % 360);

    // Classic NorCal diurnal breeze: light offshore at dawn, onshore in afternoon.
    const isMorning = localHour >= 5 && localHour <= 11;
    const isEvening = localHour >= 19 || localHour <= 4;
    const windSpeedKt = isMorning
      ? round(4 + ((hourOffset + spotIndex) % 3), 1)
      : isEvening
        ? round(6 + ((hourOffset + spotIndex) % 3), 1)
        : round(11.5 + Math.sin((localHour - 12) / 3) * 3.5, 1);
    const windGustKt = round(windSpeedKt + (isMorning ? 2.5 : 5.5), 1);
    const windDirectionDeg = isMorning ? offshoreDir : isEvening ? offshoreDir : onshoreDir;

    const tideMid = (spot.bestTideFt.min + spot.bestTideFt.max) / 2;
    const tideFt = round(
      tideMid + 2.1 * Math.sin((hourOffset / 12.42) * Math.PI * 2 + spotIndex * 0.25),
      2
    );
    const nextTideFt =
      tideMid + 2.1 * Math.sin(((hourOffset + 1) / 12.42) * Math.PI * 2 + spotIndex * 0.25);
    const tideTrend =
      Math.abs(nextTideFt - tideFt) < 0.08
        ? "steady"
        : nextTideFt > tideFt
          ? "rising"
          : "falling";

    const endIso = new Date(Date.parse(forecastAt) + (interval === "1h" ? HOUR_MS : 3 * HOUR_MS)).toISOString();
    const activeCapabilities: SourceCapability[] = missingLateWave
      ? ["observed_wave", "tide", "wind"]
      : waveCapabilities;
    const waveSemantics = !cdipPoint
      ? "nws_fallback"
      : cdipPoint.relationship === "outside_cove_approach_proxy"
        ? "cove_proxy"
        : "direct_nearshore";
    const calibrationStatus = missingLateWave
      ? "unavailable"
      : waveSemantics === "nws_fallback"
        ? "cold_start_uncalibrated"
        : waveSemantics === "cove_proxy"
          ? "proxy_uncalibrated"
          : "modeled_uncalibrated";
    const usesColdStartTransform =
      calibrationStatus === "cold_start_uncalibrated" ||
      calibrationStatus === "proxy_uncalibrated";
    const forecastLeadHours = Math.max(0, (Date.parse(forecastAt) - anchor.getTime()) / HOUR_MS);

    const input: ForecastWindowInput = {
      spotId: spot.id,
      forecastAt,
      waveHeightFt,
      peakPeriodSec,
      primaryDirectionDeg,
      tideFt,
      windSpeedKt,
      windDirectionDeg,
      sourceFreshnessMinutes: 25,
      forecastLeadHours,
      usesColdStartTransform,
      calibrationStatus,
      activeCapabilities
    };
    const scored = scoreSpotWindow(spot, input);
    const surfaceCondition = surfaceConditionForWind(spot, {
      windSpeedKt,
      windDirectionDeg
    });

    const kwPerM =
      cdipPoint && waveHeightFt !== null && peakPeriodSec !== null
        ? round(0.49 * (waveHeightFt * 0.3048) ** 2 * peakPeriodSec * 2.2, 2)
        : null;
    const pointPower =
      cdipPoint && kwPerM !== null && peakPeriodSec !== null
        ? powerAt(
            {
              pointPower: {
                modelPointId: cdipPoint.id,
                kwPerM,
                longPeriodPct: round(Math.min(92, Math.max(25, 45 + (peakPeriodSec - 10) * 8)), 1),
                energyPeriodSec: round(peakPeriodSec * 0.88, 2),
                grid: "mop28-v1"
              },
              modelPointLat: cdipPoint.lat,
              modelPointLon: cdipPoint.lon
            },
            cdipPoint,
            Date.parse(forecastAt)
          )
        : undefined;

    return {
      ...scored,
      waveHeightFt,
      peakPeriodSec,
      primaryDirectionDeg,
      tideFt,
      tideTrend,
      windSpeedKt,
      windGustKt,
      windDirectionDeg,
      surfaceCondition,
      weatherSummary: isMorning ? "Light offshore, mostly clear" : "Coastal breeze",
      sourceFreshnessMinutes: 25,
      sourceFreshness: missingLateWave
        ? freshnessBase.filter((item) => item.capability !== "forecast_wave_nearshore")
        : freshnessBase,
      activeCapabilities,
      sourceRunIds: ["demo-wave-run", "demo-nws-run", "demo-coops-run"],
      caveats: missingLateWave
        ? [DEMO_CAVEAT, `${spot.name} has no NWS wave fallback; late Day 7 height left blank.`]
        : [DEMO_CAVEAT],
      primarySwell:
        waveHeightFt !== null
          ? { heightFt: waveHeightFt, periodSec: peakPeriodSec, directionDeg: primaryDirectionDeg }
          : null,
      secondarySwell:
        waveHeightFt !== null
          ? {
              heightFt: round(Math.max(0.8, waveHeightFt * 0.35), 2),
              periodSec: 9,
              directionDeg: (idealSwellDir + 315) % 360
            }
          : null,
      regionalSwell:
        hasNwsWave && waveHeightFt !== null
          ? {
              primary: {
                heightFt: round(waveHeightFt * 0.9, 2),
                periodSec: peakPeriodSec,
                directionDeg: primaryDirectionDeg
              },
              secondary: {
                heightFt: round(Math.max(0.8, waveHeightFt * 0.35), 2),
                periodSec: 9,
                directionDeg: (idealSwellDir + 315) % 360
              },
              sourceUpdatedAt: new Date(anchor.getTime() - 40 * 60_000).toISOString(),
              sourceUrl: spot.sourceMap.nwsWaveGrid.forecastGridData,
              validFrom: validity.validFrom,
              validTo: validity.validTo,
              freshness: "fresh",
              freshnessMinutes: 40
            }
          : undefined,
      waveState:
        waveHeightFt !== null
          ? {
              semantics: waveSemantics,
              calibrationStatus,
              validFrom: validity.validFrom,
              validTo: validity.validTo,
              sourceResolutionHours: 3,
              modeledNearshoreHeightFt: cdipPoint ? waveHeightFt : null,
              breakingSurfHeightFt: cdipPoint ? null : waveHeightFt,
              periodSec: peakPeriodSec,
              directionDeg: primaryDirectionDeg,
              pointPower
            }
          : undefined,
      resolution: {
        wave: {
          validFrom: validity.validFrom,
          validTo: validity.validTo,
          sourceIntervalMinutes: 180,
          displayIntervalMinutes: interval === "1h" ? 60 : 180,
          method: interval === "1h" ? "held" : "exact"
        },
        wind: {
          validFrom: forecastAt,
          validTo: endIso,
          sourceIntervalMinutes: 60,
          displayIntervalMinutes: interval === "1h" ? 60 : 180,
          method: "exact"
        },
        tide: {
          validFrom: forecastAt,
          validTo: endIso,
          sourceIntervalMinutes: 60,
          displayIntervalMinutes: interval === "1h" ? 60 : 180,
          method: "exact"
        }
      },
      waveProvenance:
        waveHeightFt !== null
          ? {
              sourceId: waveSourceId,
              provider: cdipPoint ? "CDIP MOP (offline demo)" : "NOAA/NWS MTR (offline demo)",
              sourceUrl: cdipPoint
                ? cdipPoint.forecastAsciiUrl
                : spot.sourceMap.nwsWaveGrid.forecastGridData,
              sourceUpdatedAt: new Date(anchor.getTime() - 25 * 60_000).toISOString(),
              modelCycleAt: generatedAt,
              rawSignificantHeightFt: waveHeightFt,
              breakingHeightScale: spot.sourceMap.nwsWaveGrid.breakingHeightScale,
              estimatedBreakingHeightFt: cdipPoint ? null : waveHeightFt,
              modeledNearshoreSignificantHeightFt: cdipPoint ? waveHeightFt : null,
              heightSemantics: cdipPoint
                ? "modeled_significant_wave_height_not_breaking_face_height"
                : "estimated_breaking_height",
              modelPointId: cdipPoint?.id,
              modelPointWaterDepthM: cdipPoint?.waterDepthM,
              modelPointShoreNormalDeg: cdipPoint?.shoreNormalDeg,
              pointRelationship: cdipPoint?.relationship,
              derivation: cdipPoint ? "cdip_mop_point_hs" : "nws_coastal_grid_spot_scale"
            }
          : null
    };
  };

  const hourlyWindows = hourlySlots.map((slot) => makeWindow(slot, "1h"));
  const threeHourWindows = threeHourSlots.map((slot) => makeWindow(slot, "3h"));

  const tideEvents: TideEvent[] = localDates.flatMap((date, dayIndex) => [
    {
      eventAt: new Date(Date.parse(`${date}T11:30:00Z`) + (dayIndex * 45 + spotIndex * 3) * 60_000).toISOString(),
      heightFtMllw: round(0.4 + (dayIndex % 3) * 0.25, 2),
      type: "low" as const,
      stationId: spot.sourceMap.coopsTide.stationId,
      sourceRunId: "demo-coops-run"
    },
    {
      eventAt: new Date(Date.parse(`${date}T17:45:00Z`) + (dayIndex * 45 + spotIndex * 3) * 60_000).toISOString(),
      heightFtMllw: round(5.1 + (dayIndex % 3) * 0.3, 2),
      type: "high" as const,
      stationId: spot.sourceMap.coopsTide.stationId,
      sourceRunId: "demo-coops-run"
    },
    {
      eventAt: new Date(Date.parse(`${date}T23:55:00Z`) + (dayIndex * 45 + spotIndex * 3) * 60_000).toISOString(),
      heightFtMllw: round(1.1 + (dayIndex % 2) * 0.3, 2),
      type: "low" as const,
      stationId: spot.sourceMap.coopsTide.stationId,
      sourceRunId: "demo-coops-run"
    }
  ]);

  const phasesByDate = new Map(sunPhases.map((phase) => [phase.localDate, phase]));
  const recommendations = localDates.slice(0, PRIMARY_SPOT_DAYS).flatMap((localDate) => {
    const phase = phasesByDate.get(localDate);
    const startMs = phase ? Date.parse(phase.firstLight) : Number.NaN;
    const endMs = phase ? Date.parse(phase.lastLight) : Number.NaN;
    const candidates = hourlyWindows
      .filter((window) => localDateForTime(window.forecastAt, spot.timezone) === localDate)
      .map((window) => {
        const forecastAtMs = Date.parse(window.forecastAt);
        return {
          windowId: window.forecastAt,
          forecastAt: window.forecastAt,
          isDaylight:
            Number.isFinite(startMs) &&
            Number.isFinite(endMs) &&
            intervalOverlapsCivilLight(
              window.forecastAt,
              new Date(forecastAtMs + HOUR_MS).toISOString(),
              phase!.firstLight,
              phase!.lastLight
            ),
          civilLightStartAt: phase?.firstLight ?? null,
          civilLightEndAt: phase?.lastLight ?? null,
          ratingStatus: window.ratingStatus,
          surfaceCondition:
            window.surfaceCondition ?? surfaceConditionForWind(spot, window),
          score: window.score,
          confidence: window.confidence
        };
      });
    return selectCanonicalRecommendationWindows(candidates, anchor).flatMap((selection) => {
      const representative = hourlyWindows.find(
        (window) => window.forecastAt === selection.representativeWindowId
      );
      return representative
        ? [
            {
              localDate,
              representative,
              constituentWindowIds: selection.constituentWindowIds,
              startAt: selection.startAt,
              endAt: selection.endAt
            }
          ]
        : [];
    });
  });

  const shoreZone = shoreZones.get(spot.id);
  const alertCheck = {
    ...(shoreZone ? { shoreZone } : {}),
    checkedAt: new Date(anchor.getTime() - 15 * 60_000).toISOString(),
    status: "succeeded" as const,
    freshness: "fresh" as const,
    freshnessMinutes: 15
  };

  const primaryBuoy = getOperationalObservedWaveSources(spot)[0];
  const observation = primaryBuoy
    ? {
        sourceId: primaryBuoy.sourceId,
        stationId: primaryBuoy.stationId,
        stationName: primaryBuoy.name,
        sourceUrl: `https://www.ndbc.noaa.gov/station_page.php?station=${primaryBuoy.stationId}`,
        observedAt: new Date(anchor.getTime() - 20 * 60_000).toISOString(),
        sourceFreshnessMinutes: 20,
        waveHeightFt: round(4.8 + (spotIndex % 3) * 0.4, 2),
        dominantPeriodSec: 13,
        averagePeriodSec: 9.5,
        meanWaveDirectionDeg: 292,
        waterTempF: 55.4,
        windObservedAt: new Date(anchor.getTime() - 20 * 60_000).toISOString(),
        windSpeedKt: 6.5,
        windDirectionDeg: 310,
        windGustKt: 9.2
      }
    : null;

  const baseEnvelope = {
    spot,
    generatedAt,
    sourceNote: DEMO_SOURCE_NOTE,
    tideEvents,
    localTideEvents: tideEvents,
    hazards: [],
    alertCheck,
    sunPhases,
    recommendations,
    observation,
    observations: observation ? [observation] : []
  };

  const threeHour = ForecastResponseSchema.parse({
    ...baseEnvelope,
    interval: "3h",
    windows: threeHourWindows
  });
  const hourly = ForecastResponseSchema.parse({
    ...baseEnvelope,
    interval: "1h",
    windows: hourlyWindows
  });
  const sourceIssueFingerprint = `demo-${stableHash(`${spot.id}:${generatedAt}`).slice(0, 16)}`;
  const generationId = `sha256:${stableHash(`${spot.id}:${generatedAt}:${sourceIssueFingerprint}`)}:ingest:demo-seed`;

  return {
    spotId: spot.id,
    generationId,
    sourceIssueFingerprint,
    generatedAt,
    threeHour,
    hourly
  };
}

function buildDemoOceanGrid(layer: OceanLayer, anchor: Date): OceanGrid {
  const startMs = oceanGridStartMs(anchor);
  const { north, west, step, rows, cols } = OCEAN_GRID;
  const frames = Array.from({ length: 25 }, (_, frameIndex) => {
    const validAt = new Date(startMs + frameIndex * 3 * HOUR_MS).toISOString();
    const values: Array<number | null> = [];
    const directions: Array<number | null> = [];
    for (let r = 0; r < rows; r += 1) {
      const lat = north - r * step;
      for (let c = 0; c < cols; c += 1) {
        const lon = west + c * step;
        // Approximate NorCal coastline so inland cells stay honestly null.
        const coastLon = -124.2 + (41 - lat) * 0.55;
        if (lon > coastLon) {
          values.push(null);
          directions.push(null);
          continue;
        }
        if (layer === "waves") {
          const offshoreBonus = Math.max(0, (coastLon - lon) * 0.45);
          values.push(round(5.2 + offshoreBonus + Math.sin((frameIndex + r) / 5) * 1.1, 2));
          directions.push(Math.round((294 + Math.cos((frameIndex + c) / 7) * 12) % 360));
        } else {
          values.push(round(9 + Math.sin((frameIndex + c) / 4) * 4.5, 2));
          directions.push(Math.round((315 + Math.sin((frameIndex + r) / 6) * 20) % 360));
        }
      }
    }
    return { validAt, values, directions };
  });

  return OceanGridSchema.parse({
    layer,
    fetchedAt: anchor.toISOString(),
    frames
  });
}

function buildDemoSwellOutlooks(anchor: Date): DemoSeed["swellOutlooks"] {
  const issuedMs = Math.floor((anchor.getTime() - 5 * HOUR_MS) / GFS_CYCLE_MS) * GFS_CYCLE_MS;
  const issuedAt = new Date(issuedMs).toISOString();
  const fetchedAt = anchor.toISOString();
  return GFS_POINTS.map((point, pointIndex) => {
    const samples = GfsSamples.parse(
      Array.from({ length: GFS_HOURS + 1 }, (_, hour) => {
        // Two distinct offshore WNW swells peaking around days 3 and 10.
        const swellOne = 6.2 * Math.exp(-(((hour - 72) / 36) ** 2));
        const swellTwo = 7.4 * Math.exp(-(((hour - 240) / 42) ** 2));
        const background = 2.8 + 0.5 * Math.sin(hour / 24);
        const heightFt = round(Math.max(1.8, background + swellOne + swellTwo - pointIndex * 0.25), 2);
        const periodSec = round(11 + (swellOne > 2 || swellTwo > 2 ? 4.2 : 1.2) + Math.sin(hour / 30), 1);
        const directionDeg = Math.round((295 + Math.sin(hour / 48) * 18 + pointIndex * 4) % 360);
        return { heightFt, periodSec, directionDeg };
      })
    );
    return { stationId: point.id, issuedAt, fetchedAt, samples };
  });
}

export function buildDemoSeed(now = new Date()): DemoSeed {
  const anchor = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  const generatedAt = anchor.toISOString();
  const forecasts = NORCAL_SPOTS.map((spot, index) => buildDemoForecastForSpot(spot, index, anchor));

  const observedAt = new Date(anchor.getTime() - 20 * 60_000).toISOString();
  const buoyWaves: DemoSeed["buoyWaves"] = [];
  const buoyWinds: DemoSeed["buoyWinds"] = [];
  const seenBuoyPairs = new Set<string>();
  for (const [spotIndex, spot] of NORCAL_SPOTS.entries()) {
    for (const source of getOperationalObservedWaveSources(spot)) {
      const key = `${spot.id}:${source.sourceId}`;
      if (seenBuoyPairs.has(key)) continue;
      seenBuoyPairs.add(key);
      buoyWaves.push({
        spotId: spot.id,
        sourceId: source.sourceId,
        observedAt,
        waveHeightM: round(1.45 + (spotIndex % 4) * 0.14, 2),
        peakPeriodS: round(12.8 + (spotIndex % 3) * 0.6, 1),
        meanPeriodS: 9.2,
        primaryDirectionDeg: 292,
        waterTempC: 13.0
      });
      buoyWinds.push({
        spotId: spot.id,
        sourceId: source.sourceId,
        observedAt,
        windSpeedMs: round(3.4 + (spotIndex % 3) * 0.5, 2),
        windDirectionDeg: 310,
        gustMs: round(5.1 + (spotIndex % 3) * 0.6, 2)
      });
    }
  }

  return {
    generatedAt,
    forecasts,
    buoyWaves,
    buoyWinds,
    oceanGrids: [
      { layer: "waves", grid: buildDemoOceanGrid("waves", anchor) },
      { layer: "wind", grid: buildDemoOceanGrid("wind", anchor) }
    ],
    swellOutlooks: buildDemoSwellOutlooks(anchor),
    nwsAlertRun: {
      id: "demo-nws-alerts-run",
      sourceId: NWS_POINT_SOURCE_ID,
      checkedAt: new Date(anchor.getTime() - 15 * 60_000).toISOString(),
      metadataJson: JSON.stringify({
        metadata: {
          alertsFetchSucceededSpotIds: NORCAL_SPOTS.map((spot) => spot.id)
        }
      })
    }
  };
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const MAX_SQL_LITERAL_CHARS = 32_000;

function pushChunkedUpdate(
  lines: string[],
  table: string,
  column: string,
  whereClause: string,
  payload: string
): void {
  for (let offset = MAX_SQL_LITERAL_CHARS; offset < payload.length; offset += MAX_SQL_LITERAL_CHARS) {
    lines.push(
      `update ${table} set ${column} = ${column} || ${sqlString(payload.slice(offset, offset + MAX_SQL_LITERAL_CHARS))} where ${whereClause};`
    );
  }
}

export function demoSeedSql(seed: DemoSeed): string {
  const lines: string[] = [
    "-- Deterministic offline demo dataset generated by apps/web/scripts/demo-seed.ts",
    "delete from coast_days;",
    "delete from forecast_read_models;",
    "delete from ocean_grids;",
    "delete from swell_outlooks;",
    `insert into source_runs (id, run_key, source_id, run_kind, started_at, completed_at, status, metadata_json) values (${sqlString(seed.nwsAlertRun.id)}, ${sqlString(seed.nwsAlertRun.id)}, ${sqlString(seed.nwsAlertRun.sourceId)}, 'ingest', ${sqlString(seed.nwsAlertRun.checkedAt)}, ${sqlString(seed.nwsAlertRun.checkedAt)}, 'success', ${sqlString(seed.nwsAlertRun.metadataJson)}) on conflict(id) do update set started_at = excluded.started_at, completed_at = excluded.completed_at, status = excluded.status, metadata_json = excluded.metadata_json;`
  ];

  for (const item of seed.forecasts) {
    for (const forecast of [item.threeHour, item.hourly]) {
      const json = JSON.stringify(forecast);
      lines.push(
        `insert into forecast_read_models (spot_id, interval, generation_id, generated_at, source_issue_fingerprint, schema_version, forecast_json, materialized_at, coast_input) values (${sqlString(item.spotId)}, ${sqlString(forecast.interval!)}, ${sqlString(item.generationId)}, ${sqlString(item.generatedAt)}, ${sqlString(item.sourceIssueFingerprint)}, ${FORECAST_READ_MODEL_SCHEMA_VERSION}, ${sqlString(json.slice(0, MAX_SQL_LITERAL_CHARS))}, ${sqlString(item.generatedAt)}, null);`
      );
      pushChunkedUpdate(
        lines,
        "forecast_read_models",
        "forecast_json",
        `spot_id = ${sqlString(item.spotId)} and interval = ${sqlString(forecast.interval!)}`,
        json
      );
    }
  }

  for (const row of seed.buoyWaves) {
    lines.push(
      `insert or replace into wave_observations (spot_id, source_id, observed_at, wave_height_m, peak_period_s, mean_period_s, primary_direction_deg, water_temp_c, created_at) values (${sqlString(row.spotId)}, ${sqlString(row.sourceId)}, ${sqlString(row.observedAt)}, ${row.waveHeightM}, ${row.peakPeriodS}, ${row.meanPeriodS}, ${row.primaryDirectionDeg}, ${row.waterTempC}, ${sqlString(seed.generatedAt)});`
    );
  }

  for (const row of seed.buoyWinds) {
    lines.push(
      `insert or replace into wind_observations (spot_id, source_id, observed_at, wind_speed_ms, wind_direction_deg, gust_ms, created_at) values (${sqlString(row.spotId)}, ${sqlString(row.sourceId)}, ${sqlString(row.observedAt)}, ${row.windSpeedMs}, ${row.windDirectionDeg}, ${row.gustMs}, ${sqlString(seed.generatedAt)});`
    );
  }

  for (const { layer, grid } of seed.oceanGrids) {
    const json = JSON.stringify(grid);
    lines.push(
      `insert into ocean_grids (layer, fetched_at, grid_json) values (${sqlString(layer)}, ${sqlString(grid.fetchedAt)}, ${sqlString(json.slice(0, MAX_SQL_LITERAL_CHARS))});`
    );
    pushChunkedUpdate(
      lines,
      "ocean_grids",
      "grid_json",
      `layer = ${sqlString(layer)}`,
      json
    );
  }

  for (const outlook of seed.swellOutlooks) {
    const json = JSON.stringify(outlook.samples);
    lines.push(
      `insert into swell_outlooks (station_id, issued_at, fetched_at, samples_json) values (${sqlString(outlook.stationId)}, ${sqlString(outlook.issuedAt)}, ${sqlString(outlook.fetchedAt)}, ${sqlString(json.slice(0, MAX_SQL_LITERAL_CHARS))});`
    );
    pushChunkedUpdate(
      lines,
      "swell_outlooks",
      "samples_json",
      `station_id = ${sqlString(outlook.stationId)}`,
      json
    );
  }

  return `${lines.join("\n")}\n`;
}

export function demoSeedSummary(seed: DemoSeed) {
  return {
    mode: "offline-demo",
    generatedAt: seed.generatedAt,
    spots: seed.forecasts.length,
    forecastReadModels: seed.forecasts.length * 2,
    buoyStations: new Set(seed.buoyWaves.map((row) => row.sourceId)).size,
    oceanLayers: seed.oceanGrids.map(({ layer }) => layer),
    swellOutlookStations: seed.swellOutlooks.map(({ stationId }) => stationId)
  };
}

if (import.meta.main) {
  const { writeFileSync } = await import("node:fs");
  const outputIndex = process.argv.indexOf("--output");
  const outputPath = outputIndex >= 0 ? process.argv[outputIndex + 1] : null;
  const seed = buildDemoSeed();
  const sql = demoSeedSql(seed);
  if (outputPath) {
    writeFileSync(outputPath, sql, { mode: 0o600 });
    process.stdout.write(`${JSON.stringify(demoSeedSummary(seed))}\n`);
  } else {
    process.stdout.write(sql);
  }
}
