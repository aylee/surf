import { describe, expect, it } from "vitest";
import { captureTime, frameTime, paired, width } from "./camera";

// USGS Dream Inn c2_snap.jpg, public domain. Eight binary rows per
// character from columns 35–76, recorded Dec 27 at 5 pm PST.
// The HTTP Last-Modified time was Dec 28 at 07:13:04 UTC, six hours late.
const strip = [
  "7cc6060c3060fe00",
  "7cc6c67cc6c67c00",
  "0000000000000000",
  "7cc6c6c6c6c67c00",
  "1838781818183c00",
  "0030000000300000",
  "7cc6c6c6c6c67c00",
  "7cc6c6c6c6c67c00",
  "0030000000300000",
  "7cc6c6c6c6c67c00",
  "7cc6c6c6c6c67c00",
  "0000000000000000",
  "7cc6060c3060fe00",
  "7cc6c6c6c6c67c00",
  "7cc6060c3060fe00",
  "7cc6c0fcc6c67c00",
  "0000000000000000",
  "c6c6c6c6c6c67c00",
  "fc30303030303000",
  "7cc6c6c0c0c67c00",
  "0000000000000000",
  "0000000000000000",
  "0000000000000000",
  "0000000000000000",
  "0000000000000000",
  "fec0c0fcc0c0c000",
  "0030000000300000",
  "0000000000000000",
  "1838781818183c00",
  "fe060c1830606000",
  "7cc6c67e06c67c00",
  "7cc6c67cc6c67c00",
  "0e1e3666fe060600",
  "1838781818183c00",
  "7cc6c67e06c67c00",
  "7cc6c0fcc6c67c00",
  "7cc6c6c6c6c67c00",
  "7cc6c6c6c6c67c00",
  "0000000000001800",
  "00007cc6c0c07e00",
  "7cc6060c3060fe00",
  "0000000000001800",
];

function header(changes: Record<number, string> = {}) {
  const rgba = new Uint8ClampedArray(width * 8 * 4);
  strip.forEach((key, i) => {
    const column = 35 + i;
    const mask = changes[column] ?? key;
    for (let y = 0; y < 8; y++) {
      const row = parseInt(mask.slice(y * 2, y * 2 + 2), 16);
      for (let x = 0; x < 8; x++)
        rgba[(y * width + 8 * column + x) * 4] = row & (128 >> x) ? 220 : 32;
    }
  });
  return rgba;
}
describe("USGS Dream Inn camera clock", () => {
  const t = Date.parse("2026-12-28T01:00:00Z");
  it("pairs only the snapshot and exposure from the same capture", () => {
    const one = strip[39 - 35]!;
    expect(captureTime(header())).toBe(t);
    const second = captureTime(header({ 45: one, 72: one }));
    expect(second).toBe(t + 1000);
    expect(paired(t, second)).toBe(true);
    for (const mixed of [undefined, null, t, t + 2000, t + 1800000, t - 1800000])
      expect(paired(t, mixed)).toBe(false);
  });
  it("rejects a different camera, conflicting date or damaged watermark", () => {
    for (const col of [35, 36, 38, 41, 45, 47, 52, 53, 54, 64, 65, 72, 74, 75]) {
      expect(captureTime(header({ [col]: strip[39 - 35]! })), String(col)).toBeNull();
    }
    const blurred = header();
    blurred[4 * 63 * 8] = 119;
    expect(captureTime(blurred)).toBeNull();
    expect(captureTime(blurred.slice(8))).toBeNull();
    expect(frameTime({ naturalWidth: 1280, naturalHeight: 900 } as HTMLImageElement)).toBeNull();
  });
});
