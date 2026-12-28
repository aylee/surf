import { describe, expect, it, vi } from "vitest";
import { cowellsPhoto } from "./cowells";

const photo = new Uint8Array([255, 216, 5, 9, 255, 217]);
const headers = { "content-type": "image/jpeg" };
describe("USGS Dream Inn views", () => {
  it("only loads two public-domain pictures and preserves the originals", async () => {
    const get = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      // Build a real workerd Request so unsupported options fail even offline.
      const request = new Request(url, init);
      expect(request.redirect).toBe("manual");
      return new Response(photo, {
        headers: {
          ...headers,
          "set-cookie": "upstream=1",
          "last-modified": "Mon, 28 Dec 2026 07:13:04 GMT"
        }
      });
    });
    for (const path of [
      "/api/cowells",
      "/api/cowells/main",
      "/api/cowells/exposure?url=elsewhere",
      "/api/cowells/%73napshot"
    ]) {
      expect((await cowellsPhoto(path, get)).status).toBe(404);
    }
    expect(get).not.toHaveBeenCalled();
    for (const [name, suffix] of [
      ["snapshot", "snap"],
      ["exposure", "timex"]
    ]) {
      const res = await cowellsPhoto("/api/cowells/" + name, get);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(photo);
      expect(res.headers.get("content-type")).toBe("image/jpeg");
      expect(res.headers.has("last-modified")).toBe(false);
      expect(res.headers.has("set-cookie")).toBe(false);
      expect(get).toHaveBeenLastCalledWith(
        "https://cmgp-coastcam.s3-us-west-2.amazonaws.com/cameras/dreaminn/latest/c2_" +
          suffix +
          ".jpg",
        { redirect: "manual", signal: expect.any(AbortSignal) }
      );
    }
  });
  it("handles redirects, missing content, truncated or oversized images and timeouts", async () => {
    const responses = [
      new Response(photo, { headers, status: 301 }),
      new Response("oops", { status: 503 }),
      new Response(photo),
      new Response(photo.slice(0, 5), { headers }),
      new Response(photo, { headers: { ...headers, "content-length": "8000000" } }),
      new Response(new Uint8Array(3 * 1024 * 1024 + 1), { headers }),
      null
    ];
    for (const response of responses) {
      const res = await cowellsPhoto("/api/cowells/exposure", async () => {
        if (!response) throw Error("offline");
        return response;
      });
      expect(res.status).toBe(502);
      expect(await res.text()).toBe("");
    }
  });
});
