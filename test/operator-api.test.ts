import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { encodeConnectionCode } from "../src/connection-code.js";
import { DAY } from "../src/limits.js";
import { startOrExit } from "../src/start.js";
import { START_TIME, addPerson, blobFiles, newBlobId, newVault, push, testApp, uploadBlob, type TestApp } from "./helpers.js";

const TOKEN = "op-token-0123456789-abcdefghijklmn"; // 34 visible characters
const WRONG = "wrong-token-wrong-token-wrong-token";
const NONE = { validUntil: null, quotaBytes: null, maxProfiles: null };
const ADDRESS = "https://sync.example.com";

function op(
  t: TestApp,
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
  extra: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extra };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return t.call(method, `/operator/v1/${path}`, { headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const json = async (r: Response) => r.json() as Promise<any>;

describe("configuration", () => {
  it("unset or empty is off; 32 to 256 visible characters are taken; anything else stops the start", () => {
    expect(loadConfig({}).operatorToken).toBeNull();
    expect(loadConfig({ OPERATOR_TOKEN: "" }).operatorToken).toBeNull();
    expect(loadConfig({ OPERATOR_TOKEN: TOKEN }).operatorToken).toBe(TOKEN);
    expect(loadConfig({ OPERATOR_TOKEN: "x".repeat(256) }).operatorToken).toHaveLength(256);
    for (const bad of ["x".repeat(31), `${"x".repeat(31)} y`, "x".repeat(257)]) {
      expect(() => loadConfig({ OPERATOR_TOKEN: bad })).toThrow("OPERATOR_TOKEN must be 32 to 256 visible characters");
    }
  });

  it("a refused start is one line that does not contain the value", () => {
    const lines: string[] = [];
    const secret = "short-secret";
    const fail = (line: string): never => {
      lines.push(line);
      throw new Error("exit");
    };
    expect(() => startOrExit({ OPERATOR_TOKEN: secret }, fail)).toThrow("exit");
    expect(lines).toEqual(["moony-sync: configuration error: OPERATOR_TOKEN must be 32 to 256 visible characters"]);
  });
});

describe("guard", () => {
  it("without OPERATOR_TOKEN every operator path is 404 not_found", async () => {
    const t = testApp();
    for (const [m, p] of [["GET", "stats"], ["POST", "people"], ["GET", "people/by-account"]] as const) {
      const r = await op(t, m, p, m === "POST" ? { name: "A" } : undefined);
      expect([m, p, r.status, await json(r)]).toEqual([m, p, 404, { error: "not_found" }]);
    }
  });

  it("a call without a token and nine with a wrong one are 401, the tenth wrong one is 429, the right token still works", async () => {
    const t = testApp({ operatorToken: TOKEN });
    const missing = await op(t, "GET", "stats", undefined, null);
    expect([missing.status, await json(missing)]).toEqual([401, { error: "unauthorized" }]);
    for (let i = 0; i < 9; i++) expect((await op(t, "GET", "stats", undefined, WRONG)).status).toBe(401);
    expect((await op(t, "GET", "stats", undefined, WRONG)).status).toBe(429);
    expect((await op(t, "GET", "stats")).status).toBe(200);
    t.clock.now += 60;
    expect((await op(t, "GET", "stats", undefined, WRONG)).status).toBe(401);
  });

  it("every route refuses a missing or a wrong token with 401 and changes nothing", async () => {
    const t = testApp({ operatorToken: TOKEN, publicUrl: ADDRESS });
    const p = addPerson(t, "Ana");
    const v = await newVault(t, p.account);
    expect((await uploadBlob(t, v, newBlobId(), "blob")).status).toBe(201);
    const access = { validUntil: START_TIME + DAY, quotaBytes: 1000, maxProfiles: 2 };
    const routes: [string, string, unknown, Record<string, string>][] = [
      ["POST", "people", { name: "Bo" }, {}],
      ["GET", "people/by-account", undefined, { "moony-account": p.account }],
      ["PUT", `people/${p.id}/access`, access, {}],
      ["DELETE", `people/${p.id}`, undefined, {}],
      ["GET", "stats", undefined, {}],
    ];
    for (const [m, path, body, extra] of routes) {
      for (const token of [null, WRONG]) {
        const r = await op(t, m, path, body, token, extra);
        expect([m, path, token === null, r.status, await json(r)]).toEqual([m, path, token === null, 401, { error: "unauthorized" }]);
      }
      t.clock.now += 60; // a new minute: the failure limit never interferes
    }
    expect(t.stores.people.list().map((x) => x.name)).toEqual(["Ana"]);
    expect(t.stores.people.get(p.id)!.access).toEqual(NONE);
    expect(blobFiles(t, v)).toHaveLength(1);
  });

  it("an unknown path with the right token is 404 not_found", async () => {
    const t = testApp({ operatorToken: TOKEN });
    const r = await op(t, "GET", "nope");
    expect([r.status, await json(r)]).toEqual([404, { error: "not_found" }]);
  });

  it("never logs the token and does not raise the proxy warning for direct calls", async () => {
    const t = testApp({ operatorToken: TOKEN, trustProxy: true });
    await op(t, "GET", "stats");
    await op(t, "GET", "stats", undefined, WRONG);
    expect(t.logs.join("\n")).not.toContain(TOKEN);
    expect(t.logs.join("\n")).not.toContain(WRONG);
    expect(t.logs.some((l) => l.startsWith("proxy:"))).toBe(false);
  });
});

describe("requests that came through a proxy", () => {
  it("with X-Forwarded-For or Forwarded are 404 not_found even with the right token, and are not counted as failures", async () => {
    const t = testApp({ operatorToken: TOKEN });
    for (const h of <Record<string, string>[]>[{ "x-forwarded-for": "203.0.113.9" }, { forwarded: "for=203.0.113.9" }]) {
      for (let i = 0; i < 30; i++) {
        const r = await op(t, "GET", "stats", undefined, TOKEN, h);
        expect([r.status, await json(r)]).toEqual([404, { error: "not_found" }]);
      }
      const wrong = await op(t, "GET", "stats", undefined, WRONG, h);
      expect(wrong.status).toBe(404);
    }
    expect((await op(t, "GET", "stats")).status).toBe(200);
  });
});

describe("people", () => {
  it("POST people creates a person and answers the account and the connection code", async () => {
    const t = testApp({ operatorToken: TOKEN, publicUrl: ADDRESS });
    const r = await op(t, "POST", "people", { name: "  Ana  " });
    expect(r.status).toBe(201);
    const b = await json(r);
    const p = t.stores.people.get(b.id)!;
    expect(b).toEqual({ id: p.id, account: p.account, connectionCode: encodeConnectionCode(ADDRESS, p.account) });
    expect(p.name).toBe("Ana");
    for (const bad of [{}, { name: "" }, { name: "x".repeat(81) }, { name: 3 }]) {
      const e = await op(t, "POST", "people", bad);
      expect([e.status, await json(e)]).toEqual([400, { error: "invalid_name" }]);
    }
    const arr = await op(t, "POST", "people", []);
    expect([arr.status, await json(arr)]).toEqual([400, { error: "invalid_request" }]);
  });

  it("POST people without an address is 409 address_not_set", async () => {
    const t = testApp({ operatorToken: TOKEN });
    const r = await op(t, "POST", "people", { name: "Ana" });
    expect([r.status, await json(r)]).toEqual([409, { error: "address_not_set" }]);
  });

  it("by-account takes the account number in the Moony-Account header and answers the person view", async () => {
    const t = testApp({ operatorToken: TOKEN });
    const p = addPerson(t, "Ana");
    const v = await newVault(t, p.account);
    expect((await push(t, v, [{ id: "a", ct: btoa("12345") }])).status).toBe(200);
    const r = await op(t, "GET", "people/by-account", undefined, TOKEN, { "moony-account": p.account });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      id: p.id,
      name: "Ana",
      state: "active",
      access: NONE,
      profiles: 1,
      usage: { usedBytes: 133, attachmentBytes: 0, dataBytes: 133 },
      lastActivity: START_TIME,
      createdAt: START_TIME,
    });
    const unknown = await op(t, "GET", "people/by-account", undefined, TOKEN, { "moony-account": "1234567890123456" });
    expect([unknown.status, await json(unknown)]).toEqual([404, { error: "account_not_found" }]);
    for (const bad of [{} as Record<string, string>, { "moony-account": "abc" }, { "moony-account": "12345678901234567" }]) {
      const e = await op(t, "GET", "people/by-account", undefined, TOKEN, bad);
      expect([bad, e.status, await json(e)]).toEqual([bad, 400, { error: "missing_account" }]);
    }
    // The account number never goes into the address: the old path shape is unknown.
    const pathShape = await op(t, "GET", `people/by-account/${p.account}`);
    expect([pathShape.status, await json(pathShape)]).toEqual([404, { error: "not_found" }]);
  });

  it("PUT access sets all three and answers the view; bad bodies are 400, unknown people 404", async () => {
    const t = testApp({ operatorToken: TOKEN });
    const p = addPerson(t, "Ana");
    const access = { validUntil: START_TIME + DAY, quotaBytes: 1000, maxProfiles: 2 };
    const r = await op(t, "PUT", `people/${p.id}/access`, access);
    expect(r.status).toBe(200);
    expect((await json(r)).access).toEqual(access);
    expect(t.stores.people.paidUntil(p.account)).toBe(START_TIME + DAY);
    const partial = await op(t, "PUT", `people/${p.id}/access`, { validUntil: null });
    expect([partial.status, await json(partial)]).toEqual([400, { error: "invalid_request" }]);
    const range = await op(t, "PUT", `people/${p.id}/access`, { ...NONE, maxProfiles: 0 });
    expect([range.status, await json(range)]).toEqual([400, { error: "invalid_access" }]);
    const unknown = await op(t, "PUT", "people/nope/access", NONE);
    expect([unknown.status, await json(unknown)]).toEqual([404, { error: "person_not_found" }]);
  });

  it("DELETE removes the person, the profiles and the files", async () => {
    const t = testApp({ operatorToken: TOKEN });
    const p = addPerson(t, "Ana");
    const v = await newVault(t, p.account);
    expect((await uploadBlob(t, v, newBlobId(), "blob")).status).toBe(201);
    expect((await op(t, "DELETE", `people/${p.id}`)).status).toBe(204);
    expect(t.stores.people.get(p.id)).toBeNull();
    expect(blobFiles(t, v)).toEqual([]);
    const again = await op(t, "DELETE", `people/${p.id}`);
    expect([again.status, await json(again)]).toEqual([404, { error: "person_not_found" }]);
  });

  it("stats counts people, profiles and bytes and names nobody", async () => {
    const t = testApp({ operatorToken: TOKEN });
    const p = addPerson(t, "Ana");
    addPerson(t, "Bo");
    const v = await newVault(t, p.account);
    expect((await push(t, v, [{ id: "a", ct: btoa("12345") }])).status).toBe(200);
    expect(await json(await op(t, "GET", "stats"))).toEqual({
      people: 2,
      profiles: 1,
      bytesUsed: 133,
      bytesFree: 2 ** 40,
      lastActivity: START_TIME,
      version: "1.0.0",
    });
  });
});
