// The wind columns store SI speeds at 0.001 m/s. Keep the same encoding
// for historical rows and use one decoder for scoring and session filters.
export function ktToMs(value: number | null): number | null {
  return value === null ? null : Math.round(value * 0.514444 * 1000) / 1000;
}

export function msToKt(value: number | null, sourceKt?: unknown): number | null {
  if (value === null) return null;
  // Reuse the original reading saved beside the SI column only when the
  // two agree. Otherwise 10 kt comes back as 9.99911296 and passes <10 kt.
  if (typeof sourceKt === "number" && Number.isFinite(sourceKt) &&
      sourceKt >= 0 && ktToMs(sourceKt) === value) return sourceKt;
  return value * 1.94384;
}
