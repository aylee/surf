/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";
import type { ForecastResponse } from "@surf/contracts";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { buildFixtureForecast } from "@surf/forecast-core/test-support";
import { coastDay, readCoast, type CoastHealth } from "./coast-read";
import { MAX_FORECAST_READ_MODEL_BYTES, persistForecastMaterialization } from "./forecast-read-model";

const hour = 3600000;
const db = env.DB;
const spotIds = ["linda-mar", "bolinas"];

afterEach(async () => {
  await db.prepare("delete from forecast_read_models where source_issue_fingerprint = 'projection-fixture'").run();
});

function publish(spotId: string, date: string | string[], issued: Date, wind: number, padding = "") {
  const fixture = buildFixtureForecast(spotId, issued);
  const hours = [date].flat().flatMap((day) => coastDay(day).hours);
  const hourly: ForecastResponse = {
    ...fixture,
    interval: "1h",
    windows: hours.map((forecastAt, i) => ({
      ...fixture.windows[i % fixture.windows.length]!, forecastAt, windSpeedKt: wind,
      ...(padding && { caveats: [padding] }),
      sourceFreshness: (["forecast_wave_nearshore", "wind"] as const).map((capability) => ({
        capability, sourceId: "test", sourceRunId: "fixture", status: "fresh",
        updatedAt: issued.toISOString(), expectedCadenceMinutes: 60, graceMinutes: 0, freshnessMinutes: 0
      }))
    }))
  };
  if (padding) {
    const bytes = new TextEncoder().encode(JSON.stringify(hourly)).length;
    expect(bytes).toBeGreaterThan(500_000);
    expect(bytes).toBeLessThan(MAX_FORECAST_READ_MODEL_BYTES);
  }
  return persistForecastMaterialization({
    db, threeHour: { ...fixture, interval: "3h" }, hourly, factBundles: [],
    sourceIssueFingerprint: "projection-fixture", materializedAt: hourly.generatedAt
  });
}

async function compare(date: string, now: Date, projectedSpots: number) {
  const { startAt, endAt } = coastDay(date);
  const reports: CoastHealth[] = [];
  const { coast } = await readCoast({ db, date, now, spotIds, observe: (report) => reports.push(report) });
  // Explicit ranges take the original SQL path used by detailed MCP reads.
  const raw = await readCoast({ db, date, now, spotIds, range: { startAt, endAt } });
  expect(coast).toEqual(raw.coast);
  expect(reports).toEqual([expect.objectContaining({ projectedSpots, alertLookupFailed: false })]);
  return { spots: coast.spots, health: reports[0]! };
}

it.each(["2027-03-14", "2027-11-07"])("keeps aligned hours through a mixed rollout on %s", async (date) => {
  const { startAt, hours } = coastDay(date);
  const now = new Date(startAt);
  for (const id of spotIds) expect((await publish(id, date, now, 7)).errors).toEqual([]);
  const { spots, health } = await compare(date, now, 2);
  expect(spots[0]?.windows.map((w) => w.forecastAt)).toEqual(hours);
  expect(health).toMatchObject({ partialSpots: 0, invalidSpots: 0, missingSpots: 0, alertFailures: 2 });
  expect((await compare(date, new Date(+now + 3 * hour), 2)).health.partialSpots).toBe(2);

  // Equal and older attempts must not replace either the active forecast or its day.
  for (const issue of [now, new Date(+now - hour)]) {
    expect((await publish("bolinas", date, issue, 20)).rowsWritten).toBe(0);
    expect((await compare(date, now, 2)).spots[1]?.windows[0]?.windSpeedKt).toBe(7);
  }
  const newer = new Date(+now + hour);
  expect((await publish("bolinas", date, newer, 8)).forecastRowsWritten).toBe(2);
  expect((await compare(date, newer, 2)).spots[1]?.windows[0]?.windSpeedKt).toBe(8);

  // A document correction with unchanged generation metadata invalidates the projection.
  await db.prepare(`update forecast_read_models set forecast_json =
    json_set(forecast_json, '$.windows[0].windSpeedKt', 9) where interval='1h' and spot_id='bolinas'`).run();
  expect((await compare(date, newer, 1)).spots[1]?.windows[0]?.windSpeedKt).toBe(9);
  await db.prepare("update forecast_read_models set forecast_json = '{' where interval='1h' and spot_id='bolinas'").run();
  expect((await compare(date, newer, 1)).health.invalidSpots).toBe(1);
  await db.prepare("delete from forecast_read_models where interval='1h' and spot_id='linda-mar'").run();
  expect((await compare(date, newer, 0)).health.missingSpots).toBe(1);
  // Only the invalidated row remains until the next publication. It never
  // matches the index, and removing the parent also removes its derived rows.
  expect(await db.prepare("select spot_id from coast_days").all().then(r => r.results))
    .toEqual([{ spot_id: "bolinas" }]);
  await db.prepare("delete from forecast_read_models where interval='1h' and spot_id='bolinas'").run();
  expect(await db.prepare("select count(*) as n from coast_days").first("n")).toBe(0);
});

it("preserves the original number at a strict filter boundary on both read paths", async () => {
  const date = "2027-01-02", wind = 11.999999999999998;
  const now = new Date(coastDay(date).startAt);
  expect((await publish("bolinas", date, now, wind)).errors).toEqual([]);
  const { spots } = await compare(date, now, 1);
  expect(spots[1]?.windows[0]?.windSpeedKt).toBe(wind);
  expect(spots[1]?.windows[0]?.windSpeedKt).toBeLessThan(12);
});

it("retires days outside the new horizon without giving a late job the power to evict them", async () => {
  const first = "2027-12-30", second = "2027-12-31";
  const now = new Date(coastDay(first).startAt);
  const newer = new Date(+now + hour);
  expect((await publish("bolinas", [first, second], now, 7)).errors).toEqual([]);
  expect((await publish("bolinas", second, newer, 11)).errors).toEqual([]);
  expect((await publish("bolinas", first, now, 21)).rowsWritten).toBe(0);
  const { results } = await db.prepare("select local_date from coast_days where spot_id = 'bolinas'").all();
  expect(results).toEqual([{ local_date: second }]);
  expect((await compare(second, newer, 1)).spots[1]?.windows[0]?.windSpeedKt).toBe(11);
  const inputs = await db.prepare("select interval from forecast_read_models where coast_input is not null").all();
  expect(inputs.results).toEqual([{ interval: "1h" }]);
});

it("rolls back the entire publication when a day insert fails", async ({ onTestFinished }) => {
  const date = "2027-12-31";
  const now = new Date(coastDay(date).startAt);
  expect((await publish("bolinas", date, now, 7)).forecastRowsWritten).toBe(2);
  await db.prepare(`create trigger reject_day before insert on coast_days
    begin select raise(abort, 'synthetic projection failure'); end`).run();
  onTestFinished(async () => { await db.prepare("drop trigger reject_day").run(); });
  const result = await publish("bolinas", date, new Date(+now + hour), 15);
  expect(result.rowsWritten).toBe(0);
  expect(result.errors.join(" ")).toContain("synthetic projection failure");
  expect((await compare(date, now, 1)).spots[1]?.windows[0]?.windSpeedKt).toBe(7);
});

it("serves all five Pacific dates from a full coast of production-sized documents", async () => {
  const dates = [2, 3, 4, 5, 6].map((day) => "2028-01-0" + day);
  const now = new Date(coastDay(dates[0]!).startAt);
  const ids = NORCAL_SPOTS.map((spot) => spot.id);
  for (const spot of NORCAL_SPOTS) {
    await db.prepare(`insert or ignore into spots (id, name, region, lat, lon, timezone, config_json)
      values (?, ?, 'norcal', ?, ?, ?, '{}')`)
      .bind(spot.id, spot.name, spot.lat, spot.lon, spot.timezone).run();
    // Heavy non-public fields must stay in the original model only.
    expect((await publish(spot.id, dates, now, 8, "synthetic".repeat(375))).errors).toEqual([]);
  }
  const count = await db.prepare("select count(*) as n from coast_days where samples not like '%synthetic%'").first("n");
  expect(count).toBe(dates.length * ids.length);
  for (const date of dates) {
    const reports: CoastHealth[] = [];
    const { coast } = await readCoast({ db, date, now, spotIds: ids, observe: (r) => reports.push(r) });
    expect(reports[0]).toMatchObject({ projectedSpots: ids.length, partialSpots: 0, invalidSpots: 0 });
    expect(coast.spots.map((s) => s.spotId)).toEqual(ids);
    for (const row of coast.spots) expect(row.windows.map((w) => w.forecastAt)).toEqual(coastDay(date).hours);
  }
});
