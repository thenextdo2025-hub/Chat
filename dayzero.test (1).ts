// Day-0 hardening: each test pins one non-negotiable from the Adjudication (numbers in the test names).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kernel, expectReject, payTrusted } from './helpers.ts';
import type { TestKernel } from './helpers.ts';
import { appendEvent, commit, verifyAllChains, verifyChain } from '../src/kernel/events.ts';
import { genesis } from '../src/kernel/genesis.ts';
import { piiHash, verifyArchived } from '../src/kernel/context.ts';
import { decide } from '../src/kernel/authority.ts';
import { injectManifest, validateVersion, prepareActivationPack } from '../src/offering/injection.ts';
import { decidePack } from '../src/offering/activation.ts';
import { acceptCase, receiveCase, recordDelivery, requestOffering, reviewCase, interpretCase } from '../src/kernel/cases.ts';
import { recordCharge } from '../src/kernel/ledger.ts';
import { recordBaseline, recordOutcome } from '../src/kernel/outcome.ts';
import { sha256Hex, canonical } from '../src/util.ts';

const founder = { kind: 'founder', id: 'person:founder-test' } as const;
const operator = { kind: 'operator', id: 'person:op1' } as const;
const system = { kind: 'system', id: 'kernel' } as const;
const manifest = (n: string) => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'manifests', n), 'utf8'));
const ev = (stream: string) => ({ stream, kind: 'test.event', actor: system, purpose: 'operations' as const, payload: { i: 1 } });

async function acceptedCase(k: TestKernel, tweak?: (m: any) => void) {
  const m = manifest('REHEARSAL-follow-up-review.json');
  tweak?.(m);
  const inj = await injectManifest(k.ctx, m, operator);
  const v = await validateVersion(k.ctx, inj.version_hash, operator);
  assert.equal(v.validated, true, JSON.stringify(v.blockers));
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  const soft = p.pack.items['17_missing_items'].filter((x) => x.severity === 'soft').map((x) => x.id);
  await decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: founder, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading the pack.', why_now: 'existing_customer_request', accepted_gaps: soft, minutes: 9 });
  const c = await receiveCase(k.ctx, { text: 'We lose track of enquiries after quotes.', email: 'x@example.org', door: 'public', source: { campaign: 'pilot-1', entry_surface: 'home' } });
  await interpretCase(k.ctx, c.id);
  await requestOffering(k.ctx, c.id, inj.fingerprint, { kind: 'party', id: 'p' });
  await payTrusted(k, { pay_ref: 'UTR000001', amount_paise: 490000, case_id: c.id, party_id: c.party_id! });
  await reviewCase(k.ctx, c.id, operator, 'read; nothing regulated');
  await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator });
  return c;
}

test('Day-0 #1/#10: genesis is required first, unique, and names environment, schema, hash version and governance hashes', async () => {
  const bare = await kernel({ genesis: false, adopt: false });
  await expectReject(commit(bare.db, [ev('s')], [], { now: bare.ctx.now }), /genesis/);
  await bare.dispose();
  const k = await kernel();
  await expectReject(genesis(k.ctx, 'person:founder-test'), /already has a genesis/);
  const g = await k.db.first<{ payload_json: string; seq: number; stream: string }>("select payload_json, seq, stream from event where kind = 'system.genesis'");
  assert.equal(g!.seq, 1); assert.equal(g!.stream, 'system');
  const p = JSON.parse(g!.payload_json);
  assert.equal(p.environment, 'test'); assert.equal(p.schema_version, 'kernel-schema-1.1.0'); assert.equal(p.hash_version, 2);
  assert.equal(p.rules_hash, k.ctx.rulesHash); assert.equal(p.vocabulary_hash, k.ctx.vocabularyHash);
  await k.dispose();
});

test('Day-0 #7: environment is inherited from genesis and a foreign-environment row is refused by the database itself', async () => {
  const k = await kernel();
  await commit(k.db, [{ ...ev('s'), environment: 'production' }], [], { now: k.ctx.now }); // a caller cannot choose: the kernel inherits the genesis environment
  assert.equal((await k.db.first<{ environment: string }>("select environment from event where stream = 's'"))!.environment, 'test');
  await expectReject(k.db.run("insert into event(stream,seq,ts,recorded_at,kind,actor_kind,actor_id,purpose,payload_json,prev_hash,hash,environment,hv) values ('z',1,'t','t','x','system','x','operations','{}','','h','production',2)"), /environment/);
  await k.dispose();
});

test('Day-0 #2/#3: hash is versioned and covers the vault reference (changing pii_ref breaks the chain)', async () => {
  const k = await kernel();
  await appendEvent(k.db, { ...ev('v'), pii_ref: 'case/a/0001.json', pii_hash: 'abc' }, k.ctx.now);
  const row = await k.db.first<{ hv: number }>("select hv from event where stream = 'v'");
  assert.equal(row!.hv, 2);
  assert.equal((await verifyChain(k.db, 'v')).ok, true);
  await k.db.run('drop trigger event_no_update');
  await k.db.run("update event set pii_ref = 'case/other/0001.json' where stream = 'v'");
  assert.equal((await verifyChain(k.db, 'v')).ok, false);
  await k.dispose();
});

test('Day-0 #4: a role word is not an identity; a person id is required for founder/operator events and decisions', async () => {
  const k = await kernel();
  await expectReject(commit(k.db, [{ ...ev('s'), actor: { kind: 'operator', id: 'operator' } }], [], { now: k.ctx.now }), /person/);
  await expectReject(decide(k.ctx, { verb: 'record', kind: 'note', outcome: 'recorded', subject_type: 'system', subject_ref: 'x', actor: { kind: 'founder', id: 'founder' } }), /person/);
  await decide(k.ctx, { verb: 'record', kind: 'note', outcome: 'recorded', subject_type: 'system', subject_ref: 'x', actor: founder });
  await k.dispose();
});

test('Day-0 #5: acquisition source is structured, explicit about unknowns, and tokens only', async () => {
  const k = await kernel();
  const c = await receiveCase(k.ctx, { text: 'hello there', door: 'public', source: { campaign: 'pilot-1', referrer_case: 'sit_abc' } });
  const e = await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'case.received' and case_id = ?", [c.id]);
  const s = JSON.parse(e!.payload_json).source;
  assert.deepEqual(s, { channel: 'public', referrer_party: 'unknown', referrer_case: 'sit_abc', partner: 'unknown', campaign: 'pilot-1', entry_surface: 'unknown' });
  await expectReject(receiveCase(k.ctx, { text: 'hello there', door: 'public', source: { partner: 'Asha Verma from Pune' } }), /token/);
  await k.dispose();
});

test('Day-0 #6: immutable fields refuse personal data (email, phone) and oversized free text', async () => {
  const k = await kernel();
  await expectReject(commit(k.db, [{ ...ev('s'), payload: { note: 'call asha@example.com' } }], [], { now: k.ctx.now }), /personal|immutable/i);
  await expectReject(commit(k.db, [{ ...ev('s'), payload: { note: 'ring +91 98765 43210 tomorrow' } }], [], { now: k.ctx.now }), /personal|immutable/i);
  await expectReject(commit(k.db, [{ ...ev('s'), payload: { note: 'x'.repeat(2500) } }], [], { now: k.ctx.now }), /immutable|long/i);
  await expectReject(decide(k.ctx, { verb: 'record', kind: 'note', outcome: 'recorded', subject_type: 'system', subject_ref: 'x', actor: founder, rationale: 'emailed asha@example.com' }), /personal|immutable/i);
  await expectReject(commit(k.db, [{ ...ev('s'), payload: { note: 'ok', content_hash: 'asha@example.com' } }], [], { now: k.ctx.now }), /identifier or hash/); // exempt keys must still LOOK like identifiers
  await commit(k.db, [{ ...ev('s'), payload: { note: 'ok', content_hash: 'a'.repeat(64) } }], [], { now: k.ctx.now });
  await k.dispose();
});

test('Day-0 pii_hash is keyed (not a plain SHA-256) and still verifies the vault object', async () => {
  const k = await kernel();
  const c = await receiveCase(k.ctx, { text: 'private words', door: 'public' });
  const e = await k.db.first<{ pii_ref: string; pii_hash: string }>("select pii_ref, pii_hash from event where kind = 'case.received' and case_id = ?", [c.id]);
  const raw = (await k.ctx.vault.get(e!.pii_ref))!;
  assert.notEqual(e!.pii_hash, await sha256Hex(raw));
  assert.equal(e!.pii_hash, await piiHash(k.ctx, raw));
  await k.dispose();
});

test('Day-0 #8: the exact rules and vocabulary bytes behind each hash are archived and verifiable', async () => {
  const k = await kernel();
  assert.equal(await verifyArchived(k.ctx.artifacts, 'rules', k.ctx.rulesHash), true);
  assert.equal(await verifyArchived(k.ctx.artifacts, 'vocabulary', k.ctx.vocabularyHash), true);
  assert.equal(await verifyArchived(k.ctx.artifacts, 'rules', await sha256Hex('nope')), false);
  await k.dispose();
});

test('Day-0 #9: outcome contract - baseline before delivery, staged checkpoints, early answer keeps later ones, evidence capped by source', async () => {
  const k = await kernel();
  const c = await acceptedCase(k, (m) => { m.substance.outcome.follow_up_days = [7, 30]; m.substance.outcome.target = 'every quote followed up in 2 days'; });
  const cps = await k.db.all<{ payload_json: string }>("select payload_json from event where case_id = ? and kind = 'commitment.outcome_followup' order by due_at", [c.id]);
  assert.deepEqual(cps.map((r) => JSON.parse(r.payload_json).after_days), [7, 30]);
  await expectReject(recordDelivery(k.ctx, { case_id: c.id, actor: founder, summary: 'start', minutes: 5 }), /baseline/);
  await expectReject(recordBaseline(k.ctx, { case_id: c.id, actor: operator }), /baseline value|reason/);
  await recordBaseline(k.ctx, { case_id: c.id, actor: operator, baseline: '3 of 10 quotes followed up', method: 'intake question' });
  await recordDelivery(k.ctx, { case_id: c.id, actor: founder, summary: 'session held', minutes: 45, final: true });
  await expectReject(recordOutcome(k.ctx, { case_id: c.id, actor: operator, result: 'achieved', source: 'party_report', evidence_level: 'A' }), /cannot be graded above/);
  await recordOutcome(k.ctx, { case_id: c.id, actor: operator, result: 'partial', source: 'party_report', actual: '6 of 10', checkpoint: 7 });
  const open = await k.db.all("select e.id from event e where e.case_id = ? and e.kind = 'commitment.outcome_followup' and not exists (select 1 from event r where r.resolves = e.id)", [c.id]);
  assert.equal(open.length, 1); // the day-30 checkpoint is still owed
  const o = JSON.parse((await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'outcome.recorded' and case_id = ?", [c.id]))!.payload_json);
  assert.equal(o.baseline, '3 of 10 quotes followed up'); assert.equal(o.actual, '6 of 10'); assert.equal(o.evidence_level, 'C'); assert.equal(o.target, 'every quote followed up in 2 days'); assert.equal(o.measured_by, 'person:op1');
  assert.equal((await verifyAllChains(k.db)).ok, true);
  await k.dispose();
});

test('Day-0 #9: an explicit not_measured baseline is accepted, silence is not', async () => {
  const k = await kernel();
  const c = await acceptedCase(k);
  await expectReject(recordBaseline(k.ctx, { case_id: c.id, actor: operator, not_measured_reason: 'short' }), /reason/);
  await recordBaseline(k.ctx, { case_id: c.id, actor: operator, not_measured_reason: 'party could not state a starting number' });
  await recordDelivery(k.ctx, { case_id: c.id, actor: founder, summary: 'ok', minutes: 5 });
  await k.dispose();
});

test('Day-0 #6: reach names are kept in the vault, not in the immutable event, and survive a round trip', async () => {
  const k = await kernel();
  const m = manifest('REHEARSAL-follow-up-review.json');
  const names: string[] = m.reach.first_people;
  assert.ok(names.length > 0);
  const inj = await injectManifest(k.ctx, m, operator);
  const e = await k.db.first<{ payload_json: string; pii_ref: string }>("select payload_json, pii_ref from event where kind = 'reach.assessed'");
  for (const n of names) assert.equal(e!.payload_json.includes(n), false);
  assert.equal(JSON.parse(e!.payload_json).reach.first_people_count, names.length);
  const { latestReach } = await import('../src/offering/injection.ts');
  assert.deepEqual((await latestReach(k.ctx, inj.fingerprint))!.first_people, names);
  await k.ctx.vault.delete(e!.pii_ref);
  assert.deepEqual((await latestReach(k.ctx, inj.fingerprint))!.first_people, []);
  await k.dispose();
});

test('Pre-customer #14: weekly effort counts every human actor, by person, and reports how much human work has no minutes', async () => {
  const k = await kernel();
  const c = await acceptedCase(k);
  await recordBaseline(k.ctx, { case_id: c.id, actor: operator, baseline: '3 of 10', method: 'intake', minutes: 7 });
  await recordDelivery(k.ctx, { case_id: c.id, actor: founder, summary: 'done', minutes: 45, final: true });
  await recordOutcome(k.ctx, { case_id: c.id, actor: operator, result: 'achieved', source: 'party_report' }); // no minutes recorded
  const { weeklyReport } = await import('../src/kernel/weekly.ts');
  k.clock.t = new Date(k.clock.t.getTime() + 3600_000);
  const w = await weeklyReport(k.ctx);
  assert.ok((w.effort.by_actor_kind.operator ?? 0) >= 7);
  assert.equal(w.effort.by_person['person:op1'] >= 7, true);
  assert.ok(w.effort.by_actor_kind.founder >= 45);
  assert.ok(w.effort.acts_without_minutes >= 1 && w.effort.coverage_pct! < 100);
  assert.equal(w.outcome_quality.by_evidence_level.C, 1);
  await k.dispose();
});

test('Pre-customer #13: claims carry scope and version; evidence is hashed and graded; C/D alone cannot publish; per-claim streams', async () => {
  const { registerClaim, addEvidence, publishClaim, claimStatus } = await import('../src/kernel/claims.ts');
  const { recordConsent } = await import('../src/kernel/consent.ts');
  const k = await kernel();
  await expectReject(registerClaim(k.ctx, { claim_id: 'CL9', text: 'It works', scope: '', actor: operator }), /scope/);
  await registerClaim(k.ctx, { claim_id: 'CL9', text: 'Teams follow up more after the review', scope: 'small teams, 30 days', restrictions: ['not for regulated advice'], actor: operator });
  await expectReject(addEvidence(k.ctx, { claim_id: 'CL9', evidence_id: 'E0', kind: 'note', ref: 'my belief', direction: 'supports', grade: 'D', actor: operator }), /content hash|source cases/);
  await addEvidence(k.ctx, { claim_id: 'CL9', evidence_id: 'E1', kind: 'anecdote', ref: 'a chat', direction: 'supports', grade: 'D', sha256: 'c'.repeat(64), actor: operator });
  await expectReject(publishClaim(k.ctx, { claim_id: 'CL9', actor: founder, rationale: 'anecdote only, publishing anyway' }), /graded A or B/);
  const c = await acceptedCase(k);
  await addEvidence(k.ctx, { claim_id: 'CL9', evidence_id: 'E2', kind: 'case', ref: 'measured outcome', direction: 'supports', grade: 'B', source_cases: [c.id], actor: operator });
  await expectReject(publishClaim(k.ctx, { claim_id: 'CL9', actor: founder, rationale: 'evidence from a real case' }), /publication consent/);
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'publication', action: 'grant', source: 'form', notice_version: 'n1', actor: { kind: 'party', id: 'pty' } });
  await publishClaim(k.ctx, { claim_id: 'CL9', actor: founder, rationale: 'graded evidence and consent in place' });
  assert.equal(await claimStatus(k.ctx, 'CL9'), 'published');
  assert.ok((await k.db.first("select 1 x from event where stream = 'claim:CL9' and kind = 'claim.published'")));
  // a not_achieved outcome on the same offering version suggests a review (it does not unpublish)
  await recordBaseline(k.ctx, { case_id: c.id, actor: operator, baseline: '3 of 10' });
  await recordDelivery(k.ctx, { case_id: c.id, actor: founder, summary: 'done', minutes: 5, final: true });
  await recordOutcome(k.ctx, { case_id: c.id, actor: operator, result: 'not_achieved', source: 'party_report' });
  assert.ok((await k.db.first("select 1 x from event where stream = 'claim:CL9' and kind = 'claim.review_suggested'")));
  assert.equal(await claimStatus(k.ctx, 'CL9'), 'published');
  await k.dispose();
});

test('Pre-customer #18: distress language flags the case, blocks delegated acceptance, and the scheduler never auto-replies', async () => {
  const { runScheduled } = await import('../src/kernel/scheduled.ts');
  const { isSafetyFlagged } = await import('../src/kernel/cases.ts');
  const k = await kernel();
  const c = await receiveCase(k.ctx, { text: 'Honestly I feel hopeless about our follow-ups and I cannot cope', door: 'public', email: 'z@example.org' });
  await interpretCase(k.ctx, c.id);
  assert.equal(await isSafetyFlagged(k.ctx, c.id), true);
  k.clock.t = new Date(k.clock.t.getTime() + 26 * 3600_000);
  const out = await runScheduled(k.ctx);
  assert.equal(out.holding_replies, 0);
  assert.ok(out.exceptions.includes('safety_case_unattended'));
  assert.equal(await k.db.first("select 1 x from event where case_id = ? and kind = 'message.queued'", [c.id]), null);
  const calm = await receiveCase(k.ctx, { text: 'We forget follow-ups after quotes', door: 'public' });
  await interpretCase(k.ctx, calm.id);
  assert.equal(await isSafetyFlagged(k.ctx, calm.id), false);
  await k.dispose();
});

test('Pre-customer: case.linked records a typed relation between cases', async () => {
  const { linkCases } = await import('../src/kernel/cases.ts');
  const k = await kernel();
  const a = await receiveCase(k.ctx, { text: 'first request here', door: 'public' });
  const b = await receiveCase(k.ctx, { text: 'second request here', door: 'public' });
  await linkCases(k.ctx, { from_case: b.id, to_case: a.id, relation: 'follow_on', evidence_refs: ['ev:1'], actor: operator });
  const e = await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'case.linked'");
  assert.deepEqual(JSON.parse(e!.payload_json), { from_case: b.id, to_case: a.id, relation: 'follow_on', evidence_refs: ['ev:1'] });
  await expectReject(linkCases(k.ctx, { from_case: a.id, to_case: a.id, relation: 'repeat', actor: operator }), /itself/);
  await k.dispose();
});

test('Pre-customer #19: learning -> change -> measurement is linked; a change without expected effect/date is refused; citations must be real; overdue is listed', async () => {
  const { recordLearning, measureLearning, learningOverdue } = await import('../src/kernel/weekly.ts');
  const k = await kernel();
  await expectReject(recordLearning(k.ctx, { actor: founder, finding: 'Quotes go cold', change: 'add a reminder step', rationale: 'weekly review' }), /expected_effect/);
  const lid = await recordLearning(k.ctx, { actor: founder, finding: 'Quotes go cold', change: 'add a reminder step', expected_effect: 'baseline follow-up rate rises', measurement_date: '2026-12-14', evidence_refs: ['outcome:1'], rationale: 'weekly review' });
  assert.ok(await k.db.first("select 1 x from event where stream = ? and kind = 'decision.made'", [`learning:${lid}`]));
  // the change decision cites the learning that caused it; a made-up citation is refused
  const change = { verb: 'record', kind: 'copy.change', outcome: 'recorded', subject_type: 'system', subject_ref: 'copy', actor: founder } as const;
  await expectReject(decide(k.ctx, { ...change, payload: { from_learning: 'lrn_nope' } }), /not a recorded learning/);
  await decide(k.ctx, { ...change, payload: { from_learning: lid } });
  assert.deepEqual(await learningOverdue(k.ctx), []);
  k.clock.t = new Date('2026-12-15T05:00:00Z');
  assert.deepEqual((await learningOverdue(k.ctx)).map((x) => x.learning_id), [lid]);
  await measureLearning(k.ctx, { learning_id: lid, actor: operator, result: 'effect_seen', evidence_refs: ['outcome:7'] });
  assert.deepEqual(await learningOverdue(k.ctx), []);
  await k.dispose();
});

test('Pre-customer #16: payment is bound to the case, version, activation and terms it was taken for; mismatches and unlinked money do not count', async () => {
  const k = await kernel();
  const m = manifest('REHEARSAL-follow-up-review.json');
  const inj = await injectManifest(k.ctx, m, operator);
  await validateVersion(k.ctx, inj.version_hash, operator);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  const soft = p.pack.items['17_missing_items'].filter((x) => x.severity === 'soft').map((x) => x.id);
  await decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: founder, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading the pack.', why_now: 'existing_customer_request', accepted_gaps: soft, minutes: 9 });
  const c = await receiveCase(k.ctx, { text: 'We lose track after quotes.', email: 'q@example.org', door: 'public' });
  await interpretCase(k.ctx, c.id);
  await requestOffering(k.ctx, c.id, inj.fingerprint, { kind: 'party', id: 'p' });
  await expectReject(recordCharge(k.ctx, { rail: 'upi', pay_ref: 'BADREF01', amount_paise: 490000, status: 'received', case_id: c.id, offering_version: 'some-other-version', recorded_by: operator }), /different offering version/);
  await expectReject(recordCharge(k.ctx, { rail: 'upi', pay_ref: 'BADREF02', amount_paise: 490000, status: 'received', case_id: c.id, terms_id: 'terms-other', recorded_by: operator }), /different terms/);
  // an unlinked payment (no case) never satisfies acceptance
  await recordCharge(k.ctx, { rail: 'upi', pay_ref: 'FLOAT001', amount_paise: 490000, status: 'received', recorded_by: operator });
  await reviewCase(k.ctx, c.id, operator, 'read; nothing regulated');
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator }), /payment_received_or_free/);
  const row = await payTrusted(k, { pay_ref: 'OKREF001', amount_paise: 490000, case_id: c.id });
  assert.equal(row.offering_version, inj.version_hash); assert.equal(row.terms_id, inj.terms_id); assert.ok(row.activation_id); assert.equal(row.party_id, c.party_id);
  await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator });
  await k.dispose();
});

test('Adversarial review fixes: *_ref keys cannot smuggle personal data; actor ids are strict; accept must match the requested activation', async () => {
  const k = await kernel();
  await expectReject(commit(k.db, [{ ...ev('s'), payload: { note_ref: 'ravi@example.com, +91 98765 43210' } }], [], { now: k.ctx.now }), /identifier|personal/i);
  await commit(k.db, [{ ...ev('s'), payload: { note_ref: 'case/sit_1/0001.json', content_hash: 'a'.repeat(64) } }], [], { now: k.ctx.now });
  await expectReject(k.db.run("insert into event(stream,seq,ts,recorded_at,kind,actor_kind,actor_id,purpose,payload_json,prev_hash,hash,environment,hv) values ('q',1,'t','t','x','operator','person:a@evil.com','operations','{}','','h','test',2)"), /identity/);
  const c = await acceptedCase(k); // normal path still works
  assert.ok(c.id);
  const other = await receiveCase(k.ctx, { text: 'another request here', door: 'public' });
  await expectReject(acceptCase(k.ctx, { case_id: other.id, fingerprint: 'fp-other', actor: operator }), /transition|requested/);
  await k.dispose();
});
