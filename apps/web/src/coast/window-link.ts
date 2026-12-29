import { SpotIdSchema } from "@surf/contracts";
import type { SessionFilters } from "@surf/forecast-core";
import { z } from "zod";

// Shared with MCP. The URL has no defaults. A missing upper limit must
// never silently relax the search that led someone to this forecast.
export const limits = z.strictObject({
  duration: z.number().int().min(1).max(6),
  minimum: z.number().nonnegative().max(50),
  size: z.number().positive().max(60).optional(),
  wind: z.number().positive().max(100),
  gust: z.number().positive().max(150).optional(),
  direction: z.enum(["any", "offshore"]),
  surface: z.enum(["fair", "clean"]),
});
export type LinkedSession = { start: number; end: number; filters: SessionFilters };

export function inSession(session: LinkedSession | undefined, t: number) {
  return !!session && t >= session.start && t < session.end;
}

export function writeSession(query: URLSearchParams, { start, end, filters }: LinkedSession) {
  query.set("start", new Date(start).toISOString());
  query.set("end", new Date(end).toISOString());
  for (const [key, value] of Object.entries(filters)) {
    query.set(key, value === Infinity ? "none" : String(value));
  }
}

const instant = z.iso.datetime({ offset: true });
export function readSession(query: URLSearchParams, slots: number[]): LinkedSession | undefined {
  if (!query.has("start")) return;
  const keys = ["spot", "issue", "at", "start", "end", ...Object.keys(limits.shape)];
  if (
    keys.some((key) => query.getAll(key).length !== 1) ||
    ["date", "view", "interval", "compare", "swell", "outlook"].some((key) => query.getAll(key).length > 1) ||
    !SpotIdSchema.safeParse(query.get("spot")).success
  ) return;
  const time = (key: string) => {
    const value = query.get(key)!;
    return instant.safeParse(value).success ? Date.parse(value) : NaN;
  };
  const start = time("start"), end = time("end");
  if (
    !slots.includes(time("at")) || !Number.isFinite(time("issue")) ||
    !slots.includes(start) || !slots.includes(end - 3600000)
  ) return;
  const numeric = (key: string) => {
    const value = query.get(key)!;
    // Accept only canonical decimal values written by writeSession.
    if (value === "none") return undefined;
    return String(Number(value)) === value ? Number(value) : NaN;
  };
  const parsed = limits.safeParse({
    duration: numeric("duration"),
    minimum: numeric("minimum"),
    size: numeric("size"),
    wind: numeric("wind"),
    gust: numeric("gust"),
    surface: query.get("surface"),
    direction: query.get("direction"),
  });
  if (!parsed.success) return;
  const { size = Infinity, gust = Infinity, ...other } = parsed.data;
  if (size <= other.minimum || end - start < other.duration * 3600000) return;
  return { start, end, filters: { ...other, size, gust } };
}
