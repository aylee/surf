// NOAA CUDEM, 20 m grid in decimeters above NAVD88. Row 0 is north.
export const edge = 257;
export function decodeGrid(raw: ArrayBuffer) {
  if (raw.byteLength !== edge * edge * 2) throw new Error("Incomplete coastal relief");
  const data = new DataView(raw);
  const grid = new Float32Array(edge * edge);
  for (let i = 0; i < grid.length; i++) {
    const z = data.getInt16(i * 2, true);
    if (z === -32768) throw new Error("Missing coastal relief sample");
    grid[i] = z / 10;
  }
  return grid;
}
export function sample(grid: Float32Array, x: number, y: number) {
  const ix = Math.floor(x),
    iy = Math.floor(y);
  const p = iy * edge + ix,
    fx = x - ix,
    fy = y - iy;
  const n = grid[p]! * (1 - fx) + grid[p + 1]! * fx;
  const s = grid[p + edge]! * (1 - fx) + grid[p + edge + 1]! * fx;
  return n * (1 - fy) + s * fy;
}
const mix = (a: number, b: number, f: number) => a + (b - a) * Math.min(1, Math.max(0, f));
export function shadeRelief(grid: Float32Array, size: number, east = 0, north = 0) {
  const pixels = new Uint8ClampedArray(size * size * 4);
  // Crop around the area pin, reserving one sample for the slope on each side.
  const shiftX = east / 20, shiftY = -north / 20;
  const margin = 1 + Math.max(Math.abs(shiftX), Math.abs(shiftY));
  const step = (edge - 1 - 2 * margin) / size;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const x = margin + shiftX + i * step,
        y = margin + shiftY + j * step;
      const z = sample(grid, x, y);
      const dx = (sample(grid, x + 1, y) - sample(grid, x - 1, y)) / 40;
      const dy = (sample(grid, x, y + 1) - sample(grid, x, y - 1)) / 40;
      const sea = z < 0;
      const steep = Math.hypot(dx, dy);
      const distance = Math.abs(z);
      const interval = sea ? 5 : 25;
      const line = Math.min(
        1,
        Math.abs(distance - Math.round(distance / interval) * interval) /
          (20 * step * Math.max(0.001, steep)),
      );
      const light =
        mix(sea ? 1.17 : 0.83, 1, line) *
        (1 +
          Math.max(-0.42, Math.min(0.4, (dx + dy) * (sea ? 1.1 : 0.57))) -
          Math.min(0.16, steep * 0.24));
      const index = (j * size + i) * 4;
      const f = sea ? Math.sqrt(distance / 29) : Math.min(1, Math.sqrt(distance / 80));
      pixels[index] = light * (sea ? mix(148, 15, f) : mix(241, 128, f));
      pixels[index + 1] = light * (sea ? mix(215, 66, f) : mix(223, 150, f));
      pixels[index + 2] = light * (sea ? mix(190, 78, f) : mix(187, 125, f));
      pixels[index + 3] = 255;
    }
  }
  return pixels;
}
