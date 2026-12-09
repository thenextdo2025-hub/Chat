# Canonical schema declaration

**Version:** `kernel-schema-1.1.0`
**Implementation:** `archeana-kernel-v1.1.1` (Gate 1 remediation of `archeana-kernel-v1.1.0`; the schema file is unchanged)
**Authority:** Archeana Canonical Architecture Constitution, Frozen Architecture Reference v1.0; Canonical Traceability Matrix v1.2
**Source of truth:** `migrations/0001_core.sql` (the only migration; exactly one production schema)
**SHA-256 of the source file:** `9f6b279490cbbbe0cf02cc6f4d00239c9b893feae019cf7604d99ba4f0ecdb4b`
**Machine-readable:** `schema/CANONICAL.json` (tables, views, triggers, envelope mapping)
**Test that pins it:** `tests/canonical.test.ts` recomputes the hash and fails if the file, this declaration or the genesis event disagree. `tests/gate1.test.ts` additionally fails if package version, implementation constant and this declaration disagree, and if the declared object lists differ from what the migration creates.

Genesis (Gate 1 / M1) no longer assumes any migration-bookkeeping table. It inspects the database itself for every table, view and trigger named in `CANONICAL.json`.

## Contradiction resolved

Two competing schemas existed: this migration, and an attached `main_0001_kernel.sql`. The attached file is **superseded**.
This migration was chosen because the tested kernel code, the 37 tests that existed when this choice was made (the suite has grown since; see the readiness report for the current count), the two Workers and the rehearsal all run on it.
The attached schema was never deployed. Where it had ideas this one lacked (environment, hash version, recorded time, person
identity), they were folded into this migration as v1.1.0 rather than keeping two schemas.

## Envelope mapping
The Constitution's event envelope maps to columns as listed in `CANONICAL.json`. The column `ts` is `occurred_at`. `source` is a
structured payload convention on `case.received`.

## Rules
* No production data exists until a genesis event is written by the Founder naming this version.
* Changing the schema means a new version here, a new genesis for any new database, and a recorded decision.
