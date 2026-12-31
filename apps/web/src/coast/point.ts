import { getSpotProfile, isNorcalSpotId, relativeWind } from "@surf/forecast-core";
import type { ApiSpot, WaveProvenance } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import type { Break } from "./model";

export function windBearing({ spot, window: w }: Pick<Break, "spot" | "window">) {
  const calm = relativeWind(spot.offshoreWindFromDeg, w) === "Calm";
  const from = calm || w?.windSpeedKt == null ? null : w.windDirectionDeg;
  return { from, calm, label: calm ? "Calm" : cardinalDirection(from) };
}

type Location = Pick<ApiSpot, "lat" | "lon">;
type NamedLocation = Location & Pick<ApiSpot, "id">;

export function catalogProfile(spot: NamedLocation) {
  if (!isNorcalSpotId(spot.id)) return;
  const catalog = getSpotProfile(spot.id);
  if (catalog.lat === spot.lat && catalog.lon === spot.lon) return catalog;
}

// The catalog and NOAA tile origin are in town. Place the area pin off
// Wharf/Brighton, without moving the forecast inputs or implying a model point.
export function mapPin(spot: NamedLocation): Location {
  if (spot.id === "bolinas" && catalogProfile(spot)) return { lat: 37.903, lon: -122.685 };
  return spot;
}

const rad = Math.PI / 180;
export function offsetFrom(origin: Location, point: Location) {
  // Local tangent plane at the NOAA tile origin.
  return {
    east: (point.lon - origin.lon) * 111320 * Math.cos(rad * origin.lat),
    north: (point.lat - origin.lat) * 111000,
  };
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
  // Keep catalog water depth separate from the DEM.
  const { east, north } = offsetFrom(spot, point);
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
