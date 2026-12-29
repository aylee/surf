import { OCEAN_GRID, type OceanLayer } from "@surf/contracts";

// Match ERDDAP's opposite latitude traversal for the two Best products.
export function oceanCsv(layer: OceanLayer, start: Date, frames = 17) {
  const waves = layer === "waves";
  const lines = waves
    ? ["time,depth,latitude,longitude,Thgt,Tdir", "UTC,m,degrees_north,degrees_east,meters,degrees"]
    : ["time,latitude,longitude,ugrd10m,vgrd10m", "UTC,degrees_north,degrees_east,m s-1,m s-1"];
  const { rows, cols } = OCEAN_GRID;
  for (let i = 0; i < frames; i++) {
    const at = new Date(start.getTime() + i * 3 * 3_600_000).toISOString().replace(".000Z", "Z");
    for (let row = 0; row < rows; row++) {
      const lat = waves ? 34 + 0.5 * row : 41 - 0.5 * row;
      for (let col = 0; col < cols; col++) {
        const lon = 231 + 0.5 * col;
        lines.push(waves
          ? [at, 0, lat, lon, row + 1, 300 + col].join(",")
          : [at, lat, lon, col + 1, -row].join(","));
      }
    }
  }
  return lines.join("\n") + "\n";
}
