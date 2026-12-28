// The Dream Inn Argus feed republishes old files. Read the embedded UTC
// capture time, never the HTTP upload date. Each digit is eight 8-bit rows.
// Tick and filename positions belong to the USGS c2 2448×2048 layout only.
const digits = [
  "7cc6c6c6c6c67c00",
  "1838781818183c00",
  "7cc6060c3060fe00",
  "7cc6063c06c67c00",
  "0e1e3666fe060600",
  "fec0c0fc0606fc00",
  "7cc6c0fcc6c67c00",
  "fe060c1830606000",
  "7cc6c67cc6c67c00",
  "7cc6c67e06c67c00",
];
const columns = 77;
export const width = columns * 8;

export function captureTime(rgba: Uint8ClampedArray): number | null {
  if (rgba.length !== width * 8 * 4) return null;
  function glyph(column: number) {
    let key = "";
    for (let y = 0; y < 8; y++) {
      let byte = 0;
      for (let x = 0; x < 8; x++) {
        const v = rgba[(y * width + 8 * column + x) * 4]!;
        if (v > 80 && v < 175) return "?";
        byte = 2 * byte + Number(v >= 175);
      }
      key += byte.toString(16).padStart(2, "0");
    }
    return key;
  }
  const read = (column: number, count: number) => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const digit = digits.indexOf(glyph(column + i));
      if (digit < 0) return NaN;
      value = value * 10 + digit;
    }
    return value;
  };
  const u = read(63, 10) * 1000;
  const date = new Date(u);
  // Require the human-readable clock to corroborate the epoch, and c2 to
  // distinguish Cowell's from the adjacent camera facing the Boardwalk.
  if (
    !Number.isFinite(u) ||
    date.getUTCFullYear() < 2020 ||
    glyph(74) !== "00007cc6c0c07e00" ||
    read(75, 1) !== 2 ||
    glyph(52) !== "c6c6c6c6c6c67c00" ||
    glyph(53) !== "fc30303030303000" ||
    glyph(54) !== "7cc6c6c0c0c67c00" ||
    date.getUTCFullYear() !== read(47, 4) ||
    date.getUTCDate() !== (glyph(35) === "0000000000000000" ? read(36, 1) : read(35, 2)) ||
    date.getUTCHours() !== read(38, 2) ||
    date.getUTCMinutes() !== read(41, 2) ||
    date.getUTCSeconds() !== read(44, 2)
  )
    return null;
  return u;
}

export function frameTime(photo: HTMLImageElement) {
  if (photo.naturalWidth !== 2448 || photo.naturalHeight !== 2048) return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = 8;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(photo, 0, 0);
    return captureTime(ctx.getImageData(0, 0, width, 8).data);
  } catch {
    return null;
  }
}

export function paired(snapshot: number, exposure: number | null | undefined) {
  return exposure != null && exposure === snapshot + 1000;
}
