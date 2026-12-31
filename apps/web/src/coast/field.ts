import type { ApiSpot, ForecastResponse } from "@surf/contracts";
import { cardinalDirection } from "../forecast-view";
import notes from "./breaks.json";
import { mapPin } from "./point";

export function artFor(spot: ApiSpot, thumbnail = false) {
  const illustration = noteFor(spot)?.print ?? "coastside";
  return "/surf/prints/" + illustration + (thumbnail ? "-small" : "") + ".webp";
}
export const noteFor = (spot: ApiSpot) => notes.find((note) => note.id === spot.id);
export function sector({ minDeg, maxDeg }: ApiSpot["offshoreWindFromDeg"]) {
  return cardinalDirection(minDeg) + "–" + cardinalDirection(maxDeg);
}
export const modelAt = (detail: ForecastResponse | null | undefined, at: number) =>
  detail?.windows.find((w) => Date.parse(w.forecastAt) === at)?.waveProvenance;

export function appleURL(spot: ApiSpot) {
  const { lat, lon } = mapPin(spot);
  return (
    "https://maps.apple.com/?" +
    new URLSearchParams({
      ll: lat + "," + lon,
      t: "k",
      z: "15",
      q: spot.name + " · Forecast area",
    })
  );
}
