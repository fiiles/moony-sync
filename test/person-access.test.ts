import { describe, expect, it } from "vitest";
import { setBlobQuotaBytes } from "../src/blobs.js";
import { DAY, OP_OVERHEAD_BYTES, SELF_HOSTED_PAID_UNTIL } from "../src/limits.js";
import { parseAccess } from "../src/people.js";
import { addPerson, auth, newBlobId, newToken, newVault, newVaultId, pull, push, testApp, uploadBlob, uploadSnapshot, type TestApp } from "./helpers.js";

const NONE = { validUntil: null, quotaBytes: null, maxProfiles: null };
const me = async (t: TestApp, account: string) =>
  (await t.call("GET", "/v1/accounts/me", { headers: { "moony-account": account } })).json() as Promise<any>;
const createVault = (t: TestApp, account: string) =>
  t.call("PUT", `/v1/vaults/${newVaultId()}`, { headers: { authorization: `Bearer ${newToken()}`, "moony-account": account } });

describe("parseAccess", () => {
  it("takes the three keys, each a value or null", () => {
    expect(parseAccess(NONE)).toEqual(NONE);
    const full = { validUntil: 1_900_000_000, quotaBytes: 0, maxProfiles: 1 };
    expect(parseAccess(full)).toEqual(full);
    const top = { validUntil: SELF_HOSTED_PAID_UNTIL, quotaBytes: 2 ** 50, maxProfiles: 100 };
    expect(parseAccess(top)).toEqual(top);
  });

  it("missing or extra keys are invalid_request, values out of range invalid_access", () => {
    for (const bad of [null, [], "x", {}, { validUntil: null, quotaBytes: null }, { ...NONE, name: "x" }]) {
      expect([bad, parseAccess(bad)]).toEqual([bad, { error: "invalid_request" }]);
    }
    for (const bad of [
      { ...NONE, validUntil: -1 },
      { ...NONE, validUntil: 1.5 },
      { ...NONE, validUntil: SELF_HOSTED_PAID_UNTIL + 1 },
      { ...NONE, quotaBytes: -1 },
      { ...NONE, quotaBytes: 2 ** 50 + 1 },
      { ...NONE, quotaBytes: "5" },
      { ...NONE, maxProfiles: 0 },
      { ...NONE, maxProfiles: 101 },
    ]) {
      expect([bad, parseAccess(bad)]).toEqual([bad, { error: "invalid_access" }]);
    }
  });
});

describe("valid until", () => {
  it("a new person has no limits; setAccess on an unknown person is 404", () => {
    const t = testApp();
    expect(addPerson(t).access).toEqual(NONE);
    expect(t.stores.people.setAccess("nope", NONE)).toEqual({ ok: false, status: 404, error: "person_not_found" });
  });

  it("paidUntil answers validUntil for an active person; writes stop there, reads go on 30 days", async () => {
    const t = testApp();
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    const end = t.clock.now + DAY;
    expect(t.stores.people.setAccess(p.id, { ...NONE, validUntil: end })).toEqual({ ok: true });
    expect(t.stores.people.get(p.id)!.access).toEqual({ ...NONE, validUntil: end });
    expect(t.stores.people.paidUntil(p.account)).toBe(end);
    expect(await me(t, p.account)).toMatchObject({ paidUntil: end, active: true });
    expect((await push(t, v, [{ id: "a", ct: btoa("x") }])).status).toBe(200);

    t.clock.now = end;
    expect(await me(t, p.account)).toMatchObject({ paidUntil: end, active: false });
    expect((await push(t, v, [{ id: "b", ct: btoa("y") }])).status).toBe(402);
    expect((await createVault(t, p.account)).status).toBe(402);
    expect((await pull(t, v)).status).toBe(200);
    t.clock.now = end + 30 * DAY;
    expect((await pull(t, v)).status).toBe(402);
  });

  it("a blocked person keeps today's rule: the block time, whatever validUntil says", () => {
    const t = testApp();
    const p = addPerson(t);
    t.stores.people.setAccess(p.id, { ...NONE, validUntil: t.clock.now - 500 });
    t.clock.now += 50;
    t.stores.people.setState(p.id, "blocked");
    expect(t.stores.people.paidUntil(p.account)).toBe(t.clock.now);
    t.stores.people.setState(p.id, "active");
    expect(t.stores.people.paidUntil(p.account)).toBe(t.clock.now - 550);
  });
});

describe("profile limit", () => {
  it("maxProfiles replaces the 5; lowering it keeps the profiles that exist", async () => {
    const t = testApp();
    const p = addPerson(t);
    t.stores.people.setAccess(p.id, { ...NONE, maxProfiles: 1 });
    const first = await newVault(t, p.account);
    const second = await createVault(t, p.account);
    expect([second.status, await second.json()]).toEqual([403, { error: "vault_limit_reached" }]);

    t.stores.people.setAccess(p.id, { ...NONE, maxProfiles: 7 });
    for (let i = 0; i < 6; i++) await newVault(t, p.account);
    expect((await createVault(t, p.account)).status).toBe(403);

    t.stores.people.setAccess(p.id, { ...NONE, maxProfiles: 2 });
    expect(t.stores.vaults.listByAccount(p.account)).toHaveLength(7);
    expect((await push(t, first, [{ id: "a", ct: btoa("x") }])).status).toBe(200);
  });
});

describe("storage limit of a person", () => {
  it("counts everything the person stores, over all profiles, when an attachment is uploaded", async () => {
    const t = testApp();
    const p = addPerson(t);
    const a = await newVault(t, p.account);
    const b = await newVault(t, p.account);
    expect((await push(t, a, [{ id: "a", ct: btoa("12345") }])).status).toBe(200);
    const data = 5 + OP_OVERHEAD_BYTES;
    t.stores.people.setAccess(p.id, { ...NONE, quotaBytes: data + 1000 });

    expect((await uploadBlob(t, a, newBlobId(), new Uint8Array(600))).status).toBe(201);
    const over = await uploadBlob(t, b, newBlobId(), new Uint8Array(401));
    expect([over.status, await over.json()]).toEqual([413, { error: "quota_exceeded" }]);
    expect(over.headers.get("moony-error")).toBe("quota_exceeded");
    expect((await uploadBlob(t, b, newBlobId(), new Uint8Array(400))).status).toBe(201);
    expect((await me(t, p.account)).usage).toEqual({
      usedBytes: data + 1000,
      attachmentBytes: 1000,
      dataBytes: data,
      quotaBytes: data + 1000,
    });
  });

  it("replaces the limit per profile while it is set; vault info then reports null", async () => {
    const t = testApp();
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    setBlobQuotaBytes(t.db, 100);
    t.stores.people.setAccess(p.id, { ...NONE, quotaBytes: 10_000 });
    expect((await uploadBlob(t, v, newBlobId(), new Uint8Array(500))).status).toBe(201);
    const info = async () => (await t.call("GET", `/v1/vaults/${v.id}`, { headers: auth(v) })).json() as Promise<any>;
    expect(await info()).toMatchObject({ attachmentBytes: 500, attachmentQuotaBytes: null });

    t.stores.people.setAccess(p.id, NONE);
    expect(await info()).toMatchObject({ attachmentBytes: 500, attachmentQuotaBytes: 100 });
    expect((await uploadBlob(t, v, newBlobId(), new Uint8Array(200))).status).toBe(413);
  });

  it("changes and snapshots are not refused by it", async () => {
    const t = testApp();
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    t.stores.people.setAccess(p.id, { ...NONE, quotaBytes: 0 });
    expect((await push(t, v, [{ id: "a", ct: btoa("12345") }])).status).toBe(200);
    expect((await uploadSnapshot(t, v, 1, "snap")).status).toBe(201);
    expect((await uploadBlob(t, v, newBlobId(), new Uint8Array(1))).status).toBe(413);
  });
});
