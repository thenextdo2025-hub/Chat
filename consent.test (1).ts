import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { kernel, expectReject } from './helpers.ts';
import { receiveCase } from '../src/kernel/cases.ts';
import { recordConsent } from '../src/kernel/consent.ts';
import { useCaseContent, withdrawalImpact } from '../src/kernel/use.ts';

const operator = { kind: 'operator', id: 'person:op1' } as const;
const root = join(import.meta.dirname, '..', 'src');

test('Pre-customer #11: non-service use of case content needs a current consent, is recorded, and stops on withdrawal', async () => {
  const k = await kernel();
  const c = await receiveCase(k.ctx, { text: 'We forget follow-ups', email: 'a@example.org', door: 'public' });
  await expectReject(useCaseContent(k.ctx, { case_id: c.id, purpose: 'research', actor: operator, reason: 'pattern study' }), /no current consent/);
  const anon = await receiveCase(k.ctx, { text: 'no identity here', door: 'public' });
  await expectReject(useCaseContent(k.ctx, { case_id: anon.id, purpose: 'research', actor: operator, reason: 'pattern study' }), /no identified party/);
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'research', action: 'grant', source: 'form', notice_version: 'notice-v1', actor: { kind: 'party', id: 'pty' } });
  const text = await useCaseContent(k.ctx, { case_id: c.id, purpose: 'research', actor: operator, reason: 'pattern study' });
  assert.match(text!, /follow-ups/);
  const used = await k.db.first<{ consent_id: string; purpose: string }>("select consent_id, purpose from event where kind = 'data.used'");
  assert.equal(used!.purpose, 'research'); assert.ok(used!.consent_id);
  assert.equal((await withdrawalImpact(k.ctx, c.party_id!, 'research')).uses, 1);
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'research', action: 'withdraw', source: 'form', notice_version: 'notice-v1', actor: { kind: 'party', id: 'pty' } });
  await expectReject(useCaseContent(k.ctx, { case_id: c.id, purpose: 'research', actor: operator, reason: 'pattern study' }), /no current consent/);
  // the database itself refuses a data.used event that cites a withdrawn consent, even if code is bypassed
  await expectReject(k.db.run("insert into event(stream,seq,ts,recorded_at,kind,actor_kind,actor_id,purpose,party_id,consent_id,payload_json,prev_hash,hash,environment,hv) values ('case:x',1,'t','t','data.used','operator','person:op1','research',?,?,'{}','','h','test',2)", [c.party_id, used!.consent_id]), /consent/);
  await k.dispose();
});

test('Pre-customer #11 (structural): case content is read from the vault only in the sanctioned modules', () => {
  const allowed = new Set(['kernel/cases.ts', 'kernel/consent.ts', 'kernel/backup.ts', 'offering/injection.ts', 'kernel/context.ts', 'db/repository.ts']);
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const f of walk(root).filter((f) => f.endsWith('.ts'))) {
    const rel = f.slice(root.length + 1);
    if (/vault\.(get|list)\(/.test(readFileSync(f, 'utf8'))) assert.ok(allowed.has(rel), `${rel} reads the vault directly; route it through kernel/use.ts or cases.caseText`);
  }
  // and nothing outside the use door calls caseText for a non-service reason
  const callers = walk(root).filter((f) => f.endsWith('.ts') && /caseText\(/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(root.length + 1)).sort();
  assert.deepEqual(callers, ['kernel/cases.ts', 'kernel/use.ts', 'worker/operator.ts']);
});
