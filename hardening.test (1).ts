import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kernel, expectReject, payTrusted } from './helpers.ts';
import type { TestKernel } from './helpers.ts';
import { injectManifest, validateVersion, prepareActivationPack } from '../src/offering/injection.ts';
import { decidePack } from '../src/offering/activation.ts';
import { acceptCase, receiveCase, requestOffering, reviewCase } from '../src/kernel/cases.ts';
import { recordCharge, issueRefund, ledgerTotals } from '../src/kernel/ledger.ts';

const founder = { kind: 'founder', id: 'person:founder-test' } as const;
const operator = { kind: 'operator', id: 'person:op1' } as const;
const system = { kind: 'system', id: 'kernel' } as const;
const base = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'manifests', 'REHEARSAL-follow-up-review.json'), 'utf8'));

async function live(k: TestKernel, capacity: number) {
  const m = structuredClone(base); m.terms.capacity = capacity; m.terms.price_paise = 0; m.substance.offering_key = 'cap-test';
  const inj = await injectManifest(k.ctx, m, operator);
  await validateVersion(k.ctx, inj.version_hash, operator);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  await decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: founder, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading.', why_now: 'existing_customer_request', accepted_gaps: p.pack.items['17_missing_items'].map((x) => x.id) });
  return inj;
}
const requested = async (k: TestKernel, fp: string, i: number) => {
  const c = await receiveCase(k.ctx, { text: `we forget to follow up ${i}`, email: `u${i}@x.co`, door: 'public' });
  await requestOffering(k.ctx, c.id, fp, { kind: 'party', id: 'p' });
  await reviewCase(k.ctx, c.id, operator, 'no regulated content seen');
  return c;
};

test('RACE: two concurrent accepts of one case produce exactly one acceptance', async () => {
  const k = await kernel();
  const inj = await live(k, 10);
  const c = await requested(k, inj.fingerprint, 1);
  const r = await Promise.allSettled([acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator }), acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator })]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((await k.db.first<{ c: number }>("select count(*) c from decision where kind = 'case.accept' and subject_ref = ?", [c.id]))!.c, 1);
  await k.dispose();
});

test('RACE: concurrent accepts cannot exceed offering capacity', async () => {
  const k = await kernel();
  const inj = await live(k, 2);
  const cs = [];
  for (let i = 0; i < 5; i++) cs.push(await requested(k, inj.fingerprint, i));
  const r = await Promise.allSettled(cs.map((c) => acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator })));
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 2);
  assert.equal((await k.db.first<{ c: number }>("select count(*) c from situation_case where stage = 'accepted'"))!.c, 2);
  await k.dispose();
});

test('Refunds cannot cumulatively exceed the original charge (code and data layer)', async () => {
  const k = await kernel();
  const inj = await live(k, 5);
  const c = await receiveCase(k.ctx, { text: 'follow up trouble', email: 'z@x.co', door: 'public' });
  await payTrusted(k, { pay_ref: 'UTR10001', amount_paise: 400000, case_id: c.id, party_id: c.party_id! });
  await issueRefund(k.ctx, { rail: 'upi', original_pay_ref: 'UTR10001', refund_ref: 'R1', amount_paise: 300000, actor: operator, rationale: 'first partial refund', reason_code: 'quality' });
  await expectReject(issueRefund(k.ctx, { rail: 'upi', original_pay_ref: 'UTR10001', refund_ref: 'R2', amount_paise: 300000, actor: founder, rationale: 'second refund would exceed the charge', reason_code: 'quality' }), /refund/);
  assert.equal((await ledgerTotals(k.ctx)).net, 100000);
  void inj;
  await k.dispose();
});

test('Delegated acceptance needs a human review of the case (keyword filter alone is not enough)', async () => {
  const k = await kernel();
  const inj = await live(k, 5);
  const c = await receiveCase(k.ctx, { text: 'we forget to follow up', email: 'q@x.co', door: 'public' });
  await requestOffering(k.ctx, c.id, inj.fingerprint, { kind: 'party', id: 'p' });
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator }), /human_reviewed/);
  await expectReject(reviewCase(k.ctx, c.id, system, 'automated'), /human/);
  await reviewCase(k.ctx, c.id, operator, 'read the request; nothing regulated');
  await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator });
  await k.dispose();
});

import { retireVersion } from '../src/offering/activation.ts';
import { availability } from '../src/kernel/availability.ts';
import { recordCharge as rc } from '../src/kernel/ledger.ts';

test('T10 learning changes an Offering: a withdrawn version becomes unavailable, history stays attributable, operators cannot retire it', async () => {
  const k = await kernel();
  const inj = await live(k, 5);
  const c = await requested(k, inj.fingerprint, 1);
  await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: operator });
  await expectReject(retireVersion(k.ctx, { version_hash: inj.version_hash, to: 'withdrawn', actor: operator, rationale: 'operator trying to withdraw' }), /founder-only/);
  await retireVersion(k.ctx, { version_hash: inj.version_hash, to: 'withdrawn', actor: founder, rationale: 'Learning review: the offer does not fit the need we keep seeing.', minutes: 4 });
  assert.equal((await availability(k.ctx, inj.fingerprint)).reason, 'version_not_valid');
  const c2 = await receiveCase(k.ctx, { text: 'we forget to follow up again', email: 'n@x.co', door: 'public' });
  await expectReject(requestOffering(k.ctx, c2.id, inj.fingerprint, { kind: 'party', id: 'p' }), /not available/);
  const old = await k.db.first<{ offering_version: string; stage: string }>('select offering_version, stage from situation_case where id = ?', [c.id]);
  assert.equal(old!.offering_version, inj.version_hash); // the customer's history still points at the exact version they received
  await expectReject(k.db.run("update offering set status = 'validated' where version_hash = ? and record_type = 'version'", [inj.version_hash]), /lifecycle/); // no quiet resurrection
  void rc;
  await k.dispose();
});
