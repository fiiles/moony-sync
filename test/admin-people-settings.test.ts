import { describe, expect, it } from "vitest";
import { retentionDays, selfDeleteAllowed } from "../src/server-settings.js";
import { adminSession, setupAdmin, testApp } from "./helpers.js";

const json = async (r: Response) => r.json() as Promise<any>;

describe("admin: settings about people", () => {
  it("needs a session", async () => {
    const t = testApp();
    await setupAdmin(t);
    const anon = adminSession(t, "");
    expect((await anon.call("GET", "settings/people")).status).toBe(401);
    expect((await anon.call("PUT", "settings/people", { selfDelete: true })).status).toBe(401);
  });

  it("reads the defaults and saves each setting on its own", async () => {
    const t = testApp();
    const s = await setupAdmin(t);
    expect(await json(await s.call("GET", "settings/people"))).toEqual({ retentionDays: null, selfDelete: false });
    expect(await json(await s.call("PUT", "settings/people", { retentionDays: 90 }))).toEqual({ retentionDays: 90 });
    expect(retentionDays(t.db)).toBe(90);
    expect(await json(await s.call("PUT", "settings/people", { selfDelete: true }))).toEqual({ selfDelete: true });
    expect(selfDeleteAllowed(t.db)).toBe(true);
    expect(await json(await s.call("GET", "settings/people"))).toEqual({ retentionDays: 90, selfDelete: true });
    expect(await json(await s.call("PUT", "settings/people", { retentionDays: null }))).toEqual({ retentionDays: null });
    expect(retentionDays(t.db)).toBeNull();
  });

  it("lists the self-delete feature in GET /v1/server while the setting is on", async () => {
    const t = testApp();
    const s = await setupAdmin(t);
    const features = async () =>
      ((await (await t.call("GET", "/v1/server")).json()) as { features: string[] }).features;
    expect(await features()).not.toContain("self-delete");
    await s.call("PUT", "settings/people", { selfDelete: true });
    expect(await features()).toContain("self-delete");
    await s.call("PUT", "settings/people", { selfDelete: false });
    expect(await features()).not.toContain("self-delete");
  });

  it("refuses values out of range and bodies with no, two or another key", async () => {
    const t = testApp();
    const s = await setupAdmin(t);
    for (const bad of [0, 3651, 1.5, "30", true]) {
      const r = await s.call("PUT", "settings/people", { retentionDays: bad });
      expect([bad, r.status, await json(r)]).toEqual([bad, 400, { error: "invalid_retention" }]);
    }
    for (const bad of [{}, { retentionDays: 30, selfDelete: true }, { other: 1 }, { selfDelete: "yes" }]) {
      const r = await s.call("PUT", "settings/people", bad);
      expect([bad, r.status, await json(r)]).toEqual([bad, 400, { error: "invalid_request" }]);
    }
  });
});
