# Changelog

All notable changes to the Moony sync server are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Dependency updates: hono 4.13.28, @hono/node-server 2.2.0. The admin pages are built with
  vite 8.4.6, and the build no longer pulls in versions of css-what and domutils with known
  vulnerabilities; those were never part of the running server.

## [1.1.1] - 2026-12-22

Dependency updates only: nothing in the API, the admin or the database changes, and no setting
needs touching. It works with every Moony version that speaks protocol 3.

### Changed

- Dependency updates: hono 4.13.27, @hono/node-server 2.1.12. The admin pages are built with
  preact 11.3.0 and vite 8.4.3.

## [1.1.0] - 2026-12-17

It works with every Moony version that speaks protocol 3; apps ignore what they do not know.

### Added

- **Usage for devices** (feature `usage`): `GET /v1/accounts/me` reports what the person stores
  (attachments and data, over all their profiles) and their limit; vault info reports the
  profile's attachment bytes and the limit per profile.
- **Limits per person**: an end of access (`validUntil`), a storage limit on everything a person
  stores (checked on attachment upload) and a profile limit, each optional. Without them a person
  behaves as before. Database migration 10.
- **Retention after access ends**: a server setting that keeps a person's data readable for a set
  number of days after their `validUntil` and then deletes them in the daily pass. Off by default;
  blocking never deletes.
- **People may delete their own account** (feature `self-delete`, listed by `GET /v1/server` only
  while on): a server setting, off by default. When on, `DELETE /v1/accounts/me` with the current
  token of the person's only profile removes the person and their data; the account number alone
  never deletes.
- **Operator interface** under `/operator/v1` for scripts and companion services: add a person,
  read one by account number (in the `Moony-Account` header), set their limits, delete them, read
  the server's counts. Off unless `OPERATOR_TOKEN` is set; keep it off the public proxy.
- The admin's person page shows and edits a person's access: valid until, storage limit and
  profiles at most.
- The admin's Settings page has *Keeping data after access ends* (days, empty = keep) and
  *People may delete their own account*.

### Changed

- `GET /health` checks that the database answers and that at least 1 GiB is free on the data
  volume, and answers `503 {"ok": false, "failed": [...]}` when either fails.
- The Docker image runs on Node 26 (LTS) instead of Node 24. Running without Docker still needs
  Node 22 or newer.
- Dependency updates: hono 4.13.19, @hono/node-server 2.1.9, better-sqlite3 13.2.0.

## [1.0.0] - 2026-11-22

The first public version. It works with Moony 1.4.1 and newer.

### Added

- **One small server you run yourself**: a Node process with a SQLite database and one data
  folder, built into a Docker image from this repository, with `compose.yml`, a health check on
  `GET /health` and no outbound connections of any kind.
- **Sync API, protocol 3.** Encrypted change records and snapshots per profile; token rotation
  with rekey bundles when a device is removed (the old token then reads only the profile's info
  and the key changes, for 30 days); pairing mailboxes for adding a device; encrypted documents
  and photos with a quota per profile; and the Recovery Kit. `GET /v1/server` answers
  `protocol: 3` with the features `blobs` and `kit`. `DESIGN.md` describes the protocol, the
  limits, what the server knows, and the rules for how the protocol may change.
- **Web admin** in Czech and English: add, rename, block and delete people, show a person's
  connection code (as text and QR code), see the space used, change the address apps use and the
  space for documents and photos, and download a backup while the server runs.
- **Admin security**: password login with an optional second factor (authenticator app and
  backup codes, mandatory with `REQUIRE_2FA=1`), a one-time setup code from the log, attempt
  limits, strict cookies, an origin check and a content security policy.
  `moony-sync reset-admin` recovers a lost password and `moony-sync unlock-admin` clears a login
  lockout.
- **Reverse proxy support** with `TRUST_PROXY=1`, and a warning on the admin overview when the
  proxy setting and the way requests arrive do not match.
- **Limits and housekeeping**: rate limits per client address, a shared budget for request
  bodies, a 30-second idle timeout for uploads, a free-space floor of 1 GiB, and a daily clean-up
  that is also enforced on every request.
- **Privacy by construction**: the server stores only ciphertext and token hashes, the log never
  contains account numbers, tokens, IDs, file paths or client addresses, and the database is
  readable by the server's user only.

[Unreleased]: https://github.com/fiiles/moony-sync/compare/v1.1.1...HEAD
[1.1.1]: https://github.com/fiiles/moony-sync/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/fiiles/moony-sync/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/fiiles/moony-sync/releases/tag/v1.0.0
