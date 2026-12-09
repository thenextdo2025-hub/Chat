// Claims and evidence at Day-0 level (§8: claims require evidence). Event-backed register.
// A claim reaches customer copy only after a founder claim.publish decision. Contradictory evidence flags it
// automatically (R-CLAIM-FLAG) and removes it from customer copy until the Founder decides again.
import type { Actor, Ctx } from './types.ts';
import { commit } from './events.ts';
import type { EventInput } from './events.ts';
import { assertEventRule, decide } from './authority.ts';
import { hasConsent } from './consent.ts';
import { KernelError } from '../util.ts';

export type ClaimStatus = 'unsupported' | 'supported' | 'published' | 'under_review' | 'suspended';
/** One stream per claim: a claim's history is its own chain, not a slice of a global log. */
const cs = (id: string) => { if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/.test(id)) throw new KernelError('invalid', 'claim_id must be a short token', 400); return `claim:${id}`; };
export type Grade = 'A' | 'B' | 'C' | 'D';

/** A claim states WHAT is claimed, for WHOM and under what limits. Version it by registering a new version, never by editing. */
export async function registerClaim(ctx: Ctx, c: { claim_id: string; text: string; scope: string; version?: number; restrictions?: string[]; actor: Actor }): Promise<void> {
  if (!c.scope?.trim()) throw new KernelError('invalid', 'a claim needs a scope: what it covers and for whom', 400);
  if (c.actor.kind === 'ai' || c.actor.kind === 'party') throw new KernelError('authority', 'only the founder, operator or system may register claims', 403);
  await commit(ctx.db, [{ stream: cs(c.claim_id), kind: 'claim.registered', actor: c.actor, purpose: 'operations', payload: { claim_id: c.claim_id, text: c.text, scope: c.scope, version: c.version ?? 1, restrictions: c.restrictions ?? [] } }], [], { now: ctx.now });
}

/** Evidence must be checkable: a content hash of the artifact and/or the cases it came from, plus an honest grade (A independent measurement .. D anecdote). */
export async function addEvidence(ctx: Ctx, e: { claim_id: string; evidence_id: string; kind: string; ref: string; direction: 'supports' | 'contradicts'; grade: Grade; sha256?: string; source_cases?: string[]; actor: Actor }): Promise<void> {
  if (!['A', 'B', 'C', 'D'].includes(e.grade)) throw new KernelError('invalid', 'evidence grade must be A, B, C or D', 400);
  if (e.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(e.sha256)) throw new KernelError('invalid', 'sha256 must be 64 lowercase hex characters', 400);
  if (!e.sha256 && !(e.source_cases?.length)) throw new KernelError('evidence', 'evidence must carry a content hash (sha256) or the source cases it came from', 400);
  const events: EventInput[] = [{ stream: cs(e.claim_id), kind: 'claim.evidence', actor: e.actor, purpose: 'operations', payload: { claim_id: e.claim_id, evidence_id: e.evidence_id, evidence_kind: e.kind, description: e.ref, direction: e.direction, grade: e.grade, sha256: e.sha256 ?? null, source_cases: e.source_cases ?? [] } }];
  if (e.direction === 'contradicts') {
    const sys = { kind: 'system', id: 'kernel' } as const;
    await assertEventRule(ctx, 'R-CLAIM-FLAG', sys);
    events.push({ stream: cs(e.claim_id), kind: 'claim.flagged', actor: sys, purpose: 'operations', payload: { claim_id: e.claim_id, reason: `contradicted by evidence ${e.evidence_id}`, evidence_id: e.evidence_id, direction: 'contradicts' } });
  }
  await commit(ctx.db, events, [], { now: ctx.now });
}

export async function claimStatus(ctx: Ctx, claimId: string): Promise<ClaimStatus> {
  const rows = await ctx.db.all<{ kind: string; payload_json: string }>('select kind, payload_json from event where stream = ? order by seq', [cs(claimId)]);
  let supports = 0, flagged = false;
  for (const r of rows) {
    const p = JSON.parse(r.payload_json) as { direction?: string };
    if (r.kind === 'claim.evidence' && p.direction === 'supports') supports++;
    if (r.kind === 'claim.flagged') flagged = true;
  }
  const d = await ctx.db.first<{ kind: string; ts: string }>("select kind, ts from decision where subject_type = 'claim' and subject_ref = ? and kind in ('claim.publish','claim.suspend') order by ts desc, rowid desc limit 1", [claimId]);
  const lastFlag = await ctx.db.first<{ ts: string }>("select ts from event where stream = ? and kind = 'claim.flagged' order by seq desc limit 1", [cs(claimId)]);
  if (d?.kind === 'claim.suspend') return 'suspended';
  if (flagged && lastFlag && (!d || d.kind !== 'claim.publish' || d.ts < lastFlag.ts)) return 'under_review';
  if (d?.kind === 'claim.publish') return 'published';
  return supports > 0 ? 'supported' : 'unsupported';
}

export async function publishClaim(ctx: Ctx, p: { claim_id: string; actor: Actor; rationale: string; minutes?: number }): Promise<void> {
  const st = await claimStatus(ctx, p.claim_id);
  if (st === 'unsupported') throw new KernelError('evidence', 'a claim without supporting evidence cannot be published (§8)', 409);
  const ev = (await ctx.db.all<{ payload_json: string }>("select payload_json from event where stream = ? and kind = 'claim.evidence'", [cs(p.claim_id)])).map((r) => JSON.parse(r.payload_json) as { direction: string; grade: Grade; source_cases: string[] });
  if (!ev.some((e) => e.direction === 'supports' && (e.grade === 'A' || e.grade === 'B'))) throw new KernelError('evidence', 'publishing needs at least one supporting evidence graded A or B (C/D alone is anecdote)', 409);
  // Publication uses real people's results: every source case's party must have a current publication consent.
  for (const caseId of new Set(ev.flatMap((e) => e.source_cases ?? []))) {
    const c = await ctx.db.first<{ party_id: string | null }>('select party_id from situation_case where id = ?', [caseId]);
    if (!c) throw new KernelError('evidence', `evidence cites an unknown case ${caseId}`, 409);
    if (!c.party_id || !(await hasConsent(ctx, c.party_id, 'publication'))) throw new KernelError('consent', `case ${caseId} has no current publication consent; its evidence cannot support a published claim`, 403);
  }
  await decide(ctx, { verb: 'approve', kind: 'claim.publish', outcome: 'approved', subject_type: 'claim', subject_ref: p.claim_id, actor: p.actor, rationale: p.rationale, minutes: p.minutes },
    { events: [{ stream: cs(p.claim_id), kind: 'claim.published', actor: p.actor, purpose: 'publication', payload: { claim_id: p.claim_id } }] });
}

export async function suspendClaim(ctx: Ctx, p: { claim_id: string; actor: Actor; reason: string }): Promise<void> {
  await decide(ctx, { verb: 'pause', kind: 'claim.suspend', outcome: p.actor.kind === 'founder' ? 'approved' : 'executed', subject_type: 'claim', subject_ref: p.claim_id, actor: p.actor,
    rule_id: p.actor.kind === 'founder' ? undefined : 'R-CLAIM-SUSPEND', rationale: p.reason, conditions: { reason_recorded: p.reason.trim().length > 0 } },
    { events: [{ stream: cs(p.claim_id), kind: 'claim.suspended', actor: p.actor, purpose: 'operations', payload: { claim_id: p.claim_id, reason: p.reason } }] });
}

/** Only these may appear in customer-facing copy. */
export async function customerVisibleClaims(ctx: Ctx): Promise<string[]> {
  const ids = (await ctx.db.all<{ id: string }>("select distinct json_extract(payload_json,'$.claim_id') id from event where stream like 'claim:%' and kind = 'claim.registered'")).map((r) => r.id);
  const out: string[] = [];
  for (const id of ids) if ((await claimStatus(ctx, id)) === 'published') out.push(id);
  return out;
}

/** A not_achieved outcome on an offering is a reason to look again at any published claim whose evidence came from that offering.
 *  This only SUGGESTS (an event a human sees); it never changes a claim's status. */
export async function suggestClaimReview(ctx: Ctx, caseId: string): Promise<string[]> {
  const c = await ctx.db.first<{ offering_version: string | null }>('select offering_version from situation_case where id = ?', [caseId]);
  if (!c?.offering_version) return [];
  const rows = await ctx.db.all<{ cid: string }>(
    "select distinct json_extract(e.payload_json,'$.claim_id') cid from event e, json_each(json_extract(e.payload_json,'$.source_cases')) j join situation_case sc on sc.id = j.value where e.kind = 'claim.evidence' and sc.offering_version = ?", [c.offering_version]);
  const out: string[] = [];
  for (const r of rows) {
    if ((await claimStatus(ctx, r.cid)) !== 'published') continue;
    await commit(ctx.db, [{ stream: cs(r.cid), kind: 'claim.review_suggested', actor: { kind: 'system', id: 'kernel' }, purpose: 'operations', case_id: caseId, payload: { claim_id: r.cid, reason: 'a case on the same offering version recorded not_achieved' } }], [], { now: ctx.now });
    out.push(r.cid);
  }
  return out;
}
