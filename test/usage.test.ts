import { describe, expect, it } from "vitest";
import { setBlobQuotaBytes } from "../src/blobs.js";
import { OP_OVERHEAD_BYTES } from "../src/limits.js";
import { addPerson, newBlobId, newVault, push, testApp, uploadBlob, uploadSnapshot, type TestApp } from "./helpers.js";

const me = async (t: TestApp, account: string) =>
  (await t.call("GET", "/v1/accounts/me", { headers: { "moony-account": account } })).json() as Promise<any>;
const info = async (t: TestApp, v: { id: string; token: string }) =>
  (await t.call("GET", `/v1/vaults/${v.id}`, { headers: { authorization: `Bearer ${v.token}` } })).json() as Promise<any>;

describe("usage", () => {
  it("GET /v1/server lists the usage feature", async () => {
    const t = testApp();
    const body = (await (await t.call("GET", "/v1/server")).json()) as { features: string[] };
    expect(body.features).toEqual(["blobs", "kit", "usage"]);
  });

  it("a person without profiles stores nothing", async () => {
    const t = testApp();
    const p = addPerson(t);
    expect(t.stores.usage.ofAccount(p.account)).toEqual({ usedBytes: 0, attachmentBytes: 0, dataBytes: 0 });
    expect((await me(t, p.account)).usage).toEqual({ usedBytes: 0, attachmentBytes: 0, dataBytes: 0, quotaBytes: null });
  });

  it("counts the op charge, the newest snapshot only and the attachments of every profile", async () => {
    const t = testApp();
    const p = addPerson(t);
    const a = await newVault(t, p.account);
    const b = await newVault(t, p.account);
    expect((await push(t, a, [{ id: "a1", ct: btoa("12345") }])).status).toBe(200);
    expect((await uploadSnapshot(t, a, 1, "snap-1")).status).toBe(201);
    t.clock.now += 1;
    expect((await uploadSnapshot(t, a, 1, "snap-22")).status).toBe(201);
    expect((await uploadBlob(t, b, newBlobId(), new Uint8Array(1000))).status).toBe(201);
    // Somebody else's profile never counts.
    const other = await newVault(t);
    expect((await uploadBlob(t, other, newBlobId(), new Uint8Array(50))).status).toBe(201);

    const data = 5 + OP_OVERHEAD_BYTES + 7;
    expect(t.stores.usage.ofAccount(p.account)).toEqual({ usedBytes: data + 1000, attachmentBytes: 1000, dataBytes: data });
    expect(await me(t, p.account)).toEqual({
      paidUntil: 253402300799,
      active: true,
      vaults: 2,
      usage: { usedBytes: data + 1000, attachmentBytes: 1000, dataBytes: data, quotaBytes: null },
    });
  });

  it("vault info reports the profile's attachment bytes and the limit per profile", async () => {
    const t = testApp();
    const v = await newVault(t);
    expect((await uploadBlob(t, v, newBlobId(), new Uint8Array(300))).status).toBe(201);
    expect(await info(t, v)).toMatchObject({ head: 0, attachmentBytes: 300, attachmentQuotaBytes: 10 * 1024 ** 3 });
    setBlobQuotaBytes(t.db, 5000);
    expect(await info(t, v)).toMatchObject({ attachmentBytes: 300, attachmentQuotaBytes: 5000 });
    expect(t.stores.usage.attachmentBytesOf("nope")).toBe(0);
  });
});
