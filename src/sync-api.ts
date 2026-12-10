// The /v1 routes of the sync protocol: accounts, vaults and pairing mailboxes.

import { Hono, type Context } from "hono";
import type { AppBindings, AppDeps, Stores } from "./app.js";
import { blobError, blobRoute, createUploadGate, type UploadGate } from "./blob-api.js";
import type { Clock } from "./clock.js";
import { createSpaceReservation, type FreeBytes, type SpaceReservation } from "./disk.js";
import {
  base64DecodedLength,
  decodeBase64,
  encodeBase64,
  isAccountNumber,
  isBlobId,
  isMailboxId,
  isOpId,
  isVaultId,
  isVaultToken,
} from "./encoding.js";
import { errorResponse, fromResult, json, readBody, readJson, type BodyBudget } from "./http.js";
import {
  DEFAULT_PULL_LIMIT,
  DEFAULT_REKEY_LIMIT,
  IDLE_BODY_SECONDS,
  MAX_OP_BYTES,
  MAX_MAILBOX_SLOT_BYTES,
  MAX_OPS_PER_PUSH,
  MAX_PULL_LIMIT,
  MAX_PUSH_BODY_BYTES,
  MAX_REKEY_BYTES,
  MAX_REKEY_LIMIT,
  MAX_SNAPSHOT_BYTES,
} from "./limits.js";
import { clientKey, tokenKey, type Limiters } from "./ratelimit.js";
import { selfDeleteAllowed } from "./server-settings.js";
import { parseEnvelope } from "./kits.js";
import { SnapshotBodyError, SnapshotIdleError } from "./snapshots.js";
import type { IncomingOp, KitUpdate } from "./vaults.js";

type Env = { Bindings: AppBindings };

export function syncRoutes(deps: AppDeps, stores: Stores, limiters: Limiters, budget: BodyBudget): Hono<Env> {
  const r = new Hono<Env>();
  const rd: RouteDeps = { stores, limiters, budget, freeBytes: deps.freeBytes, uploads: createUploadGate(), space: createSpaceReservation(), clock: deps.clock, log: deps.log };
  const callerOf = (c: Context<Env>): string =>
    clientKey(c.req.raw, c.env.clientAddress, deps.config.trustProxy);

  // Accounts are created by the operator (admin API), never by clients.
  // Still limited, so it cannot be hammered.
  r.post("/accounts", (c) => {
    if (limiters.accountLookup.hit(callerOf(c))) return errorResponse(429, "rate_limited");
    return errorResponse(403, "registration_closed");
  });

  r.all("/accounts/me/checkout", (c) => {
    if (!accountOf(c.req.raw)) return errorResponse(400, "missing_account");
    if (limiters.accountLookup.hit(callerOf(c))) return errorResponse(429, "rate_limited");
    if (c.req.method !== "POST") return errorResponse(405, "method_not_allowed");
    return errorResponse(409, "self_hosted");
  });

  /** A person deleting their own account, when the admin allows it. The account number alone is
   *  never enough: the caller must hold the current token of the person's profile. */
  function deleteOwnAccount(request: Request, account: string): Response {
    if (!selfDeleteAllowed(deps.db)) return errorResponse(403, "managed_by_operator");
    const person = stores.people.byAccount(account);
    if (!person) return errorResponse(404, "account_not_found");
    const owned = stores.vaults.listByAccount(account);
    const token = bearer(request);
    if (!token || !owned.some((v) => stores.vaults.check(v.vaultId, token, "owner").ok)) {
      return errorResponse(401, "unauthorized");
    }
    if (owned.length > 1) return errorResponse(409, "other_profiles_exist");
    stores.removal.removePerson(person.id);
    return new Response(null, { status: 204 });
  }

  r.all("/accounts/me", (c) => {
    const account = accountOf(c.req.raw);
    if (!account) return errorResponse(400, "missing_account");
    if (limiters.accountLookup.hit(callerOf(c))) return errorResponse(429, "rate_limited");
    if (c.req.method === "DELETE") return deleteOwnAccount(c.req.raw, account);
    if (c.req.method !== "GET") return errorResponse(405, "method_not_allowed");
    const paidUntil = stores.people.paidUntil(account);
    if (paidUntil === null) return errorResponse(404, "account_not_found");
    return json({
      paidUntil: paidUntil || null,
      active: paidUntil > deps.clock(),
      vaults: stores.vaults.listByAccount(account).length,
      usage: { ...stores.usage.ofAccount(account), quotaBytes: stores.people.byAccount(account)?.access.quotaBytes ?? null },
    });
  });

  r.all("/vaults/*", (c) => vaultRoute(c.req.raw, rd, callerOf(c)));

  // Pairing needs no credentials: slot contents are public keys or sealed blobs and the ID is
  // random, so it is limited per client address only.
  r.all("/pairing/*", (c) => pairingRoute(c.req.raw, stores, limiters, budget, callerOf(c)));

  return r;
}

/** Token + rekey bundle + Kit envelope (+ Kit token): two times base64 of 256 KiB is ~683 KiB,
 *  plus the JSON around it. */
const MAX_ROTATE_BODY_BYTES = 768 * 1024;
/** Kit token + envelope: base64 of 256 KiB is ~342 KiB, plus the JSON around it. */
const MAX_KIT_BODY_BYTES = 384 * 1024;
const PAIRING_PATH = /^\/v1\/pairing\/([^/]+)(?:\/([^/]+))?$/;
const VAULT_PATH = /^\/v1\/vaults\/([^/]+)(\/ops|\/snapshot|\/token|\/rekey|\/kit|\/blobs(?:\/([^/]+))?)?$/;

function bearer(request: Request): string | null {
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(h);
  return m && isVaultToken(m[1]) ? m[1] : null;
}

export function intParam(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  if (v === null || !/^[0-9]{1,15}$/.test(v)) return null;
  return Number(v);
}

function parseOps(value: unknown): IncomingOp[] | null {
  const ops = (value as { ops?: unknown } | null)?.ops;
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS_PER_PUSH) return null;
  const out: IncomingOp[] = [];
  for (const raw of ops) {
    const { id, ct } = (raw ?? {}) as { id?: unknown; ct?: unknown };
    if (!isOpId(id) || typeof ct !== "string") return null;
    if (ct.length === 0 || ct.length % 4 !== 0) return null;
    if (base64DecodedLength(ct) > MAX_OP_BYTES) return null;
    const bytes = decodeBase64(ct);
    if (!bytes || bytes.length === 0) return null;
    out.push({ id, ct: bytes });
  }
  return out;
}

export interface RouteDeps {
  stores: Stores;
  limiters: Limiters;
  budget: BodyBudget;
  freeBytes: FreeBytes;
  uploads: UploadGate;
  /** Declared bytes of uploads in flight, counted against the free-space floor. */
  space: SpaceReservation;
  clock: Clock;
  log: (line: string) => void;
}

async function vaultRoute(request: Request, rd: RouteDeps, caller: string): Promise<Response> {
  const { stores, limiters, budget } = rd;
  const url = new URL(request.url);
  const match = VAULT_PATH.exec(url.pathname);
  if (!match) {
    // Blob paths answer every error with the Moony-Error header, an unknown shape included.
    const blobShaped = /^\/v1\/vaults\/[^/]+\/blobs\//.test(url.pathname);
    return blobShaped ? blobError(404, "not_found") : errorResponse(404, "not_found");
  }
  const vaultId = match[1]!;
  const sub = match[2] ?? "";
  // Blob paths answer every error with the Moony-Error header as well.
  const isBlob = sub.startsWith("/blobs");
  const err = isBlob ? blobError : errorResponse;
  if (!isVaultId(vaultId)) return err(400, "invalid_vault_id");
  // The blob segment is judged before any limiter, token check or file-system call.
  if (isBlob && match[3] !== undefined && !isBlobId(match[3])) return blobError(400, "invalid_blob_id");

  // Per client address first, so nobody can hammer random vault IDs (or guess account numbers
  // through vault creation); then per vault + token, so junk tokens cannot use up a real
  // vault's quota.
  if (limiters.vaultIp.hit(caller)) return err(429, "rate_limited");
  // Kit reads: a generous per-client backstop before the token is looked at. The tight limits
  // count failures only (below), so nobody without the Kit can make the right token fail.
  const kitRead = sub === "/kit" && request.method === "GET";
  if (kitRead && limiters.kitRead.hit(caller)) return errorResponse(429, "rate_limited");
  const token = bearer(request);
  if (!token) {
    if (kitRead && limiters.kitClientFailures.hit(caller)) return errorResponse(429, "rate_limited");
    return err(401, "unauthorized");
  }
  if (limiters.vault.hit(tokenKey(vaultId, token))) return err(429, "rate_limited");
  if (isBlob) {
    try {
      return await blobRoute(rd, request, url, vaultId, match[3] ?? null, token);
    } catch (e) {
      // Same log line as the app's error handler (no IDs, tokens or paths), but with the header.
      rd.log(`unhandled error: ${e instanceof Error ? e.name : "unknown"}`);
      return blobError(500, "internal_error");
    }
  }
  const { vaults, snapshots } = stores;
  const method = request.method;

  if (sub === "") {
    if (method === "PUT") {
      const account = request.headers.get("moony-account");
      if (!isAccountNumber(account)) return errorResponse(400, "missing_account");
      if (limiters.accountLookup.hit(caller)) return errorResponse(429, "rate_limited");
      const r = await vaults.init(vaultId, account, token);
      if (!r.ok) return errorResponse(r.status, r.error);
      return json({ created: r.created }, r.created ? 201 : 200);
    }
    if (method === "GET") {
      const r = await vaults.info(vaultId, token);
      if (!r.ok) return errorResponse(r.status, r.error);
      const { ok: _ok, ...info } = r;
      return json({
        ...info,
        attachmentBytes: stores.usage.attachmentBytesOf(vaultId),
        attachmentQuotaBytes: stores.blobs.quotaOf(vaultId),
      });
    }
    if (method === "DELETE") {
      const r = await vaults.destroy(vaultId, token);
      return r.ok ? new Response(null, { status: 204 }) : errorResponse(r.status, r.error);
    }
  }

  if (sub === "/ops") {
    if (method === "POST") {
      // The token is judged before a single body byte is read.
      const allowed = vaults.check(vaultId, token, "write");
      if (!allowed.ok) return errorResponse(allowed.status, allowed.error);
      const body = await readJson(request, MAX_PUSH_BODY_BYTES, { budget, client: caller });
      if ("error" in body) return errorResponse(body.status, body.error);
      const ops = parseOps(body.value);
      if (!ops) return errorResponse(400, "invalid_ops");
      return fromResult(await vaults.push(vaultId, token, ops));
    }
    if (method === "GET") {
      const after = intParam(url, "after") ?? 0;
      const limit = Math.min(intParam(url, "limit") ?? DEFAULT_PULL_LIMIT, MAX_PULL_LIMIT);
      if (limit < 1) return errorResponse(400, "invalid_limit");
      const r = await vaults.pull(vaultId, token, after, limit);
      if (!r.ok) return errorResponse(r.status, r.error);
      return json({
        ops: r.ops.map((o) => ({ seq: o.seq, id: o.id, ct: encodeBase64(o.ct) })),
        head: r.head,
        more: r.more,
      });
    }
  }

  if (sub === "/snapshot") {
    if (method === "PUT") {
      const seq = intParam(url, "seq");
      if (seq === null) return errorResponse(400, "invalid_seq");
      const length = Number(request.headers.get("content-length") ?? "NaN");
      if (!Number.isInteger(length) || length <= 0) return errorResponse(411, "length_required");
      if (length > MAX_SNAPSHOT_BYTES) return errorResponse(413, "snapshot_too_large");
      if (!request.body) return errorResponse(400, "empty_body");

      const auth = await vaults.authorizeSnapshot(vaultId, token, seq);
      if (!auth.ok) return errorResponse(auth.status, auth.error);
      const releaseSpace = rd.space.tryReserve(await rd.freeBytes(), length);
      if (!releaseSpace) return errorResponse(507, "server_full");
      try {
        // The declared length is also the cap: a body that runs past it is refused as it streams.
        let written;
        try {
          written = await snapshots.write(vaultId, seq, request.body, length, IDLE_BODY_SECONDS * 1000);
        } catch (e) {
          if (e instanceof SnapshotBodyError) return errorResponse(400, "incomplete_body");
          if (e instanceof SnapshotIdleError) return errorResponse(408, "body_timeout");
          // The vault was deleted while the body was streaming: its directory is gone.
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return errorResponse(404, "vault_not_found");
          throw e; // disk errors: 500 internal_error via the app's error handler
        }
        if (written === "too_large") return errorResponse(413, "snapshot_too_large");
        if (written.size !== length) {
          snapshots.remove(vaultId, written.file);
          return errorResponse(400, "incomplete_body");
        }
        const r = await vaults.recordSnapshot(vaultId, token, {
          file: written.file,
          seq,
          size: written.size,
        });
        if (!r.ok || r.stale) snapshots.remove(vaultId, written.file);
        if (!r.ok) return errorResponse(r.status, r.error);
        if (r.stale) return errorResponse(409, "snapshot_outdated");
        return json({ seq }, 201);
      } finally {
        releaseSpace();
      }
    }
    if (method === "GET") {
      const ref = await vaults.latestSnapshot(vaultId, token);
      if (!ref.ok) return errorResponse(ref.status, ref.error);
      const file = snapshots.open(vaultId, ref.file);
      if (!file) return errorResponse(404, "no_snapshot");
      return new Response(file.stream, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(file.size),
          "cache-control": "no-store",
          "moony-snapshot-seq": String(ref.seq),
        },
      });
    }
  }

  if (sub === "/token" && method === "POST") {
    const allowed = vaults.check(vaultId, token, "owner");
    if (!allowed.ok) return errorResponse(allowed.status, allowed.error);
    const body = await readJson(request, MAX_ROTATE_BODY_BYTES, { budget, client: caller });
    if ("error" in body) return errorResponse(body.status, body.error);
    const { token: next, rekey, kit } = (body.value ?? {}) as { token?: unknown; rekey?: unknown; kit?: unknown };
    if (!isVaultToken(next)) return errorResponse(400, "invalid_token");
    if (typeof rekey !== "string" || rekey.length === 0) return errorResponse(400, "invalid_rekey");
    // Size first, from the string alone: nothing oversized gets decoded.
    if (rekey.length % 4 !== 0) return errorResponse(400, "invalid_rekey");
    if (base64DecodedLength(rekey) > MAX_REKEY_BYTES) return errorResponse(413, "rekey_too_large");
    const bytes = decodeBase64(rekey);
    if (!bytes || bytes.length === 0) return errorResponse(400, "invalid_rekey");
    let kitUpdate: KitUpdate | undefined;
    if (kit !== undefined) {
      const parsed = parseKitUpdate(kit);
      if ("error" in parsed) return errorResponse(parsed.status, parsed.error);
      kitUpdate = parsed;
    }
    return fromResult(await vaults.rotateToken(vaultId, token, next, bytes, kitUpdate));
  }

  if (sub === "/kit") {
    if (method === "PUT") {
      // Judged by the vault token before a single body byte is read, like /token.
      const allowed = vaults.check(vaultId, token, "owner");
      if (!allowed.ok) return errorResponse(allowed.status, allowed.error);
      const body = await readJson(request, MAX_KIT_BODY_BYTES, { budget, client: caller });
      if ("error" in body) return errorResponse(body.status, body.error);
      const { token: kitToken, envelope } = (body.value ?? {}) as { token?: unknown; envelope?: unknown };
      if (!isVaultToken(kitToken)) return errorResponse(400, "invalid_kit_token");
      const sealed = parseEnvelope(envelope);
      if (sealed === "invalid") return errorResponse(400, "invalid_kit");
      if (sealed === "too_large") return errorResponse(413, "kit_too_large");
      const r = stores.kits.put(vaultId, token, kitToken, sealed);
      if (!r.ok) return errorResponse(r.status, r.error);
      return json({ created: r.created }, r.created ? 201 : 200);
    }
    if (method === "GET") {
      // The bearer is the Kit token here, checked against the Kit only.
      const r = stores.kits.read(vaultId, token);
      if (r.ok) return json({ envelope: r.envelope, since: r.since, updatedAt: r.updatedAt });
      // A replaced Kit always hears that it was replaced; it is neither counted nor hidden.
      if ("replacedAt" in r) return json({ error: r.error, replacedAt: r.replacedAt }, r.status);
      // Only failures count, per client and (for a wrong token) per vault, so whoever lacks the
      // Kit cannot lock its holder out. Both are counted before either refuses.
      if (r.status === 401 || r.status === 404) {
        const clientOver = limiters.kitClientFailures.hit(caller);
        const vaultOver = r.status === 401 && limiters.kitVaultFailures.hit(vaultId);
        if (clientOver || vaultOver) return errorResponse(429, "rate_limited");
      }
      return errorResponse(r.status, r.error);
    }
  }

  if (sub === "/rekey" && method === "GET") {
    const limit = Math.min(intParam(url, "limit") ?? DEFAULT_REKEY_LIMIT, MAX_REKEY_LIMIT);
    if (limit < 1) return errorResponse(400, "invalid_limit");
    return fromResult(await vaults.rekeys(vaultId, token, intParam(url, "after") ?? 0, limit));
  }

  return errorResponse(405, "method_not_allowed");
}

/** The `kit` of a rotation: `{envelope, token?}`. */
function parseKitUpdate(value: unknown): KitUpdate | { status: number; error: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { status: 400, error: "invalid_kit" };
  }
  const { envelope, token } = value as { envelope?: unknown; token?: unknown };
  const sealed = parseEnvelope(envelope);
  if (sealed === "invalid") return { status: 400, error: "invalid_kit" };
  if (sealed === "too_large") return { status: 413, error: "kit_too_large" };
  if (token === undefined) return { envelope: sealed };
  if (!isVaultToken(token)) return { status: 400, error: "invalid_kit_token" };
  return { envelope: sealed, token };
}

function accountOf(request: Request): string | null {
  const a = request.headers.get("moony-account");
  return isAccountNumber(a) ? a : null;
}

/** Nothing is stored for an ID until a valid first PUT, and IDs are never logged. */
async function pairingRoute(
  request: Request,
  stores: Stores,
  limiters: Limiters,
  budget: BodyBudget,
  caller: string,
): Promise<Response> {
  const match = PAIRING_PATH.exec(new URL(request.url).pathname);
  if (!match) return errorResponse(404, "not_found");
  const [, mailboxId, slotText] = match as unknown as [string, string, string | undefined];
  if (!isMailboxId(mailboxId)) return errorResponse(400, "bad_mailbox");
  if (slotText !== undefined && slotText !== "1" && slotText !== "2" && slotText !== "3") {
    return errorResponse(400, "bad_slot");
  }
  // Only well-formed requests count: junk paths cost nothing to answer and cannot use up the
  // quota of the pairing a real client is in the middle of.
  if (limiters.pairing.hit(caller)) return errorResponse(429, "rate_limited");
  const { mailboxes } = stores;
  const method = request.method;

  if (slotText === undefined) {
    if (method !== "DELETE") return errorResponse(405, "method_not_allowed");
    mailboxes.burn(mailboxId);
    return new Response(null, { status: 204 });
  }
  const slot = Number(slotText) as 1 | 2 | 3;

  if (method === "PUT") {
    const read = await readBody(request, MAX_MAILBOX_SLOT_BYTES, { budget, client: caller });
    if ("error" in read) return errorResponse(read.status, read.error);
    const body = read.bytes;
    if (body.byteLength === 0) return errorResponse(400, "empty_body");
    const r = mailboxes.put(mailboxId, slot, body, caller);
    return r.ok ? new Response(null, { status: 204 }) : errorResponse(r.status, r.error);
  }
  if (method === "GET") {
    const r = mailboxes.take(mailboxId, slot);
    if (!r.ok) return errorResponse(r.status, r.error);
    return new Response(new Uint8Array(r.data), {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(r.data.byteLength),
        "cache-control": "no-store",
      },
    });
  }
  return errorResponse(405, "method_not_allowed");
}
