import { describe, expect, it } from "vitest";
import { selfDeleteAllowed, setSelfDeleteAllowed } from "../src/server-settings.js";
import { addPerson, auth, b64, blobFiles, newBlobId, newToken, newVault, pull, testApp, uploadBlob, type TestApp, type Vault } from "./helpers.js";

const del = (t: TestApp, account: string, token?: string) =>
  t.call("DELETE", "/v1/accounts/me", {
    headers: { "moony-account": account, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
const rotate = (t: TestApp, v: Vault, next: string) =>
  t.call("POST", `/v1/vaults/${v.id}/token`, {
    headers: auth(v, { "content-type": "application/json" }),
    body: JSON.stringify({ token: next, rekey: b64("bundle") }),
  });

describe("deleting one's own account", () => {
  it("is off by default: 403 managed_by_operator even with the right token, nothing deleted", async () => {
    const t = testApp();
    expect(selfDeleteAllowed(t.db)).toBe(false);
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    const r = await del(t, p.account, v.token);
    expect([r.status, await r.json()]).toEqual([403, { error: "managed_by_operator" }]);
    expect(t.stores.people.get(p.id)).not.toBeNull();
  });

  it("when on, the current token of the only profile deletes the person, the profile and the files", async () => {
    const t = testApp();
    setSelfDeleteAllowed(t.db, true);
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    expect((await uploadBlob(t, v, newBlobId(), "blob")).status).toBe(201);
    const r = await del(t, p.account, v.token);
    expect(r.status).toBe(204);
    expect(t.stores.people.get(p.id)).toBeNull();
    expect(blobFiles(t, v)).toEqual([]);
    expect((await pull(t, v)).status).toBe(404);
    expect((await del(t, p.account, v.token)).status).toBe(404);
  });

  it("the account number alone never deletes: no token, a wrong one or a retired one is 401", async () => {
    const t = testApp();
    setSelfDeleteAllowed(t.db, true);
    const bare = addPerson(t, "No profile");
    const none = await del(t, bare.account);
    expect([none.status, await none.json()]).toEqual([401, { error: "unauthorized" }]);
    const p = addPerson(t);
    const v = await newVault(t, p.account);
    expect((await del(t, p.account)).status).toBe(401);
    expect((await del(t, p.account, newToken())).status).toBe(401);
    const next = newToken();
    expect((await rotate(t, v, next)).status).toBe(200);
    expect((await del(t, p.account, v.token)).status).toBe(401);
    expect(t.stores.people.get(p.id)).not.toBeNull();
    expect((await del(t, p.account, next)).status).toBe(204);
  });

  it("a person with more than one profile is 409 other_profiles_exist until one is deleted", async () => {
    const t = testApp();
    setSelfDeleteAllowed(t.db, true);
    const p = addPerson(t);
    const a = await newVault(t, p.account);
    const b = await newVault(t, p.account);
    const r = await del(t, p.account, a.token);
    expect([r.status, await r.json()]).toEqual([409, { error: "other_profiles_exist" }]);
    expect(t.stores.vaults.listByAccount(p.account)).toHaveLength(2);
    expect((await t.call("DELETE", `/v1/vaults/${b.id}`, { headers: auth(b) })).status).toBe(204);
    expect((await del(t, p.account, a.token)).status).toBe(204);
  });

  it("a person with two profiles and a missing or wrong token is 401, not 409", async () => {
    const t = testApp();
    setSelfDeleteAllowed(t.db, true);
    const p = addPerson(t);
    await newVault(t, p.account);
    await newVault(t, p.account);
    for (const token of [undefined, newToken()]) {
      const r = await del(t, p.account, token);
      expect([r.status, await r.json()]).toEqual([401, { error: "unauthorized" }]);
    }
    expect(t.stores.vaults.listByAccount(p.account)).toHaveLength(2);
    expect(t.stores.people.get(p.id)).not.toBeNull();
  });

  it("an unknown account is 404 account_not_found; the setting can be turned off again", async () => {
    const t = testApp();
    setSelfDeleteAllowed(t.db, true);
    const r = await del(t, "1234567890123456", newToken());
    expect([r.status, await r.json()]).toEqual([404, { error: "account_not_found" }]);
    setSelfDeleteAllowed(t.db, false);
    expect(selfDeleteAllowed(t.db)).toBe(false);
    expect((await del(t, "1234567890123456")).status).toBe(403);
  });
});

describe("the self-delete feature in GET /v1/server", () => {
  const features = async (t: TestApp) =>
    ((await (await t.call("GET", "/v1/server")).json()) as { features: string[] }).features;

  it("is listed after the fixed features only while the setting is on, read at request time", async () => {
    const t = testApp();
    expect(await features(t)).toEqual(["blobs", "kit", "usage"]);
    setSelfDeleteAllowed(t.db, true);
    expect(await features(t)).toEqual(["blobs", "kit", "usage", "self-delete"]);
    setSelfDeleteAllowed(t.db, false);
    expect(await features(t)).toEqual(["blobs", "kit", "usage"]);
  });
});
