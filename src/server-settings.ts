// Server-wide settings about people, stored in `settings`. Each has a default that keeps the
// behaviour of 1.0. The two small queries are written here instead of importing admin/auth.ts,
// because people.ts reads these settings and admin/auth.ts imports people.ts.

import type { Db } from "./db.js";
import { MAX_RETENTION_DAYS } from "./limits.js";

const RETENTION_KEY = "retention_days";

function read(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function write(db: Db, key: string, value: string | null): void {
  if (value === null) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  else {
    db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }
}

/** Days an active person's data stay readable after their validUntil, after which the daily pass
 *  removes the person; null (the default) = keep the data, readable for 30 days. */
export function retentionDays(db: Db): number | null {
  const raw = read(db, RETENTION_KEY);
  if (raw === null || !/^[0-9]{1,4}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= MAX_RETENTION_DAYS ? n : null;
}

/** Callers validate the range. */
export function setRetentionDays(db: Db, days: number | null): void {
  write(db, RETENTION_KEY, days === null ? null : String(days));
}

const SELF_DELETE_KEY = "self_delete";

/** Whether a person may delete their own account (DELETE /v1/accounts/me); off by default. */
export function selfDeleteAllowed(db: Db): boolean {
  return read(db, SELF_DELETE_KEY) === "1";
}

export function setSelfDeleteAllowed(db: Db, on: boolean): void {
  write(db, SELF_DELETE_KEY, on ? "1" : null);
}
