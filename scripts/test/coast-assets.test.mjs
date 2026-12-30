import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { NORCAL_SPOTS } from "../../packages/forecast-core/src/spot-registry.ts";

const web = new URL("../../apps/web/", import.meta.url);
const bytes = (path) => readFile(new URL(path, web));
const json = async (path) => JSON.parse(await bytes(path));

test("every configured break has a sourced guide and a matching NOAA tile", async () => {
  const guides = await json("src/coast/breaks.json");
  const { spots, doi } = await json("public/surf/relief/metadata.json");
  const ids = NORCAL_SPOTS.map((s) => s.id).sort();
  assert.deepEqual(Object.keys(spots).sort(), ids);
  assert.deepEqual(guides.map((g) => g.id).sort(), ids);
  assert.match(doi, /10\.25921\/ds9v-ky35/);
  for (const spot of NORCAL_SPOTS) {
    const guide = guides.find((g) => g.id === spot.id);
    assert.ok(guide.story && guide.landmark && guide.sources.length > 0, spot.id);
    assert.ok(guide.shore.landmark && guide.shore.orientation, spot.id);
    for (const source of [...guide.sources, guide.shore.source]) {
      const url = new URL(source.url);
      assert.ok(source.title && url.protocol === "https:" && !url.username && !url.password);
    }
    const tile = spots[spot.id];
    assert.equal(tile.lat, spot.lat);
    assert.equal(tile.lon, spot.lon);
    assert.equal(tile.file, spot.id + ".bin");
    const grid = await bytes("public/surf/relief/" + tile.file);
    assert.equal(grid.length, 257 * 257 * 2);
    assert.equal(createHash("sha256").update(grid).digest("hex"), tile.sha256);
    assert.equal(grid.readInt16LE(66048) / 10, tile.centerM);
    assert.equal(tile.missing, 0);
    for (let i = 0; i < grid.length; i += 2) assert.notEqual(grid.readInt16LE(i), -32768);
  }
});

test("each break has a unique bundled print and a light preview", async () => {
  const guides = await json("src/coast/breaks.json");
  const names = new Set(guides.map((g) => g.print));
  assert.equal(names.size, NORCAL_SPOTS.length);
  const hashes = new Set();
  for (const name of names)
    for (const area of [name, name + "-small"]) {
      assert.match(area, /^[a-z-]+$/);
      const data = await bytes("public/surf/prints/" + area + ".webp");
      assert.ok(data.length < (area === name ? 500000 : 14000));
      const hash = createHash("sha256").update(data).digest("hex");
      assert.ok(!hashes.has(hash));
      hashes.add(hash);
      assert.equal(data.toString("ascii", 8, 12), "WEBP");
      assert.equal(data.readUInt32LE(4) + 8, data.length);
    }
});

test("seasonal power holds validated monthly cutoffs for each catalog point", async () => {
  const file = await bytes("worker/power-climate.json");
  assert.equal(createHash("sha256").update(file).digest("hex"),
    "a9c4304594f2320b3f197e8e2bd8cb698b12b689550d8f12b2a0e33b4a4d11a5");
  const table = JSON.parse(file);
  const points = NORCAL_SPOTS.flatMap((spot) => spot.sourceMap.cdipMop.modelPoint ?? []);
  assert.deepEqual(new Set(Object.keys(table)), new Set(points.map((p) => p.id)));
  for (const p of points) {
    const site = table[p.id];
    for (const key of ["lat", "lon", "waterDepthM"]) assert.equal(site[key], p[key]);
    assert.equal(site.blocks.length, 48);
    for (const { samples, limits } of site.blocks) {
      assert.ok(Number.isInteger(samples) && samples >= 4_200 && samples <= 4_650);
      assert.equal(limits.length, 100);
      assert.ok(limits.every((n, i) => Number.isFinite(n) && n > 0 && (!i || n >= limits[i - 1])));
    }
  }
  const all = Object.values(table).flatMap((p) => p.blocks);
  assert.equal(all.reduce((total, block) => total + block.samples, 0), 3_505_728);
});

test("7am history covers only exact catalog points and counts each morning once", async () => {
  const history = await json("src/coast/climate.json");
  assert.equal(history.source, "CDIP MOP alongshore hindcast");
  assert.equal(history.timeZone, "America/Los_Angeles");
  assert.equal(history.localTime, "07:00");
  assert.equal(history.startDate, "2000-01-01");
  assert.equal(history.endDate, "2024-12-31");
  assert.equal(history.sectors.join(" "), "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW");
  const refs = NORCAL_SPOTS.flatMap((spot) => spot.sourceMap.cdipMop.modelPoint ?? []);
  assert.equal(refs.length, 18);
  const ids = new Set(refs.map((point) => point.id));
  assert.deepEqual(new Set(Object.keys(history.points)), ids);
  let valid = 0;
  for (const point of refs) {
    const archived = history.points[point.id];
    assert.equal(
      archived.sourceUrl,
      "https://thredds.cdip.ucsd.edu/thredds/dodsC/cdip/model/MOP_alongshore/" +
        point.id +
        "_hindcast.nc.das",
    );
    for (const name of ["lat", "lon", "waterDepthM"]) assert.equal(archived[name], point[name]);
  }
  for (const { months } of Object.values(history.points)) {
    assert.equal(months.length, 12);
    for (const [i, m] of months.entries()) {
      assert.equal(m.month, i + 1);
      const days = Array.from({ length: 25 }, (_, year) =>
        new Date(Date.UTC(2000 + year, i + 1, 0)).getUTCDate(),
      );
      assert.equal(
        m.expected,
        days.reduce((a, b) => a + b),
      );
      assert.ok(m.n > 0 && m.n <= m.expected);
      assert.ok(
        0 <= m.hsP10M && m.hsP10M <= m.hsMedianM && m.hsMedianM <= m.hsP90M && m.hsP90M <= 20,
      );
      assert.ok(m.tpMedianS > 0 && m.tpMedianS <= 40);
      assert.ok(
        Number.isInteger(m.tpAtLeast12Count) &&
          m.tpAtLeast12Count >= 0 &&
          m.tpAtLeast12Count <= m.n,
      );
      assert.equal(m.directionFromCounts.length, 16);
      assert.ok(m.directionFromCounts.every((v) => Number.isInteger(v) && v >= 0));
      assert.equal(
        m.directionFromCounts.reduce((a, b) => a + b),
        m.n,
      );
      valid += m.n;
    }
  }
  assert.equal(valid, 146_068);
});

test("the paired archive reconstructs every monthly count and median within rounding", async () => {
  const binary = await bytes("public/surf/mornings-4c6affad.bin");
  assert.equal(
    createHash("sha256").update(binary).digest("hex"),
    "4c6affad65a979ec95e69d53cc9d98ae0d382899211d7ec61b608d3f3db81b8c",
  );
  const { points } = await json("src/coast/climate.json");
  const ids = Object.keys(points).sort();
  const start = Date.UTC(2000, 0, 1);
  const days = (Date.UTC(2025, 0, 1) - start) / 86400000;
  assert.equal(binary.length, ids.length * days * 6);
  for (const [p, id] of ids.entries()) {
    const months = Array.from({ length: 12 }, () => []);
    for (let d = 0; d < days; d++) {
      const offset = 6 * (p * days + d);
      const cm = binary.readUInt16LE(offset),
        tp = binary.readUInt16LE(offset + 2),
        from = binary.readUInt16LE(offset + 4);
      if (!cm) {
        assert.equal(tp + from, 0);
        continue;
      }
      assert.ok(cm <= 2000 && tp > 0 && tp <= 400 && from < 360);
      months[new Date(start + d * 86400000).getUTCMonth()].push(cm);
    }
    for (const [m, values] of months.entries()) {
      const { n, hsMedianM } = points[id].months[m];
      assert.equal(values.length, n);
      values.sort((a, b) => a - b);
      const midpoint = (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 200;
      assert.ok(Math.abs(midpoint - hsMedianM) <= 0.00501, id + " month " + (m + 1));
    }
  }
});
