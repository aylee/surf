import { describe, expect, it } from "vitest";
import { sessionDefaults } from "@surf/forecast-core";
import { hoursOf, readSelection, selectionUrl, type Selection } from "./model";
import { writeSession } from "./window-link";

const date = "2027-01-02";
const now = new Date("2026-12-29T15:15:00Z");
const start = Date.parse("2027-01-02T18:00:00Z");
const end = Date.parse("2027-01-03T01:00:00Z");
const filters = { ...sessionDefaults, minimum: 2, size: 6, wind: 12 };
const selection: Selection = {
  spot: "bolinas", view: "graph", stride: 1, date, at: start,
  issue: now.toISOString(), compare: false, session: { start, end, filters },
};

describe("Shared forecast windows", () => {
  it("round trips the Pacific range even after a user selects a different hour", () => {
    for (const f of [
      filters, sessionDefaults,
      { ...filters, duration: 6, gust: 13.9, minimum: 2.008, wind: 9.999, surface: "clean" as const },
    ]) {
      const choice = { ...selection, at: end, session: { start, end, filters: f } };
      expect(readSelection(selectionUrl(choice), now)).toMatchObject(choice);
    }
    const q = new URLSearchParams({
      spot: selection.spot, issue: selection.issue!, at: new Date(start).toISOString(),
    });
    writeSession(q, selection.session!);
    expect(readSelection("?" + q, now)).toMatchObject({ date, session: selection.session });
  });

  it("keeps old links and accepts Map as an alias", () => {
    for (const view of ["map", "atlas"])
      expect(readSelection("?view=" + view, now).view).toBe("atlas");
    expect(readSelection("?spot=bolinas&at=" + new Date(start).toISOString(), now))
      .toMatchObject({ spot: "bolinas", at: start, session: undefined, view: "table" });
  });

  it("discards partial, duplicated, expired and invalid criteria without widening them", () => {
    const url = selectionUrl(selection);
    const read = (q: URLSearchParams) => readSelection(String(q), now).session;
    for (const key of ["date", "view", "interval", "compare", "swell", "outlook"]) {
      const q = new URLSearchParams(url);
      q.append(key, "1");
      q.append(key, "0");
      expect(read(q), "duplicate " + key).toBeUndefined();
    }
    for (const key of ["spot", "issue", "at", "start", "end", ...Object.keys(filters)]) {
      const q = new URLSearchParams(url);
      q.append(key, q.get(key)!);
      expect(read(q), "duplicate " + key).toBeUndefined();
      q.delete(key);
      expect(read(q), "missing " + key).toBeUndefined();
    }
    for (const [key, value] of [
      ["start", "2027-01-02T10:00"], ["start", "2027-01-02T18:01:00Z"],
      ["end", "2027-01-02T19:00Z"], ["end", "2027-01-02T18:00Z"],
      ["end", "2027-01-03T09:00Z"], ["start", "2027-01-02T07:00Z"],
      ["issue", "2026-12-32T00:00Z"], ["at", "2027-01-02T18:20Z"],
      ["spot", "not a slug"], ["surface", "any"], ["direction", "S"],
      ["minimum", ""], ["minimum", "6"], ["minimum", "0x03"],
      ["size", "Infinity"], ["size", "61"], ["gust", "0"], ["gust", "151"],
      ["wind", "NaN"], ["wind", "none"], ["duration", "0"], ["duration", "2.5"],
    ] as const) {
      const q = new URLSearchParams(url);
      q.set(key, value);
      expect(read(q), key + "=" + value).toBeUndefined();
    }
    expect(readSelection(url, new Date(end + 86400000))).toMatchObject({
      unavailable: true, issue: undefined, session: undefined,
    });
  });

  it.each(["2026-03-08", "2026-11-01"])("uses local day boundaries on %s", (date) => {
    const slots = hoursOf(date), start = slots[1]!, end = slots[4]!;
    const at = new Date(slots[0]!);
    const session = { start, end, filters };
    const query = selectionUrl({ ...selection, date, at: start, session, issue: at.toISOString() });
    expect(readSelection(query, at).session).toEqual(session);
  });
});
