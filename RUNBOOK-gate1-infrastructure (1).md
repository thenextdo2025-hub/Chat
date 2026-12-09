# Gate 1 real-infrastructure runbook (M5, M6): NOT YET EXECUTED

Needs the Founder's Cloudflare account. Everything produced from this runbook is **I-class** and must be stored under `evidence/I/` separately from the S/L evidence. Local Miniflare output is never a substitute.

## A. Identity (M5)
1. Create a Cloudflare Access application for the operator Worker route; copy the team domain and AUD tag.
2. Set vars `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`; secret `PERSON_MAP` (JSON email -> `{person, role}`); secrets `FOUNDER_TOKEN`, `OPERATOR_TOKEN`, `PEPPER`, `LINK_SECRET`. Production refuses to run without Access.
3. Evidence: `GET /api/whoami` as each named human (founder, operator A, operator B, sharing one operator token) returns three different person ids; an unmapped identity gets 403; a request without the Access assertion gets 401. Record the responses and the Access policy screenshot/export.

## B. Rehearsal infrastructure (M6, steps 1-7)
1. `wrangler d1 create`, create TWO Workers KV namespaces (vault, artifacts; separate, per the Storage Decision; R2 is NOT enabled), deploy public/operator Workers with `ENVIRONMENT = "rehearsal"`.
2. `wrangler d1 migrations apply <db> --remote` (the real path; no `schema_migrations` table is created).
3. `POST /api/genesis` `{"confirm_environment":"rehearsal"}` as Founder. Expect 200, event naming schema hash and implementation.
4. Run `npm run rehearsal`-equivalent calls over HTTPS (same sequence as `scripts/rehearsal.ts`), including M2 (deploy a production-labelled Worker against the rehearsal D1: expect 409; the reverse likewise), M3 (claim -> confirm) and M4 (withdraw-erase with `ENABLED_PURPOSES=service,research` on the rehearsal Worker only).
5. `POST /api/export`.
6. Create an EMPTY D1 and TWO NEW EMPTY KV namespaces (vault, artifacts), bind the live ones as `*_SOURCE`, deploy `wrangler.restore.toml`, `GET /api/restore/status` (expect `target_is_empty`), `GET /api/erased-since?exported_at=...`, then `POST /api/restore {prefix, erased_keys}`. Expect `ok: true`, chains verified, heads equal, ledger sums match, erased data not resurrected.
7. Save every response with its SHA-256. KV: writes are confirmed only after a bounded read-back matches the SHA-256 (eventual consistency); record the restore report's `hash *` checks and the `system.restore_verified` event.

## C. Production (step 8), before the first real personal data
Repeat B with a separate production D1/KV namespaces/Workers, `ENVIRONMENT = "production"`, Access configured, `ENABLED_PURPOSES = "service"`. Do not enable research.

## Status
Steps A-C: not executed in this package. See remaining findings.
