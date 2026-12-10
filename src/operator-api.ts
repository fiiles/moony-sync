// The operator interface under /operator/v1: for scripts and companion services that manage
// people on this server. Mounted only when OPERATOR_TOKEN is set; every call needs
// `Authorization: Bearer <OPERATOR_TOKEN>`, compared in constant time and never logged. It is
// meant for the same machine or a private network; README.md says to keep it off the public proxy.

import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { publicAddress } from "./address.js";
import type { AppBindings, AppDeps, Stores } from "./app.js";
import { encodeConnectionCode } from "./connection-code.js";
import { isAccountNumber } from "./encoding.js";
import { errorResponse, json, readObject, type BodyBudget } from "./http.js";
import { MAX_OPERATOR_BODY_BYTES, OPERATOR_CALLS_PER_MINUTE, OPERATOR_FAILURES_PER_MINUTE } from "./limits.js";
import { normalizeName, type Person } from "./people.js";
import { putPersonAccess } from "./person-access.js";
import { clientKey, fixedWindow } from "./ratelimit.js";
import { newestActivity, serverStats } from "./stats.js";

type Env = { Bindings: AppBindings };

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

/** True when the header is `Bearer <expected>`. Both sides are hashed first, so the comparison
 *  takes the same time whatever the given value's length. */
export function operatorTokenMatches(header: string | undefined, expected: string): boolean {
  const m = /^Bearer (\S+)$/.exec(header ?? "");
  return m !== null && timingSafeEqual(digest(m[1]!), digest(expected));
}

export function operatorRoutes(deps: AppDeps, stores: Stores, budget: BodyBudget, token: string): Hono<Env> {
  const r = new Hono<Env>();
  const calls = fixedWindow(OPERATOR_CALLS_PER_MINUTE, 60, deps.clock);
  const failures = fixedWindow(OPERATOR_FAILURES_PER_MINUTE, 60, deps.clock);
  const callerOf = (c: Context<Env>): string => clientKey(c.req.raw, c.env.clientAddress, deps.config.trustProxy);

  r.use("*", async (c, next) => {
    // A request that went through a proxy is not a same-machine caller: the interface is not for the internet.
    // Answered before the token is looked at, and not counted against the failure limit.
    if (c.req.header("x-forwarded-for") !== undefined || c.req.header("forwarded") !== undefined) {
      return errorResponse(404, "not_found");
    }
    const caller = callerOf(c);
    if (calls.hit(caller)) return errorResponse(429, "rate_limited");
    if (!operatorTokenMatches(c.req.header("authorization"), token)) {
      // Only failures are counted, so a stranger cannot make the right token fail.
      return failures.hit(caller) ? errorResponse(429, "rate_limited") : errorResponse(401, "unauthorized");
    }
    await next();
  });

  function view(p: Person) {
    const vaults = stores.vaults.listByAccount(p.account);
    return {
      id: p.id,
      name: p.name,
      state: p.state,
      access: p.access,
      profiles: vaults.length,
      usage: stores.usage.ofAccount(p.account),
      lastActivity: newestActivity(vaults),
      createdAt: p.createdAt,
    };
  }

  r.post("/people", async (c) => {
    const b = await readObject(c.req.raw, MAX_OPERATOR_BODY_BYTES, { budget, client: callerOf(c) });
    if (b instanceof Response) return b;
    const name = normalizeName(b.name);
    if (name === null) return errorResponse(400, "invalid_name");
    const url = publicAddress(deps.db, deps.config);
    if (url === null) return errorResponse(409, "address_not_set");
    const p = stores.people.create(name);
    return json({ id: p.id, account: p.account, connectionCode: encodeConnectionCode(url, p.account) }, 201);
  });

  // The account number is a credential: it comes in the Moony-Account header, as on the sync API,
  // never in the address (proxies and access logs keep paths).
  r.get("/people/by-account", (c) => {
    const account = c.req.header("moony-account");
    if (!isAccountNumber(account)) return errorResponse(400, "missing_account");
    const p = stores.people.byAccount(account);
    return p ? json(view(p)) : errorResponse(404, "account_not_found");
  });

  r.put("/people/:id/access", (c) =>
    putPersonAccess(stores, c.req.param("id"), c.req.raw, MAX_OPERATOR_BODY_BYTES, { budget, client: callerOf(c) }, view),
  );

  r.delete("/people/:id", (c) =>
    stores.removal.removePerson(c.req.param("id")) ? new Response(null, { status: 204 }) : errorResponse(404, "person_not_found"),
  );

  r.get("/stats", async () =>
    json({ ...serverStats(stores), bytesFree: (await deps.freeBytes()) ?? 0, version: deps.config.version }),
  );

  return r;
}
