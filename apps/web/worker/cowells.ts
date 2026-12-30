import { arrayBufferWithLimit } from "./ingest/raw-artifacts";

// Public-domain views linked by the USGS Pacific Coastal and Marine Science Center.
// The two files get re-published even when the camera hasn't captured a new frame.
const base = "https://cmgp-coastcam.s3-us-west-2.amazonaws.com/cameras/dreaminn/latest/";
const limit = 3 * 1024 * 1024;

export async function cowellsPhoto(path: string, get = fetch) {
  const key =
    path === "/api/cowells/snapshot" ? "snap" : path === "/api/cowells/exposure" ? "timex" : null;
  if (!key) return new Response(null, { status: 404 });
  try {
    const res = await get(base + "c2_" + key + ".jpg", {
      redirect: "manual",
      signal: AbortSignal.timeout(9000)
    });
    if (res.status !== 200 || res.headers.get("content-type") !== "image/jpeg") {
      void res.body?.cancel().catch(() => {});
      return new Response(null, { status: 502 });
    }
    const bytes = await arrayBufferWithLimit(res, limit, { bytes: 0, limitBytes: limit });
    const data = new Uint8Array(bytes);
    if (data[0] !== 255 || data[1] !== 216 || data.at(-2) !== 255 || data.at(-1) !== 217)
      return new Response(null, { status: 502 });
    return new Response(bytes, {
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "public, max-age=120, s-maxage=120, stale-while-revalidate=120",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin"
      }
    });
  } catch {
    return new Response(null, { status: 502 });
  }
}
