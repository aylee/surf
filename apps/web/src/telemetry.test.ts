// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { fetchSurf, startTelemetry, trackView } from "./telemetry";

it("honors browser opt-outs, coalesces navigation and only sends bounded same-origin events", async () => {
  const requestId = "12345678-abcd-4321-9abc-123456789abc";
  const send = vi.fn(async (_input: string, _init?: RequestInit) =>
    new Response(null, { headers: { "X-Surf-Request": requestId } }));
  vi.stubGlobal("fetch", send);
  Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: true });
  startTelemetry();
  trackView("graph");
  window.dispatchEvent(new Event("pagehide"));
  expect(send).not.toHaveBeenCalled();
  Reflect.deleteProperty(navigator, "globalPrivacyControl");
  startTelemetry();
  trackView("buoys");
  trackView("buoys");
  await fetchSurf("coast", "/api/coast?synthetic-private-value");
  window.dispatchEvent(new ErrorEvent("error", { message: "synthetic-private-value" }));
  window.dispatchEvent(new Event("pagehide"));
  const [, init] = send.mock.calls[1]!;
  expect(send.mock.calls[1]?.[0]).toBe("/api/events");
  expect(init).toMatchObject({ credentials: "omit", mode: "same-origin", referrerPolicy: "origin", keepalive: true });
  expect(init?.body).not.toContain("synthetic-private-value");
  expect(JSON.parse(String(init?.body))).toEqual([
    { kind: "view", view: "buoys" },
    { kind: "request", route: "coast", status: 200, requestId, ms: expect.any(Number) },
    { kind: "error", reason: "script" },
  ]);
  send.mockRejectedValueOnce(new Error("offline"));
  trackView("graph");
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(new Event("pagehide"));
  expect(send).toHaveBeenCalledTimes(3);
  vi.unstubAllGlobals();
});
