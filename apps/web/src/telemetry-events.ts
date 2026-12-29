import { z } from "zod";

const view = z.enum(["graph", "table", "compare", "map", "buoys", "ocean"]);
const elapsed = z.number().int().min(0).max(120_000);
const event = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("view"), view }),
  z.strictObject({ kind: z.literal("paint"), view, ms: elapsed }),
  z.strictObject({
    kind: z.literal("request"),
    route: z.enum(["coast", "catalog", "forecast", "swell", "buoys", "waves", "wind", "camera", "archive"]),
    ms: elapsed,
    status: z.union([z.literal(0), z.number().int().min(100).max(599)]),
    requestId: z.uuidv4().optional(),
  }),
  z.strictObject({ kind: z.literal("error"), reason: z.enum(["script", "promise", "timeout", "network"]) }),
]);

export const browserEvents = z.array(event).min(1).max(6);
export type BrowserEvent = z.infer<typeof event>;
export type BrowserView = z.infer<typeof view>;
export type BrowserRoute = Extract<BrowserEvent, { kind: "request" }>["route"];
