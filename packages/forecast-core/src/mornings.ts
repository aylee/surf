import type { CoastWindow, WaveProvenance } from "@surf/contracts";
import { NORCAL_SPOTS } from "./spot-registry";

// CDIP MOP at 07:00 America/Los_Angeles, Jan 2000 – Dec 2024 inclusive.
// Each point has the same dates. A rejected date occupies three zero fields.
export const morningIds = [
  "MA048",
  "MA122",
  "SC117",
  "SC149",
  "SF015",
  "SF029",
  "SF043",
  "SF070",
  "SM141",
  "SM265",
  "SM290",
  "SM305",
  "SM337",
  "SM371",
  "SM391",
  "SM406",
];
export const morningDays = 9132;
const cmPerFoot = 30.48;
const stride = 6;
const origin = Date.UTC(2000, 0, 1);
export const morningDate = (index: number) =>
  new Date(origin + index * 86400000).toISOString().slice(0, 10);
export const tolerances = {
  heightPercent: 15,
  peakPeriodSec: 1.5,
  directionDeg: 12,
  minimumDates: 30,
} as const;

export function morningAnchor(
  spotId: string,
  at: number,
  w: CoastWindow | undefined,
  model?: WaveProvenance | null,
) {
  const ref = NORCAL_SPOTS.find((s) => s.id === spotId)?.sourceMap.cdipMop.modelPoint;
  const s = w?.waveState;
  const proxy = ref?.relationship === "outside_cove_approach_proxy";
  if (
    !ref ||
    !s ||
    w?.sourceStatus.wave !== "fresh" ||
    Date.parse(w.forecastAt) !== at ||
    model?.sourceId !== "cdip:mop-forecast" ||
    ref.id !== model.modelPointId ||
    ref.waterDepthM !== model.modelPointWaterDepthM ||
    ref.relationship !== model.pointRelationship ||
    !morningIds.includes(ref.id) ||
    s.semantics !== (proxy ? "cove_proxy" : "direct_nearshore") ||
    !(Date.parse(s.validFrom) <= at && at < Date.parse(s.validTo)) ||
    s.periodSec == null ||
    !(s.periodSec > 0 && s.periodSec <= 40) ||
    s.directionDeg == null ||
    !(s.directionDeg >= 0 && s.directionDeg <= 360)
  )
    return null;
  // A proxy's displayed beach estimate can be scaled. Compare raw model Hs only.
  const cm = Math.round(model.rawSignificantHeightFt * cmPerFoot);
  const tenths = Math.round(s.periodSec * 10);
  if (!(cm > 0 && cm <= 2000 && tenths > 0)) return null;
  return {
    id: ref.id,
    cm,
    tenths,
    from: Math.round(s.directionDeg) % 360,
    proxy,
    depthM: ref.waterDepthM,
    validFrom: s.validFrom,
    validTo: s.validTo,
    sourceUpdatedAt: model.sourceUpdatedAt,
  };
}
export type MorningAnchor = NonNullable<ReturnType<typeof morningAnchor>>;

const sha256 = "4c6affad65a979ec95e69d53cc9d98ae0d382899211d7ec61b608d3f3db81b8c";
export const morningPath = "/surf/mornings-" + sha256.slice(0, 8) + ".bin";
export function readMornings(bytes: ArrayBuffer, digest: ArrayBuffer) {
  const tag = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  if (tag !== sha256) throw new Error("Unrecognized morning archive");
  if (bytes.byteLength !== morningIds.length * morningDays * stride)
    throw new Error("Incomplete morning archive");
  const data = new DataView(bytes);
  const offsets = new Map(morningIds.map((id, i) => [id, i * morningDays * stride]));
  function series(id: string) {
    const start = offsets.get(id);
    if (start == null) throw new Error("Unknown model point");
    return (index: number) => {
      if (!Number.isInteger(index) || index < 0 || index >= morningDays)
        throw new RangeError("Unknown date");
      const pos = start + index * stride;
      return {
        cm: data.getUint16(pos, true),
        tenths: data.getUint16(pos + 2, true),
        from: data.getUint16(pos + 4, true),
      };
    };
  }
  return series;
}
export type MorningSeries = ReturnType<typeof readMornings>;

type Sample = { cm: number; tenths: number; from: number };
export function matchesMorning(sample: Sample, anchor: Sample) {
  const angle = Math.abs(sample.from - anchor.from);
  return (
    sample.cm > 0 &&
    sample.tenths > 0 &&
    Math.abs(sample.cm - anchor.cm) * 100 <= tolerances.heightPercent * anchor.cm &&
    Math.abs(sample.tenths - anchor.tenths) <= 10 * tolerances.peakPeriodSec &&
    Math.min(angle, 360 - angle) <= tolerances.directionDeg
  );
}

export function matchedMornings(series: MorningSeries, anchor: MorningAnchor) {
  const at = series(anchor.id);
  const days: number[] = [];
  for (let i = 0; i < morningDays; i++) if (matchesMorning(at(i), anchor)) days.push(i);
  const years = new Set(days.map((i) => morningDate(i).slice(0, 4))).size;
  const points = morningIds.map((id) => {
    const read = series(id);
    const heights: number[] = [];
    let higher = 0,
      lower = 0;
    for (const i of days) {
      const { cm } = read(i);
      if (!cm) continue;
      heights.push(cm);
      const base = at(i).cm;
      if (cm > base) higher++;
      if (cm < base) lower++;
    }
    heights.sort((a, b) => a - b);
    const count = heights.length;
    const quantile = (q: number) => {
      const x = q * (count - 1),
        l = Math.floor(x);
      return (heights[l]! + (heights[Math.ceil(x)]! - heights[l]!) * (x - l)) / cmPerFoot;
    };
    const stats =
      count < tolerances.minimumDates
        ? null
        : {
            maxFt: heights[count - 1]! / cmPerFoot,
            p10Ft: quantile(0.1),
            medianFt: quantile(0.5),
            p90Ft: quantile(0.9),
            higher,
            lower,
          };
    return { id, count, stats };
  });
  return { days, years, points };
}
