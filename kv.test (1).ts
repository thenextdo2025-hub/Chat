// Gate 1 / M6 storage decision: Workers KV behind the existing ObjectStore abstraction. Evidence class: L (local automated).
// KV is EVENTUALLY CONSISTENT. Miniflare's KV is not, so these tests wrap it in a double that serves STALE reads for a bounded
// number of attempts (or forever), to prove: write -> retry/read until settled -> hash verification -> restore -> post-restore verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kernel, expectReject, KV_TEST, FOUNDER, OPERATOR, MIGRATION_SQL, payTrusted } from './helpers.ts';
import type { TestKernel } from './helpers.ts';
import { kvStore, KV_MAX_VALUE_BYTES } from '../src/db/kv.ts';
import type { ObjectStore, Db } from '../src/db/repository.ts';
import { splitStatements } from '../src/db/repository.ts';
import { exportAll, restoreInto, consentRelianceViolations } from '../src/kernel/backup.ts';
import { assertCanonicalSchema } from '../src/kernel/genesis.ts';
import { caseVaultKeys, receiveCase, requestOffering, reviewCase } from '../src/kernel/cases.ts';
import { erasePartyPii, recordConsent, runPartyWithdrawal } from '../src/kernel/consent.ts';
import { useCaseContent } from '../src/kernel/use.ts';
import { injectManifest, validateVersion, prepareActivationPack } from '../src/offering/injection.ts';
import { decidePack } from '../src/offering/activation.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'manifests', 'REHEARSAL-follow-up-review.json'), 'utf8'));
const system = { kind: 'system', id: 'kernel' } as const;

/** A KV namespace that LAGS: after a put/delete, the next `lag` reads of that key return the PREVIOUS state. lag=Infinity never settles. */
function laggingKv(real: KVNamespace, lag: number, opts: { listEmpty?: boolean } = {}) {
  const stale = new Map<string, { left: number; prev: { value: string | null; metadata: unknown } }>();
  const stats = { reads: 0 };
  const ns = {
    async put(key: string, body: string, o?: { metadata?: unknown }) {
      const prev = await real.getWithMetadata(key, { type: 'text' });
      await real.put(key, body, o as never);
      stale.set(key, { left: lag, prev: { value: prev.value, metadata: prev.metadata } });
    },
    async delete(key: string) {
      const pending = stale.get(key);
      const prev = pending && pending.left > 0 ? pending.prev : await real.getWithMetadata(key, { type: 'text' });
      await real.delete(key);
      if (!(pending && pending.left > 0)) stale.set(key, { left: lag, prev: { value: prev.value, metadata: prev.metadata } });
    },
    async getWithMetadata(key: string, o: unknown) {
      stats.reads++;
      const s = stale.get(key);
      if (s && s.left > 0) { s.left--; return { value: s.prev.value, metadata: s.prev.metadata, cacheStatus: null }; }
      return real.getWithMetadata(key, o as never);
    },
    async list(o: unknown) {
      if (opts.listEmpty) return { keys: [], list_complete: true, cacheStatus: null };
      return real.list(o as never);
    },
  };
  return { ns: ns as unknown as KVNamespace, stats };
}
const rawKv = async (k: TestKernel, name: string) => (await k.mf.getKVNamespace(name)) as unknown as KVNamespace;

async function seededPaidCase(k: TestKernel, email: string) {
  const inj = await injectManifest(k.ctx, manifest, OPERATOR);
  await validateVersion(k.ctx, inj.version_hash, OPERATOR);
  const p = await prepareActivationPack(k.ctx, inj.version_hash, inj.terms_id, system);
  await decidePack(k.ctx, { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', actor: FOUNDER, reviewed_pack_hash: p.pack_hash, rationale: 'Approved after reading.', why_now: 'existing_customer_request', accepted_gaps: p.pack.items['17_missing_items'].map((x) => x.id), minutes: 8 });
  const c = await receiveCase(k.ctx, { text: 'We forget to follow up after quotes.', email, name: 'Pat', door: 'public' });
  await requestOffering(k.ctx, c.id, inj.fingerprint, { kind: 'party', id: 'p' });
  await reviewCase(k.ctx, c.id, OPERATOR, 'read it; nothing regulated');
  await payTrusted(k, { pay_ref: 'KVPAY' + Math.random().toString(36).slice(2, 9), amount_paise: 490000, case_id: c.id, party_id: c.party_id! });
  return c;
}

// ---------------------------------------------------------------------------------------------------------- settlement
test('KV: a write is confirmed only after it reads back with the written SHA-256 (settles after bounded stale reads)', async () => {
  const k = await kernel();
  const { ns, stats } = laggingKv(await rawKv(k, 'VAULT'), 3);
  const st = kvStore(ns, { ...KV_TEST, attempts: 10 });
  await st.put('case/x/0001.json', '{"a":1}');
  assert.ok(stats.reads >= 4, `expected at least 4 read-backs (3 stale + 1 settled), saw ${stats.reads}`);
  assert.equal(await st.get('case/x/0001.json'), '{"a":1}');
  await k.dispose();
});

test('KV: a write that never settles is NOT reported as success (bounded attempts, then failure)', async () => {
  const k = await kernel();
  const { ns, stats } = laggingKv(await rawKv(k, 'VAULT'), Infinity);
  const st = kvStore(ns, { ...KV_TEST, attempts: 5 });
  await expectReject(st.put('a/b', 'v'), /did not settle within 5 bounded attempts.*NOT confirmed/);
  assert.equal(stats.reads, 5, 'bounded: exactly the configured number of attempts, not a hang');
  await k.dispose();
});

test('KV: getVerified waits for the expected SHA-256 and fails (bounded) on a stale or wrong artifact', async () => {
  const k = await kernel();
  const real = await rawKv(k, 'ARTIFACTS');
  const ok = kvStore(real, KV_TEST);
  await ok.put('exports/x/party.jsonl', 'row1\nrow2');
  const { sha256Hex } = await import('../src/util.ts');
  const sha = await sha256Hex('row1\nrow2');
  const lag = laggingKv(real, 0); // reads return the real value
  assert.equal(await kvStore(lag.ns, { ...KV_TEST, attempts: 4 }).getVerified!('exports/x/party.jsonl', sha), 'row1\nrow2');
  await expectReject(kvStore(lag.ns, { ...KV_TEST, attempts: 4 }).getVerified!('exports/x/party.jsonl', 'f'.repeat(64)), /was not available with SHA-256/);
  assert.equal(lag.stats.reads, 1 + 4);
  await k.dispose();
});

test('KV: get refuses an artifact that does not match its recorded SHA-256, or has no integrity record at all', async () => {
  const k = await kernel();
  const real = await rawKv(k, 'VAULT');
  await real.put('t/tampered', 'changed bytes', { metadata: { sha256: 'a'.repeat(64), bytes: 13, v: 1 } });
  await real.put('t/bare', 'no metadata');
  const st = kvStore(real, { ...KV_TEST, attempts: 3 });
  await expectReject(st.get('t/tampered'), /does not match its recorded SHA-256/);
  await expectReject(st.get('t/bare'), /no integrity record/);
  assert.equal(await st.get('t/absent'), null);
  await k.dispose();
});

test('KV: delete is confirmed only when the key reads absent; an unsettled delete throws (erasure is never declared on it)', async () => {
  const k = await kernel();
  const real = await rawKv(k, 'VAULT');
  await kvStore(real, KV_TEST).put('party/p1.json', '{"email":"x"}');
  const slow = laggingKv(real, 3);
  await kvStore(slow.ns, { ...KV_TEST, attempts: 10 }).delete('party/p1.json');
  assert.equal(await real.get('party/p1.json'), null);
  await kvStore(real, KV_TEST).put('party/p2.json', '{"email":"y"}');
  const never = laggingKv(real, Infinity);
  await expectReject(kvStore(never.ns, { ...KV_TEST, attempts: 4 }).delete('party/p2.json'), /delete .* did not settle.*NOT confirmed/);
  await k.dispose();
});

test('KV: oversize values and oversize keys are refused explicitly (the deferred-R2 trigger is visible, not silent)', async () => {
  const k = await kernel();
  const st = kvStore(await rawKv(k, 'VAULT'), KV_TEST);
  await expectReject(st.put('big', 'x'.repeat(KV_MAX_VALUE_BYTES + 1)), /over the Workers KV value limit/);
  await expectReject(st.put('k'.repeat(600), 'v'), /512-byte/);
  await k.dispose();
});

test('KV: list paginates past 1000 keys and returns every key under the prefix only', { timeout: 120000 }, async () => {
  const k = await kernel();
  const real = await rawKv(k, 'ARTIFACTS');
  const st = kvStore(real, KV_TEST);
  const puts: Promise<void>[] = [];
  for (let i = 0; i < 1010; i++) puts.push(real.put(`p/${String(i).padStart(5, '0')}`, 'v', { metadata: { sha256: 'x' } }));
  await Promise.all(puts); await real.put('q/other', 'v');
  const keys = await st.list('p/');
  assert.equal(keys.length, 1010); assert.ok(keys.every((x) => x.startsWith('p/')));
  await k.dispose();
});

// ------------------------------------------------------------------------------------- list() lag must never lose data
test('KV: a lagging listing cannot hide personal data from erasure, nor let a new object overwrite an old one (D1 references are authoritative)', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const c = await seededPaidCase(k, 'lag@example.org');
  const real = await rawKv(k, 'VAULT');
  const blind = laggingKv(real, 0, { listEmpty: true }); // the store's listing shows NOTHING
  (k.ctx as { vault: ObjectStore }).vault = kvStore(blind.ns, KV_TEST);
  assert.ok((await caseVaultKeys(k.ctx, c.id)).includes(`case/${c.id}/0001.json`), 'D1 reference finds the object the listing cannot see');
  await erasePartyPii(k.ctx, c.party_id!, FOUNDER, 'Person asked for deletion; listing is stale on purpose.');
  assert.equal(await real.get(`case/${c.id}/0001.json`), null);
  assert.equal(await real.get(`party/${c.party_id}.json`), null);
  await k.dispose();
});

test('KV: erasure that cannot be confirmed leaves NO erase decision, no party.erased event and an unanonymised party', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const c = await seededPaidCase(k, 'unsettled@example.org');
  const never = laggingKv(await rawKv(k, 'VAULT'), Infinity);
  (k.ctx as { vault: ObjectStore }).vault = kvStore(never.ns, { ...KV_TEST, attempts: 3 });
  await expectReject(erasePartyPii(k.ctx, c.party_id!, FOUNDER, 'Person asked for deletion; storage will not settle.'), /NOT confirmed/);
  assert.equal(await k.db.first("select 1 x from event where kind = 'party.erased'"), null);
  assert.equal(await k.db.first("select 1 x from decision where kind = 'party.erase'"), null);
  assert.ok((await k.db.first<{ email_hash: string | null }>('select email_hash from party where id = ?', [c.party_id]))!.email_hash);
  await k.dispose();
});

// --------------------------------------------------------------------------- export -> restore on KV with eventual consistency
async function exportThenRestore(lag: number, attempts: number, opts: { populateTarget?: 'vault' | 'artifacts' } = {}) {
  const k = await kernel({ environment: 'rehearsal' });
  const c = await seededPaidCase(k, `restore${lag}@example.org`);
  const lagArt = laggingKv(await rawKv(k, 'ARTIFACTS'), lag), lagVault = laggingKv(await rawKv(k, 'VAULT'), lag);
  const art = kvStore(lagArt.ns, { ...KV_TEST, attempts }), vault = kvStore(lagVault.ns, { ...KV_TEST, attempts });
  const m = await exportAll(k.db, art, { now: k.ctx.now(), vault, vaultTarget: vault });
  const fresh = await kernel({ migrate: false, adopt: false, genesis: false });
  const tv = fresh.vault, ta = fresh.artifacts;
  if (opts.populateTarget === 'vault') await tv.put('case/leftover/0001.json', '{}');
  if (opts.populateTarget === 'artifacts') await ta.put('exports/leftover', '{}');
  const rep = await restoreInto(fresh.db, art, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }], { vaultSource: vault, vaultInto: tv, targetsMustBeEmpty: [tv, ta] });
  return { k, fresh, rep, m, c };
}

test('M6/KV: export and restore succeed under eventually-consistent reads (write -> settle -> hash verify -> restore -> post-restore verify)', async () => {
  const { k, fresh, rep, m } = await exportThenRestore(3, 10);
  assert.equal(rep.ok, true, JSON.stringify(rep.checks.filter((x) => !x.ok)));
  for (const t of ['party', 'event', 'payment_ledger']) assert.ok(rep.checks.some((x) => x.name === `hash ${t}` && x.ok));
  assert.ok(rep.checks.some((x) => x.name === 'chain heads equal the exported heads' && x.ok));
  assert.ok(rep.checks.some((x) => x.name === 'every hash chain verifies' && x.ok));
  assert.ok(m.vault && m.vault.objects >= 2);
  assert.ok(Object.keys(m.chain_heads).length > 0);
  // the exported vault file holds personal objects only; it does not nest previous export files
  const vf = (await fresh.vault.list('case/')).length + (await fresh.vault.list('party/')).length;
  assert.equal(vf, m.vault!.objects);
  assert.deepEqual(await fresh.vault.list('exports/'), []);
  await k.dispose(); await fresh.dispose();
});

test('M6/KV: an artifact that never settles fails the EXPORT (no manifest is trusted) ', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  await seededPaidCase(k, 'neversettle@example.org');
  const never = laggingKv(await rawKv(k, 'ARTIFACTS'), Infinity);
  await expectReject(exportAll(k.db, kvStore(never.ns, { ...KV_TEST, attempts: 3 }), { now: k.ctx.now() }), /NOT confirmed/);
  await k.dispose();
});

test('M6/KV: restore declares failure, and leaves the target EMPTY, when a source artifact is unavailable or tampered', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  await seededPaidCase(k, 'tamper@example.org');
  const m = await exportAll(k.db, k.artifacts, { now: k.ctx.now() });
  // tamper: a different body under a valid-looking integrity record for ITS content (so get() passes) but not the manifest's SHA
  const real = await rawKv(k, 'ARTIFACTS');
  const { sha256Hex } = await import('../src/util.ts');
  const forged = '{"id":"pty_forged"}';
  await real.put(`${m.prefix}/party.jsonl`, forged, { metadata: { sha256: await sha256Hex(forged), bytes: forged.length, v: 1 } });
  const fresh = await kernel({ migrate: false, adopt: false, genesis: false });
  const rep = await restoreInto(fresh.db, kvStore(real, { ...KV_TEST, attempts: 3 }), m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }], { targetsMustBeEmpty: [fresh.vault, fresh.artifacts] });
  assert.equal(rep.ok, false); assert.ok(rep.checks.some((x) => x.name === 'hash party' && !x.ok));
  assert.equal(await fresh.db.first("select name from sqlite_master where name = 'event'"), null, 'nothing was restored');
  // and an artifact that is simply missing
  await real.delete(`${m.prefix}/event.jsonl`);
  const fresh2 = await kernel({ migrate: false, adopt: false, genesis: false });
  const rep2 = await restoreInto(fresh2.db, kvStore(real, { ...KV_TEST, attempts: 2 }), m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }]);
  assert.equal(rep2.ok, false);
  await k.dispose(); await fresh.dispose(); await fresh2.dispose();
});

test('M6/KV: restore is refused into a populated target: populated D1, populated vault namespace, populated artifacts namespace', async () => {
  for (const which of ['vault', 'artifacts'] as const) {
    const { k, fresh, rep } = await exportThenRestore(0, 3, { populateTarget: which });
    assert.equal(rep.ok, false); assert.match(rep.checks[0].name, /restore target store #[12] must be new and empty/);
    assert.equal(await fresh.db.first("select name from sqlite_master where name = 'event'"), null, 'refused before anything was written to D1');
    await k.dispose(); await fresh.dispose();
  }
  const { k, fresh, rep } = await exportThenRestore(0, 3);
  assert.equal(rep.ok, true);
  const again = await restoreInto(fresh.db, k.artifacts, (await k.artifacts.list('exports/'))[0].split('/').slice(0, 2).join('/'), [{ version: '0001_core', sql: MIGRATION_SQL }], {});
  assert.equal(again.ok, false); assert.equal(again.checks[0].name, 'target database must be empty');
  await k.dispose(); await fresh.dispose();
});

// ----------------------------------------------- the Authority's consent-withdrawal replay review items (8), tested specifically
test('M6/replay: chronological replay; legitimate use before withdrawal restores; the suspension is scoped to the event replay, wrapped in finally, recreated from the canonical migration, asserted, and enforcement is back', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const c = await seededPaidCase(k, 'replay@example.org');
  const pid = c.party_id!;
  const g1 = await recordConsent(k.ctx, { party_id: pid, purpose: 'research', action: 'grant', source: 'form', notice_version: 'n1', actor: FOUNDER });
  k.advance(1000); await useCaseContent(k.ctx, { case_id: c.id, purpose: 'research', actor: FOUNDER, reason: 'use 1 while granted' });
  k.advance(1000); await recordConsent(k.ctx, { party_id: pid, purpose: 'research', action: 'withdraw', source: 'form', notice_version: 'n1', actor: FOUNDER });
  k.advance(1000); const g2 = await recordConsent(k.ctx, { party_id: pid, purpose: 'research', action: 'grant', source: 'form', notice_version: 'n1', actor: FOUNDER });
  k.advance(1000); await useCaseContent(k.ctx, { case_id: c.id, purpose: 'research', actor: FOUNDER, reason: 'use 2 after re-grant' });
  k.advance(1000); await recordConsent(k.ctx, { party_id: pid, purpose: 'research', action: 'withdraw', source: 'form', notice_version: 'n1', actor: FOUNDER });
  void g1; void g2;
  assert.deepEqual(await consentRelianceViolations(k.db), []);
  const m = await exportAll(k.db, k.artifacts, { now: k.clock.t, vault: k.vault, vaultTarget: k.vault });

  const fresh = await kernel({ migrate: false, adopt: false, genesis: false });
  const log: string[] = [];
  const spy: Db = { ...fresh.db, run: async (sql, params) => { log.push(sql.replace(/^(\s*--.*\n)+/, '').trim().slice(0, 40)); return fresh.db.run(sql, params); }, first: (s, p) => fresh.db.first(s, p), all: (s, p) => fresh.db.all(s, p), batch: (b) => fresh.db.batch(b) };
  const rep = await restoreInto(spy, k.artifacts, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }], { vaultSource: k.vault, vaultInto: fresh.vault, targetsMustBeEmpty: [fresh.vault, fresh.artifacts] });
  assert.equal(rep.ok, true, JSON.stringify(rep.checks.filter((x) => !x.ok)));
  // 1. legitimate historical use restores (two uses, each covered by the grant current at its time)
  assert.equal((await fresh.db.all("select id from event where kind = 'data.used'")).length, 2);
  // 3. replay is chronological: restored event ids/seq run in the original commit order
  const orig = (await k.db.all<{ hash: string }>('select hash from event order by id')).map((r) => r.hash);
  const rest = (await fresh.db.all<{ hash: string }>('select hash from event order by id')).map((r) => r.hash);
  assert.deepEqual(rest, orig);
  // 4. suspension is strictly limited to the event replay: nothing but event inserts happens between drop and create
  const d = log.findIndex((s) => /^drop trigger event_consent_use/.test(s)), cr = log.findIndex((s, i) => i > d && /^create trigger event_consent_use/.test(s));
  assert.ok(d > 0 && cr > d, JSON.stringify({ d, cr, head: log.slice(0, 6), n: log.length }));
  assert.ok(log.slice(d + 1, cr).every((s) => /^insert into event\(/.test(s)), 'only event rows are replayed while suspended');
  assert.ok(log.slice(0, d).some((s) => /^insert into consent\(/.test(s)) && log.slice(0, d).some((s) => /^insert into party\(/.test(s)), 'consent and party were replayed WITH the guard in place');
  assert.equal(log.filter((s) => /^drop trigger/.test(s)).length, 1);
  // 6. the canonical trigger is recreated from the canonical migration: identical definition
  const canon = splitStatements(MIGRATION_SQL).find((s) => /^create trigger event_consent_use\b/m.test(s))!;
  const live = (await fresh.db.first<{ sql: string }>("select sql from sqlite_master where name = 'event_consent_use'"))!.sql;
  const norm = (x: string) => x.replace(/^(\s*--.*\n)+/, '').toLowerCase().replace(/\s+/g, ' ').replace(/;$/, '').trim();
  assert.equal(norm(live), norm(canon));
  // 7. presence asserted by the restore itself
  assert.ok(rep.checks.some((x) => /event_consent_use trigger is back in place/.test(x.name) && x.ok));
  // 8. the restored system is not weakened: full canonical schema present and the guard rejects a use after the withdrawal
  assert.deepEqual(await assertCanonicalSchema(fresh.db), { tables: 7, views: 1, triggers: 24 });
  await expectReject(useCaseContent({ ...k.ctx, db: fresh.db, vault: fresh.vault, artifacts: fresh.artifacts } as never, { case_id: c.id, purpose: 'research', actor: FOUNDER, reason: 'use after the final withdrawal, on the restored system' }), /consent/);
  await k.dispose(); await fresh.dispose();
});

test('M6/replay: if replay FAILS part-way, the finally block still recreates the canonical trigger on the target', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  await seededPaidCase(k, 'finally@example.org');
  const m = await exportAll(k.db, k.artifacts, { now: k.ctx.now(), vault: k.vault, vaultTarget: k.vault });
  const fresh = await kernel({ migrate: false, adopt: false, genesis: false });
  let events = 0;
  const bomb: Db = { ...fresh.db, run: async (sql, params) => { if (/^insert into event\(/.test(sql.trim()) && ++events === 5) throw new Error('simulated failure during event replay'); return fresh.db.run(sql, params); }, first: (s, p) => fresh.db.first(s, p), all: (s, p) => fresh.db.all(s, p), batch: (b) => fresh.db.batch(b) };
  await expectReject(restoreInto(bomb, k.artifacts, m.prefix, [{ version: '0001_core', sql: MIGRATION_SQL }], {}), /simulated failure/);
  assert.ok(await fresh.db.first("select 1 x from sqlite_master where type = 'trigger' and name = 'event_consent_use'"), 'enforcement was NOT left suspended');
  assert.deepEqual(await assertCanonicalSchema(fresh.db), { tables: 7, views: 1, triggers: 24 });
  await k.dispose(); await fresh.dispose();
});

// -------------------------------------------------------------------------------------- withdrawal procedure on KV (settle)
test('M4/KV: the withdraw-erase procedure verifies against a settled listing and succeeds on a lagging store', async () => {
  const k = await kernel({ environment: 'rehearsal' });
  const c = await seededPaidCase(k, 'procedure.kv@example.org');
  const lag = laggingKv(await rawKv(k, 'VAULT'), 2);
  (k.ctx as { vault: ObjectStore }).vault = kvStore(lag.ns, { ...KV_TEST, attempts: 10 });
  const rep = await runPartyWithdrawal(k.ctx, { party_id: c.party_id!, actor: FOUNDER, rationale: 'Person asked for withdrawal and deletion by email today.', erase: true });
  assert.equal(rep.verification.ok, true, JSON.stringify(rep.verification.checks.filter((x) => !x.ok)));
  await k.dispose();
});
