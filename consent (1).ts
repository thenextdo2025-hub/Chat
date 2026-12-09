// Party and consent. Constitution v1.0 §7; §7 (consent purpose is explicit).
// Personal content lives in the restricted vault. Events and rows carry only references and hashes,
// so erasure = deleting the vault object, and the immutable chain stays intact (T2).
import type { Actor, ConsentPurpose, Ctx } from './types.ts';
import { commit } from './events.ts';
import { decide } from './authority.ts';
import { piiHash } from './context.ts';
import { caseVaultKeys, partyVaultKeys } from './cases.ts';
import { canonical, hmacHex, iso, KernelError, newId, sha256Hex } from '../util.ts';

export interface PartyRow {
  id: string;
  kind: string;
  pseudo_key: string;
  email_hash: string | null;
  verification: string;
  vault_ref: string | null;
  anonymised_at: string | null;
  created_at: string;
}

export async function emailHash(ctx: Ctx, email: string): Promise<string> {
  return hmacHex(ctx.secrets.pepper, 'email:' + email.trim().toLowerCase());
}

export async function registerParty(ctx: Ctx, p: { email: string; name?: string; kind?: 'person' | 'organisation' | 'institution' | 'group'; actor: Actor }): Promise<PartyRow> {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) throw new KernelError('invalid', 'a valid email is required', 400);
  const eh = await emailHash(ctx, p.email);
  const existing = await ctx.db.first<PartyRow & Record<string, unknown>>('select * from party where email_hash = ?', [eh]);
  if (existing) return existing;
  const id = newId('pty');
  const vault_ref = `party/${id}.json`;
  const content = canonical({ email: p.email.trim().toLowerCase(), name: p.name ?? '' });
  await ctx.vault.put(vault_ref, content);
  const row: PartyRow = {
    id, kind: p.kind ?? 'person', pseudo_key: await hmacHex(ctx.secrets.pepper, 'pk:' + id), email_hash: eh,
    verification: 'unverified', vault_ref, anonymised_at: null, created_at: iso(ctx.now()),
  };
  await commit(ctx.db, [{
    stream: `party:${id}`, kind: 'party.registered', actor: p.actor, purpose: 'service', party_id: id,
    pii_ref: vault_ref, pii_hash: await piiHash(ctx, content), payload: { kind: row.kind },
  }], [{
    sql: 'insert into party(id,kind,pseudo_key,email_hash,verification,vault_ref,anonymised_at,created_at) values (?,?,?,?,?,?,?,?)',
    params: [row.id, row.kind, row.pseudo_key, row.email_hash, row.verification, row.vault_ref, null, row.created_at],
  }], { now: ctx.now });
  return row;
}

export async function getPartyContact(ctx: Ctx, partyId: string): Promise<{ email: string; name: string } | null> {
  const p = await ctx.db.first<{ vault_ref: string | null }>('select vault_ref from party where id = ?', [partyId]);
  if (!p?.vault_ref) return null;
  const raw = await ctx.vault.get(p.vault_ref);
  return raw ? (JSON.parse(raw) as { email: string; name: string }) : null;
}

export interface ConsentInput {
  party_id: string;
  purpose: ConsentPurpose;
  action: 'grant' | 'withdraw';
  scope?: string;
  source: string;
  notice_version: string;
  expires_at?: string | null;
  actor: Actor;
}

/** Append-only. Withdrawal is a new row; history is never rewritten. */
export async function recordConsent(ctx: Ctx, c: ConsentInput): Promise<string> {
  const id = newId('con');
  const ts = iso(ctx.now());
  await commit(ctx.db, [{
    stream: `party:${c.party_id}`, kind: c.action === 'grant' ? 'consent.granted' : 'consent.withdrawn', actor: c.actor, purpose: 'service',
    party_id: c.party_id, payload: { consent_id: id, purpose: c.purpose, scope: c.scope ?? '', source: c.source, notice_version: c.notice_version, expires_at: c.expires_at ?? null },
  }], [{
    sql: 'insert into consent(id,party_id,purpose,action,scope,source,notice_version,ts,expires_at) values (?,?,?,?,?,?,?,?,?)',
    params: [id, c.party_id, c.purpose, c.action, c.scope ?? '', c.source, c.notice_version, ts, c.expires_at ?? null],
  }], { now: ctx.now });
  return id;
}

export async function hasConsent(ctx: Ctx, partyId: string, purpose: ConsentPurpose): Promise<boolean> {
  const r = await ctx.db.first<{ action: string; expires_at: string | null }>('select action, expires_at from consent_current where party_id = ? and purpose = ?', [partyId, purpose]);
  if (!r || r.action !== 'grant') return false;
  return !r.expires_at || r.expires_at > iso(ctx.now());
}

export async function requireConsent(ctx: Ctx, partyId: string, purpose: ConsentPurpose): Promise<void> {
  if (!(await hasConsent(ctx, partyId, purpose))) throw new KernelError('consent', `no current consent for purpose '${purpose}'`, 403);
}

/** Parties whose data may be used for a purpose right now (aggregates, research, publication). Service is separate. */
export async function consentedParties(ctx: Ctx, purpose: ConsentPurpose): Promise<string[]> {
  const now = iso(ctx.now());
  const rows = await ctx.db.all<{ party_id: string }>("select party_id from consent_current where purpose = ? and action = 'grant' and (expires_at is null or expires_at > ?)", [purpose, now]);
  return rows.map((r) => r.party_id);
}

/** Erasure: remove personal content from the vault; the hash-chained history survives with no personal data in it. */
export async function erasePartyPii(ctx: Ctx, partyId: string, actor: Actor, rationale: string): Promise<void> {
  const p = await ctx.db.first<{ vault_ref: string | null }>('select vault_ref from party where id = ?', [partyId]);
  if (!p) throw new KernelError('not_found', 'no such party', 404);
  void p;
  const caseRows = await ctx.db.all<{ id: string }>('select id from situation_case where party_id = ?', [partyId]);
  // Keys come from D1's canonical references UNION the store listing (KV listing is eventually consistent and may lag a fresh write).
  const keys = new Set<string>(await partyVaultKeys(ctx, partyId));
  for (const c of caseRows) for (const k of await caseVaultKeys(ctx, c.id)) keys.add(k);
  const deleted: string[] = [];
  for (const key of [...keys].sort()) { await ctx.vault.delete(key); deleted.push(key); } // each delete is read-back confirmed by the store, or this throws before the erase decision
  await decide(ctx, {
    verb: 'record', kind: 'party.erase', outcome: 'recorded', subject_type: 'party', subject_ref: partyId, actor, rationale,
    reversibility: 'R2', payload: { deleted_objects: deleted.length, deleted_keys: deleted },
  }, {
    stmts: [{ sql: 'update party set vault_ref = null, email_hash = null, anonymised_at = ? where id = ?', params: [iso(ctx.now()), partyId] }],
    events: [{ stream: `party:${partyId}`, kind: 'party.erased', actor, purpose: 'service', party_id: partyId, payload: { deleted_objects: deleted.length, deleted_keys: deleted } }],
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// GATE 1 / M4 / V-04 (operability). Founder-run, deterministic withdrawal -> erasure procedure.
// Authority: Founder only (D3). Erasure is a Decision of kind party.erase, R2. Nothing here widens authority; it composes
// recordConsent, erasePartyPii, useCaseContent, withdrawalImpact and the export/purge functions that already exist.
// Every step is recorded in the hash-chained history and the returned report names actor, authority, party, purpose,
// affected data, action, timestamp, resulting decision/event and the verification result.
// ---------------------------------------------------------------------------------------------------------------------
import { erasedKeys as _erasedKeys, exportAll, purgeExports } from './backup.ts';
import { verifyAllChains } from './events.ts';
import { useCaseContent, withdrawalImpact } from './use.ts';
import type { NonServicePurpose } from './use.ts';

export const ALL_PURPOSES: ConsentPurpose[] = ['service', 'commercial_aggregate', 'research', 'publication'];
void _erasedKeys;

/** What the person's data is and where it lives, WITHOUT reading any personal content. */
export async function partyDataMap(ctx: Ctx, partyId: string, o: { settleEmpty?: boolean } = {}): Promise<{ party_id: string; anonymised: boolean; cases: string[]; vault_objects: string[]; current_consent: { purpose: string; action: string; expires_at: string | null }[]; uses: Record<string, { uses: number; cases: string[] }> }> {
  const p = await ctx.db.first<{ vault_ref: string | null; anonymised_at: string | null }>('select vault_ref, anonymised_at from party where id = ?', [partyId]);
  if (!p) throw new KernelError('not_found', 'no such party', 404);
  const cases = (await ctx.db.all<{ id: string }>('select id from situation_case where party_id = ?', [partyId])).map((r) => r.id);
  // Candidates: D1's canonical references (immutable history keeps naming erased objects forever) UNION the store listing.
  // Only objects that ACTUALLY EXIST are reported: a reference to an erased object is history, not data.
  const candidates = new Set<string>(await partyVaultKeys(ctx, partyId));
  for (const c of cases) {
    // After an erasure, wait (bounded) for the listing itself to settle to empty before asserting that nothing remains.
    const listed = o.settleEmpty && ctx.vault.listUntil ? await ctx.vault.listUntil(`case/${c}/`, (k) => k.length === 0) : await ctx.vault.list(`case/${c}/`);
    for (const k of listed) candidates.add(k);
    if (!o.settleEmpty) for (const k of await caseVaultKeys(ctx, c)) candidates.add(k);
    else for (const k of (await ctx.db.all<{ k: string }>('select pii_ref k from event where case_id = ? and pii_ref is not null', [c])).map((r) => r.k)) candidates.add(k);
  }
  const objects: string[] = [];
  for (const k of candidates) if ((await ctx.vault.get(k)) !== null) objects.push(k);
  const current = await ctx.db.all<{ purpose: string; action: string; expires_at: string | null }>('select purpose, action, expires_at from consent_current where party_id = ? order by purpose', [partyId]);
  const uses: Record<string, { uses: number; cases: string[] }> = {};
  for (const pu of ALL_PURPOSES.filter((x) => x !== 'service') as NonServicePurpose[]) uses[pu] = await withdrawalImpact(ctx, partyId, pu);
  return { party_id: partyId, anonymised: !!p.anonymised_at, cases, vault_objects: objects.sort(), current_consent: current, uses };
}

export interface ProcedureReport {
  procedure: 'party-withdrawal-erasure-v1';
  actor: Actor;
  authority: string;
  party_id: string;
  started_at: string;
  purposes_withdrawn: { purpose: string; consent_id: string }[];
  affected_before: Awaited<ReturnType<typeof partyDataMap>>;
  erased: { requested: boolean; decision_id: string | null; deleted_keys: string[] };
  exports: { refreshed: boolean; purged_prefixes: string[]; residual_export_prefixes: string[] };
  events: { id: number; kind: string }[];
  verification: { ok: boolean; checks: { name: string; ok: boolean; detail?: string }[] };
  finished_at: string;
}

async function residualExports(ctx: Ctx, keys: string[]): Promise<string[]> {
  if (!keys.length) return [];
  const want = new Set(keys);
  const out = new Set<string>();
  for (const k of (await ctx.vault.list('exports/')).filter((x) => x.endsWith('/vault.jsonl'))) {
    const text = (await ctx.vault.get(k)) ?? '';
    for (const line of text ? text.split('\n') : []) { try { if (want.has((JSON.parse(line) as { key: string }).key)) { out.add(k.split('/').slice(0, 2).join('/')); break; } } catch { /* ignore malformed line */ } }
  }
  return [...out].sort();
}

export async function runPartyWithdrawal(ctx: Ctx, a: { party_id: string; actor: Actor; rationale: string; purposes?: ConsentPurpose[]; erase?: boolean; refresh_exports?: boolean }): Promise<ProcedureReport> {
  if (a.actor.kind !== 'founder') throw new KernelError('authority', 'withdrawal and erasure are run by the Founder (party.erase is R2)', 403);
  if (a.rationale.trim().length < 20) throw new KernelError('invalid', 'state why (at least 20 characters): the request received from the person, when and how', 400);
  const started = iso(ctx.now());
  const before = await partyDataMap(ctx, a.party_id);
  const before_event_id = (await ctx.db.first<{ m: number | null }>('select max(id) m from event'))?.m ?? 0;
  const purposes = a.purposes ?? ALL_PURPOSES;
  const withdrawn: ProcedureReport['purposes_withdrawn'] = [];
  for (const pu of purposes) {
    if (before.current_consent.some((c) => c.purpose === pu && c.action === 'grant')) {
      const id = await recordConsent(ctx, { party_id: a.party_id, purpose: pu, action: 'withdraw', source: 'founder_procedure', notice_version: 'withdrawal-procedure-v1', scope: a.rationale.slice(0, 120), actor: a.actor });
      withdrawn.push({ purpose: pu, consent_id: id });
    }
  }
  let decisionId: string | null = null;
  let deleted: string[] = [];
  if (a.erase) {
    await erasePartyPii(ctx, a.party_id, a.actor, a.rationale);
    const dec = await ctx.db.first<{ id: string; payload_json: string }>("select id, payload_json from decision where kind = 'party.erase' and subject_ref = ? order by rowid desc limit 1", [a.party_id]);
    decisionId = dec?.id ?? null;
    deleted = dec ? ((JSON.parse(dec.payload_json) as { deleted_keys?: string[] }).deleted_keys ?? []) : [];
  }
  // Old exports still hold the erased content. Refresh (clean export) and purge the older ones when asked; otherwise report them.
  let purged: string[] = [];
  if (a.erase && a.refresh_exports) {
    await exportAll(ctx.db, ctx.artifacts, { now: ctx.now(), vault: ctx.vault, vaultTarget: ctx.vault });
    purged = await purgeExports([ctx.artifacts, ctx.vault], 1);
  }
  const residual = a.erase ? await residualExports(ctx, deleted) : [];

  // Verification, executed now, against the live system.
  const checks: ProcedureReport['verification']['checks'] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  const after = await partyDataMap(ctx, a.party_id, { settleEmpty: !!a.erase });
  for (const w of withdrawn) add(`consent for ${w.purpose} is no longer a current grant`, after.current_consent.some((c) => c.purpose === w.purpose && c.action === 'withdraw'));
  for (const pu of ALL_PURPOSES) add(`no current grant remains for ${pu}`, !(await hasConsent(ctx, a.party_id, pu)) || !purposes.includes(pu));
  for (const c of after.cases) {
    for (const pu of purposes.filter((x) => x !== 'service') as NonServicePurpose[]) {
      let refused = false;
      try { await useCaseContent(ctx, { case_id: c, purpose: pu, actor: { kind: 'system', id: 'verification' }, reason: 'withdrawal verification probe' }); } catch (e) { refused = e instanceof KernelError && e.code === 'consent'; }
      add(`subsequent ${pu} use of case ${c} is refused`, refused);
    }
  }
  if (a.erase) {
    for (const k of deleted) add(`vault object ${k} is gone`, (await ctx.vault.get(k)) === null);
    add('no vault object remains for this party', after.vault_objects.length === 0, `${after.vault_objects.length} remain`);
    const p = await ctx.db.first<{ vault_ref: string | null; email_hash: string | null; anonymised_at: string | null }>('select vault_ref, email_hash, anonymised_at from party where id = ?', [a.party_id]);
    add('party row is anonymised (no vault ref, no email hash)', !!p && p.vault_ref === null && p.email_hash === null && p.anonymised_at !== null);
    add('party.erased event is in the immutable history', !!(await ctx.db.first("select 1 x from event where kind = 'party.erased' and party_id = ?", [a.party_id])));
    add('a party.erase decision exists and is the Founder\'s', !!decisionId && !!(await ctx.db.first("select 1 x from decision where id = ? and actor_kind = 'founder' and reversibility = 'R2'", [decisionId])));
    add('no export in the vault bucket still holds the erased objects', residual.length === 0, residual.length ? `residual: ${residual.join(', ')}; re-run with refresh_exports` : 'none');
  }
  const chains = await verifyAllChains(ctx.db);
  add('every hash chain still verifies', chains.ok, `${chains.streams} streams`);
  const evs = await ctx.db.all<{ id: number; kind: string }>('select id, kind from event where id > ? order by id', [before_event_id]);
  return {
    procedure: 'party-withdrawal-erasure-v1', actor: a.actor, authority: 'Founder (D3); party.erase is R2', party_id: a.party_id, started_at: started,
    purposes_withdrawn: withdrawn, affected_before: before, erased: { requested: !!a.erase, decision_id: decisionId, deleted_keys: deleted },
    exports: { refreshed: !!a.refresh_exports, purged_prefixes: purged, residual_export_prefixes: residual }, events: evs,
    verification: { ok: checks.every((c) => c.ok), checks }, finished_at: iso(ctx.now()),
  };
}
