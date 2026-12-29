import type { BrowserRoute } from "../telemetry-events";
import { fetchSurf } from "../telemetry";
import { useEffect, useState } from "react";

// Observation and model overlays are opt-in. Never show one layer's values
// under another layer's controls, even if a prior request finishes late.
export function useMapFeed<T>(
  route: BrowserRoute,
  path: string | undefined,
  refresh: number,
  parse: (value: unknown) => T,
) {
  const [result, set] = useState<{ path: string; feed: T | null; refreshFailed?: boolean }>();
  const [retry, bump] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort("timeout"), 15_000);
    const { signal } = controller;
    set((previous) => (previous?.path === path && previous.feed ? previous : undefined));
    void fetchSurf(route, path, { signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Feed unavailable");
        const feed = parse(await response.json());
        signal.throwIfAborted();
        set({ path, feed });
      })
      .catch(() => {
        if (signal.aborted && signal.reason !== "timeout") return;
        // The swell panel validates issue age, date and spot again on display.
        set((previous) =>
          route === "swell" && previous?.path === path && previous.feed
            ? { ...previous, refreshFailed: true }
            : { path, feed: null },
        );
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [route, path, refresh, retry, parse]);
  const current = result?.path === path ? result : undefined;
  return { feed: current?.feed, refreshFailed: current?.refreshFailed, retry: () => bump((n) => n + 1) };
}
