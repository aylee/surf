import type { BrowserEvent, BrowserRoute, BrowserView } from "./telemetry-events";

let enabled = false;
let view: BrowserView | undefined;
let timer: number | undefined;
const queue: BrowserEvent[] = [];
const duration = (value: number) => Math.max(0, Math.min(120_000, Math.round(value)));

// Batch small, typed events in memory. No storage, replay or retries. Surf
// doesn't send URLs, text, stacks, inputs, device IDs or stable user IDs.
function flush() {
  clearTimeout(timer);
  timer = undefined;
  if (!queue.length) return;
  const body = JSON.stringify(queue.splice(0));
  try {
    void fetch("/api/events", {
      method: "POST", body, headers: { "Content-Type": "application/json" },
      // WebKit also suppresses the Origin header with no-referrer. Send only
      // the site origin so the Worker can check the browser origin.
      keepalive: true, referrerPolicy: "origin", credentials: "omit",
      mode: "same-origin", redirect: "error",
    }).catch(() => {});
  } catch { /* Best effort, including when offline. */ }
}

function track(event: BrowserEvent) {
  if (!enabled) return;
  queue.push(event);
  if (queue.length === 6) flush();
  else timer ??= window.setTimeout(flush, 1200);
}

export function trackView(next: BrowserView) {
  if (view === next) return;
  view = next;
  track({ kind: "view", view });
}

export function startTelemetry() {
  if (enabled || navigator.doNotTrack === "1" ||
      ("globalPrivacyControl" in navigator && navigator.globalPrivacyControl)) return;
  enabled = true;
  window.addEventListener("pagehide", flush);
  window.addEventListener("error", () => track({ kind: "error", reason: "script" }));
  window.addEventListener("unhandledrejection", () => track({ kind: "error", reason: "promise" }));
  try {
    const observer = new PerformanceObserver((entries) => {
      const paint = entries.getEntriesByName("first-contentful-paint")[0];
      if (paint && view) track({ kind: "paint", ms: duration(paint.startTime), view });
      if (paint) observer.disconnect();
    });
    observer.observe({ type: "paint", buffered: true });
  } catch { /* Some WebKit versions do not expose paint timings. */ }
}

export async function fetchSurf(route: BrowserRoute, path: string, init?: RequestInit) {
  const start = performance.now();
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (!init?.signal?.aborted || init.signal.reason === "timeout" || init.signal.reason?.name === "TimeoutError") {
      track({ kind: "request", route, ms: duration(performance.now() - start), status: 0 });
      track({ kind: "error", reason: init?.signal?.aborted ? "timeout" : "network" });
    }
    throw error;
  }
  if (enabled) {
    const id = response.headers?.get?.("X-Surf-Request");
    const requestId = id && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
      ? id : undefined;
    track({ kind: "request", route, ms: duration(performance.now() - start), status: response.status, requestId });
  }
  return response;
}
