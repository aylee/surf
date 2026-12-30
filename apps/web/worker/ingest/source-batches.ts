import type { SpotId } from "@surf/contracts";
import { isNorcalSpotId } from "@surf/forecast-core";

export const SOURCE_BATCH_SCHEMA_VERSION = 1 as const;
export const SOURCE_BATCH_MAX_SPOTS = 4;

export type ConfiguredSourceBatch = Readonly<{
  batchKey: string;
  spotIds: readonly SpotId[];
}>;

export function canonicalSourceBatchSpotIds(values: readonly string[]): SpotId[] {
  if (values.length < 1 || values.length > SOURCE_BATCH_MAX_SPOTS) {
    throw new Error(
      `Source batch must contain from 1 through ${SOURCE_BATCH_MAX_SPOTS} configured spots`
    );
  }

  const spotIds: SpotId[] = [];
  for (const value of values) {
    if (!isNorcalSpotId(value)) {
      throw new Error(`Source batch contains an unknown NorCal spot: ${value}`);
    }
    spotIds.push(value);
  }
  if (new Set(spotIds).size !== spotIds.length) {
    throw new Error("Source batch spot IDs must be unique");
  }
  return [...spotIds].sort();
}

export function sourceBatchKey(values: readonly string[]): string {
  return `spots.${canonicalSourceBatchSpotIds(values).join(".")}`;
}

export function sourceBatchRunSuffix(ingestId: string, batchKey: string): string {
  return `${ingestId}.${batchKey}`;
}

// Inflight Queue messages require an exact batch match. Append new groups
// without moving existing spots between groups.
const batchMembership = [
  ["obsf-north", "obsf-central", "obsf-south", "linda-mar"],
  ["stinson", "bolinas", "rodeo-beach", "steamer-lane"],
  ["pleasure-point", "cowells", "jacks"],
  ["montara", "poplar-beach", "pescadero"],
  ["fort-point", "rockaway", "sharp-park"],
  ["princeton-jetty", "mavericks"]
] as const;

export const NORCAL_SOURCE_BATCHES: readonly ConfiguredSourceBatch[] = Object.freeze(
  batchMembership.map((members) => {
    const spotIds = Object.freeze(canonicalSourceBatchSpotIds(members));
    return Object.freeze({ batchKey: sourceBatchKey(spotIds), spotIds });
  })
);
