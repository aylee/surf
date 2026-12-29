import {
  OCEAN_GRID, OCEAN_REFRESH_HOURS, OceanGridSchema, type OceanGrid, type OceanLayer
} from "@surf/contracts";
import { msToKt } from "../wind-units";
import type { SourceFetch } from "./types";

// Query PacIOOS directly. The NOAA aliases redirect to these products.
// ERDDAP Best composites carry valid times only. The
// request boundary and HTTP headers do not identify the model's issue time.
const PRODUCTS = {
  waves: {
    base: "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ww3_global.csv",
    fields: "time,depth,latitude,longitude,Thgt,Tdir",
    units: "UTC,m,degrees_north,degrees_east,meters,degrees",
    stride: 3
  },
  wind: {
    base: "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ncep_global.csv",
    fields: "time,latitude,longitude,ugrd10m,vgrd10m",
    units: "UTC,degrees_north,degrees_east,m s-1,m s-1",
    stride: 1
  }
} as const;
const { north, west, step, rows, cols } = OCEAN_GRID;
const CELLS = rows * cols;
const HOUR = 3_600_000;
const REFRESH = OCEAN_REFRESH_HOURS * HOUR;
const MAX_BYTES = 1_048_576;
export const oceanGridStartMs = (now: Date) => Math.floor(now.getTime() / REFRESH) * REFRESH;
const utc = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

function gridUrl(layer: OceanLayer, now: Date, hours: number) {
  const { base, fields, stride } = PRODUCTS[layer];
  const start = oceanGridStartMs(now);
  const axis = (from: number, to: number) => `[(${from.toFixed(1)}):1:(${to.toFixed(1)})]`;
  const bounds = (`[(${utc(start)}):${stride}:(${utc(start + hours * HOUR)})]` +
    (layer === "waves" ? "[0]" : "") +
    axis(north - (rows - 1) * step, north) + axis(west + 360, west + 360 + (cols - 1) * step))
    .replaceAll("[", "%5B").replaceAll("]", "%5D");
  return base + "?" + fields.split(",").slice(-2).map((name) => name + bounds).join(",");
}

function parseNumber(token: string) {
  if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token) || !Number.isFinite(Number(token))) {
    throw new Error("Invalid ocean field");
  }
  return Number(token);
}

function measurement(layer: OceanLayer, a: string, b: string): [number | null, number | null] {
  const x = a === "NaN" ? null : parseNumber(a);
  const y = b === "NaN" ? null : parseNumber(b);
  if (layer === "waves") {
    // PacIOOS Thgt is total significant wave height. Tdir is the FROM
    // direction of the spectral peak, independent of height availability.
    if ((x !== null && (x < 0 || x > 60)) || (y !== null && (y < 0 || y > 360))) {
      throw new Error("Invalid WW3 wave measurement");
    }
    return x === null ? [null, null] : [Number((x * 3.28084).toFixed(2)), y];
  }
  // NCEP 10 m components point east and north. Reverse the velocity vector
  // for a meteorological FROM bearing. A calm reading has no bearing.
  if (x === null || y === null || x === -9.99e8 || y === -9.99e8) return [null, null];
  const speed = Number(msToKt(Math.hypot(x, y))!.toFixed(2));
  const direction = (Math.atan2(-x, -y) * 180 / Math.PI + 360) % 360;
  return [speed, speed === 0 ? null : Number(direction.toFixed(1)) % 360];
}

export function parseOceanGrid(layer: OceanLayer, now: Date, csv: string): OceanGrid {
  const { fields, units } = PRODUCTS[layer];
  const lines = csv.trimEnd().split(/\r?\n/);
  const count = (lines.length - 2) / CELLS;
  if (lines[0] !== fields || lines[1] !== units || !Number.isInteger(count) || count < 17 || count > 41) {
    throw new Error("Unexpected ocean grid shape or units");
  }
  const start = oceanGridStartMs(now);
  const frames = Array.from({ length: count }, (_, i) => {
    const validAt = utc(start + i * 3 * HOUR);
    const values = new Array<number | null>(CELLS);
    const directions = new Array<number | null>(CELLS);
    for (let j = 0; j < CELLS; j++) {
      const cells = lines[2 + i * CELLS + j]!.split(",");
      if (cells[0] !== validAt || cells.length !== (layer === "waves" ? 6 : 5) ||
        (layer === "waves" && parseNumber(cells[1]!) !== 0)) throw new Error("Unexpected ocean time or depth");
      // The two datasets traverse latitude in opposite directions.
      const row = (north - parseNumber(cells.at(-4)!)) / step;
      const col = (parseNumber(cells.at(-3)!) - 360 - west) / step;
      const index = row * cols + col;
      if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= rows ||
          col < 0 || col >= cols || values[index] !== undefined) throw new Error("Invalid ocean grid cell");
      [values[index], directions[index]] = measurement(layer, cells.at(-2)!, cells.at(-1)!);
    }
    return { validAt: new Date(validAt).toISOString(), values, directions };
  });
  return OceanGridSchema.parse({ layer, fetchedAt: now.toISOString(), frames });
}

export async function fetchOceanGrid(layer: OceanLayer, now: Date, fetcher: SourceFetch) {
  // The deployed compatibility date predates redirect:error. Reject every
  // redirect explicitly and keep both attempts on the fixed provider host.
  const signal = AbortSignal.timeout(45_000);
  const request = (url: string) => fetcher(url, {
    headers: { Accept: "text/csv" }, redirect: "manual", signal
  });
  let url = gridUrl(layer, now, 120);
  let response = await request(url);
  if (response.status === 400 || response.status === 404) {
    // ERDDAP can reject an entire time slice before the fifth day arrives.
    void response.body?.cancel().catch(() => {});
    url = gridUrl(layer, now, 96);
    response = await request(url);
  }
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Ocean grid unavailable or oversized");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let csv = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BYTES) {
      await reader.cancel();
      throw new Error("Oversized ocean grid");
    }
    csv += decoder.decode(value, { stream: true });
  }
  csv += decoder.decode();
  return { url, csv, grid: parseOceanGrid(layer, now, csv) };
}
