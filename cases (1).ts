// Situation -> Case lifecycle. Constitution v1.0 §§1, 2, 6, 7.
// A Situation is something Archeana has heard. A Case begins only when Archeana ACCEPTS an obligation,
// and acceptance is a Decision (founder, or an operator/system acting under an adopted Standing Rule).
// Every accepted Case is permanently attributable to the exact offering version and activation used (§6).
import type { Actor, Ctx } from './types.ts';
import { commit } from './events.ts';
import type { EventInput } from './events.ts';
import { decide, assertEventRule } from './authority.ts';
import { availability } from './availability.ts';
import { receivedForTerms } from './ledger.ts';
import { registerParty } from './consent.ts';
import { assertReason, piiHash } from './context.ts';
import { assertBaselineBeforeDelivery, outcomeContract } from './outcome.ts';
import { canonical, HOUR, addMs, iso, KernelError, newId, sha256Hex } from '../util.ts';

export const REPLY_COMMIT_HOURS = 24;

export interface CaseRow {
  id: string; party_id: string | null; stage: string; kind: string | null; tags_json: string; vocabulary_version: string | null;
  summary_ref: string | null; origin_door: string | null; accepted_decision_id: string | null; offering_version: string | null;
  activation_id: string | null; created_at: string; updated_at: string;
}

const TRANSITIONS: Record<string, string[]> = {
  inbox: ['interpreted', 'declined', 'referred'],
  interpreted: ['pathway_proposed', 'requested', 'declined', 'referred'],
  pathway_proposed: ['requested', 'declined', 'referred'],
  requested: ['accepted', 'declined', 'referred'],
  accepted: ['in_delivery', 'delivered', 'closed'],
  in_delivery: ['delivered', 'closed'],
  delivered: ['closed'],
  closed: [], declined: [], referred: [],
};

export async function getCase(ctx: Ctx, id: string): Promise<CaseRow> {
  const c = await ctx.db.first<CaseRow>('select * from situation_case where id = ?', [id]);
  if (!c) throw new KernelError('not_found', `no such case ${id}`, 404);
  return c;
}

function assertTransition(c: CaseRow, to: string): void {
  if (!TRANSITIONS[c.stage]?.includes(to)) throw new KernelError('lifecycle', `illegal case transition ${c.stage} -> ${to}`, 409);
}

const stream = (id: string) => `case:${id}`;

/** First contact. Personal content goes to the vault; the event carries only a reference and hash. */
export interface Source { channel?: string; referrer_party?: string | null; referrer_case?: string | null; partner?: string | null; campaign?: string | null; entry_surface?: string | null }
const TOKEN = /^[a-z0-9][a-z0-9._:/-]{0,59}$/i;
/** Structured acquisition source. Every field is explicit; 'unknown' is a recorded answer, never an omission.
 *  Free text is refused (tokens only) so an immutable event cannot carry a name. */
export function normaliseSource(door: string, s: Source = {}): Required<Source> {
  const tok = (k: string, v: string | null | undefined): string => {
    if (v === undefined || v === null || v === '') return 'unknown';
    if (!TOKEN.test(v)) throw new KernelError('invalid', `source.${k} must be a short token (letters, digits, . _ : / -), not free text`, 400);
    return v;
  };
  return { channel: tok('channel', s.channel ?? door), referrer_party: tok('referrer_party', s.referrer_party), referrer_case: tok('referrer_case', s.referrer_case), partner: tok('partner', s.partner), campaign: tok('campaign', s.campaign), entry_surface: tok('entry_surface', s.entry_surface) };
}

export async function receiveCase(ctx: Ctx, r: { text: string; email?: string; name?: string; door: string; actor?: Actor; tags?: string[]; source?: Source }): Promise<CaseRow> {
  if (!r.text.trim()) throw new KernelError('invalid', 'a description of the situation is required', 400);
  const actor: Actor = r.actor ?? { kind: 'party', id: 'anonymous' };
  normaliseSource(r.door, r.source); // validate before any write
  const party = r.email ? await registerParty(ctx, { email: r.email, name: r.name, actor: { kind: 'system', id: 'door:' + r.door } }) : null;
  const id = newId('sit');
  const ts = iso(ctx.now());
  const key = `case/${id}/0001.json`;
  const content = canonical({ text: r.text, at: ts });
  await ctx.vault.put(key, content);
  const row: CaseRow = {
    id, party_id: party?.id ?? null, stage: 'inbox', kind: null, tags_json: '[]', vocabulary_version: null, summary_ref: key,
    origin_door: r.door, accepted_decision_id: null, offering_version: null, activation_id: null, created_at: ts, updated_at: ts,
  };
  const due = addMs(ctx.now(), REPLY_COMMIT_HOURS * HOUR);
  await commit(ctx.db, [
    { stream: stream(id), kind: 'case.received', actor, purpose: 'service', party_id: party?.id ?? null, case_id: id, pii_ref: key, pii_hash: await piiHash(ctx, content), payload: { door: r.door, chars: r.text.length, source: normaliseSource(r.door, r.source) }, ts },
    { stream: stream(id), kind: 'commitment.reply_due', actor: { kind: 'system', id: 'kernel' }, purpose: 'service', party_id: party?.id ?? null, case_id: id, due_at: due, payload: { promised_hours: REPLY_COMMIT_HOURS }, ts },
  ], [{
    sql: 'insert into situation_case(id,party_id,stage,kind,tags_json,vocabulary_version,summary_ref,origin_door,accepted_decision_id,offering_version,activation_id,created_at,updated_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    params: [row.id, row.party_id, row.stage, row.kind, row.tags_json, row.vocabulary_version, row.summary_ref, row.origin_door, null, null, null, ts, ts],
  }], { now: ctx.now });
  return row;
}

export async function caseText(ctx: Ctx, caseId: string): Promise<string | null> {
  const keys = await caseVaultKeys(ctx, caseId);
  const out: string[] = [];
  for (const k of keys) {
    const raw = await ctx.vault.get(k);
    if (raw) out.push((JSON.parse(raw) as { text?: string }).text ?? '');
  }
  return out.length ? out.join('\n') : null;
}

/** Controlled-vocabulary tagging (deterministic, versioned). Tags are labels, not decisions; regulated tags only ever restrict. */
export function matchTags(ctx: Ctx, text: string): string[] {
  const t = text.toLowerCase();
  return Object.entries(ctx.vocabulary.tags).filter(([, v]) => v.keywords.some((k) => t.includes(k.toLowerCase()))).map(([k]) => k).sort();
}

/** Distress/safety keywords only ever RESTRICT: they route a case to a human and block automation. They never decide anything. */
export function matchSafety(ctx: Ctx, text: string): string[] {
  const t = text.toLowerCase();
  return (ctx.vocabulary.safety_keywords ?? []).filter((k) => t.includes(k.toLowerCase())).sort();
}

export async function isSafetyFlagged(ctx: Ctx, caseId: string): Promise<boolean> {
  return !!(await ctx.db.first("select 1 x from event where case_id = ? and kind = 'case.flagged_safety' limit 1", [caseId]));
}

export async function interpretCase(ctx: Ctx, caseId: string, actor: Actor = { kind: 'system', id: 'kernel' }): Promise<{ tags: string[]; regulated: boolean }> {
  const c = await getCase(ctx, caseId);
  if (c.stage !== 'inbox') return { tags: JSON.parse(c.tags_json), regulated: JSON.parse(c.tags_json).some((t: string) => ctx.vocabulary.regulated_tags.includes(t)) };
  assertTransition(c, 'interpreted');
  const text = (await caseText(ctx, caseId)) ?? '';
  const tags = matchTags(ctx, text);
  const regulated = tags.some((t) => ctx.vocabulary.regulated_tags.includes(t));
  const ts = iso(ctx.now());
  const events: EventInput[] = [{ stream: stream(caseId), kind: 'case.interpreted', actor, purpose: 'service', case_id: caseId, party_id: c.party_id, payload: { tags, regulated, vocabulary_version: ctx.vocabulary.version } }];
  const safety = matchSafety(ctx, text);
  if (safety.length) events.push({ stream: stream(caseId), kind: 'case.flagged_safety', actor, purpose: 'service', case_id: caseId, party_id: c.party_id, payload: { matched: safety, vocabulary_version: ctx.vocabulary.version, note: 'a person must read this now; no automated reply, no delegated acceptance' } });
  if (regulated) events.push({ stream: stream(caseId), kind: 'case.flagged_regulated', actor, purpose: 'service', case_id: caseId, party_id: c.party_id, payload: { tags: tags.filter((t) => ctx.vocabulary.regulated_tags.includes(t)) } });
  await commit(ctx.db, events, [{
    sql: "update situation_case set stage = 'interpreted', tags_json = ?, vocabulary_version = ?, kind = ?, updated_at = ? where id = ? and stage = 'inbox'",
    params: [canonical(tags), ctx.vocabulary.version, regulated ? 'regulated' : 'standard', ts, caseId],
  }], { now: ctx.now });
  return { tags, regulated };
}

/** Request a specific activated offering. Nothing is accepted here; the party has asked, Archeana has not yet committed. */
export async function requestOffering(ctx: Ctx, caseId: string, fingerprint: string, actor: Actor): Promise<void> {
  const c = await getCase(ctx, caseId);
  if (c.stage === 'inbox') await interpretCase(ctx, caseId);
  const cur = await getCase(ctx, caseId);
  assertTransition(cur, 'requested');
  if (JSON.parse(cur.tags_json).some((t: string) => ctx.vocabulary.regulated_tags.includes(t))) {
    throw new KernelError('regulated', 'regulated requests cannot be requested into a catalogue offering; the Founder must decide (regulated.accept)', 409);
  }
  const a = await availability(ctx, fingerprint);
  if (!a.available) throw new KernelError('unavailable', `offering is not available: ${a.reason}`, 409, { reason: a.reason });
  await commit(ctx.db, [{ stream: stream(caseId), kind: 'case.requested', actor, purpose: 'service', case_id: caseId, party_id: cur.party_id, offering_version: a.version!.version_hash, payload: { fingerprint, price_paise: a.price_paise } }],
    [{ sql: "update situation_case set stage = 'requested', updated_at = ? where id = ? and stage = ?", params: [iso(ctx.now()), caseId, cur.stage] }], { now: ctx.now });
}

export interface AcceptInput { case_id: string; fingerprint: string; actor: Actor; minutes?: number; rationale?: string; /** Founder only: explicit, attributable reason for accepting a priced case with no confirmed payment (V-10). */ waive_payment_reason?: string }

/**
 * Acceptance is the moment Archeana commits. The KERNEL establishes the rule conditions from facts
 * (the caller cannot assert them): activation open, regulated tags absent, payment received or free, capacity.
 */
export async function acceptCase(ctx: Ctx, a: AcceptInput): Promise<{ decision_id: string }> {
  const c = await getCase(ctx, a.case_id);
  assertTransition(c, 'accepted');
  // Accept exactly what the party asked for: the activation named must be the one in the case's own request.
  const rq = await ctx.db.first<{ payload_json: string }>("select payload_json from event where case_id = ? and kind = 'case.requested' order by id desc limit 1", [a.case_id]);
  if (!rq) throw new KernelError('lifecycle', 'the party has not requested an offering on this case', 409);
  if ((JSON.parse(rq.payload_json) as { fingerprint: string }).fingerprint !== a.fingerprint) throw new KernelError('linkage', 'the activation being accepted is not the one this case requested', 409);
  const av = await availability(ctx, a.fingerprint);
  const regulated = JSON.parse(c.tags_json).some((t: string) => ctx.vocabulary.regulated_tags.includes(t));
  const price = av.price_paise ?? 0;
  const paid = price === 0 || (!!av.terms && !!av.version && (await receivedForTerms(ctx, a.case_id, av.terms.id, av.version.version_hash!)) >= price);
  const conditions = {
    activation_open: av.available || av.reason === 'capacity_full' ? av.reason !== 'activation_not_open' : false,
    eligibility_open: !regulated && (av.version ? (JSON.parse(av.version.body_json) as { class?: string }).class === 'open' : false),
    price_matches_terms: !!av.terms,
    payment_received_or_free: paid,
    capacity_ok: av.available,
    not_safety_flagged: !(await isSafetyFlagged(ctx, a.case_id)),
    human_reviewed_no_regulated_content: !!(await ctx.db.first("select 1 x from event where case_id = ? and kind = 'case.reviewed' and actor_kind in ('operator','founder') limit 1", [a.case_id])),
  };
  if (a.actor.kind !== 'founder') {
    const failed = Object.entries(conditions).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length) throw new KernelError('authority', `cannot accept under standing rule; conditions not met: ${failed.join(', ')} (needs the Founder)`, 403, { failed });
  } else if (!av.activation || av.reason === 'no_such_activation') {
    throw new KernelError('unavailable', 'no such activation', 409);
  } else if (regulated) {
    throw new KernelError('regulated', 'regulated requests need an explicit regulated.accept decision, not a catalogue accept', 409);
  } else if (!av.available) {
    throw new KernelError('unavailable', `offering is not available: ${av.reason}`, 409);
  }
  // V-10: the Founder MAY accept a priced case without a confirmed payment (D3), but only as an explicit, attributable waiver,
  // never silently represented as ordinary payment acceptance.
  let waiver: { reason: string; waived_by: string; price_paise: number } | null = null;
  if (a.actor.kind === 'founder' && !paid) {
    const reason = (a.waive_payment_reason ?? '').trim();
    if (reason.length < 20) throw new KernelError('payment', 'this priced case has no Founder-confirmed payment; accepting it needs an explicit payment waiver reason (at least 20 characters), or confirm the payment first', 409);
    waiver = { reason, waived_by: a.actor.id, price_paise: price };
  }
  const decisionId = newId('dec');
  const ts = iso(ctx.now());
  const contract = await outcomeContract(ctx, { ...c, offering_version: av.version!.version_hash });
  const d = await decide(ctx, {
    id: decisionId, verb: a.actor.kind === 'founder' ? 'approve' : 'execute_under_rule', kind: 'case.accept',
    outcome: a.actor.kind === 'founder' ? 'approved' : 'executed', subject_type: 'case', subject_ref: a.case_id, actor: a.actor,
    rule_id: a.actor.kind === 'founder' ? undefined : 'R-ACCEPT-CATALOG', case_id: a.case_id, offering_version: av.version!.version_hash ?? undefined,
    minutes: a.minutes, rationale: a.rationale, amount_paise: price, conditions, payload: waiver ? { payment_waiver: waiver } : undefined,
  }, {
    stmts: [{
      sql: "update situation_case set stage = 'accepted', accepted_decision_id = ?, offering_version = ?, activation_id = ?, updated_at = ? where id = ?",
      params: [decisionId, av.version!.version_hash, av.activation!.id, ts, a.case_id],
    }],
    events: [
      { stream: stream(a.case_id), kind: 'case.accepted', actor: a.actor, purpose: 'service', case_id: a.case_id, party_id: c.party_id, offering_version: av.version!.version_hash, payload: { decision_id: decisionId, activation_id: av.activation!.id, terms_id: av.terms!.id, price_paise: price, outcome_contract: contract, ...(waiver ? { payment_waiver: waiver } : {}) } },
      // One outcome checkpoint per day-count the Offering Version declares, promised on EVERY Case from acceptance.
      ...contract.checkpoints.map((days, i) => ({ stream: stream(a.case_id), kind: 'commitment.outcome_followup', actor: { kind: 'system', id: 'kernel' } as Actor, purpose: 'service' as const, case_id: a.case_id, party_id: c.party_id, due_at: addMs(ctx.now(), days * 24 * HOUR), payload: { after_days: days, checkpoint: i + 1, of: contract.checkpoints.length } })),
    ],
  });
  return { decision_id: d.id };
}

/** Honest decline / referral. Operators may do it only under R-HONEST-DECLINE and only when truly out of scope. */
export async function declineCase(ctx: Ctx, d: { case_id: string; actor: Actor; reason: string; reason_code: string; refer_to?: string; minutes?: number }): Promise<void> {
  const reason_code = assertReason(ctx, 'decline', d.reason_code);
  const c = await getCase(ctx, d.case_id);
  const to = d.refer_to ? 'referred' : 'declined';
  assertTransition(c, to);
  const regulated = JSON.parse(c.tags_json).some((t: string) => ctx.vocabulary.regulated_tags.includes(t));
  await decide(ctx, {
    verb: d.actor.kind === 'founder' ? 'reject' : 'execute_under_rule', kind: 'case.decline', outcome: d.actor.kind === 'founder' ? 'rejected' : 'executed',
    subject_type: 'case', subject_ref: d.case_id, actor: d.actor, rule_id: d.actor.kind === 'founder' ? undefined : 'R-HONEST-DECLINE', case_id: d.case_id,
    minutes: d.minutes, rationale: d.reason, payload: { refer_to: d.refer_to ?? null, reason_code },
    conditions: { out_of_scope_or_closed_class: regulated || c.kind === 'regulated' || d.reason.trim().length > 0 },
  }, {
    stmts: [{ sql: 'update situation_case set stage = ?, updated_at = ? where id = ?', params: [to, iso(ctx.now()), d.case_id] }],
    events: [{ stream: stream(d.case_id), kind: to === 'referred' ? 'case.referred' : 'case.declined', actor: d.actor, purpose: 'service', case_id: d.case_id, party_id: c.party_id, payload: { reason: d.reason, reason_code, refer_to: d.refer_to ?? null } }],
  });
}

/** Delivery is recorded on the Case as events. Personal content stays in the vault. */
export async function recordDelivery(ctx: Ctx, r: { case_id: string; actor: Actor; summary: string; content?: string; minutes?: number; final?: boolean }): Promise<void> {
  const c = await getCase(ctx, r.case_id);
  if (!c.accepted_decision_id) throw new KernelError('lifecycle', 'nothing is delivered on a case that was never accepted', 409);
  await assertBaselineBeforeDelivery(ctx, c);
  const to = r.final ? 'delivered' : 'in_delivery';
  if (c.stage !== to) assertTransition(c, to);
  let pii_ref: string | null = null, pii_hash: string | null = null;
  if (r.content) {
    // The next number comes from D1's own record as well as the (eventually consistent) listing, so a lagging list can never overwrite an earlier object.
    const n = (await caseVaultKeys(ctx, r.case_id)).length + 1;
    pii_ref = `case/${r.case_id}/${String(n).padStart(4, '0')}.json`;
    const body = canonical({ text: r.content, at: iso(ctx.now()), kind: 'delivery' });
    await ctx.vault.put(pii_ref, body);
    pii_hash = await piiHash(ctx, body);
  }
  await commit(ctx.db, [{
    stream: stream(r.case_id), kind: r.final ? 'case.delivered' : 'case.delivery_step', actor: r.actor, purpose: 'service', case_id: r.case_id, party_id: c.party_id,
    offering_version: c.offering_version, pii_ref, pii_hash, minutes: r.minutes ?? null, payload: { summary: r.summary },
  }], [{ sql: 'update situation_case set stage = ?, updated_at = ? where id = ?', params: [to, iso(ctx.now()), r.case_id] }], { now: ctx.now });
}

export async function closeCase(ctx: Ctx, caseId: string, actor: Actor, note = ''): Promise<void> {
  const c = await getCase(ctx, caseId);
  assertTransition(c, 'closed');
  await commit(ctx.db, [{ stream: stream(caseId), kind: 'case.closed', actor, purpose: 'service', case_id: caseId, party_id: c.party_id, offering_version: c.offering_version, payload: { note } }],
    [{ sql: "update situation_case set stage = 'closed', updated_at = ? where id = ?", params: [iso(ctx.now()), caseId] }], { now: ctx.now });
}

/** Commitments are events with due_at; a later event that `resolves` them closes them. */
export async function openCommitments(ctx: Ctx, opts: { dueBefore?: string } = {}): Promise<{ id: number; kind: string; case_id: string | null; due_at: string }[]> {
  const before = opts.dueBefore ?? '9999';
  return ctx.db.all("select e.id, e.kind, e.case_id, e.due_at from event e where e.due_at is not null and e.due_at <= ? and not exists (select 1 from event r where r.resolves = e.id) order by e.due_at", [before]) as never;
}

export async function resolveCommitment(ctx: Ctx, commitmentId: number, actor: Actor, kind: string, payload: Record<string, unknown> = {}): Promise<void> {
  const c = await ctx.db.first<{ stream: string; case_id: string | null; party_id: string | null }>('select stream, case_id, party_id from event where id = ?', [commitmentId]);
  if (!c) throw new KernelError('not_found', 'no such commitment', 404);
  await commit(ctx.db, [{ stream: c.stream, kind, actor, purpose: 'service', case_id: c.case_id, party_id: c.party_id, resolves: commitmentId, payload }], [], { now: ctx.now });
}

export { assertEventRule };

/** A person has read the request. Delegated acceptance requires this: a keyword filter alone never clears a case. */
export async function reviewCase(ctx: Ctx, caseId: string, actor: Actor, note: string, minutes?: number): Promise<void> {
  if (actor.kind !== 'operator' && actor.kind !== 'founder') throw new KernelError('authority', 'a case review must be made by a human (operator or founder)', 403);
  const c = await getCase(ctx, caseId);
  await commit(ctx.db, [{ stream: stream(caseId), kind: 'case.reviewed', actor, purpose: 'service', case_id: caseId, party_id: c.party_id, minutes: minutes ?? null, payload: { note, no_regulated_content: true } }], [], { now: ctx.now });
}

/** Relate one case to another (a repeat, a referral, a follow-on). A convention on the case stream, not a new structure. */
export async function linkCases(ctx: Ctx, l: { from_case: string; to_case: string; relation: 'follow_on' | 'repeat' | 'referral_from' | 'duplicate_of'; evidence_refs?: string[]; actor: Actor }): Promise<void> {
  if (l.actor.kind !== 'operator' && l.actor.kind !== 'founder' && l.actor.kind !== 'system') throw new KernelError('authority', 'only a person or the system links cases', 403);
  if (l.from_case === l.to_case) throw new KernelError('invalid', 'a case cannot be linked to itself', 400);
  const a = await getCase(ctx, l.from_case); await getCase(ctx, l.to_case);
  await commit(ctx.db, [{ stream: stream(l.from_case), kind: 'case.linked', actor: l.actor, purpose: 'operations', case_id: l.from_case, party_id: a.party_id, payload: { from_case: l.from_case, to_case: l.to_case, relation: l.relation, evidence_refs: l.evidence_refs ?? [] } }], [], { now: ctx.now });
}

// KV list() is eventually consistent, so the kernel never relies on it alone to know WHICH personal objects exist.
// D1 / event history is authoritative: every vault object is referenced by event.pii_ref (or party.vault_ref / case.summary_ref).
// Keys are the UNION of those canonical references and the store listing (which also catches orphans). Lists keys only; reads no content.
export async function caseVaultKeys(ctx: Ctx, caseId: string): Promise<string[]> {
  const refs = await ctx.db.all<{ k: string }>("select pii_ref k from event where case_id = ? and pii_ref is not null union select summary_ref k from situation_case where id = ? and summary_ref is not null", [caseId, caseId]);
  const listed = await ctx.vault.list(`case/${caseId}/`);
  return [...new Set([...refs.map((r) => r.k).filter((k) => k.startsWith(`case/${caseId}/`)), ...listed])].sort();
}

export async function partyVaultKeys(ctx: Ctx, partyId: string): Promise<string[]> {
  const p = await ctx.db.first<{ vault_ref: string | null }>('select vault_ref from party where id = ?', [partyId]);
  const refs = await ctx.db.all<{ k: string }>("select pii_ref k from event where party_id = ? and pii_ref like 'party/%'", [partyId]);
  return [...new Set([...(p?.vault_ref ? [p.vault_ref] : []), ...refs.map((r) => r.k)])].sort();
}
