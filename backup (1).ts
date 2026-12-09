// Backup, export, restore and restore verification. Constitution v1.0 §6: reconstructable history, so restore testing is an architectural
// capability, not an operational afterthought. An export is only trusted after a restore has been VERIFIED.
import type { Db, ObjectStore } from '../db/repository.ts';
import { migrate, splitStatements } from '../db/repository.ts';
import { verifyAllChains } from './events.ts';
import { canonical, iso, sha256Hex } from '../util.ts';

// Insert order matters: decisions precede the rows whose triggers reference them; rows replay in original rowid order.
export const TABLES = ['party', 'decision', 'consent', 'situation_case', 'offering', 'payment_ledger', 'event'] as const;

export interface ExportManifest {
  format: 1;
  created_at: string;
  prefix: string;
  tables: Record<string, { rows: number; sha256: string }>;
  vault: { objects: number; sha256: string } | null;
  chain_heads: Record<string, string>;
  ledger: { charges_received: number; refunds: number };
}

async function dump(db: Db, table: string): Promise<{ text: string; rows: number }> {
  const rows = await db.all<Record<string, unknown>>(`select * from ${table} order by rowid`);
  return { text: rows.map((r) => canonical(r)).join('\n'), rows: rows.length };
}

export async function exportAll(db: Db, target: ObjectStore, opts: { now: Date; vault?: ObjectStore | null; vaultTarget?: ObjectStore }): Promise<ExportManifest> {
  const prefix = `exports/${iso(opts.now).replace(/[:.]/g, '-')}`;
  const tables: ExportManifest['tables'] = {};
  for (const t of TABLES) {
    const d = await dump(db, t);
    await target.put(`${prefix}/${t}.jsonl`, d.text);
    tables[t] = { rows: d.rows, sha256: await sha256Hex(d.text) };
  }
  const heads = await db.all<{ stream: string; hash: string }>('select e.stream, e.hash from event e where e.seq = (select max(seq) from event where stream = e.stream) order by e.stream');
  const sum = async (type: string) => (await db.first<{ s: number | null }>("select sum(amount_paise) s from payment_ledger where entry_type = ? and status = 'received'", [type]))?.s ?? 0;
  let vault: ExportManifest['vault'] = null;
  if (opts.vault) {
    // Personal objects only (case/ and party/): never the export files themselves (they live in this namespace too, and would nest every export inside the next).
    // The key set is D1's canonical references UNION the store listing, because an eventually consistent listing can lag a fresh write.
    const refs = await db.all<{ k: string }>("select pii_ref k from event where pii_ref is not null union select summary_ref k from situation_case where summary_ref is not null union select vault_ref k from party where vault_ref is not null");
    const listed = [...(await opts.vault.list('case/')), ...(await opts.vault.list('party/'))];
    const keys = [...new Set([...refs.map((r) => r.k).filter((k) => k.startsWith('case/') || k.startsWith('party/')), ...listed])].sort();
    const lines: string[] = [];
    let present = 0;
    for (const k of keys) { const body = await opts.vault.get(k); if (body === null) continue; present++; lines.push(canonical({ key: k, body })); } // erased objects are legitimately absent
    keys.length = 0; keys.push(...Array.from({ length: present }, (_, i) => String(i)));
    const text = lines.join('\n');
    // Personal content goes ONLY to the restricted target, never alongside the general artifacts.
    await (opts.vaultTarget ?? target).put(`${prefix}/vault.jsonl`, text);
    vault = { objects: keys.length, sha256: await sha256Hex(text) };
  }
  const manifest: ExportManifest = { format: 1, created_at: iso(opts.now), prefix, tables, vault, chain_heads: Object.fromEntries(heads.map((h) => [h.stream, h.hash])), ledger: { charges_received: await sum('charge'), refunds: await sum('refund') } };
  const manifestText = canonical(manifest);
  await target.put(`${prefix}/manifest.json`, manifestText);
  // write -> read until settled -> hash verification: an export is not complete because the writes returned, but because every file reads back with its recorded SHA-256.
  const settle = async (st: ObjectStore, key: string, sha: string) => { if (st.getVerified) await st.getVerified(key, sha); };
  for (const t of TABLES) await settle(target, `${prefix}/${t}.jsonl`, tables[t].sha256);
  if (vault) await settle(opts.vaultTarget ?? target, `${prefix}/vault.jsonl`, vault.sha256);
  await settle(target, `${prefix}/manifest.json`, await sha256Hex(manifestText));
  return manifest;
}

export interface RestoreReport { ok: boolean; checks: { name: string; ok: boolean; detail?: string }[]; restored_rows: Record<string, number> }

/** Restore into an EMPTY database, then verify. Never run against the live database. */
export async function restoreInto(db: Db, source: ObjectStore, prefix: string, migrations: { version: string; sql: string }[], opts: { vaultSource?: ObjectStore; vaultInto?: ObjectStore; erasedSince?: string[]; targetsMustBeEmpty?: ObjectStore[] } = {}): Promise<RestoreReport> {
  const checks: RestoreReport['checks'] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  let raw: string | null;
  try { raw = await source.get(`${prefix}/manifest.json`); } catch (e) { return { ok: false, checks: [{ name: 'manifest readable and self-consistent', ok: false, detail: String((e as Error).message) }], restored_rows: {} }; }
  if (!raw) return { ok: false, checks: [{ name: 'manifest present', ok: false }], restored_rows: {} };
  const manifest = JSON.parse(raw) as ExportManifest;
  const texts: Record<string, string> = {};
  // Availability + integrity: an artifact counts only once it is READ BACK with the SHA-256 the manifest recorded (bounded retry on eventually consistent stores).
  const fetchVerified = async (st: ObjectStore, key: string, sha: string): Promise<{ text: string; ok: boolean; detail?: string }> => {
    try { const text = st.getVerified ? await st.getVerified(key, sha) : ((await st.get(key)) ?? ''); return { text, ok: (await sha256Hex(text)) === sha }; }
    catch (e) { return { text: '', ok: false, detail: String((e as Error).message) }; }
  };
  for (const t of TABLES) {
    const f = await fetchVerified(source, `${prefix}/${t}.jsonl`, manifest.tables[t].sha256);
    texts[t] = f.text;
    add(`hash ${t}`, f.ok, f.detail ?? `${manifest.tables[t].rows} rows`);
  }
  if (checks.some((c) => !c.ok)) return { ok: false, checks, restored_rows: {} };
  const existing = await db.first<{ c: number }>("select count(*) c from sqlite_master where type = 'table' and name = 'event'");
  if ((existing?.c ?? 0) > 0) return { ok: false, checks: [{ name: 'target database must be empty', ok: false }], restored_rows: {} };
  for (const [i, st] of (opts.targetsMustBeEmpty ?? []).entries()) {
    if ((await st.list('')).length > 0) return { ok: false, checks: [{ name: `restore target store #${i + 1} must be new and empty`, ok: false }], restored_rows: {} };
  }
  await migrate(db, migrations);
  const restored: Record<string, number> = {};
  // Gate 1 finding (found by the rehearsal, not by the earlier suite): event_consent_use asks "was this grant withdrawn LATER?" at INSERT time.
  // On replay every consent row already exists, so a legitimate use made under a valid grant that the person later withdrew is refused,
  // and a database with any withdrawal after any use could not be restored. The trigger is a write-time guard, not a replay-time one.
  // So restore (into an EMPTY database only) suspends exactly that one trigger while replaying events, recreates it from the canonical
  // migration, and then re-verifies consent reliance by replaying each use against the consent history in TIME order.
  const consentTrigger = migrations.flatMap((m) => splitStatements(m.sql)).find((st) => /^create trigger event_consent_use\b/m.test(st));
  if (!consentTrigger) return { ok: false, checks: [{ name: 'canonical event_consent_use trigger found in the migration', ok: false }], restored_rows: {} };
  let suspended = false;
  try { for (const t of TABLES) {
    if (t === 'event') { await db.run('drop trigger event_consent_use'); suspended = true; }
    const lines = texts[t] ? texts[t].split('\n') : [];
    for (const line of lines) {
      const row = JSON.parse(line) as Record<string, unknown>;
      const cols = Object.keys(row);
      await db.run(`insert into ${t}(${cols.join(',')}) values (${cols.map(() => '?').join(',')})`, cols.map((c) => row[c]));
    }
    restored[t] = lines.length;
    const n = (await db.first<{ c: number }>(`select count(*) c from ${t}`))!.c;
    add(`rows ${t}`, n === manifest.tables[t].rows, `${n}/${manifest.tables[t].rows}`);
    if (t === 'event') { await db.run(consentTrigger); suspended = false; }
  } } finally { if (suspended) await db.run(consentTrigger); } // never leave the target without the canonical trigger, even if replay throws
  add('event_consent_use trigger is back in place after replay', !!(await db.first("select 1 x from sqlite_master where type = 'trigger' and name = 'event_consent_use'")));
  const bad = await consentRelianceViolations(db);
  add('every data.used event relied on a grant that was current when it was used', bad.length === 0, bad.length ? `violations: ${bad.join(', ')}` : 'replayed in time order');
  const chains = await verifyAllChains(db);
  add('every hash chain verifies', chains.ok, `${chains.streams} streams`);
  const heads = await db.all<{ stream: string; hash: string }>('select e.stream, e.hash from event e where e.seq = (select max(seq) from event where stream = e.stream)');
  add('chain heads equal the exported heads', heads.length === Object.keys(manifest.chain_heads).length && heads.every((h) => manifest.chain_heads[h.stream] === h.hash));
  const sum = async (type: string) => (await db.first<{ s: number | null }>("select sum(amount_paise) s from payment_ledger where entry_type = ? and status = 'received'", [type]))?.s ?? 0;
  add('ledger sums match', (await sum('charge')) === manifest.ledger.charges_received && (await sum('refund')) === manifest.ledger.refunds);
  if (opts.vaultSource && opts.vaultInto && manifest.vault) {
    const vf = await fetchVerified(opts.vaultSource, `${prefix}/vault.jsonl`, manifest.vault.sha256);
    const text = vf.text;
    add('hash vault', vf.ok, vf.detail);
    if (!vf.ok) return { ok: false, checks, restored_rows: restored };
    for (const line of text ? text.split('\n') : []) { const o = JSON.parse(line) as { key: string; body: string }; await opts.vaultInto.put(o.key, o.body); }
    // Erasure must survive restore: a backup older than an erasure still holds the erased content. Replay every erasure
    // recorded in the restored history PLUS any recorded in the live system after the export (opts.erasedSince), then prove it.
    const erased = new Set<string>(await erasedKeys(db));
    for (const k of opts.erasedSince ?? []) erased.add(k);
    for (const k of erased) await opts.vaultInto.delete(k);
    let resurrected = 0;
    for (const k of erased) if (await opts.vaultInto.get(k)) resurrected++;
    add('erased personal data was not resurrected by the restore', resurrected === 0, `${erased.size} erased objects suppressed`);
  }
  return { ok: checks.every((c) => c.ok), checks, restored_rows: restored };
}

/** Every vault key that an erasure decision deleted, read from the immutable history. */
export async function erasedKeys(db: Db): Promise<string[]> {
  const rows = await db.all<{ payload_json: string }>("select payload_json from event where kind = 'party.erased'");
  return rows.flatMap((r) => (JSON.parse(r.payload_json) as { deleted_keys?: string[] }).deleted_keys ?? []);
}

/** Erasures recorded in the LIVE database after an export was taken: pass these to restoreInto when restoring that older export. */
export async function erasedSince(db: Db, exportedAt: string): Promise<string[]> {
  const rows = await db.all<{ payload_json: string }>("select payload_json from event where kind = 'party.erased' and recorded_at > ?", [exportedAt]);
  return rows.flatMap((r) => (JSON.parse(r.payload_json) as { deleted_keys?: string[] }).deleted_keys ?? []);
}

/** Keep the newest N exports; delete the rest (artifacts and vault copies), so erased people do not live on in old backups. */
export async function purgeExports(stores: ObjectStore[], keepNewest: number): Promise<string[]> {
  const prefixes = new Set<string>();
  for (const st of stores) for (const k of await st.list('exports/')) prefixes.add(k.split('/').slice(0, 2).join('/'));
  const sorted = [...prefixes].sort();
  const drop = sorted.slice(0, Math.max(0, sorted.length - keepNewest));
  for (const st of stores) for (const pre of drop) for (const k of await st.list(pre + '/')) await st.delete(k);
  return drop;
}

/** Record, in the RESTORED database, that a restore was performed and what verified. A restore nobody wrote down did not happen. */
export async function recordRestoreCompleted(ctx: import('./types.ts').Ctx, a: { prefix: string; report: RestoreReport; performed_by: string }): Promise<void> {
  const { commit } = await import('./events.ts');
  await commit(ctx.db, [{ stream: 'system', kind: 'system.restore_verified', actor: { kind: 'system', id: 'restore' }, purpose: 'operations', payload: { export_prefix: a.prefix, performed_by: a.performed_by, ok: a.report.ok, checks: a.report.checks.map((c) => ({ name: c.name, ok: c.ok })), environment: ctx.environment } }], [], { now: ctx.now });
}

/**
 * Replay-time check of consent reliance, in TIME order: each data.used event must cite a consent row that (a) is a grant for the same party and
 * purpose, (b) was granted at or before the use, (c) had not expired at the use, and (d) was not withdrawn at or before the use.
 * Returns the offending event ids (empty = every use was legitimate when it happened).
 */
export async function consentRelianceViolations(db: Db): Promise<number[]> {
  const rows = await db.all<{ id: number }>(`select e.id from event e where e.kind = 'data.used' and not exists (
    select 1 from consent c where c.id = e.consent_id and c.party_id = e.party_id and c.purpose = e.purpose and c.action = 'grant'
      and c.ts <= e.ts and (c.expires_at is null or c.expires_at > e.ts)
      and not exists (select 1 from consent w where w.party_id = c.party_id and w.purpose = c.purpose and w.action = 'withdraw' and w.rowid > c.rowid and w.ts <= e.ts))`);
  return rows.map((r) => r.id);
}
