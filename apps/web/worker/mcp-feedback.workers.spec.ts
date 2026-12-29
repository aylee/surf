/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { type FeedbackSink, feedbackInput } from "./mcp-feedback";
import { serveSurfMcp, type McpObservation } from "./mcp";

const report = {
  what_happened: "At obsf-north I had to merge four find_windows calls for Dec 30–Jan 2. A date range would help.",
  tool_name: "find_windows", blocked: false,
};

async function submit(args: object, sink: FeedbackSink, peer: string, headers = {}) {
  const events: McpObservation[] = [];
  const read = vi.fn();
  const response = await serveSurfMcp(new Request("https://surf.example.com/api/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25", Host: "surf.example.com", "CF-Connecting-IP": peer, ...headers,
    },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "send_feedback", arguments: args } }),
  }), read, env.ASSETS, (event) => events.push(event), sink);
  const payload = await response.text();
  const line = payload.split("\n").find((s) => s.startsWith("data: {"));
  expect(read).not.toHaveBeenCalled();
  expect(events).toHaveLength(1);
  expect(JSON.stringify({ events, payload })).not.toContain(report.what_happened);
  return { response, message: JSON.parse(line?.slice(6) ?? payload), event: events[0] };
}

it("accepts a useful reproduction once, with separate feedback limits and no report in the response or routine signal", async () => {
  const sink = vi.fn(() => true);
  const peer = "192.0.2.151";
  const first = await submit(report, sink, peer);
  expect(sink).toHaveBeenCalledExactlyOnceWith(report);
  expect(first.response.headers.get("RateLimit-Limit")).toBe("2");
  expect(first.message.result.structuredContent).toEqual({ accepted: true });
  expect(first.event).toMatchObject({ tool: "send_feedback", outcome: "ok", status: 200 });
  expect((await submit({ what_happened: "Needed a weekend view", blocked: true }, sink, peer))
    .response.headers.get("RateLimit-Remaining")).toBe("0");
  expect(sink).toHaveBeenLastCalledWith({ what_happened: "Needed a weekend view", tool_name: "other", blocked: true });
  const refused = await submit(report, sink, peer);
  expect(refused.response.status).toBe(429);
  expect(refused.response.headers.get("Retry-After")).toBeTruthy();
  expect(sink).toHaveBeenCalledTimes(2);
});

it("does not submit unvalidated or cross-origin notes", async () => {
  const sink = vi.fn(() => true);
  const peer = "192.0.2.152";
  expect((await submit(report, sink, peer, { Origin: "https://other.example" })).response.status).toBe(403);
  const invalid = await submit({ ...report, conversation: "private" }, sink, peer);
  expect(invalid.event?.outcome).toBe("invalid_tool_call");
  expect(sink).not.toHaveBeenCalled();
  for (const bad of [
    { what_happened: "    " }, { what_happened: "a".repeat(999) + "  " },
    { blocked: "true" }, { tool_name: "unknown_tool" }, { tool_name: "send_feedback" },
  ]) expect(feedbackInput.safeParse({ ...report, ...bad }).success).toBe(false);
  expect(feedbackInput.safeParse({ ...report, what_happened: "a".repeat(1000) }).success).toBe(true);
});

it("refuses honestly when the trace is unavailable and never retries", async () => {
  const sink = vi.fn(() => false).mockImplementationOnce(() => { throw new Error(report.what_happened); });
  for (const n of [1, 2]) {
    const { message, event } = await submit(report, sink, "192.0.2.153");
    expect(message.result.isError).toBe(true);
    expect(message.result.structuredContent.code).toBe("feedback_unavailable");
    expect(event).toMatchObject({ outcome: "feedback_unavailable", status: 200 });
    expect(sink).toHaveBeenCalledTimes(n);
  }
});
