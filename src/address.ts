// The address apps use, for connection codes: the one saved in the admin's Settings, else
// PUBLIC_URL, else none.

import { getSetting } from "./admin/auth.js";
import type { Config } from "./config.js";
import { normalizeServerUrl } from "./connection-code.js";
import type { Db } from "./db.js";

export const ADDRESS_KEY = "public_url";

export function savedAddress(db: Db): string | null {
  return getSetting(db, ADDRESS_KEY);
}

export function publicAddress(db: Db, config: Pick<Config, "publicUrl">): string | null {
  return savedAddress(db) ?? (config.publicUrl !== null ? normalizeServerUrl(config.publicUrl) : null);
}
