import type { SourceCapability } from "@surf/contracts";

export type SourceFetch = typeof fetch;

export type AdapterStatus = "success" | "partial" | "failure";

export type SourceCaveat = {
  code: string;
  message: string;
};

// Every live feed. Adding one here makes the build ask for its seed row and
// its R2 expiry rule, so a new source cannot archive bodies that never expire.
export const LIVE_SOURCE_IDS = [
  "cdip:mop-forecast",
  "coops:tide-predictions",
  "ndbc:realtime2-standard-meteorological",
  "nws:mtr-grid-wave",
  "nws:point-forecast-alerts"
] as const;
export type LiveSourceId = (typeof LIVE_SOURCE_IDS)[number];

export type AdapterOutcome<Row, Metadata = Record<string, unknown>> = {
  sourceId: LiveSourceId;
  provider: string;
  capabilities: SourceCapability[];
  status: AdapterStatus;
  rows: Row[];
  caveats: SourceCaveat[];
  errors: string[];
  fetchedAt: string;
  metadata: Metadata;
};

export function combineStatus(statuses: AdapterStatus[]): AdapterStatus {
  if (statuses.length === 0) return "failure";
  if (statuses.every((status) => status === "success")) return "success";
  if (statuses.every((status) => status === "failure")) return "failure";
  return "partial";
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
