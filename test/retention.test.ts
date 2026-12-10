import { describe, expect, it } from "vitest";
import { startHousekeeping } from "../src/housekeeping.js";
import { createRemoval } from "../src/removal.js";
import { DAY } from "../src/limits.js";
import { retentionDays, setRetentionDays } from "../src/server-settings.js";
import { addPerson, auth, b64, blobFiles, newBlobId, newToken, newVault, pull, snapshotFiles, testApp, uploadBlob, uploadSnapshot, type TestApp } from "./helpers.js";

const NONE = { validUntil: null, quotaBytes: null, maxProfiles: null };
const daily = (t: TestApp) => startHousekeeping({ log: () => {} }, t.stores);

describe("retention days setting", () => {
  it("is none by default, takes 1 to 3650, ignores a stored value it cannot read", () => {
    const t = testApp();
    expect(retentionDays(t.db)).toBeNull();
    setRetentionDays(t.db, 90);
    expect(retentionDays(t.db)).toBe(90);
    t.db.prepare("UPDATE settings SET value = 'x' WHERE key = 'retention_days'").run();
    expect(retentionDays(t.db)).toBeNull();
    setRetentionDays(t.db, 7);
    setRetentionDays(t.db, null);
    expect(retentionDays(t.db)).toBeNull();
  });
});

describe("after access ends", () => {
  it("without retention days, reads go on 30 days after validUntil and nothing is deleted", async () => {
    const t = testApp();
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    const end = t.clock.now + 10;
    t.stores.people.setAccess(p.id, { ...NONE, validUntil: end });
    expect(t.stores.people.readableUntil(p.account)).toBe(end + 30 * DAY);
    t.clock.now = end + 400 * DAY;
    daily(t).stop();
    expect(t.stores.people.get(p.id)).not.toBeNull();
    expect(t.stores.vaults.listByAccount(p.account).map((x) => x.vaultId)).toEqual([v.id]);
  });

  it("with N days, reads stay allowed N days, then the daily pass deletes the person, profiles and files", async () => {
    const t = testApp();
    setRetentionDays(t.db, 90);
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    expect((await uploadSnapshot(t, v, 0, "snap")).status).toBe(201);
    expect((await uploadBlob(t, v, newBlobId(), "blob")).status).toBe(201);
    const end = t.clock.now + DAY;
    t.stores.people.setAccess(p.id, { ...NONE, validUntil: end });
    expect(t.stores.people.readableUntil(p.account)).toBe(end + 90 * DAY);

    t.clock.now = end + 90 * DAY - 1;
    expect((await pull(t, v)).status).toBe(200);
    const hk = daily(t);
    hk.stop();
    expect(t.stores.people.get(p.id)).not.toBeNull();

    t.clock.now = end + 90 * DAY;
    expect((await pull(t, v)).status).toBe(402); // at request time, before the daily pass
    hk.runOnce();
    expect(t.stores.people.get(p.id)).toBeNull();
    expect(snapshotFiles(t, v)).toEqual([]);
    expect(blobFiles(t, v)).toEqual([]);
    const gone = await pull(t, v);
    expect([gone.status, await gone.json()]).toEqual([404, { error: "vault_not_found" }]);
    const meGone = await t.call("GET", "/v1/accounts/me", { headers: { "moony-account": p.account } });
    expect(meGone.status).toBe(404);
  });

  it("a person without validUntil, or with one still ahead, is never due", async () => {
    const t = testApp();
    setRetentionDays(t.db, 1);
    const a = addPerson(t, "A");
    const b = addPerson(t, "B");
    t.stores.people.setAccess(b.id, { ...NONE, validUntil: t.clock.now + 10 * DAY });
    t.clock.now += 5 * DAY;
    expect(t.stores.people.retentionDue()).toEqual([]);
    daily(t).stop();
    expect(t.stores.people.list().map((x) => x.id)).toEqual([a.id, b.id]);
  });

  it("a blocked person keeps today's rule: 30 days of reads, never deleted", async () => {
    const t = testApp();
    setRetentionDays(t.db, 1);
    const early = addPerson(t, "Blocked before the end");
    t.stores.people.setAccess(early.id, { ...NONE, validUntil: t.clock.now + DAY });
    const late = addPerson(t, "Blocked after the end");
    t.stores.people.setAccess(late.id, { ...NONE, validUntil: t.clock.now + 10 });
    t.stores.people.setState(early.id, "blocked");
    t.clock.now += 20;
    t.stores.people.setState(late.id, "blocked");
    expect(t.stores.people.readableUntil(late.account)).toBe(t.clock.now + 30 * DAY);
    t.clock.now += 400 * DAY;
    daily(t).stop();
    expect(t.stores.people.get(early.id)).not.toBeNull();
    expect(t.stores.people.get(late.id)).not.toBeNull();
  });

  it("the Recovery Kit read follows the same rule", async () => {
    const t = testApp();
    setRetentionDays(t.db, 5);
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    const kitToken = newToken();
    const put = await t.call("PUT", `/v1/vaults/${v.id}/kit`, {
      headers: auth(v, { "content-type": "application/json" }),
      body: JSON.stringify({ token: kitToken, envelope: b64("envelope") }),
    });
    expect(put.status).toBe(201);
    const end = t.clock.now + DAY;
    t.stores.people.setAccess(p.id, { ...NONE, validUntil: end });
    const read = () => t.call("GET", `/v1/vaults/${v.id}/kit`, { headers: { authorization: `Bearer ${kitToken}` } });
    t.clock.now = end + 5 * DAY - 1;
    expect((await read()).status).toBe(200);
    t.clock.now = end + 5 * DAY;
    expect((await read()).status).toBe(402);
  });

  it("removePerson is false for an unknown person", () => {
    expect(testApp().stores.removal.removePerson("nope")).toBe(false);
  });
});

describe("the retention pass", () => {
  it("goes on with the next person when one removal throws, and logs one line without an identifier", () => {
    const t = testApp();
    setRetentionDays(t.db, 30);
    const first = addPerson(t, "First");
    const second = addPerson(t, "Second");
    for (const p of [first, second]) t.stores.people.setAccess(p.id, { ...NONE, validUntil: t.clock.now + 1 });
    t.clock.now += 31 * DAY;
    const due = t.stores.people.retentionDue();
    expect(due).toHaveLength(2);
    const lines: string[] = [];
    let calls = 0;
    const vaults = Object.create(t.stores.vaults) as typeof t.stores.vaults;
    vaults.dropAccount = (account: string) => {
      if (++calls === 1) throw new Error("disk trouble");
      return t.stores.vaults.dropAccount(account);
    };
    createRemoval(t.db, t.stores.people, vaults, (l) => lines.push(l)).housekeep();
    expect(calls).toBe(2);
    expect(t.stores.people.retentionDue()).toEqual([due[0]]);
    expect(lines).toEqual(["housekeeping: retention failed"]);
  });
});
