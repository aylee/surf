import { describe, expect, it, vi } from "vitest";
import { receiveEvents } from "./browser-events";
import { recordFeedback } from "./mcp-feedback";
import { annotateCoast, measure, observeMcp, queueJob } from "./telemetry";

const harness = vi.hoisted(() => {
  const setAttributes = vi.fn();
  const enterSpan = vi.fn((_name: string, work: (span: object) => unknown) =>
    work({ setAttributes, isTraced: true }));
  return { setAttributes, enterSpan };
});
vi.mock("cloudflare:workers", () => ({
  tracing: { enterSpan: harness.enterSpan },
  env: { SURF_SOURCE_REVISION: "abcdef".repeat(6) + "1234", ENVIRONMENT: "production" },
}));

const origin = "https://surf.example.com";
const mark = "synthetic note";
const view = { kind: "view", view: "table" };
function post(body: unknown, headers = {}, query = "") {
  return new Request(origin + "/api/events" + query, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("browser intake", () => {
  it("requires a bounded valid batch on the same origin and never logs the rejected body", async () => {
    const sink = vi.fn();
    for (const [request, status] of [
      [post([view], { Origin: "null" }), 403], [post([view], { Origin: "https://elsewhere.example" }), 403],
      [post([view], { "Sec-Fetch-Site": "cross-site" }), 403],
      [post([view], { "Content-Type": "text/plain" }), 415], [post([view], {}, "?test"), 403],
      [post("bad_json"), 400], [post("ø".repeat(1025)), 413],
      [post([view, { ...view, query: mark }]), 400], [post(Array(7).fill(view)), 400],
      [post([{ kind: "error", reason: mark }]), 400],
      [post([{ kind: "request", route: "coast", ms: 34, status: 200, requestId: mark }]), 400],
      [post([view], { DNT: "1" }), 204], [post([view], { "Sec-GPC": "1" }), 204],
    ] as const) {
      const response = await receiveEvents(request, sink);
      expect(response.status).toBe(status);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(await response.text()).toBe("");
    }
    expect(sink).not.toHaveBeenCalled();
  });

  it("separates browser and tool events, preserving the request ID and actual tool outcome", async () => {
    const requestId = "12345678-abcd-4321-9abc-123456789abc";
    const result = await receiveEvents(post([view, { kind: "request", route: "coast", status: 503, ms: 322, requestId }]));
    expect(result.status).toBe(204);
    expect(harness.setAttributes).toHaveBeenLastCalledWith(expect.objectContaining({
      "surf.surface": "browser", "surf.request_id": requestId, "surf.status": 503,
      "service.name": "surf-browser", "deployment.environment.name": "production",
    }));
    observeMcp({ method: "tools/call", tool: "send_feedback", durationMs: 7, status: 200, outcome: "invalid_tool_call" });
    expect(harness.setAttributes).toHaveBeenLastCalledWith(expect.objectContaining({
      "surf.surface": "mcp",
      "surf.outcome": "invalid_tool_call",
      "surf.status": 200,
      "http.request.method": "POST",
      "http.route": "/api/mcp",
      "http.response.status_code": 200,
      "error.type": "invalid_tool_call",
    }));
    expect(JSON.stringify(harness.setAttributes.mock.calls)).not.toContain(mark);
    expect(recordFeedback({ tool_name: "other", blocked: true, what_happened: mark })).toBe(true);
    expect(harness.enterSpan).toHaveBeenLastCalledWith("mcp.send_feedback", expect.any(Function));
    expect(harness.setAttributes).toHaveBeenLastCalledWith(expect.objectContaining({
      "surf.feedback.what_happened": mark,
      "surf.feedback.blocked": true,
      "surf.feedback.untrusted": true,
    }));
    expect((await receiveEvents(post([view]), () => { throw new Error("unavailable"); })).status).toBe(204);
  });
});

it("keeps feedback reproducible while removing copied request credentials", () => {
  const link = "https://surf.example.com/?spot=bolinas&wind=12";
  recordFeedback({ tool_name: "find_windows", blocked: false,
    what_happened: "Basic search failed. Authorization: Bearer example.abc-123 Authorization: Basic ZXhhbXBsZQ== " + link + "&access_token=example-secret&surface=fair" });
  expect(harness.setAttributes).toHaveBeenLastCalledWith(expect.objectContaining({
    "surf.feedback.what_happened": "Basic search failed. Authorization: Bearer [redacted] Authorization: Basic [redacted] " + link + "&access_token=[redacted]&surface=fair",
  }));
});

it("classifies partial reads and isolates trace failures without rerunning work", async () => {
  expect(queueJob({ job: mark })).toBe("other");
  await measure("coast", {}, async (fields) => annotateCoast(fields, {
    invalidSpots: 0, missingSpots: 0, partialSpots: 0, projectedSpots: 14,
    alertFailures: 14, alertLookupFailed: true,
  }));
  expect(harness.setAttributes).toHaveBeenLastCalledWith(expect.objectContaining({
    "surf.outcome": "degraded", "surf.projected": 14, "surf.alert_lookup_failed": true,
  }));
  const op = vi.fn(async () => "published");
  harness.enterSpan.mockImplementationOnce(() => { throw new Error("unavailable"); });
  expect(await measure("queue", {}, op)).toBe("published");
  harness.enterSpan.mockImplementationOnce((_name, work) => {
    work({ setAttributes: vi.fn() });
    throw new Error("closed early");
  });
  expect(await measure("queue", {}, op)).toBe("published");
  expect(op).toHaveBeenCalledTimes(2);
  const broken = vi.fn(async () => { throw new TypeError(mark); });
  await expect(measure("queue", {}, broken)).rejects.toThrow(mark);
  expect(broken).toHaveBeenCalledTimes(1);
  expect(harness.setAttributes.mock.calls.at(-1)?.[0]).toMatchObject({
    "surf.error": "TypeError",
    "error.type": "TypeError",
    "surf.outcome": "failed",
    "surf.duration_ms": expect.any(Number),
  });
  expect(JSON.stringify(harness.setAttributes.mock.calls.at(-1))).not.toContain(mark);
});
