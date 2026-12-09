# Founder procedure: withdrawal and erasure (M4)

Deterministic, Founder-only, executed through `POST /api/parties/:id/withdraw-erase`. Operator tokens get 403. Gate 1 is service-only; production refuses any non-service purpose.

1. **Record the request.** Keep the person's own message (who, when, how). Do not paste it into the system.
2. **Map the data (read-only).** `GET /api/parties/:id/data-map` returns the party's cases, vault object keys, current consent per purpose and non-service use counts. No personal content is returned.
3. **Run it.** `POST /api/parties/:id/withdraw-erase` with `{"rationale": "<request: who/when/how, 20+ chars>", "erase": true, "refresh_exports": true}`. It: withdraws every current grant (`consent.withdrawn` events), erases personal content and anonymises the party (a Founder `party.erase` decision, R2, event `party.erased`), takes a fresh clean export and purges older exports that held the erased objects.
4. **Read the report.** It names actor, authority, party, purposes withdrawn, affected data before, deleted keys, decision id, events written, timestamps and `verification.checks`. **Done only if `verification.ok` is true.** If an old export still holds the person, ok is false and `residual_export_prefixes` lists them; re-run with `refresh_exports: true`.
5. **Verification performed by the procedure:** no current grant remains; every non-service use of each case is refused; vault objects are gone; party has no vault ref or email hash; erase decision is the Founder's and R2; `party.erased` is in history; no export holds erased objects; every hash chain verifies.
6. **Backups.** A restore from an older export suppresses erased objects when the restore is given `erased_keys` from `GET /api/erased-since?exported_at=<manifest created_at>`.

Withdrawing consent alone: `POST /api/parties/:id/consent` with `{"purpose":..., "action":"withdraw"}`. Grants are limited to `ENABLED_PURPOSES`.
