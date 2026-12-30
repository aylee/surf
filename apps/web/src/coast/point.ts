import { getSpotProfile, isNorcalSpotId, relativeWind } from "@surf/forecast-core";
import type { ApiSpot, WaveProvenance } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import type { Break } from "./model";

export function windBearing({ spot, window: w }: Pick<Break, "spot" | "window">) {
  const calm = relativeWind(spot.offshoreWindFromDeg, w) === "Calm";
  const from = calm || w?.windSpeedKt == null ? null : w.windDirectionDeg;
  return { from, calm, label: calm ? "Calm" : cardinalDirection(from) };
}

export function catalogProfile(spot: ApiSpot) {
  if (!isNorcalSpotId(spot.id)) return;
  const catalog = getSpotProfile(spot.id);
  if (catalog.lat === spot.lat && catalog.lon === spot.lon) return catalog;
}

export function catalogPoint(spot: ApiSpot) {
  return catalogProfile(spot)?.sourceMap.cdipMop.modelPoint;
}

export function samplePoint(spot: ApiSpot, evidence?: WaveProvenance | null) {
  const point = catalogPoint(spot);
  if (
    !point ||
    evidence?.sourceId !== "cdip:mop-forecast" ||
    point.id !== evidence.modelPointId ||
    (evidence.pointRelationship && evidence.pointRelationship !== point.relationship)
  )
    return;
  // Local tangent plane at the forecast pin. Rounding exceeds the projection
  // difference over the 5 km tile. Keep catalog water depth separate from the DEM.
  const rad = Math.PI / 180;
  const latitude = rad * spot.lat;
  const east = (point.lon - spot.lon) * 111320 * Math.cos(latitude);
  const north = (point.lat - spot.lat) * 111000;
  const distance = Math.round(Math.hypot(east, north) / 10) * 10;
  const fromPin = cardinalDirection(Math.atan2(east, north) / rad);
  return {
    id: point.id,
    lat: point.lat,
    lon: point.lon,
    url: point.forecastFileUrl,
    east,
    north,
    depth: point.waterDepthM,
    away: distance + " m " + fromPin,
    proxy: point.relationship === "outside_cove_approach_proxy",
  };
}
export type SamplePoint = NonNullable<ReturnType<typeof samplePoint>>;
