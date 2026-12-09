// GATE 1 remediation tests: M1 (genesis), M2 (environment binding), M3 (payment segregation of duties),
// M4 (withdrawal / erasure operable), M5 (named human identity). Evidence class: L (local automated). Nothing here is I or R.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Miniflare } from 'miniflare';
import { kernel, expectReject, payTrusted, KV_TEST, FOUNDER, OPERATOR, MIGRATION_SQL, rulesDoc, vocabDoc, reasonsDoc } from './helpers.ts';
import type { TestKernel } from './helpers.ts';
import { d1Db, splitStatements } from '../src/db/repository.ts';
import { kvStore } from '../src/db/kv.ts';
import { makeCtx } from '../src/kernel/context.ts';
import { genesis, assertCanonicalSchema } from '../src/kernel/genesis.ts';
import { commitFounderRulesAdoption } from '../src/kernel/authority.ts';
import { verifyAllChains } from '../src/kernel/events.ts';
import { injectManifest, validateVersion, prepareActivationPack } from '../src/offering/injection.ts';
import { decidePack } from '../src/offering/activation.ts';
import { acceptCase, receiveCase, requestOffering, reviewCase } from '../src/kernel/cases.ts';
import { confirmPayment, recordCharge, receivedForCase } from '../src/kernel/ledger.ts';
import { recordConsent, hasConsent } from '../src/kernel/consent.ts';
import { routes as operatorRoutes } from '../src/worker/operator.ts';
import { route, buildCtx } from '../src/worker/common.ts';
import type { Env } from '../src/worker/common.ts';
import { resetJwksCache } from '../src/worker/access.ts';
import type { Jwk } from '../src/worker/access.ts';

const root = join(import.meta.dirname, '..');
const system = { kind: 'system', id: 'kernel' } as const;
const manifest = JSON.parse(readFileSync(join(root, 'manifests', 'REHEARSAL-follow-up-review.json'), 'utf8'));
const canonicalDecl = JSON.parse(readFileSync(join(root, 'schema/CANONICAL.json'), 'utf8')) as { triggers: string[]; tables: string[]; views: string[] };

async function envFor(k: TestKernel, over: Partial<Env> = {}): Promise<Env> {
  return {
    DB: (await k.mf.getD1Database('DB')) as never, VAULT: (await k.mf.getKVNamespace('VAULT')) as never, ARTIFACTS: (await k.mf.getKVNamespace('ARTIFACTS')) as never,
    PEPPER: 'test-pepper', LINK_SECRET: 'test-link-secret', FOUNDER_TOKEN: 'ft', OPERATOR_TOKEN: 'ot',
    FOUNDER_ID: 'person:founder-test', OPERATOR_ID: 'person:operator-test', ENVIRONMENT: 'test', ...over,
  } as Env;
}

async function offering(k: TestKernel) {
  const inj = await injectManifest(k.ctx, manifest, OPERATOR);
  await validateVersion(k.ctx, inj.version_hash, OPERATOR);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  await decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: FOUNDER, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading.', why_now: 'existing_customer_request', accepted_gaps: p.pack.items['17_missing_items'].map((x) => x.id), minutes: 8 });
  return inj;
}
async function requested(k: TestKernel, inj: { fingerprint: string }, email: string) {
  const c = await receiveCase(k.ctx, { text: 'We forget to follow up after quotes.', email, name: 'Pat', door: 'public' });
  await requestOffering(k.ctx, c.id, inj.fingerprint, { kind: 'party', id: 'p' });
  await reviewCase(k.ctx, c.id, OPERATOR, 'read it; nothing regulated');
  return c;
}

// ===================================================================================== M1 / V-01
test('M1: genesis works on a database produced by the ACTUAL wrangler migration path (no schema_migrations table exists)', { timeout: 170000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wr-m1-'));
  try {
    cpSync(join(root, 'migrations'), join(dir, 'migrations'), { recursive: true });
    cpSync(join(root, 'wrangler.operator.toml'), join(dir, 'wrangler.operator.toml'));
    const wr = join(root, 'node_modules/.bin/wrangler');
    const r = spawnSync(wr, ['d1', 'migrations', 'apply', 'archeana', '--local', '--persist-to', join(dir, 'state'), '-c', 'wrangler.operator.toml'], { cwd: dir, encoding: 'utf8', timeout: 150000, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_UPDATE_NOTIFIER: '1' } });
    assert.match(r.stdout + r.stderr, /46 commands executed successfully/);
    // The same file wrangler wrote is opened by Miniflare under the same database_id.
    const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } }', d1Persist: join(dir, 'state/v3/d1'), d1Databases: { DB: 'REPLACE_WITH_D1_ID' }, kvNamespaces: ['VAULT', 'ARTIFACTS'] });
    try {
      const db = d1Db((await mf.getD1Database('DB')) as never);
      // 1. the precondition the old genesis relied on is ABSENT, and wrangler's own table is present
      assert.equal(await db.first("select name from sqlite_master where name = 'schema_migrations'"), null);
      assert.ok(await db.first("select name from sqlite_master where name = 'd1_migrations'"));
      const ctx = await makeCtx({ db, vault: kvStore((await mf.getKVNamespace('VAULT')) as never, KV_TEST), artifacts: kvStore((await mf.getKVNamespace('ARTIFACTS')) as never, KV_TEST), now: () => new Date('2026-12-09T08:00:00Z'), rules: rulesDoc, vocabulary: vocabDoc, reasons: reasonsDoc, environment: 'rehearsal', secrets: { pepper: 'p', linkSecret: 'l' } });
      // 2. genesis
      const g = await genesis(ctx, 'person:founder-test');
      const payload = JSON.parse(g.payload_json);
      assert.equal(payload.environment, 'rehearsal');
      assert.equal(payload.declared_schema_sha256, '9f6b279490cbbbe0cf02cc6f4d00239c9b893feae019cf7604d99ba4f0ecdb4b');
      // 3. canonical schema / 4. canonical triggers: exactly the declared objects exist
      const names = async (t: string) => (await db.all<{ name: string }>('select name from sqlite_master where type = ? and name not like \'sqlite_%\' and name not like \'%d1_migrations%\' and name not like \'_cf_%\'', [t])).map((x) => x.name).sort();
      assert.deepEqual(await names('trigger'), [...canonicalDecl.triggers].sort());
      assert.equal((await names('trigger')).length, 24);
      assert.deepEqual((await names('table')).filter((n) => canonicalDecl.tables.includes(n)).sort(), [...canonicalDecl.tables].sort());
      // 5. normal operation: adoption decision + chain verification + triggers actually fire
      await commitFounderRulesAdoption(ctx, FOUNDER, 'Adopting standing rules for the wrangler-migrated rehearsal database.');
      assert.equal((await verifyAllChains(db)).ok, true);
      await expectReject(db.run("update event set kind = 'x' where id = 1"), /append_only/);
      // 6. no false success: a second genesis is refused
      await expectReject(genesis(ctx, 'person:founder-test'), /already has a genesis/);
    } finally { await mf.dispose(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1: genesis refuses an unmigrated database and a partially migrated one (no false success) and names what is missing', async () => {
  const empty = await kernel({ migrate: false, genesis: false, adopt: false });
  await expectReject(genesis(empty.ctx, 'person:founder-test'), /canonical schema.*missing: table:party/);
  await expectReject(assertCanonicalSchema(empty.db), /missing/);
  await empty.dispose();
  const part = await kernel({ genesis: false, adopt: false });
  await part.db.run('drop trigger ledger_no_update');
  await expectReject(genesis(part.ctx, 'person:founder-test'), /missing: trigger:ledger_no_update/);
  assert.equal(await part.db.first("select 1 x from event where kind = 'system.genesis'"), null, 'no genesis event was written');
  await part.dispose();
});

test('M1: the declared canonical object lists are exactly what 0001_core.sql creates (genesis checks the declaration)', () => {
  const stmts = splitStatements(MIGRATION_SQL).join('\n');
  const found = (re: RegExp) => [...stmts.matchAll(re)].map((m) => m[1]).sort();
  assert.deepEqual(found(/create trigger (\w+)/g), [...canonicalDecl.triggers].sort());
  assert.deepEqual(found(/create table (\w+)/g), [...canonicalDecl.tables].sort());
  assert.deepEqual(found(/create view (\w+)/g), [...canonicalDecl.views].sort());
});

// ===================================================================================== M2 / V-09
test('M2: a Worker whose ENVIRONMENT differs from the database genesis environment refuses to operate, in BOTH directions', async () => {
  for (const [dbEnv, workerEnv] of [['rehearsal', 'production'], ['production', 'rehearsal']] as const) {
    const k = await kernel({ environment: dbEnv });
    const mismatched = await envFor(k, { ENVIRONMENT: workerEnv, ...(workerEnv === 'production' ? { ACCESS_TEAM_DOMAIN: undefined } : {}) });
    await expectReject(buildCtx(mismatched), /environment mismatch.*Worker is '(production|rehearsal)'.*created as '(production|rehearsal)'/);
    // and through the HTTP route layer (identity first, then environment): a valid founder token on the wrong-environment Worker still gets nothing
    const e2 = await envFor(k, { ENVIRONMENT: workerEnv, ACCESS_TEAM_DOMAIN: undefined });
    const res = await route(new Request('http://x/api/inbox', { headers: { authorization: 'Bearer ft' } }), operatorRoutes(e2));
    assert.notEqual(res.status, 200);
    const matching = await envFor(k, { ENVIRONMENT: dbEnv });
    assert.equal((await buildCtx(matching)).environment, dbEnv);
    await k.dispose();
  }
});

test('M2: ungenesised database is refused by every route except genesis/status/whoami; genesis needs confirm_environment equal to the Worker environment', async () => {
  const k = await kernel({ migrate: true, genesis: false, adopt: false, environment: 'rehearsal' });
  const env = await envFor(k, { ENVIRONMENT: 'rehearsal' });
  const call = (m: string, p: string, body?: unknown, tok = 'ft') => route(new Request('http://x' + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), operatorRoutes(env));
  assert.equal((await call('GET', '/api/inbox')).status, 409);
  const st = await (await call('GET', '/api/status')).json() as { genesis_environment: string | null; environment: string };
  assert.equal(st.genesis_environment, null); assert.equal(st.environment, 'rehearsal');
  assert.equal((await call('POST', '/api/genesis', {}, 'ot')).status, 403);                 // operator cannot
  assert.equal((await call('POST', '/api/genesis', {})).status, 409);                       // no confirmation -> refused
  assert.equal((await call('POST', '/api/genesis', { confirm_environment: 'production' })).status, 409); // wrong label -> refused
  assert.equal(await k.db.first("select 1 x from event"), null, 'nothing was written by the refusals');
  assert.equal((await call('POST', '/api/genesis', { confirm_environment: 'rehearsal' })).status, 200);
  assert.equal(((await (await call('GET', '/api/status')).json()) as { genesis_environment: string }).genesis_environment, 'rehearsal');
  await k.dispose();
});

// ===================================================================================== M3 / V-02 (+ V-10)
test('M3: operator-fabricated payment is only a CLAIM: it does not satisfy acceptance, and the operator cannot self-accept', async () => {
  const k = await kernel();
  const inj = await offering(k);
  const c = await requested(k, inj, 'fab@example.org');
  const row = await recordCharge(k.ctx, { rail: 'upi', pay_ref: 'FAKEUTR12345', amount_paise: 490000, status: 'received', case_id: c.id, recorded_by: OPERATOR });
  assert.equal(row.status, 'commitment'); assert.match(row.note, /^claimed_receipt/); assert.equal(row.decision_id, null);
  assert.ok(await k.db.first("select 1 x from event where kind = 'payment.claimed' and case_id = ?", [c.id]));
  assert.equal(await k.db.first("select 1 x from event where kind = 'payment.received' and case_id = ?", [c.id]), null);
  assert.equal(await receivedForCase(k.ctx, c.id), 0);
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: OPERATOR }), /payment_received_or_free/);
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: system }), /payment_received_or_free/);
  await k.dispose();
});

test('M3: a missing, blank or placeholder reference is refused for every actor', async () => {
  const k = await kernel();
  const inj = await offering(k);
  const c = await requested(k, inj, 'ref@example.org');
  for (const bad of ['', '   ', 'test', 'N/A', 'xxxxxx', 'ab', 'has space 123', 'TBD']) {
    await expectReject(recordCharge(k.ctx, { rail: 'upi', pay_ref: bad, amount_paise: 490000, status: 'received', case_id: c.id, recorded_by: OPERATOR }), /pay_ref/);
    await expectReject(recordCharge(k.ctx, { rail: 'upi', pay_ref: bad, amount_paise: 490000, status: 'received', case_id: c.id, recorded_by: FOUNDER, statement_ref: 'STMT-LINE-0001' }), /pay_ref/);
  }
  await expectReject(confirmPayment(k.ctx, { rail: 'upi', pay_ref: 'REAL00000001', statement_ref: '', statement_amount_paise: 1, actor: FOUNDER, case_id: c.id }), /statement_ref/);
  assert.equal(await k.db.first("select 1 x from payment_ledger"), null, 'no ledger row was written by any refusal');
  await k.dispose();
});

test('M3: Founder confirmation against the statement converts a claim into a trusted, attributable receipt; operator then accepts under the rule', async () => {
  const k = await kernel();
  const inj = await offering(k);
  const c = await requested(k, inj, 'ok@example.org');
  await recordCharge(k.ctx, { rail: 'upi', pay_ref: 'REAL00000001', amount_paise: 490000, status: 'received', case_id: c.id, recorded_by: OPERATOR });
  // only the Founder may confirm
  await expectReject(confirmPayment(k.ctx, { rail: 'upi', pay_ref: 'REAL00000001', statement_ref: 'STMT-LINE-0042', statement_amount_paise: 490000, actor: OPERATOR }), /founder/);
  await expectReject(confirmPayment(k.ctx, { rail: 'upi', pay_ref: 'REAL00000001', statement_ref: 'STMT-LINE-0042', statement_amount_paise: 490000, actor: system }), /founder/);
  // the amount on the statement must match the claim
  await expectReject(confirmPayment(k.ctx, { rail: 'upi', pay_ref: 'REAL00000001', statement_ref: 'STMT-LINE-0042', statement_amount_paise: 100, actor: FOUNDER }), /does not match the amount on the statement/);
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: OPERATOR }), /payment_received_or_free/);
  const r = await confirmPayment(k.ctx, { rail: 'upi', pay_ref: 'REAL00000001', statement_ref: 'STMT-LINE-0042', statement_amount_paise: 490000, actor: FOUNDER });
  assert.equal(r.status, 'received'); assert.ok(r.decision_id); assert.match(r.note, /confirmed_against_statement:STMT-LINE-0042/);
  const dec = await k.db.first<{ actor_kind: string; actor_id: string; kind: string; payload_json: string }>('select actor_kind, actor_id, kind, payload_json from decision where id = ?', [r.decision_id]);
  assert.equal(dec!.kind, 'payment.confirm'); assert.equal(dec!.actor_kind, 'founder'); assert.equal(dec!.actor_id, FOUNDER.id);
  const pl = JSON.parse(dec!.payload_json); assert.equal(pl.statement_ref, 'STMT-LINE-0042'); assert.equal(pl.claimed_by, OPERATOR.id);
  const ev = await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'payment.received' and case_id = ?", [c.id]);
  assert.equal(JSON.parse(ev!.payload_json).confirmed_by, FOUNDER.id);
  // idempotent
  assert.equal((await confirmPayment(k.ctx, { rail: 'upi', pay_ref: 'REAL00000001', statement_ref: 'STMT-LINE-0042', statement_amount_paise: 490000, actor: FOUNDER })).id, r.id);
  assert.equal(await receivedForCase(k.ctx, c.id), 490000);
  const acc = await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: OPERATOR });
  assert.ok(acc.decision_id);
  await k.dispose();
});

test('M3: a valid direct Founder receipt needs a statement reference; a received row without a Founder decision never counts (defence in depth)', async () => {
  const k = await kernel();
  const inj = await offering(k);
  const c = await requested(k, inj, 'direct@example.org');
  await expectReject(recordCharge(k.ctx, { rail: 'upi', pay_ref: 'DIRECT000001', amount_paise: 490000, status: 'received', case_id: c.id, recorded_by: FOUNDER }), /statement_ref/);
  // a 'received' row that arrives some other way (no decision) is not trusted
  await k.db.run("insert into payment_ledger(id,ts,entry_type,status,rail,pay_ref,amount_paise,party_id,case_id,activation_id,offering_version,terms_id,recorded_by,note) select 'forged1','t','charge','received','upi','FORGED000001',490000,party_id,id,activation_id,offering_version,null,'person:op1','' from situation_case where id = ?", [c.id]);
  assert.equal(await receivedForCase(k.ctx, c.id), 0);
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: OPERATOR }), /payment_received_or_free/);
  const ok = await recordCharge(k.ctx, { rail: 'upi', pay_ref: 'DIRECT000001', amount_paise: 490000, status: 'received', case_id: c.id, recorded_by: FOUNDER, statement_ref: 'STMT-LINE-0099' });
  assert.equal(ok.status, 'received'); assert.ok(ok.decision_id);
  await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: OPERATOR });
  await k.dispose();
});

test('M3/V-10: the Founder can still accept an unpaid priced case (D3 retained), but only as an explicit, attributable waiver', async () => {
  const k = await kernel();
  const inj = await offering(k);
  const c = await requested(k, inj, 'waive@example.org');
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: FOUNDER }), /waiver reason/);
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: FOUNDER, waive_payment_reason: 'too short' }), /waiver reason/);
  await expectReject(acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: OPERATOR, waive_payment_reason: 'Operator trying to waive the payment for a friend.' }), /payment_received_or_free/);
  const acc = await acceptCase(k.ctx, { case_id: c.id, fingerprint: inj.fingerprint, actor: FOUNDER, waive_payment_reason: 'First proof case: fee waived by the Founder for the supervised proof.' });
  const d = await k.db.first<{ payload_json: string; actor_id: string }>('select payload_json, actor_id from decision where id = ?', [acc.decision_id]);
  const w = JSON.parse(d!.payload_json).payment_waiver;
  assert.equal(w.waived_by, FOUNDER.id); assert.equal(w.price_paise, 490000); assert.match(w.reason, /fee waived/);
  const ev = await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'case.accepted' and case_id = ?", [c.id]);
  assert.ok(JSON.parse(ev!.payload_json).payment_waiver, 'the waiver is visible on the acceptance event, not hidden as ordinary payment acceptance');
  await k.dispose();
});

test('M3: the HTTP routes enforce the same: operator POST /api/payments is a claim, operator cannot hit /api/payments/confirm', async () => {
  const k = await kernel();
  const inj = await offering(k);
  const c = await requested(k, inj, 'http@example.org');
  const env = await envFor(k);
  const call = (m: string, p: string, body: unknown, tok: string) => route(new Request('http://x' + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(body) }), operatorRoutes(env));
  const a = await call('POST', '/api/payments', { rail: 'upi', pay_ref: 'HTTPUTR00001', amount_paise: 490000, status: 'received', case_id: c.id }, 'ot');
  const aj = await a.json() as { trusted: boolean; recorded_as: string; status: string };
  assert.equal(a.status, 201); assert.equal(aj.trusted, false); assert.equal(aj.recorded_as, 'claimed_receipt'); assert.equal(aj.status, 'commitment');
  assert.equal((await call('POST', `/api/cases/${c.id}/accept`, { fingerprint: inj.fingerprint }, 'ot')).status, 403);
  assert.equal((await call('POST', '/api/payments/confirm', { rail: 'upi', pay_ref: 'HTTPUTR00001', statement_ref: 'STMT-77777', statement_amount_paise: 490000 }, 'ot')).status, 403);
  const f = await call('POST', '/api/payments/confirm', { rail: 'upi', pay_ref: 'HTTPUTR00001', statement_ref: 'STMT-77777', statement_amount_paise: 490000 }, 'ft');
  assert.equal(f.status, 201); assert.equal(((await f.json()) as { trusted: boolean }).trusted, true);
  assert.equal((await call('POST', `/api/cases/${c.id}/accept`, { fingerprint: inj.fingerprint }, 'ot')).status, 200);
  await k.dispose();
});

// ===================================================================================== M4 / V-04 (operability)
async function paidCase(k: TestKernel, email: string) {
  const inj = await offering(k);
  const c = await requested(k, inj, email);
  await payTrusted(k, { pay_ref: 'M4PAY' + Math.random().toString(36).slice(2, 10), amount_paise: 490000, case_id: c.id, party_id: c.party_id! });
  return { inj, c };
}
const caller = (env: Env) => async (m: string, p: string, body: unknown, tok = 'ft') => {
  const r = await route(new Request('http://x' + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), operatorRoutes(env));
  return { status: r.status, body: (await r.json()) as any };
};

test('M4: grant -> use -> withdrawal -> blocked subsequent use -> erasure -> audit trail, all through the production routes', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const { c } = await paidCase(k, 'erase.me@example.org');
  const env = await envFor(k, { ENVIRONMENT: 'rehearsal', ENABLED_PURPOSES: 'service,research' });
  const call = caller(env);
  const pid = c.party_id!;
  // data map names the affected data without reading it
  const map = await call('GET', `/api/parties/${pid}/data-map`, undefined);
  assert.equal(map.status, 200); assert.ok(map.body.vault_objects.length >= 2); assert.deepEqual(map.body.cases, [c.id]);
  // operator can do none of it
  assert.equal((await call('POST', `/api/parties/${pid}/consent`, { purpose: 'research', action: 'grant' }, 'ot')).status, 403);
  assert.equal((await call('POST', `/api/parties/${pid}/withdraw-erase`, { rationale: 'operator attempting an erasure of a person', erase: true }, 'ot')).status, 403);
  // grant + use
  assert.equal((await call('POST', `/api/parties/${pid}/consent`, { purpose: 'research', action: 'grant', source: 'founder_recorded_from_written_request', scope: 'p' })).status, 201);
  assert.equal((await call('POST', `/api/cases/${c.id}/use`, { purpose: 'research', reason: 'Gate 1 procedure demonstration of the consent door' })).body.used, true);
  assert.equal((await call('POST', `/api/cases/${c.id}/use`, { purpose: 'service', reason: 'x' })).status, 403);
  // withdrawal blocks use
  assert.equal((await call('POST', `/api/parties/${pid}/consent`, { purpose: 'research', action: 'withdraw', source: 'written_request' })).status, 201);
  assert.equal((await call('POST', `/api/cases/${c.id}/use`, { purpose: 'research', reason: 'attempt after withdrawal' })).status, 403);
  // re-grant then the full procedure: withdraw everything and erase
  await call('POST', `/api/parties/${pid}/consent`, { purpose: 'research', action: 'grant', source: 'again' });
  const rep = await call('POST', `/api/parties/${pid}/withdraw-erase`, { rationale: 'Person emailed on 2026-12-09 asking for withdrawal and deletion of their data.', erase: true });
  assert.equal(rep.status, 200);
  const r = rep.body;
  assert.equal(r.verification.ok, true, JSON.stringify(r.verification.checks.filter((x: any) => !x.ok)));
  assert.equal(r.procedure, 'party-withdrawal-erasure-v1'); assert.equal(r.actor.kind, 'founder'); assert.match(r.authority, /Founder/);
  assert.ok(r.purposes_withdrawn.some((w: any) => w.purpose === 'research')); assert.ok(r.erased.decision_id); assert.ok(r.erased.deleted_keys.length >= 2);
  assert.ok(r.events.some((e: any) => e.kind === 'party.erased') && r.events.some((e: any) => e.kind === 'consent.withdrawn'));
  assert.ok(r.started_at && r.finished_at);
  // blocked subsequent use, no content, anonymised party, audit trail in history, chain intact
  assert.equal((await call('POST', `/api/cases/${c.id}/use`, { purpose: 'research', reason: 'after erasure' })).status, 403);
  assert.equal(await hasConsent(k.ctx, pid, 'research'), false); assert.equal(await hasConsent(k.ctx, pid, 'service'), false);
  assert.deepEqual(await k.vault.list(`case/${c.id}/`), []);
  const p = await k.db.first<{ vault_ref: string | null; email_hash: string | null }>('select vault_ref, email_hash from party where id = ?', [pid]);
  assert.equal(p!.vault_ref, null); assert.equal(p!.email_hash, null);
  const dec = await k.db.first<{ actor_kind: string; reversibility: string; rationale: string }>("select actor_kind, reversibility, rationale from decision where kind = 'party.erase' and subject_ref = ?", [pid]);
  assert.equal(dec!.actor_kind, 'founder'); assert.equal(dec!.reversibility, 'R2');
  assert.equal((await verifyAllChains(k.db)).ok, true);
  await k.dispose();
});

test('M4: erasure also reports (and, when asked, removes) backup copies that still hold the erased content', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const { c } = await paidCase(k, 'backup.copy@example.org');
  const env = await envFor(k, { ENVIRONMENT: 'rehearsal' });
  const call = caller(env);
  assert.equal((await call('POST', '/api/export', {})).status, 200);
  const first = await call('POST', `/api/parties/${c.party_id}/withdraw-erase`, { rationale: 'Person asked for deletion of everything we hold on them.', erase: true });
  assert.equal(first.body.verification.ok, false, 'an old export still holds the person: the procedure must not claim success');
  assert.ok(first.body.exports.residual_export_prefixes.length >= 1);
  assert.ok(first.body.verification.checks.some((x: any) => !x.ok && /export/.test(x.name)));
  // second case, same flow, refresh+purge
  const k2 = await kernel({ environment: 'rehearsal' });
  const { c: c2 } = await paidCase(k2, 'backup.copy2@example.org');
  const call2 = caller(await envFor(k2, { ENVIRONMENT: 'rehearsal' }));
  await call2('POST', '/api/export', {});
  const done = await call2('POST', `/api/parties/${c2.party_id}/withdraw-erase`, { rationale: 'Person asked for deletion of everything we hold on them.', erase: true, refresh_exports: true });
  assert.equal(done.body.verification.ok, true, JSON.stringify(done.body.verification.checks.filter((x: any) => !x.ok)));
  assert.ok(done.body.exports.purged_prefixes.length >= 1); assert.deepEqual(done.body.exports.residual_export_prefixes, []);
  await k.dispose(); await k2.dispose();
});

test('M4: Gate 1 is service-only in production: non-service purposes cannot be enabled, granted or used there', async () => {
  const k = await kernel({ environment: 'production' });
  const bad = await envFor(k, { ENVIRONMENT: 'production', ENABLED_PURPOSES: 'service,research', ACCESS_TEAM_DOMAIN: undefined });
  const { status, body } = await caller(bad)('POST', '/api/parties/pty_x/consent', { purpose: 'research', action: 'grant' });
  assert.notEqual(status, 201); assert.ok(body.error);
  await k.dispose();
});

test('M4: consent grant is refused for a purpose not enabled on the deployment; unknown party is refused', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const { c } = await paidCase(k, 'purp@example.org');
  const call = caller(await envFor(k, { ENVIRONMENT: 'rehearsal' }));
  assert.equal((await call('POST', `/api/parties/${c.party_id}/consent`, { purpose: 'research', action: 'grant' })).status, 403);
  assert.equal((await call('POST', `/api/parties/pty_nope/consent`, { purpose: 'service', action: 'grant' })).status, 404);
  await k.dispose();
});

// ===================================================================================== M5 / V-11
interface Signer { sign(claims: Record<string, unknown>, opts?: { kid?: string; alg?: string }): Promise<string>; jwks: Jwk[] }
async function makeSigner(kid = 'k1'): Promise<Signer> {
  const kp = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as JsonWebKey;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return {
    jwks: [{ kid, kty: 'RSA', n: pub.n!, e: pub.e!, alg: 'RS256' }],
    async sign(claims, opts = {}) {
      const data = `${b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? kid, typ: 'JWT' })}.${b64(claims)}`;
      const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(data))).toString('base64url');
      return `${data}.${sig}`;
    },
  };
}
const TEAM = 'archeana.cloudflareaccess.com', AUD = 'aud-operator-app';
const PEOPLE = JSON.stringify({
  'founder@archeana.example': { person: 'person:founder-asha', role: 'founder' },
  'ops.ravi@archeana.example': { person: 'person:operator-ravi', role: 'operator' },
  'ops.meera@archeana.example': { person: 'person:operator-meera', role: 'operator' },
});
const NOW = new Date('2026-12-09T08:00:00Z');
const claims = (email: string, over: Record<string, unknown> = {}) => ({ iss: `https://${TEAM}`, aud: [AUD], email, sub: 'sub-' + email, exp: Math.floor(NOW.getTime() / 1000) + 600, iat: Math.floor(NOW.getTime() / 1000), ...over });

async function accessCall(env: Env, signer: Signer, m: string, p: string, tok: string, jwt: string | null, body?: unknown, fetchJwks?: () => Promise<Jwk[]>) {
  resetJwksCache();
  const headers: Record<string, string> = { authorization: 'Bearer ' + tok, 'content-type': 'application/json' };
  if (jwt) headers['cf-access-jwt-assertion'] = jwt;
  const r = await route(new Request('http://x' + p, { method: m, headers, body: body === undefined ? undefined : JSON.stringify(body) }), operatorRoutes(env, { fetchJwks: fetchJwks ?? (async () => signer.jwks), now: () => NOW }));
  return { status: r.status, body: (await r.json()) as any };
}

test('M5: two distinct humans sharing ONE operator token are distinguishable: each action is attributed to the verified person, not the role', async () => {
  const k = await kernel();
  const inj = await offering(k);
  const signer = await makeSigner();
  const env = await envFor(k, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PERSON_MAP: PEOPLE });
  const ravi = await signer.sign(claims('ops.ravi@archeana.example')), meera = await signer.sign(claims('ops.meera@archeana.example'));
  assert.equal((await accessCall(env, signer, 'GET', '/api/whoami', 'ot', ravi)).body.actor.id, 'person:operator-ravi');
  assert.equal((await accessCall(env, signer, 'GET', '/api/whoami', 'ot', meera)).body.actor.id, 'person:operator-meera');
  // same token, same role, two reviews of two cases: the history names two different people
  const c1 = await receiveCase(k.ctx, { text: 'We forget to follow up after quotes.', email: 'a1@example.org', door: 'public' });
  const c2 = await receiveCase(k.ctx, { text: 'We forget to follow up after quotes too.', email: 'a2@example.org', door: 'public' });
  assert.equal((await accessCall(env, signer, 'POST', `/api/cases/${c1.id}/review`, 'ot', ravi, { note: 'read; nothing regulated' })).status, 200);
  assert.equal((await accessCall(env, signer, 'POST', `/api/cases/${c2.id}/review`, 'ot', meera, { note: 'read; nothing regulated' })).status, 200);
  const who = async (id: string) => (await k.db.first<{ actor_id: string; actor_kind: string }>("select actor_id, actor_kind from event where kind = 'case.reviewed' and case_id = ?", [id]))!;
  assert.deepEqual(await who(c1.id), { actor_id: 'person:operator-ravi', actor_kind: 'operator' });
  assert.deepEqual(await who(c2.id), { actor_id: 'person:operator-meera', actor_kind: 'operator' });
  void inj;
  await k.dispose();
});

test('M5: a role token alone is refused when Access is configured; wrong role, unmapped person, role/person mismatch are refused', async () => {
  const k = await kernel();
  const signer = await makeSigner();
  const env = await envFor(k, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PERSON_MAP: PEOPLE });
  const ravi = await signer.sign(claims('ops.ravi@archeana.example')), founder = await signer.sign(claims('founder@archeana.example')), stranger = await signer.sign(claims('stranger@evil.example'));
  assert.equal((await accessCall(env, signer, 'GET', '/api/status', 'ot', null)).status, 401);          // token only
  assert.equal((await accessCall(env, signer, 'GET', '/api/status', 'wrong', ravi)).status, 401);       // Access only
  assert.equal((await accessCall(env, signer, 'GET', '/api/status', 'ot', stranger)).status, 403);      // not an authorised person
  assert.equal((await accessCall(env, signer, 'GET', '/api/status', 'ft', ravi)).status, 403);          // operator person with founder token
  assert.equal((await accessCall(env, signer, 'GET', '/api/status', 'ot', founder)).status, 403);       // founder person with operator token
  assert.equal((await accessCall(env, signer, 'GET', '/api/whoami', 'ft', founder)).body.actor.id, 'person:founder-asha');
  await k.dispose();
});

test('M5: forged, expired, wrong-audience, wrong-issuer, unknown-key and alg-none Access assertions are refused', async () => {
  const k = await kernel();
  const signer = await makeSigner(), attacker = await makeSigner();
  const env = await envFor(k, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PERSON_MAP: PEOPLE });
  const e = 'ops.ravi@archeana.example';
  const cases: [string, string][] = [
    ['signed by an attacker key with the right kid', await attacker.sign(claims(e))],
    ['expired', await signer.sign(claims(e, { exp: Math.floor(NOW.getTime() / 1000) - 5 }))],
    ['wrong audience', await signer.sign(claims(e, { aud: ['some-other-app'] }))],
    ['wrong issuer', await signer.sign(claims(e, { iss: 'https://evil.cloudflareaccess.com' }))],
    ['unknown kid', await signer.sign(claims(e), { kid: 'nope' })],
    ['alg none', await signer.sign(claims(e), { alg: 'none' })],
    ['no email', await signer.sign(claims(e, { email: undefined }))],
    ['garbage', 'a.b.c'],
  ];
  for (const [name, jwt] of cases) assert.equal((await accessCall(env, signer, 'GET', '/api/status', 'ot', jwt)).status, 401, name);
  await k.dispose();
});

test('M5: PRODUCTION fails closed without Cloudflare Access; a malformed PERSON_MAP fails closed; rehearsal/test keep the fixed-id single-person mode', async () => {
  const kp = await kernel({ environment: 'production' });
  const signer = await makeSigner();
  const noAccess = await envFor(kp, { ENVIRONMENT: 'production' });
  const r = await accessCall(noAccess, signer, 'GET', '/api/status', 'ft', null);
  assert.equal(r.status, 500); assert.match(r.body.message, /production requires Cloudflare Access/);
  for (const bad of ['{', JSON.stringify({ 'a@b.co': { person: 'founder', role: 'founder' } }), JSON.stringify({ 'a@b.co': { person: 'person:x1', role: 'admin' } }), JSON.stringify({ 'a@b.co': { person: 'person:x1', role: 'founder' }, 'c@d.co': { person: 'person:x1', role: 'operator' } }), undefined as unknown as string]) {
    const env = await envFor(kp, { ENVIRONMENT: 'production', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PERSON_MAP: bad });
    const jwt = await signer.sign(claims('a@b.co'));
    assert.equal((await accessCall(env, signer, 'GET', '/api/status', 'ft', jwt)).status, 500);
  }
  // production + Access + valid map works
  const ok = await envFor(kp, { ENVIRONMENT: 'production', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PERSON_MAP: PEOPLE });
  assert.equal((await accessCall(ok, signer, 'GET', '/api/whoami', 'ft', await signer.sign(claims('founder@archeana.example')))).status, 200);
  await kp.dispose();
  const kt = await kernel();
  const legacy = await envFor(kt);
  assert.equal((await accessCall(legacy, signer, 'GET', '/api/whoami', 'ot', null)).body.actor.id, 'person:operator-test');
  await kt.dispose();
});

test('M5: identity is established BEFORE the database is touched: an unauthenticated caller to a wrong-environment Worker learns nothing', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const env = await envFor(k, { ENVIRONMENT: 'production', ACCESS_TEAM_DOMAIN: undefined });
  const res = await route(new Request('http://x/api/status', { headers: { authorization: 'Bearer nope' } }), operatorRoutes(env));
  assert.equal(res.status, 401);
  await k.dispose();
});

// keep the unused-import linter honest
void recordConsent;

// ===================================================================================== M4 regression found by the rehearsal
import { exportAll, restoreInto, consentRelianceViolations } from '../src/kernel/backup.ts';
import { useCaseContent } from '../src/kernel/use.ts';
import { commit } from '../src/kernel/events.ts';

test('M4/restore: a database where data was used under a grant that was LATER withdrawn restores and verifies (rehearsal-found defect)', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const { c } = await paidCase(k, 'use.then.withdraw@example.org');
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'research', action: 'grant', source: 'form', notice_version: 'n1', actor: FOUNDER });
  k.advance(1000);
  await useCaseContent(k.ctx, { case_id: c.id, purpose: 'research', actor: FOUNDER, reason: 'legitimate use while granted' });
  k.advance(1000);
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'research', action: 'withdraw', source: 'form', notice_version: 'n1', actor: FOUNDER });
  assert.deepEqual(await consentRelianceViolations(k.db), []);
  const m = await exportAll(k.db, k.artifacts, { now: k.clock.t, vault: k.vault, vaultTarget: k.vault });
  const fresh = await kernel({ migrate: false, adopt: false, genesis: false });
  const rep = await restoreInto(fresh.db, k.artifacts, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }], { vaultSource: k.vault, vaultInto: fresh.vault });
  assert.equal(rep.ok, true, JSON.stringify(rep.checks.filter((x) => !x.ok)));
  assert.ok(rep.checks.some((x) => /event_consent_use trigger is back/.test(x.name) && x.ok));
  assert.ok(rep.checks.some((x) => /relied on a grant/.test(x.name) && x.ok));
  // the canonical trigger is live again on the restored database: a use after the withdrawal is refused there
  await expectReject(fresh.db.run("insert into event(stream,seq,ts,recorded_at,kind,actor_kind,actor_id,purpose,party_id,consent_id,environment,hv,prev_hash,hash) values ('x',1,'2027','2027','data.used','founder','person:f1','research','p','c','rehearsal',2,'a','b')"), /consent|genesis|chain/);
  await k.dispose(); await fresh.dispose();
});

test('M4/restore: the replay check flags a use that happened AFTER the withdrawal (a trigger-bypassing history cannot pass restore verification)', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const { c } = await paidCase(k, 'bad.use@example.org');
  const grant = await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'research', action: 'grant', source: 'form', notice_version: 'n1', actor: FOUNDER });
  k.advance(1000);
  await recordConsent(k.ctx, { party_id: c.party_id!, purpose: 'research', action: 'withdraw', source: 'form', notice_version: 'n1', actor: FOUNDER });
  k.advance(1000);
  await k.db.run('drop trigger event_consent_use'); // a privileged writer bypasses the write-time guard
  await commit(k.db, [{ stream: `case:${c.id}`, kind: 'data.used', actor: FOUNDER, purpose: 'research', case_id: c.id, party_id: c.party_id!, consent_id: grant, payload: { reason: 'use after withdrawal' } }], [], { now: k.ctx.now });
  assert.equal((await consentRelianceViolations(k.db)).length, 1);
  await k.dispose();
});

// ===================================================================================== V-12 coherence
import { IMPLEMENTATION_VERSION, SCHEMA_VERSION } from '../src/kernel/types.ts';
import { createHash } from 'node:crypto';

test('V-12: package version, implementation constant, canonical declaration and schema hash are coherent; the schema is unchanged from the v1.1.0 baseline', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const decl = JSON.parse(readFileSync(join(root, 'schema/CANONICAL.json'), 'utf8'));
  assert.equal(`archeana-kernel-v${pkg.version}`, IMPLEMENTATION_VERSION);
  assert.equal(decl.implementation, IMPLEMENTATION_VERSION);
  assert.equal(decl.baseline_implementation, 'archeana-kernel-v1.1.0');
  assert.equal(decl.schema_version, SCHEMA_VERSION);
  assert.match(decl.constitution, /Frozen Architecture Reference v1\.0/);
  // the BASELINE migration hash, stated independently of the declaration file
  assert.equal(createHash('sha256').update(MIGRATION_SQL).digest('hex'), '9f6b279490cbbbe0cf02cc6f4d00239c9b893feae019cf7604d99ba4f0ecdb4b');
  assert.equal(decl.sha256, '9f6b279490cbbbe0cf02cc6f4d00239c9b893feae019cf7604d99ba4f0ecdb4b');
});

test('V-12: the genesis event records the exact implementation and the declared schema hash (evidence names exact versions)', async () => {
  const k = await kernel();
  const g = JSON.parse((await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'system.genesis'"))!.payload_json);
  assert.equal(g.implementation_version, IMPLEMENTATION_VERSION); assert.equal(g.schema_version, SCHEMA_VERSION);
  assert.equal(g.declared_schema_sha256, '9f6b279490cbbbe0cf02cc6f4d00239c9b893feae019cf7604d99ba4f0ecdb4b');
  assert.deepEqual(g.schema_objects, { tables: 7, views: 1, triggers: 24 });
  await k.dispose();
});
