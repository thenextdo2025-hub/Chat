# Archeana Kernel v1.1.1: Implementation and Readiness Report

> **Corrected for Gate 1 (V-12).** Authority: Archeana Canonical Architecture Constitution, Frozen Architecture Reference v1.0. Schema `kernel-schema-1.1.0` (unchanged). Implementation `archeana-kernel-v1.1.1` (remediation of `v1.1.0`). Current facts: **7 tables, 1 view, 24 triggers; 99 automated tests pass (59 baseline + 24 Gate 1 + 16 KV/restore-hardening); typecheck clean.** Where older text below says 20 triggers or 37 tests it is historical and superseded by this note. Legacy section numbers from the pre-freeze working draft are mapped in `docs/CONSTITUTION-REFERENCES.md`. This report does not certify Gate 1; the Authority does.

**Status in one line:** the Day-0 kernel is built, tested and rehearsed end to end. **The real first-case proof has not been done.** It needs your Cloudflare account, a real person and a real payment, none of which I have. `docs/RUNBOOK-first-case.md` is how to do it.

## 1. What was built

| Constitution requirement | Where |
|---|---|
| Event spine, per-stream hash chains, seq, uniqueness, retry | `src/kernel/events.ts`, trigger `event_chain_guard` |
| Party, Consent (purpose-explicit, append-only, `consent_current` view) | `consent.ts` |
| Situation → Case; acceptance is a Decision | `cases.ts` |
| Decision + authority guard | `authority.ts` and trigger `decision_authority_floor` |
| Offering → Version → Terms → Activation | `migrations/0001_core.sql`, `src/offering/` |
| Prepared Offering Injection (manifest → validate → assemble → test → readiness → pack) | `injection.ts`, `manifest.ts`, `scoring.ts`, `readiness.ts`, `pack.ts` |
| Activation Pack (20 items of §37) and the 7 choices | `pack.ts`, `activation.ts` |
| Seven readiness dimensions with **Reach** separate from authority | `readiness.ts`, reach assessments as events |
| Payment recording, refunds only via a refund Decision | `ledger.ts` |
| Delivery via Case/Event; outcome with independent measurer | `cases.ts`, `outcome.ts` |
| Claims/evidence at Day-0 level, auto-flag on contradiction | `claims.ts` |
| Founder-minute instrumentation, weekly review, learning record | `weekly.ts` |
| One scheduled job | `scheduled.ts` |
| Backup / export / restore with verification | `backup.ts` |
| D1 behind a repository interface; two Workers | `src/db/repository.ts`, `src/worker/` |

The schema has 7 domain tables, 1 view and 24 triggers. The code is about 2,200 lines of TypeScript. The Workers bundle to 32 KB (public) and 90 KB (operator). Nothing from the "do not build" list was built.

## 2. Authority and governance, as implemented
- **AI proposes.** `propose()` can only write `proposal.*` events carrying `authority:false`. `decide()` refuses `ai`, `party` and `partner` outright.
- **Policy permits.** Delegated acts (operator/system) need a `rule_id` from the Standing Rules document, and that document's **exact hash** must have been adopted by a Founder `rules.adopt` decision. A changed document, an expired one (`review_at`), or a missing adoption all fail closed. Each rule names its actors, verb, kind, conditions, per-decision cap and 30-day count/amount caps.
- **Authority commits.** Activation, rule changes, claim publication, version withdrawal, learning records, resume-after-halt and out-of-policy refunds are founder-only.
- **Two layers.** The same floor is enforced in code and in database triggers, so a bug or a direct write in application code still cannot create an activation, accept a case, issue a refund, or exceed a rule cap. A test fails if the SQL founder-only list drifts from the rules file.
- **Facts, not assertions.** For acceptance the kernel computes the rule conditions itself (activation open, class open, no regulated tags, payment received or free, capacity, **a human has reviewed the case**). The caller cannot assert them.
- **Reviewed means this pack.** Approval is refused unless the Founder's `reviewed_pack_hash` equals the current pack hash. Hard blockers (regulated/closed class, unvalidated version, no payment rail, unbacked claims, broken scoring) can never be accepted as gaps. Soft gaps must each be named. Silence approves nothing.
- **Stop is cheap, resume is not.** Any operator can halt or pause; only the Founder resumes. The system may auto-resume only its own pause, only when the same trigger has cleared.

## 3. Evidence
- **99 automated tests pass; typecheck is clean.** They cover authority, the data-layer bypass attempts, chains and concurrency, the full chain, restore, consent and erasure, claims, scheduler, weekly review, halt, and race conditions.
- **Rehearsal** (`npm run rehearsal`, evidence in `evidence/rehearsal-evidence.json`): 33 HTTP calls through the two *built* Workers on Miniflare, including **10 refusals proved** (operator adopting rules, operator activating, stale pack, no-consent case, forged case link, accept without review/payment, deliverer self-measuring outcome, operator resuming, operator recording learning, operator exporting). Live chains verify. Backup restored into an empty database and verified (hashes, row counts, chain heads, ledger sums, vault).
- **Adversarial review, by me.** I attacked my own code and found and fixed four defects. A concurrent double-accept produced two decisions. Concurrent accepts overshot capacity. Cumulative refunds could exceed the charge. Delegated acceptance relied on a keyword filter alone for regulated content. Each was reproduced by a failing test first, then fixed at the database layer. **An independent reviewer agent was started and died on a rate limit before reporting, so there has been no independent review.** I recommend one before real money moves.

## 4. Constitution acceptance tests (§82)
| # | Test | Status |
|---|---|---|
| 1 | Situation | Met (free text, no taxonomy needed) |
| 2 | Understanding | **Partly met.** Template read-back from controlled-vocabulary tags. It is deliberately simple and keyword-based; it will miss paraphrases |
| 3 | Pathway | **Partly met.** The person or an operator requests a specific offering; there is no matching engine (AI orchestration was out of scope) |
| 4 | Offer | Met |
| 5 | Injection | Met within two types (`scored_diagnostic`, `human_engagement`) |
| 6 | Authority | Met, including at the data layer |
| 7 | Economic | Met (terms, ledger, refunds). Payment is *recorded*, not collected: no gateway integration |
| 8 | Delivery | Met |
| 9 | Outcome | Met, with independence enforced |
| 10 | Learning | Met: weekly report, learning record, version supersede/withdraw by Founder. Recording learning changes nothing by itself |
| 11 | Trust | Met (consent purposes, provenance, evidence, erasure leaves chains intact) |
| 12 | Reach | Met at Day-0 level: channels and first named people are assessed and shown in the pack |
| 13 | Founder minutes | Measured **when entered**. It is only as complete as the minutes the Founder or operator record |
| 14 | Continuity | Met: the covered flag makes founder-dependent offers wait; operator rules are capped |
| 15 | Recovery | Met, with a verified restore and tamper detection |
| 16 | Compression | 7 tables, 2 Workers, 1 scheduled job, 1 rules file |

## 5. Contradictions
**None found that required stopping.** No boundary was redesigned. Implementation choices within the Constitution, which need no escalation:
1. **Restricted store** is a separate private Workers KV namespace (the vault; Gate-1 Storage Decision, R2 deferred), not a second database. D1 and the event history stay canonical; KV is only the mutable content store, and every write/delete is confirmed by bounded read-back and SHA-256 verification. Events hold only a reference and hash, so erasure deletes the object and the chain survives.
2. **Reach** is stored as events on the activation stream (it changes often and is not part of the immutable version or terms).
3. **Approved → Open** happens in one decision by default; `open_now:false` leaves it Approved for a later founder decision.
4. **Human review condition** was added to the Open-class acceptance rule (`human_reviewed_no_regulated_content`) after the adversarial pass. This *narrows* delegation, it does not widen it.
5. A housekeeping table, `schema_migrations`, exists beside the 7 domain tables.
6. Terms are not editable; changed terms mean a new fingerprint and a new activation. `activation.terms_change` exists as a founder-only kind but no flow is built for it.

## 6. Limitations to know before real use
- **No real-case proof.** Everything above is a rehearsal on Miniflare with simulated payment.
- **Inputs not provided.** Constitution §89 refers to an "existing tested implementation" and an "Offering Injection implementation". I was given neither, so this kernel is from scratch and not reconciled with them.
- **The rehearsal manifests are invented fixtures**, labelled REHEARSAL. Real substance, provenance, price and first people must come from you.
- **Standing-rule caps are placeholders** and the rules are PROPOSED until you adopt the exact hash.
- **Regulated-request detection is keyword-based.** That is why human review is now required for delegated acceptance. It is not a classifier.
- **No email transport.** Holding replies and follow-ups are queued to an outbox as events; a person sends them and records it.
- **Free-text fields** (rationales, decline reasons, delivery summaries) are written into immutable rows. They must not contain personal data; the system cannot enforce that.
- **Auth** is two bearer tokens. Put Cloudflare Access in front of the operator route. Operator actor id is fixed ("operator"), so multiple operators are not distinguishable yet.
- **Not load tested.** Day-0 volumes only. The D1 free tier caps at 100k writes/day.
- **Backups** are only trustworthy after a restore you have run against your real data.

## 7. Decisions for you
1. Provide real substance and a real first person; then run the runbook. This is the proof the email asks for.
2. Set real caps in `rules/standing-rules.json` and adopt the exact hash.
3. Say whether you want an independent review of the authority boundary before real money moves. I recommend yes.
4. Share the §89 "existing implementation" if it exists, so I can reconcile.
