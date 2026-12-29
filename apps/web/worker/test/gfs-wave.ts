import type { GfsPoint } from "../adapters/gfs-wave";

// Synthetic partitions in the classic NOAA station table. Day and hour are
// UTC and the body contains neither month nor year.
export function bulletin(point: GfsPoint, issuedAt: string, fields = (_: number) => ["1.80 14.5 77"]) {
  const line = "+-------+-----------+" + "-----------------+".repeat(6);
  const rows = Array.from({ length: 385 }, (_, i) => {
    const time = new Date(Date.parse(issuedAt) + i * 3_600_000);
    const partitions = fields(i);
    const columns = Array.from({ length: 6 }, (_, n) => (partitions[n] ?? "").padEnd(15));
    return ` | ${time.getUTCDate()} ${time.getUTCHours()} | 4.80  ${partitions.length}   | ${columns.join(" | ")} |`;
  });
  return [
    `  Location : ${point.id}      (${point.coordinates})`,
    "  Model    : spectral resolution for points",
    `  Cycle    : ${issuedAt.slice(0, 10).replaceAll("-", "")} ${issuedAt.slice(11, 13)} UTC`,
    line,
    "| day & |  Hst  n x |" + "    Hs   Tp  dir |".repeat(6),
    "|  hour |  (m)  - - |" + "    (m)  (s) (d) |".repeat(6),
    line, ...rows, line, "Hst : total", "n : fields", "x : extra", "Hs : height",
    "Tp : period", "dir : mean direction", "*   : Wave generation due to local wind probable."
  ].join("\n") + "\n";
}
