import { z } from "zod";
import { OffshorePartitionSchema } from "@surf/contracts";
import { boundedText } from "../request-body";
import type { SourceFetch } from "./types";

// These are model output locations. The matching buoy IDs identify the
// coordinates, not a sensor reading. Only request verified bulletin paths.
export const GFS_POINTS = [
  { id: "46026", name: "San Francisco", coordinates: "37.75N 122.82W" },
  { id: "46013", name: "Bodega Bay", coordinates: "38.23N 123.32W" },
  { id: "46012", name: "Half Moon Bay", coordinates: "37.36N 122.88W" },
  { id: "46042", name: "Monterey", coordinates: "36.75N 122.42W" }
] as const;
export type GfsPoint = typeof GFS_POINTS[number];
export const GFS_HOURS = 384;
export const GFS_CYCLE_MS = 6 * 3_600_000;
export const GfsSamples = z.array(OffshorePartitionSchema.nullable()).length(GFS_HOURS + 1);
type Sample = z.infer<typeof GfsSamples>[number];

function cycle(issuedAt: string) {
  return { day: issuedAt.slice(0, 10).replaceAll("-", ""), hour: issuedAt.slice(11, 13) };
}

export function bulletinUrl(point: GfsPoint, issuedAt: string) {
  const { day, hour } = cycle(issuedAt);
  return `https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod/gfs.${day}/${hour}/wave/station/bulls.t${hour}z/gfswave.${point.id}.bull`;
}

function sample(line: string, at: Date): Sample {
  const cells = line.trim().split("|").map((cell) => cell.trim());
  const time = /^(\d{1,2}) +(\d{1,2})$/.exec(cells[1] ?? "");
  const sea = /^(\d{1,2}\.\d{2}) +(\d{1,2})(?: +(\d))?$/.exec(cells[2] ?? "");
  if (cells.length !== 10 || cells[0] || cells[9] || !time || !sea ||
      Number(time[1]) !== at.getUTCDate() || Number(time[2]) !== at.getUTCHours()) {
    throw new Error("Invalid GFS-Wave row or validity time");
  }

  let peak: Sample = null;
  let listed = 0;
  for (const cell of cells.slice(3, 9)) {
    if (!cell) continue;
    const field = /^(\*)? *(\d{1,2}\.\d{2}) +(\d{1,2}\.\d) +(\d{1,3})$/.exec(cell);
    if (!field) throw new Error("Invalid GFS-Wave partition");
    const [, wind, height, period, direction] = field;
    const heightFt = Number(height) / 0.3048;
    const periodSec = Number(period);
    if (heightFt <= 0 || heightFt > 200 || Number(height) > Number(sea[1]) ||
        !periodSec || periodSec > 60 || Number(direction) > 360) {
      throw new Error("Out-of-range GFS-Wave partition");
    }
    listed++;
    // WW3 w3bullmd.F90 writes the propagation bearing to .bull and
    // reverses it for .cbull. Surf uses the direction waves come FROM.
    // The asterisk marks probable local wind sea. Hst includes it too.
    if (!wind && (!peak || heightFt > peak.heightFt)) {
      peak = { heightFt, periodSec, directionDeg: (Number(direction) + 180) % 360 };
    }
  }
  if (listed + Number(sea[3] ?? 0) !== Number(sea[2])) throw new Error("Missing GFS-Wave partition");
  return peak;
}

export function parseBulletin(text: string, point: GfsPoint, issuedAt: string) {
  const { day, hour } = cycle(issuedAt);
  const lines = text.trim().split(/\r?\n/).map((line) => line.trim().replace(/ +/g, " "));
  const rows = lines.slice(7, -8);
  if (Date.parse(issuedAt) % GFS_CYCLE_MS !== 0 ||
      lines[0] !== `Location : ${point.id} (${point.coordinates})` ||
      lines[2] !== `Cycle : ${day} ${hour} UTC` ||
      !lines[4]?.startsWith("| day & | Hst n x | Hs Tp dir |") ||
      !lines[5]?.startsWith("| hour | (m) - - | (m) (s) (d) |") ||
      lines.at(-1) !== "* : Wave generation due to local wind probable." ||
      rows.length !== GFS_HOURS + 1) throw new Error("Unexpected GFS-Wave bulletin");
  const start = Date.parse(issuedAt);
  return rows.map((line, i) => sample(line, new Date(start + i * 3_600_000)));
}

export async function fetchBulletin(point: GfsPoint, issuedAt: string, fetcher: SourceFetch) {
  const url = bulletinUrl(point, issuedAt);
  const response = await fetcher(url, {
    redirect: "manual", headers: { Accept: "text/plain" }, signal: AbortSignal.timeout(10_000)
  });
  // NOMADS also serves a 403 HTML notice for cycles still being produced.
  // Only this explicit case is a publication delay. Never archive the page.
  if (response.status === 403 &&
      (await boundedText(response, 2048)).includes("<title>Request for Future Data</title>")) return null;
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) return null; // Next cycle still publishing.
    throw new Error("GFS-Wave bulletin unavailable");
  }
  const text = await boundedText(response, 64 * 1024);
  return { url, text, samples: parseBulletin(text, point, issuedAt) };
}
