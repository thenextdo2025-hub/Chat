import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kernel, expectReject, MIGRATION_SQL, rulesDoc } from './helpers.ts';
import { commitFounderRulesAdoption, decide, haltSystem, propose, resumeSystem, systemState } from '../src/kernel/authority.ts';
import { canonical, sha256Hex } from '../src/util.ts';

const founder = { kind: 'founder', id: 'person:founder-test' } as const;
const operator = { kind: 'operator', id: 'person:op1' } as const;
const system = { kind: 'system', id: 'kernel' } as const;
const ai = { kind: 'ai', id: 'model-x' } as const;

const accept = (actor: typeof operator | typeof system | typeof founder, ref = 'sit_1', extra: object = {}) => ({
  verb: 'execute_under_rule', kind: 'case.accept', outcome: 'executed' as const, subject_type: 'case', subject_ref: ref, actor,
  rule_id: 'R-ACCEPT-CATALOG',
  conditions: { activation_open: true, eligibility_open: true, price_matches_terms: true, payment_received_or_free: true, capacity_ok: true, human_reviewed_no_regulated_content: true, not_safety_flagged: true },
  ...extra,
});

test('T1/drift: SQL founder-only floor equals the Standing Rules founder_only_kinds', () => {
  const m = /new\.kind in \(([^)]*)\)/s.exec(MIGRATION_SQL)!;
  const sqlKinds = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
  assert.deepEqual(sqlKinds, [...rulesDoc.founder_only_kinds].sort());
});

test('Invariant 1: AI can propose but can never commit', async () => {
  const k = await kernel();
  await propose(k.ctx, { stream: 'case:c1', kind: 'pathway', actor: ai, purpose: 'service', case_id: 'c1', prompt_version: 'p1', body: { choice: 'x' } });
  await expectReject(decide(k.ctx, { ...accept(ai as never) }), /may not commit/);
  assert.equal((await k.db.first('select count(*) c from decision where kind = ?', ['case.accept']))!.c, 0);
  const p = await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'proposal.pathway'");
  assert.equal(JSON.parse(p!.payload_json).authority, false);
  await k.dispose();
});

test('Invariant 3: authority does not self-escalate (operator cannot do founder-only acts, in code or in the data layer)', async () => {
  const k = await kernel();
  await expectReject(decide(k.ctx, { verb: 'approve', kind: 'activation.approve', outcome: 'approved', subject_type: 'activation', subject_ref: 'fp', actor: operator, rule_id: 'R-ACCEPT-CATALOG' }), /founder-only/);
  await expectReject(decide(k.ctx, { verb: 'approve', kind: 'rules.change', outcome: 'approved', subject_type: 'rules', subject_ref: 'x', actor: operator, rationale: 'widen my own authority please now' }), /founder-only/);
  // Bypass the application: write straight to the table. The trigger still refuses.
  await expectReject(
    k.db.run("insert into decision(id,ts,verb,kind,outcome,subject_type,subject_ref,actor_kind,actor_id,rule_id,reversibility,row_hash) values ('d','2026-12-07T00:00:00.000Z','approve','activation.approve','approved','activation','fp','operator','person:op-test','R-X','R1','h')"),
    /founder-only/,
  );
  await expectReject(
    k.db.run("insert into decision(id,ts,verb,kind,outcome,subject_type,subject_ref,actor_kind,actor_id,reversibility,row_hash) values ('d2','2026-12-07T00:00:00.000Z','execute_under_rule','case.accept','executed','case','c','system','s','R1','h')"),
    /rule_id/,
  );
  await expectReject(
    k.db.run("insert into decision(id,ts,verb,kind,outcome,subject_type,subject_ref,actor_kind,actor_id,rule_id,reversibility,row_hash) values ('d3','2026-12-07T00:00:00.000Z','approve','claim.x','approved','claim','c','operator','person:o-test','R','R2','h')"),
    /R2/,
  );
  await k.dispose();
});

test('Invariant 11: delegation only through explicit bounded rules', async () => {
  const k = await kernel();
  await decide(k.ctx, accept(operator)); // ok
  await expectReject(decide(k.ctx, { ...accept(operator), rule_id: undefined }), /rule_id/);
  await expectReject(decide(k.ctx, { ...accept(operator), rule_id: 'R-NOPE' }), /unknown standing rule/);
  await expectReject(decide(k.ctx, { ...accept(operator), rule_id: 'R-HALT' }), /covers/);
  await expectReject(decide(k.ctx, { ...accept(operator), conditions: { activation_open: true } }), /condition not established/);
  await expectReject(decide(k.ctx, { ...accept(operator, 'sit_2', { kind: 'refund.issue' }) }), /covers/);
  await k.dispose();
});

test('hold-safe: delegated acts are refused until the Founder adopts the exact rules hash', async () => {
  const k = await kernel({ adopt: false });
  await expectReject(decide(k.ctx, accept(operator)), /not adopted/);
  await commitFounderRulesAdoption(k.ctx, founder, 'Adopting standing rules v1.0.0 after review.');
  await decide(k.ctx, accept(operator));
  // A different document (code changed quietly) is NOT adopted.
  const altered = { ...rulesDoc, rules: rulesDoc.rules.map((r) => (r.id === 'R-ACCEPT-CATALOG' ? { ...r, caps: { count_30d: 9999 } } : r)) };
  const ctx2 = { ...k.ctx, rules: altered, rulesHash: await sha256Hex(canonical(altered)) };
  await expectReject(decide(ctx2, accept(operator, 'sit_9')), /not adopted/);
  await k.dispose();
});

test('Invariant 4/rules expiry: standing rules lapse to hold-safe, never to approval', async () => {
  const k = await kernel();
  await decide(k.ctx, accept(operator));
  k.clock.t = new Date('2027-03-07T00:00:00.000Z'); // past review_at
  await expectReject(decide(k.ctx, accept(operator, 'sit_3')), /expired/);
  await decide(k.ctx, { verb: 'record', kind: 'note', outcome: 'recorded', subject_type: 'system', subject_ref: 'x', actor: founder }); // Founder is unaffected
  await k.dispose();
});

test('caps are race-free: concurrent delegated decisions cannot exceed cap_count_30d (data layer)', async () => {
  const k = await kernel({ adopt: false });
  const tight = { ...rulesDoc, rules: rulesDoc.rules.map((r) => (r.id === 'R-ACCEPT-CATALOG' ? { ...r, caps: { count_30d: 3 } } : r)) };
  const ctx = { ...k.ctx, rules: tight, rulesHash: await sha256Hex(canonical(tight)) };
  await commitFounderRulesAdoption(ctx, founder, 'Adopting a tightened rules document for the cap test.');
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => decide(ctx, accept(operator, `sit_${i}`))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  assert.equal(results.filter((r) => r.status === 'rejected').every((r) => /cap_count_30d/.test(String((r as PromiseRejectedResult).reason.message))), true);
  await k.dispose();
});

test('per-decision money cap and rationale requirement for rule changes', async () => {
  const k = await kernel();
  const refund = (amount: number) => ({
    verb: 'execute_under_rule', kind: 'refund.issue', outcome: 'executed' as const, subject_type: 'ledger', subject_ref: 'p1', actor: operator,
    rule_id: 'R-REFUND-POLICY', amount_paise: amount, conditions: { within_refund_window: true, original_charge_received: true },
  });
  await decide(k.ctx, refund(900_000));
  await expectReject(decide(k.ctx, refund(1_500_000)), /per-decision cap/);
  await expectReject(decide(k.ctx, { verb: 'modify', kind: 'rules.change', outcome: 'approved', subject_type: 'rules', subject_ref: 'x', actor: founder, rationale: 'short' }), /rationale/);
  await k.dispose();
});

test('decisions are immutable and every decision is attributable by a chained event', async () => {
  const k = await kernel();
  const d = await decide(k.ctx, accept(operator));
  await expectReject(k.db.run("update decision set minutes = 5 where id = ?", [d.id]), /append_only/);
  await expectReject(k.db.run('delete from decision where id = ?', [d.id]), /append_only/);
  const e = await k.db.first<{ payload_json: string; actor_id: string }>("select payload_json, actor_id from event where kind = 'decision.made' and payload_json like ?", [`%${d.id}%`]);
  assert.equal(JSON.parse(e!.payload_json).row_hash, d.row_hash);
  assert.equal(e!.actor_id, 'person:op1');
  await k.dispose();
});

test('Invariant 10/15: cheap to stop, expensive to resume', async () => {
  const k = await kernel();
  await haltSystem(k.ctx, operator, 'suspected misrouting of regulated requests', 'safety');
  assert.equal((await systemState(k.ctx)).halted, true);
  await expectReject(decide(k.ctx, accept(operator)), /halted/);
  await expectReject(resumeSystem(k.ctx, operator, 'resuming without founder approval'), /founder-only/);
  await resumeSystem(k.ctx, founder, 'Reviewed the incident; misrouting fixed and verified.');
  assert.equal((await systemState(k.ctx)).halted, false);
  await decide(k.ctx, accept(operator, 'sit_after'));
  await k.dispose();
});
