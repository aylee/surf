import { tracing } from "cloudflare:workers";
import { browserEvents, type BrowserEvent } from "../src/telemetry-events";
import { boundedBody } from "./request-body";
import { minuteBudget } from "./request-limit";
import { surfaceFields } from "./telemetry";

const budget = minuteBudget(40, 400);
const maxBytes = 2048;

function recordBrowserEvent(event: BrowserEvent) {
  tracing?.enterSpan("surf.browser." + event.kind, (span) => {
    span.setAttributes({
      ...surfaceFields("browser"), "surf.kind": event.kind,
      ...("view" in event && { "surf.view": event.view }),
      ...("ms" in event && { "surf.duration_ms": event.ms }),
      ...(event.kind === "error" && { "surf.reason": event.reason }),
      ...(event.kind === "request" && {
        "surf.route": event.route, "surf.status": event.status, "surf.request_id": event.requestId,
      }),
    });
  });
}

// Deliberately outside Hono's public read CORS. The payload is untrusted
// even on the same origin. No arbitrary names, text, headers or attributes.
export async function receiveEvents(request: Request, record = recordBrowserEvent) {
  const url = new URL(request.url);
  const reply = (status: number, extraHeaders: Record<string, string> = {}) =>
    new Response(null, {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        ...extraHeaders
      }
    });
  if (request.method !== "POST") return reply(405, { Allow: "POST" });
  const site = request.headers.get("Sec-Fetch-Site");
  if (request.headers.get("Origin") !== url.origin || (site && site !== "same-origin") ||
    url.search || request.headers.has("Authorization")) return reply(403);
  if (request.headers.get("DNT") === "1" || request.headers.get("Sec-GPC") === "1") return reply(204);
  const limit = budget(request, new Date());
  if (!limit.allowed) {
    return reply(429, { ...limit.headers, "Retry-After": limit.headers["RateLimit-Reset"] });
  }
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return reply(415);
  }
  let body: unknown;
  try {
    body = await boundedBody(request, maxBytes);
  } catch (error) {
    return reply(error instanceof RangeError ? 413 : 400);
  }
  const events = browserEvents.safeParse(body);
  if (!events.success) return reply(400);
  for (const event of events.data) {
    try { record(event); } catch { /* Discard without retrying. */ }
  }
  return reply(204);
}
