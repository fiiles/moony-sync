import { describe, expect, it } from "vitest";
import { DAY } from "../src/limits.js";
import { adminSession, setupAdmin, testApp } from "./helpers.js";

const NONE = { validUntil: null, quotaBytes: null, maxProfiles: null };
const json = async (r: Response) => r.json() as Promise<any>;

describe("admin: a person's access", () => {
  it("needs a session", async () => {
    const t = testApp();
    await setupAdmin(t);
    expect((await adminSession(t, "").call("PUT", "people/x/access", NONE)).status).toBe(401);
  });

  it("GET people/:id shows it; PUT sets all three and answers the detail", async () => {
    const t = testApp();
    const s = await setupAdmin(t);
    const p = t.stores.people.create("Anna");
    expect((await json(await s.call("GET", `people/${p.id}`))).access).toEqual(NONE);
    const access = { validUntil: t.clock.now + 30 * DAY, quotaBytes: 2 * 1024 ** 3, maxProfiles: 2 };
    const r = await s.call("PUT", `people/${p.id}/access`, access);
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ id: p.id, name: "Anna", access, vaults: [] });
    expect(t.stores.people.get(p.id)!.access).toEqual(access);
    expect((await json(await s.call("PUT", `people/${p.id}/access`, NONE))).access).toEqual(NONE);
  });

  it("refuses bad bodies and unknown people", async () => {
    const t = testApp();
    const s = await setupAdmin(t);
    const p = t.stores.people.create("Anna");
    const partial = await s.call("PUT", `people/${p.id}/access`, { validUntil: null });
    expect([partial.status, await json(partial)]).toEqual([400, { error: "invalid_request" }]);
    const range = await s.call("PUT", `people/${p.id}/access`, { ...NONE, quotaBytes: -1 });
    expect([range.status, await json(range)]).toEqual([400, { error: "invalid_access" }]);
    const unknown = await s.call("PUT", "people/nope/access", NONE);
    expect([unknown.status, await json(unknown)]).toEqual([404, { error: "person_not_found" }]);
  });
});
