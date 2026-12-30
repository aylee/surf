import { env, tracing } from "cloudflare:workers";
import { boundedErrorName } from "./logging";
import type { AdapterStatus, LiveSourceId } from "./adapters/types";
import type { McpObservation } from "./mcp";
import type { CoastHealth } from "./coast-read";

type Attributes = Record<string, string | boolean | number | undefined>;
type Surface = "api" | "mcp" | "coast" | "provider" | "queue" | "ocean" | "browser" | "publication" | "feedback";

export function surfaceFields(surface: Surface) {
  const revision = env.SURF_SOURCE_REVISION;
  const environment = revision && !/^0+$/.test(revision) ? env.ENVIRONMENT : "local";
  return {
    "surf.surface": surface, "surf.revision": revision, "surf.environment": environment,
    "service.name": "surf-" + surface, "service.version": revision,
    "deployment.environment.name": environment,
  };
}

// The callback may enqueue a job or publish a forecast. Even a tracing
// implementation that throws *after* dispatch must never cause a second run.
export async function measure<T>(
  surface: Surface, fields: Attributes, operation: (fields: Attributes) => Promise<T>
): Promise<T> {
  if (!tracing?.enterSpan) return operation(fields);
  const started = Date.now();
  let pending: Promise<T> | undefined;
  try {
    return await tracing.enterSpan("surf." + surface, (span) => {
      pending = (async () => {
        try {
          return await operation(fields);
        } catch (error) {
          const errorName = boundedErrorName(error);
          fields["surf.outcome"] = "failed";
          fields["surf.error"] = errorName;
          fields["error.type"] = errorName;
          throw error;
        } finally {
          fields["surf.duration_ms"] ??= Date.now() - started;
          try { span.setAttributes({ ...surfaceFields(surface), ...fields }); } catch { /* Best effort. */ }
        }
      })();
      return pending;
    });
  } catch {
    return pending ?? operation(fields);
  }
}

// SSE can return HTTP 200 before the tool completes. Only observe the
// bounded result at completion, never tool input or output.
export function observeMcp(event: McpObservation) {
  const isError = event.status >= 400 || (event.outcome !== "ok" && event.outcome !== "degraded");
  tracing?.enterSpan("surf.mcp", (span) => span.setAttributes({
    ...surfaceFields("mcp"),
    "http.request.method": event.httpMethod ?? "POST",
    "http.route": "/api/mcp",
    "http.response.status_code": event.status,
    "surf.method": event.method, "surf.tool": event.tool, "surf.outcome": event.outcome,
    "surf.result_bytes": event.resultBytes, "surf.duration_ms": event.durationMs,
    "surf.status": event.status,
    ...(isError ? { "error.type": event.outcome } : {}),
  }));
}

export function annotateCoast(fields: Attributes, health: CoastHealth) {
  const { missingSpots, invalidSpots, partialSpots, alertFailures, alertLookupFailed, projectedSpots } = health;
  Object.assign(fields, {
    "surf.missing": missingSpots, "surf.invalid": invalidSpots, "surf.partial": partialSpots,
    "surf.alert_failures": alertFailures, "surf.alert_lookup_failed": alertLookupFailed,
    "surf.projected": projectedSpots,
    "surf.outcome": missingSpots || invalidSpots || partialSpots || alertFailures || alertLookupFailed
      ? "degraded" : "ok",
  });
}

export function traceSource<T extends {
  sourceId: LiveSourceId; status: AdapterStatus; rows: unknown[]; errors: string[]; caveats: unknown[];
}>(read: () => Promise<T>) {
  return measure("provider", {}, async (fields) => {
    const result = await read();
    Object.assign(fields, {
      "surf.source": result.sourceId, "surf.outcome": result.status,
      "surf.rows": result.rows.length, "surf.errors": result.errors.length,
      "surf.caveats": result.caveats.length,
    });
    return result;
  });
}

export function queueJob(value: unknown) {
  const job = value && typeof value === "object" && "job" in value ? value.job : null;
  switch (job) {
    case "analysis-signal":
    case "forecast-materialization":
    case "source-ingest":
    case "source-batch": return job;
    default: return "other";
  }
}
