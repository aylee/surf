/**
 * Human-facing deterministic surf-size estimate used across every product
 * surface. The input remains a modeled/derived forecast fact; this helper only
 * owns the shared display band and does not turn it into an observation.
 */
export function surfSizeRange(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "Size unavailable";
  if (value < 1) return "0–1 ft";
  if (value >= 10) return `${Math.floor(value)} ft+`;
  // A value just above 5 ft must not appear in the 4–5 ft band.
  const upper = Math.ceil(value);
  const lower = upper - 1;
  return `${lower}–${upper} ft`;
}
