// Server-wide counts for the admin overview and the operator interface: no names, IDs or account
// numbers.

import type { Stores } from "./app.js";

export interface ServerStats {
  people: number;
  profiles: number;
  /** Every stored file of every profile (not the per-person figure of src/usage.ts). */
  bytesUsed: number;
  lastActivity: number | null;
}

/** The newest lastActivity of a set of profiles; null when none has any. */
export function newestActivity(vaults: readonly { lastActivity: number | null }[]): number | null {
  let newest: number | null = null;
  for (const v of vaults) {
    if (v.lastActivity !== null && (newest === null || v.lastActivity > newest)) newest = v.lastActivity;
  }
  return newest;
}

export function serverStats(stores: Pick<Stores, "people" | "vaults">): ServerStats {
  const vaults = stores.vaults.usage();
  return {
    people: stores.people.list().length,
    profiles: vaults.length,
    bytesUsed: vaults.reduce((n, v) => n + v.bytes, 0),
    lastActivity: newestActivity(vaults),
  };
}
