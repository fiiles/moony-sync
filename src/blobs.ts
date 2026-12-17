// Blob records: (vault, blob ID, size, upload time). The contents live in blob files; the record
// is what makes a blob exist. The file is published (renamed) inside the transaction that inserts
// the record, so a record never points at a missing file and a vault wiped meanwhile leaves nothing.

import { getSetting, setSetting } from "./admin/auth.js";
import type { BlobFiles } from "./blob-files.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { fail, type Result } from "./http.js";
import { DEFAULT_BLOB_QUOTA_BYTES, ORPHAN_SNAPSHOT_AGE_SECONDS } from "./limits.js";
import type { Usage } from "./usage.js";
import type { Vaults } from "./vaults.js";

const QUOTA_KEY = "blob_quota_bytes";

/** The per-vault blob quota in bytes: one server-wide setting; missing or unparsable → default. */
export function blobQuotaBytes(db: Db): number {
  const raw = getSetting(db, QUOTA_KEY);
  if (raw === null || !/^[0-9]+$/.test(raw)) return DEFAULT_BLOB_QUOTA_BYTES;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : DEFAULT_BLOB_QUOTA_BYTES;
}

/** Callers validate the range. */
export function setBlobQuotaBytes(db: Db, bytes: number): void {
  setSetting(db, QUOTA_KEY, String(bytes));
}

export type BlobRecord = { id: string; size: number; createdAt: number };

export interface Blobs {
  /** Before any body byte: vaults.check(write), then whether the record exists. Only an existing
   *  blob marks vault activity (the request is then answered without a commit); a new one does not. */
  check(vaultId: string, token: string, blobId: string): Result<{ exists: boolean }>;
  /** One transaction: vaults.authorize(write); record exists → { created: false } (publish NOT
   *  called); else publish() (the rename) and insert (vault_id, blob_id, size, clock()). A throw
   *  from publish rolls back and propagates. */
  commit(
    vaultId: string,
    token: string,
    blobId: string,
    size: number,
    publish: () => void,
  ): Result<{ created: boolean }>;
  /** Whether `size` more bytes fit: under the person's storage limit when set, else the vault's blob quota. */
  fits(vaultId: string, size: number): boolean;
  /** The profile's own attachment limit; null when the person's storage limit governs. */
  quotaOf(vaultId: string): number | null;
  /** vaults.authorize(read), then the record; 404 blob_not_found without one. */
  find(vaultId: string, token: string, blobId: string): Result<{ size: number; createdAt: number }>;
  /** vaults.authorize(read); blobs with id > `after` (null = from the start) in id order, at most
   *  `limit`; `more` says whether another page follows. */
  list(
    vaultId: string,
    token: string,
    after: string | null,
    limit: number,
  ): Result<{ blobs: BlobRecord[]; more: boolean }>;
  /** vaults.authorize(owner): deletes the record, then the file. Ok whether or not a record
   *  existed; a file that cannot be removed is left as an orphan for housekeeping. */
  remove(vaultId: string, token: string, blobId: string): Result;
  /** Daily, per vault: removes files without a record that are older than the orphan age (an
   *  upload whose request died) and deletes records whose file is missing, so the devices
   *  upload the blob again. Does nothing for a vault without a record. */
  housekeep(vaultId: string): void;
  /** Daily: removes blob directories of vaults with no record and no pending wipe once nothing
   *  in them is newer than the orphan age. Failures are retried by the next run. */
  sweep(): void;
}

export function createBlobs(db: Db, clock: Clock, vaults: Vaults, files: BlobFiles, usage: Usage): Blobs {
  const q = {
    one: db.prepare("SELECT size, created_at FROM blobs WHERE vault_id = ? AND blob_id = ?"),
    used: db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM blobs WHERE vault_id = ?"),
    limit: db.prepare(
      `SELECT v.account AS account, p.quota_bytes AS quota
       FROM vaults v LEFT JOIN people p ON p.account = v.account WHERE v.vault_id = ?`,
    ),
    page: db.prepare(
      "SELECT blob_id, size, created_at FROM blobs WHERE vault_id = ? AND blob_id > ? ORDER BY blob_id LIMIT ?",
    ),
    delete: db.prepare("DELETE FROM blobs WHERE vault_id = ? AND blob_id = ?"),
    ids: db.prepare("SELECT blob_id FROM blobs WHERE vault_id = ?"),
    vault: db.prepare("SELECT 1 FROM vaults WHERE vault_id = ?"),
    pendingWipe: db.prepare("SELECT 1 FROM pending_wipes WHERE vault_id = ?"),
    insert: db.prepare(
      "INSERT INTO blobs (vault_id, blob_id, size, created_at) VALUES (?, ?, ?, ?)",
    ),
  };
  const row = (vaultId: string, blobId: string) =>
    q.one.get(vaultId, blobId) as { size: number; created_at: number } | undefined;

  /** The person's storage limit when they have one (everything they store counts), else the
   *  limit per profile (this vault's blobs count). */
  const personLimit = (vaultId: string) =>
    q.limit.get(vaultId) as { account: string; quota: number | null } | undefined;
  const fits = (vaultId: string, size: number): boolean => {
    const person = personLimit(vaultId);
    if (person && person.quota !== null) return usage.ofAccount(person.account).usedBytes + size <= person.quota;
    return (q.used.get(vaultId) as { n: number }).n + size <= blobQuotaBytes(db);
  };

  const doCommit = db.transaction(
    (
      vaultId: string,
      token: string,
      blobId: string,
      size: number,
      publish: () => void,
    ): Result<{ created: boolean }> => {
      const auth = vaults.authorize(vaultId, token, "write");
      if (!auth.ok) return auth;
      if (row(vaultId, blobId)) return { ok: true, created: false };
      if (!fits(vaultId, size)) return fail(413, "quota_exceeded");
      publish();
      q.insert.run(vaultId, blobId, size, clock());
      return { ok: true, created: true };
    },
  );

  return {
    check(vaultId, token, blobId) {
      const allowed = vaults.check(vaultId, token, "write");
      if (!allowed.ok) return allowed;
      const exists = row(vaultId, blobId) !== undefined;
      // An existing blob is answered without a commit: the request still counts as activity.
      if (exists) vaults.authorize(vaultId, token, "write");
      return { ok: true, exists };
    },

    commit: (vaultId, token, blobId, size, publish) =>
      doCommit(vaultId, token, blobId, size, publish),

    fits,
    quotaOf(vaultId) {
      const person = personLimit(vaultId);
      return person && person.quota !== null ? null : blobQuotaBytes(db);
    },

    find(vaultId, token, blobId) {
      const auth = vaults.authorize(vaultId, token, "read");
      if (!auth.ok) return auth;
      const r = row(vaultId, blobId);
      return r ? { ok: true, size: r.size, createdAt: r.created_at } : fail(404, "blob_not_found");
    },

    list(vaultId, token, after, limit) {
      const auth = vaults.authorize(vaultId, token, "read");
      if (!auth.ok) return auth;
      const found = q.page.all(vaultId, after ?? "", limit + 1) as {
        blob_id: string;
        size: number;
        created_at: number;
      }[];
      const blobs = found
        .slice(0, limit)
        .map((r) => ({ id: r.blob_id, size: r.size, createdAt: r.created_at }));
      return { ok: true, blobs, more: found.length > limit };
    },

    remove(vaultId, token, blobId) {
      const auth = vaults.authorize(vaultId, token, "owner");
      if (!auth.ok) return auth;
      q.delete.run(vaultId, blobId);
      try {
        files.remove(vaultId, blobId);
      } catch {
        // The record is gone, so the blob no longer exists; housekeeping sweeps the orphan file.
      }
      return { ok: true };
    },

    housekeep(vaultId) {
      if (!q.vault.get(vaultId)) return;
      const known = new Set((q.ids.all(vaultId) as { blob_id: string }[]).map((r) => r.blob_id));
      const cutoff = clock() - ORPHAN_SNAPSHOT_AGE_SECONDS;
      for (const f of files.listFiles(vaultId)) {
        if (known.has(f.blobId) || f.mtime >= cutoff) continue;
        try {
          files.remove(vaultId, f.blobId);
        } catch {
          // Tried again on the next run.
        }
      }
      for (const blobId of known) {
        // Only a file that is really gone (ENOENT) drops its record; a transient error must not.
        if (files.missing(vaultId, blobId)) q.delete.run(vaultId, blobId);
      }
    },

    sweep() {
      const cutoff = clock() - ORPHAN_SNAPSHOT_AGE_SECONDS;
      for (const dir of files.listVaultDirs()) {
        if (dir.mtime >= cutoff || q.vault.get(dir.vaultId) || q.pendingWipe.get(dir.vaultId)) continue;
        try {
          files.removeVault(dir.vaultId);
        } catch {
          // Tried again on the next sweep.
        }
      }
    },
  };
}
