import { fetchSurf } from "../telemetry";
import { useCallback, useMemo, useEffect, useRef, useState } from "react";
import { SPOT_FORECAST_DAYS, SpotsResponseSchema, type ApiSpot, type CoastResponse } from "@surf/contracts";
import { loadDay, recheckAt } from "./windows";

type Page = {
  data: CoastResponse;
  loaded: Date;
  refresh: number;
  failed?: boolean;
  revision: number;
};

function storePage(pages: Record<string, Page>, page: Page) {
  const old = pages[page.data.date];
  if (old && (old.refresh > page.refresh || old.revision > page.revision)) return pages;
  // Retain unverified days for display only, including during a failed recheck.
  const updated = { ...pages, [page.data.date]: page };
  for (const key of Object.keys(updated).sort().slice(0, -SPOT_FORECAST_DAYS)) delete updated[key];
  return updated;
}

async function listSpots(signal: AbortSignal) {
  const response = await fetchSurf("catalog", "/api/spots", { signal });
  if (!response.ok) throw new Error("Catalog unavailable");
  const { spots } = SpotsResponseSchema.parse(await response.json());
  if (!spots.length) throw new Error("Empty catalog");
  return spots;
}

function trackIssues() {
  // The hourly publication for a break spans all dates. A new one invalidates
  // every cached day, including the other days in an open session search.
  const issues = new Map<string, { id: string; at: number }>();
  let revision = 0;
  return (data: CoastResponse) => {
    let changed = false;
    for (const { spotId, generationId, generatedAt } of data.spots) {
      const last = issues.get(spotId);
      if (!last || !generationId || !generatedAt || generationId === last.id) continue;
      if (Date.parse(generatedAt) <= last.at) throw new Error("Superseded forecast");
      changed = true;
    }
    for (const { spotId, generationId, generatedAt } of data.spots) {
      if (generationId && generatedAt)
        issues.set(spotId, { id: generationId, at: Date.parse(generatedAt) });
    }
    if (changed) revision++;
    return revision;
  };
}

// A date change can overlap with a multi-day window search.
// Share each in-flight read within one refresh, including its cancellation.
function makeReader(refresh: number, check: ReturnType<typeof trackIssues>) {
  async function load(date: string, signal: AbortSignal): Promise<Page> {
    const data = await loadDay(date, signal);
    signal.throwIfAborted();
    return { data, loaded: new Date(), refresh, revision: check(data) };
  }
  const pending = new Map<
    string,
    { request: AbortController; waiters: number; response: Promise<Page> }
  >();
  return async (date: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    let task = pending.get(date);
    if (!task) {
      const request = new AbortController();
      task = { request, waiters: 0, response: load(date, request.signal) };
      pending.set(date, task);
    }
    task.waiters++;
    const leave = () => {
      if (--task.waiters === 0 && pending.get(date) === task) {
        pending.delete(date);
        task.request.abort();
      }
    };
    signal.addEventListener("abort", leave, { once: true });
    try {
      const value = await task.response;
      signal.throwIfAborted();
      return value;
    } finally {
      signal.removeEventListener("abort", leave);
      if (pending.get(date) === task) pending.delete(date);
    }
  };
}

const CATALOG_TTL_MS = 3_600_000;

export function useCoast(date: string, refresh: number) {
  const check = useMemo(trackIssues, []);
  const [supersededRetry, setSupersededRetry] = useState(0);
  const readKey = refresh * 1000 + supersededRetry;
  const read = useMemo(() => makeReader(readKey, check), [readKey, check]);
  const [catalog, setCatalog] = useState<ApiSpot[]>([]);
  const catalogLoadedAt = useRef(0);
  const [pages, setPages] = useState<Record<string, Page>>({});
  const latest = useRef(-1);
  const [failed, setFailed] = useState<string>();
  const revision = Math.max(0, ...Object.values(pages).map((p) => p.revision));
  const page = pages[date];
  const key = date + "/" + readKey + "/" + revision;
  const ready = page?.refresh === readKey && page.revision === revision;
  useEffect(() => {
    if (ready) return;
    const request = new AbortController();
    const timer = setTimeout(() => request.abort("timeout"), 25000);
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const { signal } = request;
    let active = true;
    async function load() {
      const reuseCatalog =
        catalog.length > 0 && Date.now() - catalogLoadedAt.current < CATALOG_TTL_MS;
      const [spots, received] = await Promise.all([
        reuseCatalog ? catalog : listSpots(signal),
        read(date, signal),
      ]);
      if (!active) return;
      signal.throwIfAborted();
      latest.current = readKey;
      if (!reuseCatalog) catalogLoadedAt.current = Date.now();
      setCatalog(spots);
      setPages((before) => storePage(before, received));
      setFailed(undefined);
    }
    void load()
      .catch((error) => {
        if (!active) return;
        setFailed(key);
        if (error instanceof Error && error.message === "Superseded forecast") {
          retryTimer = setTimeout(() => {
            if (active) setSupersededRetry((count) => count + 1);
          }, 65_000);
        }
      })
      .finally(() => clearTimeout(timer));
    return () => {
      active = false;
      clearTimeout(timer);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      request.abort();
    };
  }, [date, key, ready, catalog, refresh, readKey, read]);
  const current = useRef(pages);
  useEffect(() => {
    current.current = pages;
  }, [pages]);
  const readDay = useCallback(
    async (d: string, signal: AbortSignal, force = false) => {
      const found = current.current[d];
      if (
        !force &&
        !found?.failed &&
        found?.refresh === readKey &&
        found.revision === revision &&
        Date.now() < recheckAt(found.data)
      )
        return found.data;
      // A queued search that never started cannot invalidate an open day.
      if (!force) signal.throwIfAborted();
      let received: Page;
      try {
        received = await read(d, signal);
        signal.throwIfAborted();
      } catch (error) {
        // Abandoning a sheet is not a failed read. Timing out a retry is.
        if (found && (!signal.aborted || signal.reason === "timeout")) {
          setPages((before) =>
            before[d] === found ? { ...before, [d]: { ...found, failed: true } } : before,
          );
        }
        throw error;
      }
      // A successful retry in Find windows is also the page a user opens,
      // including after a failed refresh on the selected date.
      setPages((before) => storePage(before, received));
      setFailed((failed) => (failed === d + "/" + readKey + "/" + revision ? undefined : failed));
      return received.data;
    },
    [read, readKey, revision],
  );
  const unsuccessful = !ready && failed === key;
  return {
    catalog,
    readDay,
    data: page?.data,
    loaded: page?.loaded,
    error: ready ? !!page.failed : unsuccessful,
    pending: !ready && !unsuccessful,
    replacing: !!page && page.revision !== revision && !unsuccessful,
  };
}
