import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kernel, expectReject, payTrusted } from './helpers.ts';
import type { TestKernel } from './helpers.ts';
import { injectManifest, validateVersion, prepareActivationPack } from '../src/offering/injection.ts';
import { decidePack, pauseActivation, resumeActivation, closeActivation } from '../src/offering/activation.ts';
import { acceptCase, closeCase, declineCase, receiveCase, recordDelivery, requestOffering, interpretCase, reviewCase } from '../src/kernel/cases.ts';
import { recordCharge, issueRefund, ledgerTotals } from '../src/kernel/ledger.ts';
import { recordBaseline, recordOutcome } from '../src/kernel/outcome.ts';
import { availability } from '../src/kernel/availability.ts';
import { setCovered } from '../src/kernel/authority.ts';
import { verifyAllChains } from '../src/kernel/events.ts';

const founder = { kind: 'founder', id: 'person:founder-test' } as const;
const operator = { kind: 'operator', id: 'person:op1' } as const;
const system = { kind: 'system', id: 'kernel' } as const;
const manifest = (n: string) => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'manifests', n), 'utf8'));
const SOFT = ['content.audience'];

async function liveOffering(k: TestKernel, file = 'REHEARSAL-follow-up-review.json') {
  const inj = await injectManifest(k.ctx, manifest(file), operator);
  const v = await validateVersion(k.ctx, inj.version_hash, operator);
  assert.equal(v.validated, true, JSON.stringify(v.blockers));
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  const soft = p.pack.items['17_missing_items'].filter((x) => x.severity === 'soft').map((x) => x.id);
  const d = await decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: founder, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading the pack.', why_now: 'existing_customer_request', accepted_gaps: soft, minutes: 9 });
  return { inj, p, d };
}

test('injection is idempotent and a draft has no authority: no activation exists until the Founder decides', async () => {
  const k = await kernel();
  const a = await injectManifest(k.ctx, manifest('REHEARSAL-follow-up-check.json'), operator);
  const b = await injectManifest(k.ctx, manifest('REHEARSAL-follow-up-check.json'), operator);
  assert.equal(a.version_hash, b.version_hash);
  assert.equal(b.created, false);
  assert.equal((await k.db.first("select count(*) c from offering where record_type = 'activation'"))!.c, 0);
  const av = await availability(k.ctx, a.fingerprint);
  assert.equal(av.available, false);
  await k.dispose();
});

test('Pack has exactly the 20 items of section 37 and carries no authority', async () => {
  const k = await kernel();
  const inj = await injectManifest(k.ctx, manifest('REHEARSAL-follow-up-check.json'), operator);
  await validateVersion(k.ctx, inj.version_hash, operator);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  assert.equal(Object.keys(p.pack.items).length, 20);
  assert.equal(p.pack.items['18_proposed_authority_action'].authority, false);
  assert.equal(p.readiness.reach.status === 'ready' || p.readiness.reach.status === 'gap', true);
  await k.dispose();
});

test('Invariants 2,3,9: validation is not approval; operators cannot activate; hard blockers cannot be accepted', async () => {
  const k = await kernel();
  const inj = await injectManifest(k.ctx, manifest('REHEARSAL-follow-up-review.json'), operator);
  await validateVersion(k.ctx, inj.version_hash, operator);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  const base = { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate' as const, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading the pack.', why_now: 'existing_customer_request' };
  await expectReject(decidePack(k.ctx, { ...base, actor: operator }), /founder-only/);
  await expectReject(decidePack(k.ctx, { ...base, actor: founder }), /soft gaps must each be explicitly accepted/); // silence is not approval of gaps
  await expectReject(decidePack(k.ctx, { ...base, actor: founder, accepted_gaps: p.pack.items['17_missing_items'].map((x) => x.id), why_now: undefined }), /why now/);
  // Data layer: even a direct insert cannot create an activation without a founder decision
  await expectReject(k.db.run("insert into offering(id,record_type,offering_key,version_hash,terms_id,channel,fingerprint,status,body_json,body_hash,decision_id,created_at,updated_at) values ('x','activation','k',?,?,'direct','fp','open','{}','h',null,'t','t')", [inj.version_hash, inj.terms_id]), /authority|readiness/);
  // Regulated / closed class can never be accepted as a gap
  const reg = manifest('REHEARSAL-follow-up-review.json'); reg.substance.offering_key = 'reg-x'; reg.substance.class = 'regulated'; reg.substance.legal.regulated = true;
  const ri = await injectManifest(k.ctx, reg, operator);
  await validateVersion(k.ctx, ri.version_hash, operator);
  const rp = await prepareActivationPack(k.ctx, ri.version_hash, ri.terms_id, system);
  assert.equal(rp.pack.items['18_proposed_authority_action'].proposal, 'partner_refer');
  await expectReject(decidePack(k.ctx, { ...base, version_hash: ri.version_hash, terms_id: ri.terms_id, reviewed_pack_hash: rp.pack_hash, actor: founder, accepted_gaps: rp.pack.items['17_missing_items'].map((x) => x.id) }), /hard blockers/);
  await k.dispose();
});

test('Stale pack: approval is refused if the pack moved after the Founder reviewed it', async () => {
  const k = await kernel();
  const inj = await injectManifest(k.ctx, manifest('REHEARSAL-follow-up-review.json'), operator);
  await validateVersion(k.ctx, inj.version_hash, operator);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  await expectReject(decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: founder, reviewed_pack_hash: 'not-what-was-reviewed', rationale: 'Approved after reading the pack.', why_now: 'existing_customer_request', accepted_gaps: [] }), /pack changed/);
  assert.ok(p.pack_hash);
  await k.dispose();
});

test('FULL CHAIN: situation -> pathway -> offer -> authorised activation -> payment -> accept -> delivery -> outcome', async () => {
  const k = await kernel();
  const { inj } = await liveOffering(k);
  const c = await receiveCase(k.ctx, { text: 'Our team forgets to follow up after quotes and we lose track of enquiries.', email: 'Owner@Example.com', name: 'Asha', door: 'public' });
  const r = await interpretCase(k.ctx, c.id);
  assert.deepEqual(r.tags.includes('follow-up'), true);
  await requestOffering(k.ctx, c.id, inj.fingerprint, { kind: 'party', id: 'asha' });
  // Not accepted without payment: operator acts only under the rule, whose conditions the kernel establishes
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator }), /payment_received_or_free/);
  await payTrusted(k, { pay_ref: 'UTR123456', amount_paise: 490000, case_id: c.id, party_id: c.party_id! });
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator }), /human_reviewed/);
  await reviewCase(k.ctx, c.id, operator, 'read it; nothing regulated');
  const acc = await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator, minutes: 2 });
  const row = (await k.db.first<{ stage: string; offering_version: string; accepted_decision_id: string }>('select * from situation_case where id = ?', [c.id]))!;
  assert.equal(row.stage, 'accepted');
  assert.equal(row.offering_version, inj.version_hash); // customer history attributable to the version used
  assert.equal(row.accepted_decision_id, acc.decision_id);
  await recordBaseline(k.ctx, { case_id: c.id, actor: operator, baseline: '0 tracked follow-ups', method: 'intake question' });
  await recordDelivery(k.ctx, { case_id: c.id, actor: founder, summary: 'Session held; notes sent', content: 'Written notes ...', minutes: 45, final: true });
  // Independence: the deliverer cannot self-measure the outcome
  await expectReject(recordOutcome(k.ctx, { case_id: c.id, actor: founder, result: 'achieved', source: 'observed' }), /someone other than the deliverer/);
  await recordOutcome(k.ctx, { case_id: c.id, actor: operator, result: 'achieved', source: 'party_report', note: 'Started a tracked list' });
  await closeCase(k.ctx, c.id, operator);
  // Attribution is immutable
  await expectReject(k.db.run("update situation_case set offering_version = 'other' where id = ?", [c.id]), /attribution/);
  // Personal data is not in the immutable events; erasure leaves the chain intact
  const leak = await k.db.first("select count(*) c from event where payload_json like '%Owner@Example%' or payload_json like '%Asha%'");
  assert.equal(leak!.c, 0);
  assert.equal((await verifyAllChains(k.db)).ok, true);
  const t = await ledgerTotals(k.ctx);
  assert.equal(t.net, 490000);
  await k.dispose();
});

test('Invariant 6/5: activated versions are immutable; a case cannot be accepted without a decision (data layer)', async () => {
  const k = await kernel();
  const { inj } = await liveOffering(k);
  await expectReject(k.db.run("update offering set body_json = '{}' where version_hash = ?", [inj.version_hash]), /immutable/);
  const c = await receiveCase(k.ctx, { text: 'enquiries slipping', email: 'a@b.co', door: 'public' });
  await expectReject(k.db.run("update situation_case set stage = 'accepted', offering_version = ?, activation_id = 'x' where id = ?", [inj.version_hash, c.id]), /authority/);
  await k.dispose();
});

test('Regulated requests are never accepted into the catalogue; honest decline is allowed under its rule', async () => {
  const k = await kernel();
  const { inj } = await liveOffering(k);
  const c = await receiveCase(k.ctx, { text: 'We need legal advice on a regulated compliance filing for our enquiries', email: 'x@y.co', door: 'public' });
  const r = await interpretCase(k.ctx, c.id);
  assert.equal(r.regulated, true);
  await expectReject(requestOffering(k.ctx, c.id, inj.fingerprint, system), /regulated/);
  await declineCase(k.ctx, { case_id: c.id, actor: operator, reason: 'Regulated work is outside what Archeana offers', reason_code: 'regulated', refer_to: 'a qualified professional' });
  assert.equal((await k.db.first<{ stage: string }>('select stage from situation_case where id = ?', [c.id]))!.stage, 'referred');
  await k.dispose();
});

test('Invariant 10/15: suspend easily, expand only by authority; covered flag makes founder-dependent offers wait', async () => {
  const k = await kernel();
  const { inj } = await liveOffering(k);
  assert.equal((await availability(k.ctx, inj.fingerprint)).available, true);
  await setCovered(k.ctx, operator, true, 'Founder travelling');
  assert.equal((await availability(k.ctx, inj.fingerprint)).reason, 'founder_covered_waitlist');
  await setCovered(k.ctx, operator, false, 'Founder back');
  await pauseActivation(k.ctx, { fingerprint: inj.fingerprint, actor: operator, trigger: 'capacity concern recorded', reason_code: 'capacity' });
  assert.equal((await availability(k.ctx, inj.fingerprint)).reason, 'activation_not_open');
  // operator-paused work cannot be resumed by the system rule, and operator cannot resume at all
  await expectReject(resumeActivation(k.ctx, { fingerprint: inj.fingerprint, actor: operator, rationale: 'reopen' }), /R-RESUME|not permit|covers|rule/);
  await expectReject(resumeActivation(k.ctx, { fingerprint: inj.fingerprint, actor: system, rationale: 'auto', trigger_cleared: true }), /paused_by_system/);
  await resumeActivation(k.ctx, { fingerprint: inj.fingerprint, actor: founder, rationale: 'Capacity restored' });
  assert.equal((await availability(k.ctx, inj.fingerprint)).available, true);
  await expectReject(closeActivation(k.ctx, { fingerprint: inj.fingerprint, actor: operator, rationale: 'close it' }), /founder-only/);
  await closeActivation(k.ctx, { fingerprint: inj.fingerprint, actor: founder, rationale: 'Retiring the offering' });
  await k.dispose();
});

test('Refunds only through a refund decision within policy; beyond policy needs the Founder', async () => {
  const k = await kernel();
  const { inj } = await liveOffering(k);
  const c = await receiveCase(k.ctx, { text: 'follow up problems', email: 'r@s.co', door: 'public' });
  await payTrusted(k, { pay_ref: 'UTR10001', amount_paise: 490000, case_id: c.id, party_id: c.party_id! });
  await expectReject(k.db.run("insert into payment_ledger(id,ts,entry_type,status,rail,pay_ref,amount_paise,refs_pay_ref,recorded_by) values ('r','t','refund','received','upi','R0',1,'UTR10001','op')"), /refund decision/);
  await issueRefund(k.ctx, { rail: 'upi', original_pay_ref: 'UTR10001', refund_ref: 'RF1', amount_paise: 100000, actor: operator, rationale: 'Goodwill within policy', reason_code: 'goodwill_beyond_policy' });
  k.advance(20 * 24 * 3600 * 1000);
  await expectReject(issueRefund(k.ctx, { rail: 'upi', original_pay_ref: 'UTR10001', refund_ref: 'RF2', amount_paise: 100000, actor: operator, rationale: 'late refund', reason_code: 'quality' }), /founder-only/);
  await issueRefund(k.ctx, { rail: 'upi', original_pay_ref: 'UTR10001', refund_ref: 'RF2', amount_paise: 100000, actor: founder, rationale: 'Founder approves beyond policy', reason_code: 'quality' });
  assert.equal((await ledgerTotals(k.ctx)).net, 290000);
  void inj;
  await k.dispose();
});
