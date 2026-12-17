// What a person and a profile store on the server, in the figures devices see: attachments (the
// blob sizes) and data (the op charge plus the newest snapshot of each profile). Reads only.

import type { Db } from "./db.js";

export interface StoredBytes {
  usedBytes: number;
  attachmentBytes: number;
  dataBytes: number;
}

export interface Usage {
  /** Summed over every profile of the account; zeros for an account without profiles. */
  ofAccount(account: string): StoredBytes;
  /** The blob bytes of one profile; 0 for an unknown one. */
  attachmentBytesOf(vaultId: string): number;
}

export function createUsage(db: Db): Usage {
  const q = {
    account: db.prepare(
      `SELECT
         COALESCE(SUM(v.bytes), 0) AS ops,
         COALESCE(SUM((SELECT s.size FROM snapshots s WHERE s.vault_id = v.vault_id
                       ORDER BY s.seq DESC, s.created_at DESC, s.rowid DESC LIMIT 1)), 0) AS snapshot,
         COALESCE(SUM((SELECT SUM(b.size) FROM blobs b WHERE b.vault_id = v.vault_id)), 0) AS attachments
       FROM vaults v WHERE v.account = ?`,
    ),
    vault: db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM blobs WHERE vault_id = ?"),
  };
  return {
    ofAccount(account) {
      const r = q.account.get(account) as { ops: number; snapshot: number; attachments: number };
      const dataBytes = r.ops + r.snapshot;
      return { usedBytes: r.attachments + dataBytes, attachmentBytes: r.attachments, dataBytes };
    },
    attachmentBytesOf: (vaultId) => (q.vault.get(vaultId) as { n: number }).n,
  };
}
