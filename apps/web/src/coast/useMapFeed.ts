import { fetchSurf } from "../telemetry";
import { useEffect, useState } from "react";

// Observation and ocean overlays are opt-in. Never show one layer's values
// under another layer's controls, even if a prior request finishes late.
export function useMapFeed<T>(
  path: string | undefined,
  refresh: number,
  parse: (value: unknown) => T,
) {
  const [result, set] = useState<{ path: string; feed: T | null }>();
  const [retry, bump] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort("timeout"), 15_000);
    const { signal } = controller;
    set((previous) => (previous?.path === path && previous.feed ? previous : undefined));
    void fetchSurf(path === "/api/buoys" ? "buoys" : path.endsWith("/wind") ? "wind" : "waves", path, { signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Map data unavailable");
        const feed = parse(await response.json());
        signal.throwIfAborted();
        set({ path, feed });
      })
      .catch(() => {
        if (!signal.aborted || signal.reason === "timeout") set({ path, feed: null });
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [path, refresh, retry, parse]);
  return { feed: result?.path === path ? result?.feed : undefined, retry: () => bump((n) => n + 1) };
}
