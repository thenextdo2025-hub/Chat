// Outcome contract. Constitution: every Case carries an outcome follow-up; the measurer must not be the deliverer.
// A baseline is taken (or explicitly declared impossible) BEFORE delivery; each checkpoint the Offering Version declares gets
// its own commitment; an early answer never cancels later checkpoints. Everything is an event on the case stream.
import type { Actor, Ctx } from './types.ts';
import { commit } from './events.ts';
import { getCase } from './cases.ts';
import { suggestClaimReview } from './claims.ts';
import type { CaseRow } from './cases.ts';
import { KernelError } from '../util.ts';

export type OutcomeResult = 'achieved' | 'partial' | 'not_achieved' | 'unknown';
export type OutcomeSource = 'party_report' | 'observed' | 'measured' | 'no_response';
export type EvidenceLevel = 'A' | 'B' | 'C' | 'D';

/** Highest level each source can support. A = independent measurement; B = independent observation or record;
 *  C = the party's own report; D = no answer / inferred. A source can never be graded above its cap. */
const CAP: Record<OutcomeSource, EvidenceLevel> = { measured: 'A', observed: 'B', party_report: 'C', no_response: 'D' };
const RANK: Record<EvidenceLevel, number> = { A: 0, B: 1, C: 2, D: 3 };

export interface OutcomeContract { measure: string; target: string | null; unit: string | null; baseline_required: boolean; baseline_method: string | null; checkpoints: number[] }

export async function outcomeContract(ctx: Ctx, c: CaseRow): Promise<OutcomeContract> {
  const v = c.offering_version ? await ctx.db.first<{ body_json: string }>("select body_json from offering where record_type = 'version' and version_hash = ?", [c.offering_version]) : null;
  const parsed = v ? (JSON.parse(v.body_json) as { type?: string }) : null;
  const o = v ? (JSON.parse(v.body_json) as { outcome?: { measure?: string; follow_up_days?: number | number[]; baseline?: { required: boolean; method: string }; target?: string; unit?: string } }).outcome : undefined;
  const fu = o?.follow_up_days;
  return {
    measure: o?.measure ?? '', target: o?.target ?? null, unit: o?.unit ?? null,
    // A scored diagnostic IS its own baseline measurement (self-serve, no human in the loop), so it needs no separate one unless declared.
    baseline_required: o?.baseline?.required ?? parsed?.type !== 'scored_diagnostic', baseline_method: o?.baseline?.method ?? null,
    checkpoints: Array.isArray(fu) ? fu : fu ? [fu] : [14],
  };
}

export async function baselineOf(ctx: Ctx, caseId: string): Promise<{ baseline: string | null; not_measured: boolean; reason: string | null } | null> {
  const e = await ctx.db.first<{ payload_json: string }>("select payload_json from event where case_id = ? and kind = 'outcome.baseline_recorded' order by id desc limit 1", [caseId]);
  if (!e) return null;
  const p = JSON.parse(e.payload_json) as { baseline: string | null; not_measured: boolean; reason: string | null };
  return p;
}

/** Record the starting point BEFORE delivery. Either a baseline value (with method) or an explicit, reasoned not_measured. */
export async function recordBaseline(ctx: Ctx, b: { case_id: string; actor: Actor; baseline?: string | number; method?: string; not_measured_reason?: string; minutes?: number }): Promise<void> {
  const c = await getCase(ctx, b.case_id);
  if (!c.accepted_decision_id) throw new KernelError('lifecycle', 'a baseline is recorded on accepted cases only', 409);
  if (c.stage === 'delivered' || c.stage === 'closed') throw new KernelError('lifecycle', 'a baseline cannot be taken after delivery', 409);
  if (b.actor.kind !== 'operator' && b.actor.kind !== 'founder' && b.actor.kind !== 'party') throw new KernelError('authority', 'a baseline is recorded by a person', 403);
  const notMeasured = b.baseline === undefined || b.baseline === null || b.baseline === '';
  if (notMeasured && !(b.not_measured_reason && b.not_measured_reason.trim().length >= 10)) throw new KernelError('outcome', 'give a baseline value, or an explicit reason (10+ characters) why it cannot be taken', 400);
  const contract = await outcomeContract(ctx, c);
  await commit(ctx.db, [{
    stream: `case:${b.case_id}`, kind: 'outcome.baseline_recorded', actor: b.actor, purpose: 'service', case_id: b.case_id, party_id: c.party_id, offering_version: c.offering_version, minutes: b.minutes ?? null,
    payload: { measure: contract.measure, baseline: notMeasured ? null : String(b.baseline), method: b.method ?? contract.baseline_method, not_measured: notMeasured, reason: notMeasured ? b.not_measured_reason!.trim() : null, target: contract.target },
  }], [], { now: ctx.now });
}

export async function assertBaselineBeforeDelivery(ctx: Ctx, c: CaseRow): Promise<void> {
  const contract = await outcomeContract(ctx, c);
  if (!contract.baseline_required) return;
  if (!(await baselineOf(ctx, c.id))) throw new KernelError('outcome', 'record a baseline (or an explicit not_measured reason) before delivery begins', 409);
}

export async function recordOutcome(ctx: Ctx, o: {
  case_id: string; actor: Actor; result: OutcomeResult; note?: string; source: OutcomeSource; minutes?: number;
  actual?: string | number; evidence_level?: EvidenceLevel; checkpoint?: number; attribution?: string;
}): Promise<void> {
  const c = await getCase(ctx, o.case_id);
  if (!c.accepted_decision_id) throw new KernelError('lifecycle', 'outcomes are recorded on accepted cases only', 409);
  const deliverers = (await ctx.db.all<{ actor_id: string }>("select distinct actor_id from event where case_id = ? and kind in ('case.delivered','case.delivery_step')", [o.case_id])).map((r) => r.actor_id);
  if (deliverers.includes(o.actor.id) && o.source !== 'party_report') throw new KernelError('independence', 'the outcome must be measured by someone other than the deliverer (or reported by the party)', 409);
  const level = o.evidence_level ?? CAP[o.source];
  if (!(level in RANK)) throw new KernelError('invalid', 'evidence_level must be A, B, C or D', 400);
  if (RANK[level] < RANK[CAP[o.source]]) throw new KernelError('outcome', `a ${o.source} outcome cannot be graded above ${CAP[o.source]}`, 409);
  const contract = await outcomeContract(ctx, c);
  const open = await ctx.db.all<{ id: number; due_at: string; payload_json: string }>("select e.id, e.due_at, e.payload_json from event e where e.case_id = ? and e.kind = 'commitment.outcome_followup' and not exists (select 1 from event r where r.resolves = e.id) order by e.due_at, e.id", [o.case_id]);
  const target = o.checkpoint !== undefined ? open.find((e) => (JSON.parse(e.payload_json) as { after_days: number }).after_days === o.checkpoint) : open[0];
  if (o.checkpoint !== undefined && !target) throw new KernelError('outcome', `no open checkpoint at day ${o.checkpoint}`, 409);
  const accepted = await ctx.db.first<{ ts: string }>("select ts from event where case_id = ? and kind = 'case.accepted' order by id limit 1", [o.case_id]);
  const base = await baselineOf(ctx, o.case_id);
  const days = accepted ? Math.round((ctx.now().getTime() - new Date(accepted.ts).getTime()) / 86_400_000) : null;
  await commit(ctx.db, [{
    stream: `case:${o.case_id}`, kind: 'outcome.recorded', actor: o.actor, purpose: 'service', case_id: o.case_id, party_id: c.party_id, offering_version: c.offering_version,
    resolves: target?.id ?? null, minutes: o.minutes ?? null,
    payload: {
      result: o.result, source: o.source, note: o.note ?? '', measure: contract.measure, baseline: base?.baseline ?? null, baseline_not_measured: base?.not_measured ?? null,
      target: contract.target, actual: o.actual === undefined ? null : String(o.actual), evidence_level: level, measured_by: o.actor.id,
      measurement_window: { days_since_acceptance: days, checkpoint_days: target ? (JSON.parse(target.payload_json) as { after_days: number }).after_days : null },
      attribution: o.attribution ?? 'not_assessed', remaining_checkpoints: open.length - (target ? 1 : 0),
    },
  }], [], { now: ctx.now });
  if (o.result === 'not_achieved') await suggestClaimReview(ctx, o.case_id);
}
