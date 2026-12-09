// Founder-minute instrumentation and the weekly learning mechanism (Constitution v1.0 §§9, 15).
// Learning REPORTS and the Founder RECORDS a change decision. Nothing here edits production: a change that affects
// authority, rules, offerings or copy still has to go through its own decision path.
import type { Actor, Ctx } from './types.ts';
import { verifyAllChains } from './events.ts';
import { decide } from './authority.ts';
import { ledgerTotals } from './ledger.ts';
import { openCommitments } from './cases.ts';
import { canonical, DAY, iso, KernelError, newId } from '../util.ts';
import { commit } from './events.ts';

export interface WeeklyReport {
  period: { from: string; to: string };
  founder_minutes: { total: number; by_kind: Record<string, number>; decisions: number; events: number };
  delegation: { founder_decisions: number; delegated_decisions: number; by_rule: Record<string, number> };
  flow: { received: number; accepted: number; delivered: number; outcomes: number; declined_or_referred: number };
  /** Human minutes from EVERY human actor (founder, operator), by role and by person, with how much human work has no minutes recorded. */
  effort: { total: number; by_actor_kind: Record<string, number>; by_person: Record<string, number>; human_acts: number; acts_without_minutes: number; coverage_pct: number | null };
  /** Outcome evidence quality this period: counts by evidence level and cases delivered with an explicit not_measured baseline. */
  outcome_quality: { by_evidence_level: Record<string, number>; baselines_not_measured: number };
  money: Awaited<ReturnType<typeof ledgerTotals>>;
  overdue_commitments: number;
  chains: { ok: boolean; streams: number; failures: string[] };
  third_time: { tag: string; count: number; suggestion: string }[];
  rules: { review_at: string; days_to_review: number };
  learning_overdue: { learning_id: string; measurement_date: string }[];
}

export async function weeklyReport(ctx: Ctx, to: Date = ctx.now()): Promise<WeeklyReport> {
  const from = new Date(to.getTime() - 7 * DAY);
  const f = iso(from), t = iso(to);
  const dm = await ctx.db.all<{ kind: string; m: number }>('select kind, sum(minutes) m from decision where ts > ? and ts <= ? and actor_kind = ? and minutes is not null group by kind', [f, t, 'founder']);
  const em = await ctx.db.all<{ kind: string; m: number }>("select kind, sum(minutes) m from event where ts > ? and ts <= ? and actor_kind = 'founder' and minutes is not null and kind <> 'decision.made' group by kind", [f, t]);
  const by_kind: Record<string, number> = {};
  for (const r of [...dm, ...em]) by_kind[r.kind] = (by_kind[r.kind] ?? 0) + r.m;
  const cnt0 = async (sql: string, p: unknown[]) => (await ctx.db.first<{ c: number }>(sql, p))!.c;
  const cnt = async (kind: string) => (await ctx.db.first<{ c: number }>('select count(*) c from event where kind = ? and ts > ? and ts <= ?', [kind, f, t]))!.c;
  const decs = await ctx.db.all<{ actor_kind: string; rule_id: string | null; c: number }>('select actor_kind, rule_id, count(*) c from decision where ts > ? and ts <= ? group by actor_kind, rule_id', [f, t]);
  const by_rule: Record<string, number> = {};
  let fd = 0, dd = 0;
  for (const r of decs) { if (r.actor_kind === 'founder') fd += r.c; else { dd += r.c; by_rule[r.rule_id ?? 'none'] = (by_rule[r.rule_id ?? 'none'] ?? 0) + r.c; } }
  // Third-time principle: a need seen three times with no accepted case is a signal worth the Founder's attention.
  const cases = await ctx.db.all<{ tags_json: string; stage: string }>('select tags_json, stage from situation_case where created_at > ? and created_at <= ?', [f, t]);
  const tally: Record<string, { n: number; served: number }> = {};
  for (const c of cases) for (const tag of JSON.parse(c.tags_json) as string[]) {
    tally[tag] ??= { n: 0, served: 0 };
    tally[tag].n++;
    if (['accepted', 'in_delivery', 'delivered', 'closed'].includes(c.stage)) tally[tag].served++;
  }
  const third_time = Object.entries(tally).filter(([, v]) => v.n >= 3 && v.served === 0).map(([tag, v]) => ({ tag, count: v.n, suggestion: `'${tag}' arrived ${v.n} times and none was served: consider a pathway or offering (a proposal only, the Founder decides)` }));
  const humanMin = await ctx.db.all<{ actor_kind: string; actor_id: string; m: number }>(
    "select actor_kind, actor_id, sum(minutes) m from (select actor_kind, actor_id, minutes from decision where ts > ? and ts <= ? union all select actor_kind, actor_id, minutes from event where ts > ? and ts <= ? and kind <> 'decision.made') where actor_kind in ('founder','operator') and minutes is not null group by actor_kind, actor_id", [f, t, f, t]);
  const by_actor_kind: Record<string, number> = {}, by_person: Record<string, number> = {};
  for (const r of humanMin) { by_actor_kind[r.actor_kind] = (by_actor_kind[r.actor_kind] ?? 0) + r.m; by_person[r.actor_id] = (by_person[r.actor_id] ?? 0) + r.m; }
  const acts = (await ctx.db.first<{ n: number; miss: number }>(
    "select count(*) n, sum(case when minutes is null then 1 else 0 end) miss from (select minutes from decision where ts > ? and ts <= ? and actor_kind in ('founder','operator') union all select minutes from event where ts > ? and ts <= ? and actor_kind in ('founder','operator') and kind in ('case.reviewed','case.delivered','case.delivery_step','case.declined','outcome.baseline_recorded','outcome.recorded'))", [f, t, f, t]))!;
  const lv = await ctx.db.all<{ lv: string; c: number }>("select json_extract(payload_json,'$.evidence_level') lv, count(*) c from event where kind = 'outcome.recorded' and ts > ? and ts <= ? group by lv", [f, t]);
  const by_evidence_level: Record<string, number> = {};
  for (const r of lv) by_evidence_level[r.lv ?? 'none'] = r.c;
  const days = Math.ceil((new Date(ctx.rules.review_at + 'T23:59:59Z').getTime() - to.getTime()) / DAY);
  return {
    period: { from: f, to: t },
    founder_minutes: { total: Object.values(by_kind).reduce((a, b) => a + b, 0), by_kind, decisions: dm.reduce((a, r) => a + r.m, 0), events: em.reduce((a, r) => a + r.m, 0) },
    delegation: { founder_decisions: fd, delegated_decisions: dd, by_rule },
    flow: { received: await cnt('case.received'), accepted: await cnt('case.accepted'), delivered: await cnt('case.delivered'), outcomes: await cnt('outcome.recorded'), declined_or_referred: (await cnt('case.declined')) + (await cnt('case.referred')) },
    effort: { total: Object.values(by_actor_kind).reduce((a, b) => a + b, 0), by_actor_kind, by_person, human_acts: acts.n, acts_without_minutes: acts.miss ?? 0, coverage_pct: acts.n ? Math.round(((acts.n - (acts.miss ?? 0)) / acts.n) * 100) : null },
    outcome_quality: { by_evidence_level, baselines_not_measured: await cnt0("select count(*) c from event where kind = 'outcome.baseline_recorded' and json_extract(payload_json,'$.not_measured') = 1 and ts > ? and ts <= ?", [f, t]) },
    money: await ledgerTotals(ctx),
    overdue_commitments: (await openCommitments(ctx, { dueBefore: t })).length,
    chains: await verifyAllChains(ctx.db),
    third_time,
    rules: { review_at: ctx.rules.review_at, days_to_review: days },
    learning_overdue: await learningOverdue(ctx),
  };
}

export async function prepareWeeklyReview(ctx: Ctx): Promise<{ key: string; report: WeeklyReport }> {
  const report = await weeklyReport(ctx);
  const key = `weekly/${iso(ctx.now()).slice(0, 10)}.json`;
  await ctx.artifacts.put(key, canonical(report));
  await commit(ctx.db, [{ stream: 'learning', kind: 'learning.review_prepared', actor: { kind: 'system', id: 'kernel' }, purpose: 'operations', payload: { key, founder_minutes: report.founder_minutes.total, third_time: report.third_time.length, chains_ok: report.chains.ok } }], [], { now: ctx.now });
  return { key, report };
}

/** The Founder records what was learned and any change they choose. Recording changes nothing by itself (§9).
 *  A change must say what effect is expected and by when it will be measured; otherwise it is a hope, not a change. */
export async function recordLearning(ctx: Ctx, l: { actor: Actor; finding: string; change?: string; rationale: string; minutes?: number; expected_effect?: string; measurement_date?: string; evidence_refs?: string[]; from_proposal?: number }): Promise<string> {
  if (l.change && (!l.expected_effect?.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(l.measurement_date ?? ''))) throw new KernelError('learning', 'a learning that proposes a change needs expected_effect and a measurement_date (YYYY-MM-DD)', 400);
  const id = newId('lrn');
  await decide(ctx, {
    id, verb: 'record', kind: 'learning.record', outcome: 'recorded', subject_type: 'learning', subject_ref: id, actor: l.actor,
    rationale: l.rationale, minutes: l.minutes,
    payload: { finding: l.finding, change: l.change ?? null, expected_effect: l.expected_effect ?? null, measurement_date: l.measurement_date ?? null, evidence_refs: l.evidence_refs ?? [], from_proposal: l.from_proposal ?? null, applied: false, note: 'a change takes effect only through its own decision path, citing this id as from_learning' },
  });
  return id;
}

/** Close the loop: what actually happened after the change. */
export async function measureLearning(ctx: Ctx, m: { learning_id: string; actor: Actor; result: 'effect_seen' | 'no_effect' | 'worse' | 'inconclusive'; evidence_refs?: string[]; note?: string }): Promise<void> {
  if (m.actor.kind !== 'founder' && m.actor.kind !== 'operator') throw new KernelError('authority', 'a person records the measurement', 403);
  if (!(await ctx.db.first("select 1 x from decision where id = ? and kind = 'learning.record'", [m.learning_id]))) throw new KernelError('not_found', 'no such learning', 404);
  await commit(ctx.db, [{ stream: `learning:${m.learning_id}`, kind: 'learning.measured', actor: m.actor, purpose: 'operations', payload: { learning_id: m.learning_id, result: m.result, evidence_refs: m.evidence_refs ?? [], note: m.note ?? '' } }], [], { now: ctx.now });
}

/** Changes whose measurement date has passed with no recorded measurement. */
export async function learningOverdue(ctx: Ctx): Promise<{ learning_id: string; measurement_date: string }[]> {
  const today = iso(ctx.now()).slice(0, 10);
  const rows = await ctx.db.all<{ id: string; md: string }>(
    "select d.id, json_extract(d.payload_json,'$.measurement_date') md from decision d where d.kind = 'learning.record' and json_extract(d.payload_json,'$.change') is not null and json_extract(d.payload_json,'$.measurement_date') <= ? and not exists (select 1 from event e where e.kind = 'learning.measured' and json_extract(e.payload_json,'$.learning_id') = d.id)", [today]);
  return rows.map((r) => ({ learning_id: r.id, measurement_date: r.md }));
}
