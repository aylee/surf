import type { Pose } from "./scene";
import { edge, sample } from "./relief";

// Surface vertices carry east/north coordinates, NAVD88 elevation,
// east/north slope, ocean mask, side wall and lower edge flags.
export function coastMesh(grid: Float32Array) {
  const end = edge - 1;
  const wet = new Uint8Array(grid.length);
  const queue: number[] = [];
  function visit(i: number) {
    if (grid[i]! < 0 && !wet[i]) {
      wet[i] = 1;
      queue.push(i);
    }
  }
  for (let n = 0; n < edge; n++) {
    visit(n);
    visit(n + end * edge);
    visit(n * edge);
    visit(n * edge + end);
  }
  // Disconnected inland depressions are not part of the Pacific.
  for (let n = 0; n < queue.length; n++) {
    const i = queue[n]!;
    if (i % edge) visit(i - 1);
    if (i % edge !== end) visit(i + 1);
    if (i >= edge) visit(i - edge);
    if (i < edge * end) visit(i + edge);
  }
  const vertices = new Float32Array((grid.length + 8 * edge) * 8);
  const indices = new Uint32Array((2 * edge + 1) * (end + 4));
  let p = 0,
    k = 0;
  const surface = (x: number, y: number) =>
    grid[Math.min(end, Math.max(0, y)) * edge + Math.min(end, Math.max(0, x))]!;
  function vertex(x: number, y: number, side = 0, bottom = 0) {
    const i = y * edge + x;
    vertices[p++] = (x * 2) / end - 1;
    vertices[p++] = 1 - (y * 2) / end;
    vertices[p++] = grid[i]!;
    vertices[p++] = (surface(x + 1, y) - surface(x - 1, y)) / 40;
    vertices[p++] = (surface(x, y - 1) - surface(x, y + 1)) / 40;
    vertices[p++] = wet[i]!;
    vertices[p++] = side;
    vertices[p++] = bottom;
  }
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      vertex(x, y);
      if (y < end) {
        indices[k++] = y * edge + x;
        indices[k++] = (y + 1) * edge + x;
      }
    }
    if (y < end) indices[k++] = 0xffffffff;
  }
  for (let side = 1; side <= 4; side++) {
    for (let j = 0; j < edge; j++) {
      const x = side === 1 ? 0 : side === 2 ? end : j,
        y = side === 3 ? 0 : side === 4 ? end : j;
      indices[k++] = p / 8;
      vertex(x, y, side);
      indices[k++] = p / 8;
      vertex(x, y, side, 1);
    }
    indices[k++] = 0xffffffff;
  }
  return { vertices, indices, wet };
}

export function crest(from: number | null | undefined, period: number | null | undefined) {
  if (
    from == null ||
    period == null ||
    !Number.isFinite(from) ||
    !Number.isFinite(period) ||
    period <= 0
  )
    return null;
  const rad = (from * Math.PI) / 180;
  // Deep-water spacing is a visual guide to period. No nearshore propagation is simulated.
  const wavelength = (9.81 * period * period) / (2 * Math.PI);
  return { east: Math.sin(rad), north: Math.cos(rad), wavelength, period };
}

export const framing = 0.655;
export const terrainAspect = 1.16;
export const halfSpan = 2560;
export const bottomScale = 10;

export function elevationAt(grid: Float32Array, east: number, north: number) {
  if (Math.abs(east) >= halfSpan || Math.abs(north) >= halfSpan) return;
  const mid = (edge - 1) / 2;
  return sample(grid, mid * (1 + east / halfSpan), mid * (1 - north / halfSpan));
}

// Same orthographic projection as coast.vert. Labels stay on the reference
// surface as waves pass. The seabed uses its own exaggerated vertical scale.
export function project(
  grid: Float32Array,
  pose: Pose,
  scale: number,
  floor: boolean,
  east = 0,
  north = 0,
) {
  const height = elevationAt(grid, east, north);
  if (height == null) return;
  const x = east / halfSpan,
    y = north / halfSpan;
  const z = height >= 0 ? height * scale : floor ? height * bottomScale : 0;
  const yaw = (pose.bearing * Math.PI) / 180,
    pitch = (pose.tilt * Math.PI) / 180;
  const lateral = y * Math.sin(yaw) - x * Math.cos(yaw);
  const depth = x * Math.sin(yaw) + y * Math.cos(yaw);
  const top = -depth * Math.sin(pitch) + (z / halfSpan) * Math.cos(pitch);
  const left = 50 + 50 * pose.zoom * framing * lateral;
  const above = 50 - 50 * pose.zoom * framing * terrainAspect * (top + 0.025);
  return { left, top: above };
}
