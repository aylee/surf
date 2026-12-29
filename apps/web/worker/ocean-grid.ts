import { OceanGridSchema, oceanFreshness, type OceanGrid, type OceanLayer } from "@surf/contracts";
import { withPublicFeedUserAgent } from "./adapters/http";
import { fetchOceanGrid, oceanGridStartMs } from "./adapters/ocean-grid";
import type { SourceFetch } from "./adapters/types";
import type { Env } from "./index";

type GridEnv = Pick<Env, "DB" | "RAW_ARTIFACTS" | "SURF_USER_AGENT">;
type RefreshStatus = "updated" | "unchanged" | "failed";
type RefreshResult = Record<OceanLayer, RefreshStatus>;
type StoredGrid = { fetched_at: string; grid_json: string };

function storedGrid(db: D1Database, layer: OceanLayer) {
  return db.prepare("select fetched_at, grid_json from ocean_grids where layer = ?")
    .bind(layer).first<StoredGrid>();
}

function decodeGrid(row: StoredGrid | null, layer: OceanLayer): OceanGrid | null {
  if (!row) return null;
  try {
    const grid = OceanGridSchema.parse(JSON.parse(row.grid_json));
    return grid.layer === layer && grid.fetchedAt === row.fetched_at &&
      Date.parse(grid.frames[0]!.validAt) === oceanGridStartMs(new Date(grid.fetchedAt)) ? grid : null;
  } catch {
    return null;
  }
}

// Public requests read a single bounded row. Neither upstream provider nor
// R2 is part of this path, even when a refresh failed or a layer aged out.
export async function readOceanGrid(db: D1Database, layer: OceanLayer, now: Date): Promise<OceanGrid | null> {
  try {
    const grid = decodeGrid(await storedGrid(db, layer), layer);
    return grid && oceanFreshness(grid.fetchedAt, now) !== "late" ? grid : null;
  } catch {
    return null;
  }
}

async function refreshLayer(
  env: GridEnv, layer: OceanLayer, now: Date, fetcher: SourceFetch
): Promise<RefreshStatus> {
  try {
    if (typeof env.RAW_ARTIFACTS?.put !== "function") return "failed";
    const started = Date.now();
    const { url, csv, grid } = await fetchOceanGrid(layer, now, fetcher);
    const stored = await storedGrid(env.DB, layer);
    const previous = decodeGrid(stored, layer);
    // Preserve a complete result within the same request cycle. A newer
    // cycle may have a shorter usable horizon while the next day rolls in.
    if (previous && (previous.fetchedAt >= grid.fetchedAt ||
      (previous.frames[0]!.validAt === grid.frames[0]!.validAt &&
        (previous.frames.length > grid.frames.length ||
          JSON.stringify(previous.frames) === JSON.stringify(grid.frames))))) return "unchanged";

    // Only one diagnostic raw response per layer. Don't overwrite another
    // request's artifact if its upload completed while ours was in flight.
    const archived = await env.RAW_ARTIFACTS.put(`raw/ocean/${layer}/latest.csv`, csv, {
      // R2 uses a strict inequality. Include the millisecond at request start.
      onlyIf: { uploadedBefore: new Date(started + 1) },
      httpMetadata: { contentType: "text/csv" },
      customMetadata: { sourceUrl: url, fetchedAt: grid.fetchedAt }
    });
    if (!archived) return "unchanged";

    // Compare-and-swap couples the horizon and identical-frame checks above to
    // the exact prior version. Never overwrite a concurrent refresh.
    const result = await env.DB.prepare(
      `insert into ocean_grids (layer, fetched_at, grid_json) values (?, ?, ?)
       on conflict(layer) do update set fetched_at = excluded.fetched_at, grid_json = excluded.grid_json
       where ocean_grids.fetched_at = ? and ocean_grids.fetched_at < excluded.fetched_at`
    ).bind(layer, grid.fetchedAt, JSON.stringify(grid), stored?.fetched_at ?? null).run();
    if (!result.success) return "failed";
    return result.meta.changes === 1 ? "updated" : "unchanged";
  } catch {
    return "failed";
  }
}

export async function refreshOceanGrids(
  env: GridEnv, now: Date, fetcher: SourceFetch = globalThis.fetch.bind(globalThis),
  layers: readonly OceanLayer[] = ["waves", "wind"]
): Promise<RefreshResult> {
  const request = withPublicFeedUserAgent(fetcher, env.SURF_USER_AGENT);
  const refresh = (layer: OceanLayer): Promise<RefreshStatus> =>
    layers.includes(layer) ? refreshLayer(env, layer, now, request) : Promise.resolve("unchanged");
  const [waves, wind] = await Promise.all([refresh("waves"), refresh("wind")]);
  return { waves, wind };
}

// Called after the scheduled dispatch and by local inline ingest. Skip fetching
// data again while a layer already covers the current UTC request cycle.
export async function refreshDueOceanGrids(env: GridEnv, now: Date, fetcher?: SourceFetch): Promise<RefreshResult> {
  try {
    const result = await env.DB.prepare(
      "select layer, fetched_at from ocean_grids where layer in ('waves', 'wind')"
    ).all<{ layer: OceanLayer; fetched_at: string }>();
    if (!result.success) return { waves: "failed", wind: "failed" };
    const due = (["waves", "wind"] as const).filter((layer) =>
      !result.results.some((row) => row.layer === layer && Date.parse(row.fetched_at) >= oceanGridStartMs(now))
    );
    return await refreshOceanGrids(env, now, fetcher, due);
  } catch {
    return { waves: "failed", wind: "failed" };
  }
}
