import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kernel, expectReject, MIGRATION_SQL, payTrusted } from './helpers.ts';
import { injectManifest, validateVersion, prepareActivationPack } from '../src/offering/injection.ts';
import { decidePack } from '../src/offering/activation.ts';
import { acceptCase, receiveCase, recordDelivery, requestOffering, reviewCase } from '../src/kernel/cases.ts';
import { recordCharge, issueRefund } from '../src/kernel/ledger.ts';
import { recordBaseline, recordOutcome } from '../src/kernel/outcome.ts';
import { exportAll, restoreInto } from '../src/kernel/backup.ts';
import { erasePartyPii } from '../src/kernel/consent.ts';
import { hasConsent, recordConsent } from '../src/kernel/consent.ts';
import { addEvidence, claimStatus, customerVisibleClaims, publishClaim, registerClaim, suspendClaim } from '../src/kernel/claims.ts';
import { runScheduled } from '../src/kernel/scheduled.ts';
import { recordLearning, weeklyReport } from '../src/kernel/weekly.ts';
import { haltSystem, resumeSystem } from '../src/kernel/authority.ts';
import { verifyAllChains } from '../src/kernel/events.ts';
import type { TestKernel } from './helpers.ts';

const founder = { kind: 'founder', id: 'person:founder-test' } as const;
const operator = { kind: 'operator', id: 'person:op1' } as const;
const system = { kind: 'system', id: 'kernel' } as const;
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'manifests', 'REHEARSAL-follow-up-review.json'), 'utf8'));

async function seeded(k: TestKernel) {
  const inj = await injectManifest(k.ctx, manifest, operator);
  await validateVersion(k.ctx, inj.version_hash, operator);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  await decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: founder, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading.', why_now: 'existing_customer_request', accepted_gaps: p.pack.items['17_missing_items'].map((x) => x.id), minutes: 8 });
  const c = await receiveCase(k.ctx, { text: 'We forget to follow up after quotes.', email: 'p@q.co', name: 'Pat', door: 'public' });
  await requestOffering(k.ctx, c.id, inj.fingerprint, { kind: 'party', id: 'pat' });
  await payTrusted(k, { pay_ref: 'UTR000009', amount_paise: 490000, case_id: c.id, party_id: c.party_id! });
  await reviewCase(k.ctx, c.id, operator, 'read it');
  await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator });
  await recordBaseline(k.ctx, { case_id: c.id, actor: operator, baseline: '0 tracked follow-ups', method: 'intake question' });
  await recordDelivery(k.ctx, { case_id: c.id, actor: founder, summary: 'done', content: 'notes', minutes: 30, final: true });
  await recordOutcome(k.ctx, { case_id: c.id, actor: operator, result: 'achieved', source: 'party_report' });
  await issueRefund(k.ctx, { rail: 'upi', original_pay_ref: 'UTR000009', refund_ref: 'RF9', amount_paise: 50000, actor: operator, rationale: 'partial goodwill', reason_code: 'quality' });
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'service', action: 'grant', source: 'form', notice_version: 'notice-v1', actor: { kind: 'party', id: 'pat' } });
  return { inj, c };
}

test('T8 restore: export -> restore into an EMPTY database -> everything verifies (chains, heads, ledger, counts)', async () => {
  const k = await kernel();
  const { c } = await seeded(k);
  const m = await exportAll(k.db, k.artifacts, { now: k.ctx.now(), vault: k.vault, vaultTarget: k.artifacts });
  const fresh = await kernel({ migrate: false, adopt: false });
  const vault2 = fresh.vault;
  const rep = await restoreInto(fresh.db, k.artifacts, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }], { vaultSource: k.artifacts, vaultInto: vault2 });
  assert.equal(rep.ok, true, JSON.stringify(rep.checks.filter((x) => !x.ok)));
  assert.equal((await verifyAllChains(fresh.db)).ok, true);
  assert.ok(await vault2.get(`case/${c.id}/0001.json`));
  // restore refuses a non-empty target
  const again = await restoreInto(fresh.db, k.artifacts, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }]);
  assert.equal(again.ok, false);
  await k.dispose(); await fresh.dispose();
});

test('restore detects a tampered export', async () => {
  const k = await kernel();
  await seeded(k);
  const m = await exportAll(k.db, k.artifacts, { now: k.ctx.now() });
  const t = (await k.artifacts.get(`${m.prefix}/payment_ledger.jsonl`))!;
  await k.artifacts.put(`${m.prefix}/payment_ledger.jsonl`, t.replace('490000', '999999'));
  const fresh = await kernel({ migrate: false, adopt: false });
  const rep = await restoreInto(fresh.db, k.artifacts, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }]);
  assert.equal(rep.ok, false);
  assert.ok(rep.checks.some((x) => x.name === 'hash payment_ledger' && !x.ok));
  await k.dispose(); await fresh.dispose();
});

test('T2 consent: withdrawal is a new row; erasure removes personal content and the chain stays intact', async () => {
  const k = await kernel();
  const { c } = await seeded(k);
  assert.equal(await hasConsent(k.ctx, c.party_id!, 'service'), true);
  assert.equal(await hasConsent(k.ctx, c.party_id!, 'research'), false); // purposes are separate
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'service', action: 'withdraw', source: 'email', notice_version: 'notice-v1', actor: operator });
  assert.equal(await hasConsent(k.ctx, c.party_id!, 'service'), false);
  assert.equal((await k.db.first<{ c: number }>('select count(*) c from consent'))!.c, 2);
  await erasePartyPii(k.ctx, c.party_id!, founder, 'Erasure requested by the person');
  assert.equal(await k.vault.get(`case/${c.id}/0001.json`), null);
  assert.equal((await verifyAllChains(k.db)).ok, true);
  await k.dispose();
});

test('Invariant 8: claims need evidence; contradiction auto-suspends from customer copy until the Founder decides again', async () => {
  const k = await kernel();
  await registerClaim(k.ctx, { claim_id: 'CL1', text: 'Reduces missed follow-ups', scope: 'small service teams, first 30 days', actor: operator });
  await expectReject(publishClaim(k.ctx, { claim_id: 'CL1', actor: founder, rationale: 'publishing without evidence' }), /without supporting evidence/);
  await addEvidence(k.ctx, { claim_id: 'CL1', evidence_id: 'EV1', kind: 'pilot', ref: 'pilot notes', direction: 'supports', grade: 'B', sha256: 'a'.repeat(64), actor: operator });
  await expectReject(publishClaim(k.ctx, { claim_id: 'CL1', actor: operator, rationale: 'x' }), /founder-only/);
  await publishClaim(k.ctx, { claim_id: 'CL1', actor: founder, rationale: 'Pilot supports it' });
  assert.deepEqual(await customerVisibleClaims(k.ctx), ['CL1']);
  k.advance(1000);
  await addEvidence(k.ctx, { claim_id: 'CL1', evidence_id: 'EV2', kind: 'pilot', ref: 'later pilot disagrees', direction: 'contradicts', grade: 'B', sha256: 'b'.repeat(64), actor: operator });
  assert.equal(await claimStatus(k.ctx, 'CL1'), 'under_review');
  assert.deepEqual(await customerVisibleClaims(k.ctx), []);
  k.advance(1000);
  await publishClaim(k.ctx, { claim_id: 'CL1', actor: founder, rationale: 'Reviewed the contradicting evidence; reinstating with caveat' });
  assert.equal(await claimStatus(k.ctx, 'CL1'), 'published');
  await suspendClaim(k.ctx, { claim_id: 'CL1', actor: operator, reason: 'new doubt' });
  assert.equal(await claimStatus(k.ctx, 'CL1'), 'suspended');
  await k.dispose();
});

test('Scheduler: lapsing reply promise gets an honest holding message (rule-bound), never a silent drop; hold-safe when rules unadopted', async () => {
  const k = await kernel();
  const c = await receiveCase(k.ctx, { text: 'hello we lose track of enquiries', email: 'h@i.co', door: 'public' });
  k.advance(25 * 3600 * 1000);
  const r = await runScheduled(k.ctx);
  assert.equal(r.holding_replies, 1);
  const open = await k.db.all("select kind from event where case_id = ? and kind = 'commitment.reply_due' and not exists (select 1 from event r where r.resolves = event.id)", [c.id]);
  assert.equal(open.length, 1); // the real reply is still owed
  assert.equal((await runScheduled(k.ctx)).holding_replies, 0); // idempotent
  const k2 = await kernel({ adopt: false });
  await receiveCase(k2.ctx, { text: 'x enquiries', email: 'j@k.co', door: 'public' });
  k2.advance(25 * 3600 * 1000);
  const r2 = await runScheduled(k2.ctx);
  assert.equal(r2.holding_replies, 0);
  assert.ok(r2.exceptions.includes('rules_not_adopted'));
  await k.dispose(); await k2.dispose();
});

test('Weekly review reports Founder minutes and delegation; learning records a decision but changes nothing', async () => {
  const k = await kernel();
  await seeded(k);
  k.advance(3600 * 1000);
  const w = await weeklyReport(k.ctx);
  assert.ok(w.founder_minutes.total >= 38); // 8 (activation) + 30 (delivery)
  assert.ok(w.delegation.delegated_decisions >= 2);
  assert.equal(w.chains.ok, true);
  const before = (await k.db.first<{ c: number }>("select count(*) c from offering"))!.c;
  const id = await recordLearning(k.ctx, { actor: founder, finding: 'Follow-up need recurs', change: 'consider cheaper entry offer', expected_effect: 'more first-time requests', measurement_date: '2026-12-20', rationale: 'Weekly review', minutes: 5 });
  assert.ok(id);
  assert.equal((await k.db.first<{ c: number }>("select count(*) c from offering"))!.c, before);
  await expectReject(recordLearning(k.ctx, { actor: operator, finding: 'x', rationale: 'operator trying to record learning' }), /founder-only/);
  await k.dispose();
});

test('Halt blocks acceptance and scheduling but not stopping; resume is the Founder', async () => {
  const k = await kernel();
  const { inj } = await seeded(k);
  await haltSystem(k.ctx, operator, 'misrouting suspected', 'quality_concern');
  const c2 = await receiveCase(k.ctx, { text: 'enquiries again', email: 'm@n.co', door: 'public' });
  await requestOffering(k.ctx, c2.id, inj.fingerprint, system).catch((e) => assert.match(String(e.message), /halted/));
  k.advance(25 * 3600 * 1000);
  assert.ok((await runScheduled(k.ctx)).skipped);
  await resumeSystem(k.ctx, founder, 'Reviewed; resuming after fixing the routing.');
  await k.dispose();
});

test('Pre-customer #17: erasure survives restore (old backup, erasure recorded after export), restore is recorded, old exports can be purged', async () => {
  const { erasePartyPii } = await import('../src/kernel/consent.ts');
  const { erasedSince, recordRestoreCompleted, purgeExports } = await import('../src/kernel/backup.ts');
  const k = await kernel();
  const { c } = await seeded(k);
  const m = await exportAll(k.db, k.artifacts, { now: k.ctx.now(), vault: k.vault, vaultTarget: k.artifacts });
  k.clock.t = new Date(k.clock.t.getTime() + 3600_000);
  await erasePartyPii(k.ctx, c.party_id!, founder, 'Party asked for deletion of their data');
  assert.equal(await k.vault.get(`case/${c.id}/0001.json`), null);
  const fresh = await kernel({ migrate: false, adopt: false, genesis: false });
  // Restoring the OLDER export would bring the text back; the live erasure log suppresses it.
  const rep = await restoreInto(fresh.db, k.artifacts, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }], { vaultSource: k.artifacts, vaultInto: fresh.vault, erasedSince: await erasedSince(k.db, m.created_at) });
  assert.equal(rep.ok, true, JSON.stringify(rep.checks.filter((x) => !x.ok)));
  assert.equal(await fresh.vault.get(`case/${c.id}/0001.json`), null);
  assert.ok(rep.checks.some((x) => x.name.startsWith('erased personal data')));
  await recordRestoreCompleted(fresh.ctx, { prefix: m.prefix, report: rep, performed_by: 'person:founder-test' });
  assert.ok(await fresh.db.first("select 1 x from event where kind = 'system.restore_verified'"));
  // retention: only the newest export is kept
  k.clock.t = new Date(k.clock.t.getTime() + 86_400_000);
  const m2 = await exportAll(k.db, k.artifacts, { now: k.ctx.now(), vault: k.vault, vaultTarget: k.artifacts });
  const dropped = await purgeExports([k.artifacts], 1);
  assert.deepEqual(dropped, [m.prefix]);
  assert.equal(await k.artifacts.get(`${m.prefix}/vault.jsonl`), null);
  assert.ok(await k.artifacts.get(`${m2.prefix}/manifest.json`));
  await k.dispose(); await fresh.dispose();
});
