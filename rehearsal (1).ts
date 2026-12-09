// REHEARSAL. Drives the whole first-proof chain through the two BUILT Workers over HTTP, on Miniflare.
// It is NOT the real-case proof: no real person, payment or deployment is involved. It proves the machinery so the
// real case can be run from docs/RUNBOOK-first-case.md with the same calls.
import { Miniflare } from 'miniflare';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { d1Db, splitStatements } from '../src/db/repository.ts';
import { kvStore } from '../src/db/kv.ts';
import { exportAll, restoreInto } from '../src/kernel/backup.ts';
import { verifyAllChains } from '../src/kernel/events.ts';

const root = join(import.meta.dirname, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');
const MIG = read('migrations/0001_core.sql');
const manifest = JSON.parse(read('manifests/REHEARSAL-follow-up-review.json'));
const F = 'founder-token-rehearsal', O = 'operator-token-rehearsal';
const bindings = { ENABLED_PURPOSES: 'service,research', PEPPER: 'rehearsal-pepper', LINK_SECRET: 'rehearsal-link', FOUNDER_TOKEN: F, OPERATOR_TOKEN: O, FOUNDER_ID: 'person:founder-rehearsal', OPERATOR_ID: 'person:operator-rehearsal', ENVIRONMENT: 'rehearsal' };
const common = { modules: true, compatibilityDate: '2026-11-01', d1Databases: { DB: 'rehearsal-shared' }, kvNamespaces: { VAULT: 'VAULT', ARTIFACTS: 'ARTIFACTS' }, bindings } as const;

const mf = new Miniflare({ workers: [{ ...common, name: 'public', scriptPath: join(root, 'dist/public.js') }, { ...common, name: 'operator', scriptPath: join(root, 'dist/operator.js') },
  { ...common, name: 'restore', scriptPath: join(root, 'dist/restore.js'), d1Databases: { DB: 'restore-worker-target' }, kvNamespaces: { VAULT: 'RW_VAULT', ARTIFACTS: 'RW_ARTIFACTS', VAULT_SOURCE: 'VAULT', ARTIFACTS_SOURCE: 'ARTIFACTS' } }] });
const log: { step: string; actor: string; status: number; ok: boolean; note?: string; data?: unknown }[] = [];
let n = 0;

async function call(worker: 'public' | 'operator' | 'restore', method: string, path: string, who: 'founder' | 'operator' | 'public', payload?: unknown, expect?: number) {
  const w = await mf.getWorker(worker);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who === 'founder') headers.authorization = `Bearer ${F}`;
  if (who === 'operator') headers.authorization = `Bearer ${O}`;
  const r = await w.fetch('http://x' + path, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) });
  const data = (await r.json()) as any;
  const ok = expect === undefined ? r.status < 300 : r.status === expect;
  log.push({ step: `${++n}. ${method} ${path}`, actor: who, status: r.status, ok, note: expect ? `expected ${expect} (refusal is the proof)` : undefined, data: r.status < 300 ? summarise(data) : { error: data.error, message: data.message } });
  if (!ok) { console.error('FAILED', method, path, r.status, JSON.stringify(data)); throw new Error('rehearsal step failed: ' + path); }
  return data;
}
const summarise = (d: any) => (d && typeof d === 'object' && JSON.stringify(d).length > 600 ? { keys: Object.keys(d) } : d);

const db = d1Db((await mf.getD1Database('DB')) as never);
// Tooling-neutral on purpose (M1): apply the canonical statements WITHOUT any migration-bookkeeping table, as wrangler's applier would.
for (const stmt of splitStatements(MIG)) await db.run(stmt);
if (await db.first("select name from sqlite_master where name = 'schema_migrations'")) throw new Error('rehearsal must not create schema_migrations');

// 0a. Genesis: the first event names environment, schema, hash version and governance hashes. Founder only, once.
await call('operator', 'POST', '/api/genesis', 'operator', {}, 403);
await call('operator', 'POST', '/api/genesis', 'founder', {}, 409);                                     // no environment confirmation -> refused (M2)
await call('operator', 'POST', '/api/genesis', 'founder', { confirm_environment: 'production' }, 409); // cannot mislabel the database (M2)
const gen = await call('operator', 'POST', '/api/genesis', 'founder', { confirm_environment: 'rehearsal' });
await call('operator', 'POST', '/api/genesis', 'founder', { confirm_environment: 'rehearsal' }, 409);
// 0. Hold-safe: nothing delegated works before the Founder adopts the standing rules.
const st = await call('operator', 'GET', '/api/status', 'operator');
await call('operator', 'POST', '/api/rules/adopt', 'operator', { rules_hash: st.rules_hash, rationale: 'operator trying to adopt its own rules' }, 403);
await call('operator', 'POST', '/api/rules/adopt', 'founder', { rules_hash: st.rules_hash, rationale: 'Founder reviewed standing rules v1.0.0 and adopts exactly this hash.' });

// 1. Preparation (carries no authority)
const inj = await call('operator', 'POST', '/api/offerings/inject', 'operator', manifest);
const val = await call('operator', 'POST', '/api/offerings/validate', 'operator', { version_hash: inj.version_hash });
const pack = await call('operator', 'POST', '/api/offerings/pack', 'operator', { version_hash: inj.version_hash, terms_id: inj.terms_id });
const soft = pack.pack.items['17_missing_items'].filter((x: any) => x.severity === 'soft').map((x: any) => x.id);
await call('public', 'GET', '/api/offerings', 'public'); // nothing is offered yet
// 2. Authority: operator cannot activate; Founder can, only on the exact pack reviewed
const decideBody = { version_hash: inj.version_hash, terms_id: inj.terms_id, choice: 'approve_and_activate', reviewed_pack_hash: pack.pack_hash, rationale: 'Approved after reading the Activation Pack.', why_now: 'existing_customer_request', accepted_gaps: soft, minutes: 9 };
await call('operator', 'POST', '/api/offerings/decide', 'operator', decideBody, 403);
await call('operator', 'POST', '/api/offerings/decide', 'founder', { ...decideBody, reviewed_pack_hash: 'stale' }, 409);
await call('operator', 'POST', '/api/offerings/decide', 'founder', decideBody);
const offers = await call('public', 'GET', '/api/offerings', 'public');
// 3. Situation -> Case (public door)
const sit = await call('public', 'POST', '/api/situations', 'public', { text: 'REHEARSAL: we forget to follow up after quotes and we lose track of enquiries.', email: 'rehearsal.person@example.com', name: 'Rehearsal Person', consent_service: true, source: { campaign: 'rehearsal', entry_surface: 'home' } });
if (!sit.read_back?.heard) throw new Error('no read-back returned');
await call('public', 'POST', '/api/situations', 'public', { text: 'x', email: 'a@b.co' }, 400); // no consent, no case
await call('public', 'POST', `/api/situations/${sit.case_id}/request`, 'public', { fingerprint: inj.fingerprint, token: sit.token });
await call('public', 'POST', `/api/situations/${sit.case_id}/request`, 'public', { fingerprint: inj.fingerprint, token: 'forged' }, 403);
// 4. Offer accepted only with payment; payment recorded for real (here: simulated UTR)
await call('operator', 'POST', `/api/cases/${sit.case_id}/accept`, 'operator', { fingerprint: inj.fingerprint }, 403); // no human review, no payment
await call('operator', 'POST', `/api/cases/${sit.case_id}/review`, 'operator', { note: 'REHEARSAL: read the request; nothing regulated', minutes: 3 });
const caseRow = await call('operator', 'GET', `/api/cases/${sit.case_id}`, 'operator');
// M3: the operator can only CLAIM a receipt; the Founder confirms it against the statement; only then may the operator accept.
const claim = await call('operator', 'POST', '/api/payments', 'operator', { rail: 'upi', pay_ref: 'REHEARSAL-UTR-0001', amount_paise: 490000, status: 'received', case_id: sit.case_id, party_id: caseRow.case.party_id, note: 'REHEARSAL simulated payment' });
if (claim.trusted !== false) throw new Error('operator receipt must not be trusted');
await call('operator', 'POST', `/api/cases/${sit.case_id}/accept`, 'operator', { fingerprint: inj.fingerprint }, 403); // claim is not payment
await call('operator', 'POST', '/api/payments/confirm', 'operator', { rail: 'upi', pay_ref: 'REHEARSAL-UTR-0001', statement_ref: 'REHEARSAL-STMT-1', statement_amount_paise: 490000 }, 403);
await call('operator', 'POST', '/api/payments', 'operator', { rail: 'upi', pay_ref: 'test', amount_paise: 490000, status: 'received', case_id: sit.case_id }, 400); // placeholder reference
await call('operator', 'POST', '/api/payments/confirm', 'founder', { rail: 'upi', pay_ref: 'REHEARSAL-UTR-0001', statement_ref: 'REHEARSAL-STMT-1', statement_amount_paise: 1 }, 409); // statement amount must match
await call('operator', 'POST', '/api/payments/confirm', 'founder', { rail: 'upi', pay_ref: 'REHEARSAL-UTR-0001', statement_ref: 'REHEARSAL-STMT-1', statement_amount_paise: 490000 });
const acc = await call('operator', 'POST', `/api/cases/${sit.case_id}/accept`, 'operator', { fingerprint: inj.fingerprint, minutes: 2 });
// 5. Baseline first, then delivery via Case/Event, independent outcome, close
await call('operator', 'POST', `/api/cases/${sit.case_id}/deliver`, 'founder', { summary: 'start', minutes: 1 }, 409); // no baseline, no delivery
await call('operator', 'POST', `/api/cases/${sit.case_id}/baseline`, 'operator', { baseline: 'REHEARSAL: 3 of 10 quotes followed up', method: 'intake question' });
await call('operator', 'POST', `/api/cases/${sit.case_id}/deliver`, 'founder', { summary: 'Session held; notes sent', content: 'REHEARSAL written notes', minutes: 45, final: true });
await call('operator', 'POST', `/api/cases/${sit.case_id}/outcome`, 'founder', { result: 'achieved', source: 'observed' }, 409); // deliverer cannot self-measure
await call('operator', 'POST', `/api/cases/${sit.case_id}/outcome`, 'operator', { result: 'achieved', source: 'party_report', actual: 'REHEARSAL: 8 of 10', note: 'REHEARSAL: started a tracked list' });
await call('operator', 'POST', `/api/cases/${sit.case_id}/close`, 'operator', {});
const view = await call('public', 'GET', `/api/cases/${sit.case_id}?token=${sit.token}`, 'public');
// 6. Stop is cheap, resume is the Founder
await call('operator', 'POST', '/api/system/halt', 'operator', { reason: 'REHEARSAL: practising the stop', reason_code: 'other' });
await call('operator', 'POST', '/api/system/resume', 'operator', { rationale: 'operator trying to resume' }, 403);
await call('operator', 'POST', '/api/system/resume', 'founder', { rationale: 'Rehearsal over; resuming the system.' });
// 7. Learning
const weekly = await call('operator', 'GET', '/api/weekly', 'founder');
await call('operator', 'POST', '/api/learning', 'founder', { finding: 'REHEARSAL: machinery works end to end', change: 'none', rationale: 'Weekly review rehearsal', minutes: 5 }, 400); // a change needs expected effect + date
const lrn = await call('operator', 'POST', '/api/learning', 'founder', { finding: 'REHEARSAL: machinery works end to end', change: 'none yet', expected_effect: 'REHEARSAL: no change expected', measurement_date: '2027-01-15', rationale: 'Weekly review rehearsal', minutes: 5 });
await call('operator', 'POST', `/api/learning/${lrn.decision_id}/measure`, 'operator', { result: 'inconclusive', note: 'REHEARSAL' });
await call('operator', 'POST', '/api/learning', 'operator', { finding: 'x', rationale: 'operator recording learning' }, 403);

// 7b. M4: withdrawal and erasure through the production routes, on a SECOND person (so the main case stays intact for the restore check).
const sit2 = await call('public', 'POST', '/api/situations', 'public', { text: 'REHEARSAL: second person who will withdraw and be erased.', email: 'rehearsal.leaver@example.com', name: 'Rehearsal Leaver', consent_service: true });
const pid2 = (await call('operator', 'GET', `/api/cases/${sit2.case_id}`, 'founder')).case.party_id;
await call('operator', 'GET', `/api/parties/${pid2}/data-map`, 'operator', undefined, 403);
const map2 = await call('operator', 'GET', `/api/parties/${pid2}/data-map`, 'founder');
await call('operator', 'POST', `/api/parties/${pid2}/consent`, 'operator', { purpose: 'research', action: 'grant' }, 403);
await call('operator', 'POST', `/api/parties/${pid2}/consent`, 'founder', { purpose: 'research', action: 'grant', source: 'REHEARSAL written request' });
await call('operator', 'POST', `/api/cases/${sit2.case_id}/use`, 'founder', { purpose: 'research', reason: 'REHEARSAL: consent-door demonstration' });
await call('operator', 'POST', `/api/parties/${pid2}/consent`, 'founder', { purpose: 'research', action: 'withdraw', source: 'REHEARSAL written request' });
await call('operator', 'POST', `/api/cases/${sit2.case_id}/use`, 'founder', { purpose: 'research', reason: 'REHEARSAL: use after withdrawal' }, 403);
await call('operator', 'POST', `/api/parties/${pid2}/withdraw-erase`, 'operator', { rationale: 'operator attempting an erasure of a person', erase: true }, 403);
const erasure = await call('operator', 'POST', `/api/parties/${pid2}/withdraw-erase`, 'founder', { rationale: 'REHEARSAL: person asked for withdrawal and deletion of their data.', erase: true, refresh_exports: true });
if (!erasure.verification.ok) throw new Error('erasure verification failed: ' + JSON.stringify(erasure.verification.checks.filter((c: any) => !c.ok)));
await call('operator', 'POST', `/api/cases/${sit2.case_id}/use`, 'founder', { purpose: 'research', reason: 'REHEARSAL: use after erasure' }, 403);
// 7c. M2 against the BUILT Workers: a Worker labelled production on this rehearsal database refuses; a Worker labelled rehearsal on a production database refuses.
const prodLabelled = new Miniflare({ workers: [{ ...common, name: 'public-prod-label', scriptPath: join(root, 'dist/public.js'), bindings: { ...bindings, ENVIRONMENT: 'production', ENABLED_PURPOSES: 'service' } }] });
const w1 = await prodLabelled.getWorker('public-prod-label');
const r1 = await w1.fetch('http://x/api/offerings'); const r1b = (await r1.json()) as any;
log.push({ step: `${++n}. GET /api/offerings on a Worker labelled production against the REHEARSAL database`, actor: 'public', status: r1.status, ok: r1.status === 409, note: 'expected 409 (refusal is the proof)', data: { error: r1b.error, message: r1b.message } });
if (r1.status !== 409) throw new Error('production-labelled Worker was not refused on a rehearsal database');
const mfProdDb = new Miniflare({ workers: [{ modules: true, compatibilityDate: '2026-11-01', name: 'public-rehearsal-label', scriptPath: join(root, 'dist/public.js'), d1Databases: { DB: 'production-shared' }, kvNamespaces: { VAULT: 'VAULT', ARTIFACTS: 'ARTIFACTS' }, bindings: { ...bindings, ENVIRONMENT: 'rehearsal', ENABLED_PURPOSES: 'service' } }] });
const prodDb = d1Db((await mfProdDb.getD1Database('DB')) as never);
for (const stmt of splitStatements(MIG)) await prodDb.run(stmt);
const { genesis } = await import('../src/kernel/genesis.ts');
const { makeCtx } = await import('../src/kernel/context.ts');
const rulesJ = JSON.parse(read('rules/standing-rules.json')), vocabJ = JSON.parse(read('rules/vocabulary.json')), reasonsJ = JSON.parse(read('rules/reasons.json'));
await genesis(await makeCtx({ db: prodDb, vault: kvStore((await mfProdDb.getKVNamespace('VAULT')) as never, { sleep: async () => {} }), artifacts: kvStore((await mfProdDb.getKVNamespace('ARTIFACTS')) as never, { sleep: async () => {} }), now: () => new Date(), rules: rulesJ, vocabulary: vocabJ, reasons: reasonsJ, environment: 'production', secrets: { pepper: 'p', linkSecret: 'l' } }), 'person:founder-rehearsal');
const w2 = await mfProdDb.getWorker('public-rehearsal-label');
const r2 = await w2.fetch('http://x/api/offerings'); const r2b = (await r2.json()) as any;
log.push({ step: `${++n}. GET /api/offerings on a Worker labelled rehearsal against a PRODUCTION-genesis database`, actor: 'public', status: r2.status, ok: r2.status === 409, note: 'expected 409 (refusal is the proof)', data: { error: r2b.error, message: r2b.message } });
if (r2.status !== 409) throw new Error('rehearsal-labelled Worker was not refused on a production database');
await prodLabelled.dispose(); await mfProdDb.dispose();

// 8. Backup -> restore into an EMPTY database -> verify
const m = await call('operator', 'POST', '/api/export', 'founder', {});
await call('operator', 'POST', '/api/export', 'operator', {}, 403);
const art = kvStore((await mf.getKVNamespace('ARTIFACTS')) as never, { sleep: async () => {} });
const vault = kvStore((await mf.getKVNamespace('VAULT')) as never, { sleep: async () => {} });
const mf2 = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', d1Databases: { DB: 'restore-target' }, kvNamespaces: ['VAULT2'] });
const target = d1Db((await mf2.getD1Database('DB')) as never);
const vault2 = kvStore((await mf2.getKVNamespace('VAULT2')) as never, { sleep: async () => {} });
// Tables come from the artifacts bucket; personal content comes ONLY from the restricted vault bucket.
const rep = await restoreInto(target, art, m.prefix, [{ version: '0001_core', sql: MIG }], { vaultSource: vault, vaultInto: vault2 });
const live = await verifyAllChains(db);
void exportAll;
// 8b. M6 (local form): restore through the RESTORE WORKER into an empty target D1 + new vault bucket, never the live database.
await call('restore', 'POST', '/api/restore', 'operator', { prefix: m.prefix }, 403);
const live_since = await call('operator', 'GET', `/api/erased-since?exported_at=${encodeURIComponent(m.created_at)}`, 'founder');
const rw = await call('restore', 'GET', '/api/restore/status', 'founder');
if (!rw.target_is_empty) throw new Error('restore target must start empty');
const restoredViaWorker = await call('restore', 'POST', '/api/restore', 'founder', { prefix: m.prefix, erased_keys: live_since.erased_keys });
if (!restoredViaWorker.ok) throw new Error('restore worker did not verify');
await call('restore', 'POST', '/api/restore', 'founder', { prefix: m.prefix }, 409); // a populated target is refused: never restore over a live database
const rwAfter = await call('restore', 'GET', '/api/restore/status', 'founder');


const spine = await db.all<{ kind: string }>('select kind from event where case_id = ? order by seq', [sit.case_id]);
const evidence = {
  label: 'REHEARSAL (evidence class S/L, local Miniflare): not real-infrastructure (I) and not real-person (R) evidence',
  evidence_class: 'S+L', real_infrastructure: false, real_person: false,
  m4_erasure_report: erasure, m4_data_map_before: map2,
  environment: 'rehearsal', genesis: gen,
  generated_at: new Date().toISOString(),
  chain_demonstrated: ['situation', 'pathway(request)', 'offer', 'authorised activation', 'payment recorded', 'acceptance (decision)', 'delivery', 'independent outcome', 'learning', 'claim->founder-confirmed payment', 'withdrawal+erasure', 'environment mismatch refusal (both directions)', 'backup+restore'],
  case_id: sit.case_id, offering_version: inj.version_hash, fingerprint: inj.fingerprint, accept_decision: acc.decision_id,
  read_back: sit.read_back, customer_view: view, offers_visible_after_activation: offers.offerings.length, weekly_founder_minutes: weekly.founder_minutes,
  case_event_kinds: spine.map((s) => s.kind), live_chains: live, restore: rep, restore_worker: { report: restoredViaWorker, after: rwAfter }, steps: log,
  refusals_proved: log.filter((l) => l.note).map((l) => `${l.step} (${l.actor}) -> ${l.status}`),
};
writeFileSync(join(root, 'evidence/rehearsal-evidence.json'), JSON.stringify(evidence, null, 2));
console.log(`steps=${log.length} refusals_proved=${evidence.refusals_proved.length} live_chains_ok=${live.ok} restore_ok=${rep.ok}`);
console.log('founder_minutes', JSON.stringify(weekly.founder_minutes));
await mf.dispose(); await mf2.dispose();
if (!live.ok || !rep.ok) process.exit(1);
