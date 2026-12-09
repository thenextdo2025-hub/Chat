# Runbook: the real first case

The rehearsal (`npm run rehearsal`) proves the machinery. This runbook is how the same calls are made with a real person, a real payment and a real deployment. Nothing below has been done. It needs your Cloudflare account, your secrets and a real person.

## A. One-time deployment (you or an operator with account access, about 30 minutes)
1. `npm ci`, `npm run typecheck`, `npm test` (32 tests), and `npm run build`.
2. Create resources: `wrangler d1 create archeana`; `wrangler kv namespace create archeana-vault`; `wrangler kv namespace create archeana-artifacts` (Workers KV per the Gate-1 Storage Decision; R2 is deferred and not enabled). Put the D1 id into both `wrangler.*.toml`.
3. Keep the vault bucket separate from the artifacts bucket, with no public access. Put Cloudflare Access in front of the Operator Worker route.
4. Secrets, per Worker: `wrangler secret put PEPPER`, `LINK_SECRET`, and for the operator also `FOUNDER_TOKEN` and `OPERATOR_TOKEN`. Use long random values. Back them up with your successor/credential custodian arrangement. Losing `PEPPER` makes existing email hashes unmatchable.
5. `wrangler d1 migrations apply archeana --remote`, then `wrangler deploy -c wrangler.public.toml` and `wrangler deploy -c wrangler.operator.toml`.
6. Time Travel (7 days free, 30 paid) is the second backup. Run `POST /api/export` and keep the export.

## B. Adopt authority (Founder, about 10 minutes)
1. Read `rules/standing-rules.json`. The caps in it are placeholders. Set the real numbers first, then rebuild and redeploy.
2. `GET /api/status` gives the deployed `rules_hash`. `POST /api/rules/adopt {rules_hash, rationale}` with the founder token.
3. Until this is done every delegated act is refused and the scheduler raises `rules_not_adopted`. That is intended.

## C. The real case
1. **Substance.** Copy `manifests/REHEARSAL-follow-up-review.json`. Replace every REHEARSAL field with real substance, real provenance, a real price, and a real first person under `reach.first_people`. A real claim needs real evidence or it will block.
2. `POST /api/offerings/inject`, then `/validate`, then `/pack`. Read the 20-item pack. Fix hard blockers. List the soft gaps you accept.
3. **Decide.** `POST /api/offerings/decide` with the founder token: `choice`, `reviewed_pack_hash` (the hash you read), `why_now`, `accepted_gaps`, `rationale`, `minutes`. If the pack changed after you read it, the call is refused.
4. **Situation.** The person submits at `POST /api/situations` with consent. You get a case id and a private link token.
5. **Request, payment, accept.** `POST /api/situations/:id/request`. The person pays by UPI or bank transfer. The operator may record the UTR with `POST /api/payments`, but that is only a CLAIMED receipt and does not count. The Founder then opens the real bank/UPI statement and confirms with `POST /api/payments/confirm` (`rail`, `pay_ref`, `statement_ref` = the statement line, `statement_amount_paise` = the amount read on the statement). Only that confirmation lets the case be accepted. To accept without payment the Founder passes `waive_payment_reason` (20+ characters) on accept; it is recorded as an explicit waiver. `POST /api/cases/:id/accept` (operator under the rule, or you).
6. **Deliver.** `POST /api/cases/:id/deliver` with `minutes` (this is the Founder-minute record).
7. **Outcome.** After the follow-up date someone other than the deliverer, or the person, records the result at `/outcome`. The scheduler queues the follow-up message to the outbox. Email transport is not integrated: the outbox is a list of `message.queued` events that a person sends and then records.
8. **Learning.** `GET /api/weekly`, then `POST /api/learning`.
9. Run `POST /api/export`, restore it into a scratch D1, and confirm the verification report. Do this before you trust the backup.

## D. Stop
`POST /api/system/halt` (operator or you). Only the Founder resumes. `POST /api/activations/:fp/pause` stops one offering.


## Added in schema 1.1.0 (read before any real data)
1. Set `ENVIRONMENT`, `FOUNDER_ID`, `OPERATOR_ID` (person ids) in both wrangler files. Production and rehearsal use SEPARATE databases and buckets.
2. After `wrangler d1 migrations apply`, the Founder calls `POST /api/genesis` ONCE. It writes the first event naming environment, schema `kernel-schema-1.1.0`, hash version, and the hashes of the exact rules, vocabulary and reason codes in force (archived by hash). Nothing else can be written before it.
3. Then adopt the Standing Rules (`/api/rules/adopt`). The rules now include the `not_safety_flagged` condition.
4. Every accepted case needs a baseline (`POST /api/cases/:id/baseline`) or an explicit not_measured reason BEFORE delivery. Outcomes carry source and evidence level; checkpoints come from the version's `outcome.follow_up_days`.
5. Declines, refunds, halts and pauses need a `reason_code` from `rules/reasons.json`.
6. Restoring an older export: pass the erasures recorded since (`erasedSince`) so erased people are not resurrected, then `recordRestoreCompleted`. Run `purgeExports` so old exports do not outlive an erasure.
7. The first REAL case is the real-world proof. Nothing in this repository is real-world evidence; see the proof package.
