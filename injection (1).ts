// Prepared Offering Injection. Constitution v1.0 §§5, 10.
// SUBSTANCE -> PACKAGE -> VALIDATE -> ASSEMBLE -> TEST -> READINESS -> (authority) ...
// The injector understands, structures, validates, assembles, tests and REPORTS. It never activates (§5: readiness is not authority).
import type { Actor, Ctx } from '../kernel/types.ts';
import { commit } from '../kernel/events.ts';
import { piiHash } from '../kernel/context.ts';
import { classifyBuildNeed, parseManifest } from './manifest.ts';
import type { Manifest, Reach, Substance, Terms } from './manifest.ts';
import { buildPack } from './pack.ts';
import type { ActivationPack } from './pack.ts';
import { allFindings, computeReadiness } from './readiness.ts';
import type { Readiness } from './readiness.ts';
import { canonical, iso, KernelError, sha256Hex } from '../util.ts';
import type { OfferingRow } from '../kernel/availability.ts';

export const fingerprintOf = (versionHash: string, termsId: string, channel: string) => sha256Hex(`${versionHash}|${termsId}|${channel}`);

export interface Injected {
  offering_key: string; version_hash: string; terms_id: string; fingerprint: string;
  build_need: ReturnType<typeof classifyBuildNeed>; created: boolean;
}

function assertPreparer(actor: Actor) {
  if (actor.kind === 'party' || actor.kind === 'partner') throw new KernelError('authority', `${actor.kind} cannot inject offerings`, 403);
}

/** Ingest + package. Idempotent: the same substance and terms produce the same hashes and no duplicate rows. */
export async function injectManifest(ctx: Ctx, raw: unknown, actor: Actor): Promise<Injected> {
  assertPreparer(actor);
  const build_need = classifyBuildNeed(raw);
  const m: Manifest = parseManifest(raw);
  const s = m.substance;
  const version_hash = await sha256Hex(canonical(s));
  const terms_id = 'trm_' + (await sha256Hex(canonical({ version_hash, terms: m.terms }))).slice(0, 16);
  const fingerprint = await fingerprintOf(version_hash, terms_id, m.terms.channel);
  const now = iso(ctx.now());
  const stmts = [];
  const existing = await ctx.db.first("select id from offering where record_type = 'version' and version_hash = ?", [version_hash]);
  const offKey = await ctx.db.first("select id from offering where record_type = 'offering' and offering_key = ?", [s.offering_key]);
  const row = (id: string, rt: string, status: string, body: unknown, bodyHash: string, extra: Partial<Record<string, string | null>> = {}) => ({
    sql: 'insert into offering(id,record_type,offering_key,type,parent_id,version_hash,terms_id,channel,fingerprint,status,body_json,body_hash,decision_id,created_at,updated_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    params: [id, rt, s.offering_key, s.type, extra.parent_id ?? null, extra.version_hash ?? null, extra.terms_id ?? null, extra.channel ?? null, extra.fingerprint ?? null, status, canonical(body), bodyHash, null, now, now],
  });
  if (!offKey) stmts.push(row(`off_${s.offering_key}`, 'offering', 'defined', { name: s.name, type: s.type }, await sha256Hex(canonical({ name: s.name, type: s.type }))));
  if (!existing) stmts.push(row(`ver_${version_hash.slice(0, 16)}`, 'version', 'draft', s, version_hash, { parent_id: `off_${s.offering_key}`, version_hash }));
  const termsExists = await ctx.db.first("select id from offering where record_type = 'terms' and id = ?", [terms_id]);
  if (!termsExists) stmts.push(row(terms_id, 'terms', 'active', m.terms, await sha256Hex(canonical(m.terms)), { parent_id: `ver_${version_hash.slice(0, 16)}`, version_hash, terms_id, channel: m.terms.channel }));
  const created = stmts.length > 0;
  await commit(ctx.db, [
    ...(created ? [{ stream: `offering:${s.offering_key}`, kind: 'offering.injected', actor, purpose: 'operations' as const, offering_version: version_hash, payload: { version_hash, terms_id, fingerprint, type: s.type, class: s.class, build_need: build_need.level, provenance: s.provenance } }] : []),
    await reachEvent(ctx, fingerprint, m.reach, actor, version_hash),
  ], stmts, { now: ctx.now });
  return { offering_key: s.offering_key, version_hash, terms_id, fingerprint, build_need, created };
}

export async function loadVersion(ctx: Ctx, versionHash: string): Promise<{ row: OfferingRow; substance: Substance }> {
  const row = await ctx.db.first<OfferingRow>("select * from offering where record_type = 'version' and version_hash = ?", [versionHash]);
  if (!row) throw new KernelError('not_found', 'no such version', 404);
  return { row, substance: JSON.parse(row.body_json) as Substance };
}
export async function loadTerms(ctx: Ctx, termsId: string): Promise<{ row: OfferingRow; terms: Terms }> {
  const row = await ctx.db.first<OfferingRow>("select * from offering where record_type = 'terms' and id = ?", [termsId]);
  if (!row) throw new KernelError('not_found', 'no such terms', 404);
  return { row, terms: JSON.parse(row.body_json) as Terms };
}
/** Reach names real people. The immutable event keeps the structure and a COUNT; the names live in the vault (erasable). */
async function reachEvent(ctx: Ctx, fingerprint: string, reach: Reach, actor: Actor, version_hash?: string) {
  const { first_people, ...rest } = reach;
  const body = canonical({ first_people });
  const pii_ref = `reach/${fingerprint}/${(await sha256Hex(body)).slice(0, 16)}.json`;
  await ctx.vault.put(pii_ref, body);
  return { stream: `activation:${fingerprint}`, kind: 'reach.assessed', actor, purpose: 'operations' as const, offering_version: version_hash, pii_ref, pii_hash: await piiHash(ctx, body), payload: { reach: { ...rest, first_people_count: first_people.length } } };
}
export async function latestReach(ctx: Ctx, fingerprint: string): Promise<Reach | null> {
  const e = await ctx.db.first<{ payload_json: string; pii_ref: string | null }>("select payload_json, pii_ref from event where stream = ? and kind = 'reach.assessed' order by seq desc limit 1", [`activation:${fingerprint}`]);
  if (!e) return null;
  const r = (JSON.parse(e.payload_json) as { reach: Omit<Reach, 'first_people'> & { first_people?: string[] } }).reach;
  const raw = e.pii_ref ? await ctx.vault.get(e.pii_ref) : null; // erased or absent vault object => no names, never a crash
  return { ...r, first_people: raw ? (JSON.parse(raw) as { first_people: string[] }).first_people : (r.first_people ?? []) } as Reach;
}

export async function assessReach(ctx: Ctx, fingerprint: string, reach: Reach, actor: Actor): Promise<void> {
  assertPreparer(actor);
  await commit(ctx.db, [await reachEvent(ctx, fingerprint, reach, actor)], [], { now: ctx.now });
}

/** VALIDATE: technical validity (content, interface, tests). Validation is NEVER approval (§4); legal class does not block it. */
export async function validateVersion(ctx: Ctx, versionHash: string, actor: Actor): Promise<{ validated: boolean; blockers: { id: string; message: string }[]; readiness: Readiness }> {
  assertPreparer(actor);
  const { row, substance } = await loadVersion(ctx, versionHash);
  const terms = await ctx.db.first<OfferingRow>("select * from offering where record_type = 'terms' and version_hash = ? order by created_at limit 1", [versionHash]);
  const t = terms ? (JSON.parse(terms.body_json) as Terms) : ({ price_paise: 0, currency: 'INR', capacity: null, refund_window_days: 0, channel: '', payment_rails: [] } as Terms);
  const r = computeReadiness(substance, t, null);
  const blocking = allFindings(r).filter((f) => f.severity === 'hard' && ['content', 'interface', 'operational', 'commercial', 'evidence'].includes(f.dimension));
  const report_hash = await sha256Hex(canonical({ blocking, tests: r.tests }));
  if (blocking.length || row.status !== 'draft') {
    await commit(ctx.db, [{ stream: `offering:${row.offering_key}`, kind: 'version.validation_failed', actor, purpose: 'operations', offering_version: versionHash, payload: { status: row.status, blockers: blocking.map((b) => b.id), report_hash } }], [], { now: ctx.now });
    return { validated: false, blockers: blocking.map((b) => ({ id: b.id, message: b.message })), readiness: r };
  }
  await commit(ctx.db, [{ stream: `offering:${row.offering_key}`, kind: 'version.validated', actor, purpose: 'operations', offering_version: versionHash, payload: { report_hash, gold_set: r.tests.gold_set?.results ?? null, authority: false } }],
    [{ sql: "update offering set status = 'validated', updated_at = ? where id = ? and status = 'draft'", params: [iso(ctx.now()), row.id] }], { now: ctx.now });
  return { validated: true, blockers: [], readiness: r };
}

/** ASSEMBLE + READINESS + PACK. Stores the pack in R2 by hash. Carries no authority. */
export async function prepareActivationPack(ctx: Ctx, versionHash: string, termsId: string, actor: Actor): Promise<{ pack: ActivationPack; pack_hash: string; readiness: Readiness; key: string }> {
  const { row: v, substance } = await loadVersion(ctx, versionHash);
  const { terms } = await loadTerms(ctx, termsId);
  const fingerprint = await fingerprintOf(versionHash, termsId, terms.channel);
  const reach = await latestReach(ctx, fingerprint);
  const built = await buildPack({ fingerprint, version_hash: versionHash, version_status: v.status, substance, terms, reach });
  const key = `packs/${fingerprint}/${built.pack_hash}.json`;
  await ctx.artifacts.put(key, canonical(built.pack));
  await commit(ctx.db, [{ stream: `activation:${fingerprint}`, kind: 'pack.prepared', actor, purpose: 'operations', offering_version: versionHash, payload: { pack_hash: built.pack_hash, overall: built.pack.overall_readiness, proposal: built.pack.items['18_proposed_authority_action'].proposal, authority: false } }], [], { now: ctx.now });
  return { ...built, key };
}
