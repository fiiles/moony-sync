// People: the account holders of this server. The 16-digit account number is the login.
// Entitlement is decided here and only here: active → until validUntil (none = never), blocked → ended at the block.

import { randomUUID } from "node:crypto";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { randomAccountNumber } from "./encoding.js";
import { fail, type Result } from "./http.js";
import { DAY, MAX_PERSON_QUOTA_BYTES, MAX_PROFILE_LIMIT, READ_GRACE_SECONDS, SELF_HOSTED_PAID_UNTIL } from "./limits.js";
import { retentionDays } from "./server-settings.js";

export type PersonState = "active" | "blocked";

/** Limits of one person, each null = none (the server's defaults). */
export interface PersonAccess {
  /** When the person's access ends (unix seconds); null = never. */
  validUntil: number | null;
  /** A limit on everything the person stores, checked on attachment upload; null = the limit per profile. */
  quotaBytes: number | null;
  /** The most profiles the person may own; null = MAX_VAULTS_PER_ACCOUNT. */
  maxProfiles: number | null;
}

export interface Person {
  id: string;
  name: string;
  state: PersonState;
  account: string;
  createdAt: number;
  blockedAt: number | null;
  access: PersonAccess;
}

export interface People {
  /** Throws Error("invalid_name") when the name breaks the name rule; callers validate first. */
  create(name: string): Person;
  list(): Person[];
  get(id: string): Person | null;
  byAccount(account: string): Person | null;
  rename(id: string, name: string): Result;
  setState(id: string, state: PersonState): Result;
  remove(id: string): Result;
  setAccess(id: string, access: PersonAccess): Result;
  /** null = unknown account; active → validUntil, or SELF_HOSTED_PAID_UNTIL without one; blocked → the time of the block. */
  paidUntil(account: string): number | null;
  /** Until when the person's profiles may be read (reads are allowed while it is later than now):
   *  30 days after the end of access, or the retention days after validUntil for an active person
   *  when the server sets them. null = unknown account. */
  readableUntil(account: string): number | null;
  /** IDs of active people whose validUntil lies the retention days in the past; none while the
   *  server keeps data (no retention days). The daily pass removes them. */
  retentionDue(): string[];
}

/** Trimmed, 1–80 characters; null when invalid. */
export function normalizeName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const n = name.trim();
  const length = [...n].length; // code points, not UTF-16 units
  return length >= 1 && length <= 80 ? n : null;
}

/** A body with exactly validUntil, quotaBytes and maxProfiles, each a value in range or null. */
export function parseAccess(value: unknown): PersonAccess | { error: "invalid_request" | "invalid_access" } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { error: "invalid_request" };
  if (Object.keys(value).sort().join(",") !== "maxProfiles,quotaBytes,validUntil") return { error: "invalid_request" };
  const { validUntil, quotaBytes, maxProfiles } = value as Record<string, unknown>;
  const inRange = (v: unknown, min: number, max: number): v is number | null =>
    v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max);
  if (
    !inRange(validUntil, 0, SELF_HOSTED_PAID_UNTIL) ||
    !inRange(quotaBytes, 0, MAX_PERSON_QUOTA_BYTES) ||
    !inRange(maxProfiles, 1, MAX_PROFILE_LIMIT)
  ) {
    return { error: "invalid_access" };
  }
  return { validUntil, quotaBytes, maxProfiles };
}

interface Row {
  id: string;
  name: string;
  state: PersonState;
  account: string;
  created_at: number;
  blocked_at: number | null;
  valid_until: number | null;
  quota_bytes: number | null;
  max_profiles: number | null;
}

const toPerson = (r: Row): Person => ({
  id: r.id,
  name: r.name,
  state: r.state,
  account: r.account,
  createdAt: r.created_at,
  blockedAt: r.blocked_at,
  access: { validUntil: r.valid_until, quotaBytes: r.quota_bytes, maxProfiles: r.max_profiles },
});

const notFound = () => fail(404, "person_not_found");

export function createPeople(db: Db, clock: Clock): People {
  const insert = db.prepare(
    "INSERT INTO people (id, name, state, account, created_at, blocked_at) VALUES (?, ?, 'active', ?, ?, NULL)",
  );
  const selectAll = db.prepare("SELECT * FROM people ORDER BY created_at, rowid");
  const selectId = db.prepare("SELECT * FROM people WHERE id = ?");
  const selectAccount = db.prepare("SELECT * FROM people WHERE account = ?");
  const updateName = db.prepare("UPDATE people SET name = ? WHERE id = ?");
  const activate = db.prepare("UPDATE people SET state = 'active', blocked_at = NULL WHERE id = ?");
  // A repeated block keeps the first block time.
  const block = db.prepare(
    "UPDATE people SET state = 'blocked', blocked_at = COALESCE(blocked_at, ?) WHERE id = ?",
  );
  const del = db.prepare("DELETE FROM people WHERE id = ?");
  const updateAccess = db.prepare("UPDATE people SET valid_until = ?, quota_bytes = ?, max_profiles = ? WHERE id = ?");
  const selectDue = db.prepare(
    "SELECT id FROM people WHERE state = 'active' AND valid_until IS NOT NULL AND valid_until <= ? ORDER BY created_at, rowid",
  );

  return {
    create(name) {
      const clean = normalizeName(name);
      if (clean === null) throw new Error("invalid_name");
      const id = randomUUID();
      // The UNIQUE index is the real guard; a collision of two random 16-digit numbers is
      // astronomically unlikely, a few retries are plenty.
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          insert.run(id, clean, randomAccountNumber(), clock());
          return toPerson(selectId.get(id) as Row);
        } catch (e) {
          if (!(e instanceof Error) || !/UNIQUE/.test(e.message)) throw e;
        }
      }
      throw new Error("account_number_exhausted");
    },
    list: () => (selectAll.all() as Row[]).map(toPerson),
    get(id) {
      const r = selectId.get(id) as Row | undefined;
      return r ? toPerson(r) : null;
    },
    byAccount(account) {
      const r = selectAccount.get(account) as Row | undefined;
      return r ? toPerson(r) : null;
    },
    rename(id, name) {
      const clean = normalizeName(name);
      if (clean === null) return fail(400, "invalid_name");
      return updateName.run(clean, id).changes > 0 ? { ok: true } : notFound();
    },
    setState(id, state) {
      const changes =
        state === "active" ? activate.run(id).changes : block.run(clock(), id).changes;
      return changes > 0 ? { ok: true } : notFound();
    },
    remove: (id) => (del.run(id).changes > 0 ? { ok: true } : notFound()),
    setAccess: (id, a) =>
      updateAccess.run(a.validUntil, a.quotaBytes, a.maxProfiles, id).changes > 0 ? { ok: true } : notFound(),
    paidUntil(account) {
      const r = selectAccount.get(account) as Row | undefined;
      if (!r) return null;
      return r.state === "active" ? (r.valid_until ?? SELF_HOSTED_PAID_UNTIL) : (r.blocked_at ?? 0);
    },
    readableUntil(account) {
      const r = selectAccount.get(account) as Row | undefined;
      if (!r) return null;
      if (r.state === "blocked") return (r.blocked_at ?? 0) + READ_GRACE_SECONDS;
      if (r.valid_until === null) return SELF_HOSTED_PAID_UNTIL + READ_GRACE_SECONDS;
      const days = retentionDays(db);
      return r.valid_until + (days === null ? READ_GRACE_SECONDS : days * DAY);
    },
    retentionDue() {
      const days = retentionDays(db);
      if (days === null) return [];
      return (selectDue.all(clock() - days * DAY) as { id: string }[]).map((r) => r.id);
    },
  };
}
