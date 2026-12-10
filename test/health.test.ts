import { describe, expect, it } from "vitest";
import { FREE_SPACE_FLOOR_BYTES } from "../src/limits.js";
import { newVault, testApp } from "./helpers.js";

describe("/health", () => {
  it("is ok while the database answers and the floor is free, or the free space is unknown", async () => {
    const t = testApp();
    for (const free of [2 ** 40, FREE_SPACE_FLOOR_BYTES, null]) {
      t.disk.free = free;
      const r = await t.call("GET", "/health");
      expect([free, r.status, await r.json()]).toEqual([free, 200, { ok: true }]);
    }
  });

  it("answers 503 space when less than the floor is free", async () => {
    const t = testApp();
    t.disk.free = FREE_SPACE_FLOOR_BYTES - 1;
    const r = await t.call("GET", "/health");
    expect([r.status, await r.json()]).toEqual([503, { ok: false, failed: ["space"] }]);
  });

  it("answers 503 database when the database does not answer", async () => {
    const t = testApp();
    t.db.close();
    t.disk.free = 0;
    const r = await t.call("GET", "/health");
    expect([r.status, await r.json()]).toEqual([503, { ok: false, failed: ["database", "space"] }]);
  });

  it("writes nothing identifying to the log when the check fails", async () => {
    const t = testApp();
    const vault = await newVault(t);
    t.db.close();
    t.disk.free = 0;
    const r = await t.call("GET", "/health", { clientAddress: "192.0.2.7" });
    expect(r.status).toBe(503);
    expect(t.logs.filter((l) => l.startsWith("unhandled error"))).toEqual([]);
    const written = t.logs.join("\n");
    for (const secret of [t.dataDir, vault.account, vault.id, vault.token, "192.0.2.7"]) {
      expect(written).not.toContain(secret);
    }
  });
});
