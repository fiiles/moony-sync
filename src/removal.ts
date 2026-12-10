// Removing a person: their row and every vault row of their account in one transaction (from the
// commit on, the connection code answers account_not_found and every vault call vault_not_found),
// then the snapshot and blob files. A file that cannot be removed now is finished by the sweep.

import type { Db } from "./db.js";
import type { People } from "./people.js";
import type { Vaults } from "./vaults.js";

export interface Removal {
  /** False when there is no such person. */
  removePerson(id: string): boolean;
  /** Daily: removes every person whose data the server no longer keeps (people.retentionDue). */
  housekeep(): void;
}

export function createRemoval(db: Db, people: People, vaults: Vaults, log: (line: string) => void): Removal {
  const drop = db.transaction((id: string): string[] | null => {
    const p = people.get(id);
    if (!p) return null;
    people.remove(id);
    return vaults.dropAccount(p.account);
  });

  function removePerson(id: string): boolean {
    const ids = drop(id);
    if (ids === null) return false;
    vaults.finishWipes(ids);
    return true;
  }

  return {
    removePerson,
    housekeep() {
      // One person's failure must not stop the others; the line carries no identifier.
      for (const id of people.retentionDue()) {
        try {
          removePerson(id);
        } catch {
          log("housekeeping: retention failed");
        }
      }
    },
  };
}
