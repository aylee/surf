// @vitest-environment jsdom
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Cam from "./Cam";
import * as clock from "./camera";

const t = Date.parse("2026-12-28T01:00:00Z");
const now = new Date(t + 7 * 3600000);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("checks again on demand, keeps overnight captures dated and never combines unmatched views", async () => {
  let exposure = t + 1000;
  let available = true;
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      async decode() {}
    },
  );
  vi.spyOn(clock, "frameTime").mockImplementation((img) =>
    img.src.endsWith("MQ==") ? t : exposure,
  );
  const load = vi.fn(async (path: string) => {
    if (!available) return new Response(null, { status: 502 });
    const body = path.endsWith("/snapshot") ? "1" : "2";
    return {
      ok: true,
      headers: new Headers({ "content-type": "image/jpeg", "last-modified": now.toUTCString() }),
      blob: async () => new Blob([body], { type: "image/jpeg" }),
    };
  });
  vi.stubGlobal("fetch", load);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(t - 2 * 60000);
  render(<Cam />);
  await screen.findByText(/No verified photo/);
  vi.setSystemTime(now);
  fireEvent.click(screen.getByRole("button", { name: "Check camera again" }));
  const divider = (await screen.findByRole("slider")) as HTMLInputElement;
  expect(screen.getByText(/Dec 27, 2026.*5:00 PM PST/).getAttribute("datetime")).toBe(
    "2026-12-28T01:00:00.000Z",
  );
  expect(divider.value).toBe("50");
  fireEvent.click(screen.getByText("Snapshot"));
  expect(divider.value).toBe("100");
  exposure = t - 1799000;
  const refresh = screen.getByRole("button", { name: "Check camera again" });
  fireEvent.click(refresh);
  expect(await screen.findByText(/snapshot only/)).toBeDefined();
  expect(screen.queryByRole("slider")).toBeNull();
  expect(screen.queryByAltText(/Ten-minute exposure/)).toBeNull();
  available = false;
  fireEvent.click(refresh);
  expect(await screen.findByText(/No verified photo/)).toBeDefined();
  expect(screen.queryByAltText(/USGS snapshot/)).toBeNull();
  expect(load).toHaveBeenCalledTimes(8);
  expect(load).toHaveBeenCalledWith(
    "/api/cowells/snapshot",
    expect.objectContaining({ cache: "no-store" }),
  );
});
