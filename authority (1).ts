// Authority guard. Constitution v1.0 §§4, 6, 13 (Constitution v1.0 §§4, 5, 13).
//   AI proposes. Policy permits. Authority commits.
// `propose` can only ever write a proposal event. `decide` is the single chokepoint that turns intent into
// a committed Decision, and every Decision is checked here AND by database triggers (the data-layer floor).
import type { Stmt } from '../db/repository.ts';
import type { Actor, Ctx, DecisionRow, Purpose, Reversibility, StandingRule } from './types.ts';
import { commit } from './events.ts';
import type { EventInput } from './events.ts';
import { archiveGovernance, assertReason } from './context.ts';
import { assertNoPersonalData, canonical, iso, KernelError, newId, sha256Hex } from '../util.ts';

export interface DecisionInput {
  /** Optional pre-allocated id so dependent rows (e.g. a refund ledger entry) can commit in the same batch. */
  id?: string;
  verb: string;
  kind: string;
  outcome: 'approved' | 'rejected' | 'held' | 'returned' | 'executed' | 'recorded';
  subject_type: string;
  subject_ref: string;
  actor: Actor;
  rule_id?: string;
  reversibility?: Reversibility;
  minutes?: number;
  rationale?: string;
  payload?: Record<string, unknown>;
  case_id?: string;
  offering_version?: string;
  amount_paise?: number;
  /** Assertions the caller has verified; must cover every condition the rule names. */
  conditions?: Record<string, boolean>;
}

/** While halted only these kinds may be decided: stopping and learning stay cheap, expansion is blocked. */
const HALT_ALLOWED = new Set(['system.resume', 'system.halt', 'activation.pause', 'activation.close', 'claim.suspend', 'learning.record', 'continuity.set', 'rules.adopt']);

export function streamFor(subjectType: string, subjectRef: string, caseId?: string | null): string {
  if (caseId) return `case:${caseId}`;
  if (subjectType === 'case') return `case:${subjectRef}`;
  if (subjectType === 'activation') return `activation:${subjectRef}`;
  if (subjectType === 'claim') return `claim:${subjectRef}`;
  if (subjectType === 'learning') return `learning:${subjectRef}`;
  return 'system';
}

export async function rulesAdopted(ctx: Ctx): Promise<boolean> {
  const r = await ctx.db.first<{ subject_ref: string }>("select subject_ref from decision where kind = 'rules.adopt' order by ts desc, rowid desc limit 1");
  return !!r && r.subject_ref === ctx.rulesHash;
}

export function rulesExpired(ctx: Ctx): boolean {
  return ctx.now().toISOString() > ctx.rules.review_at + 'T23:59:59.999Z';
}

export async function systemState(ctx: Ctx): Promise<{ halted: boolean; covered: boolean }> {
  const h = await ctx.db.first<{ kind: string }>("select kind from event where stream = 'system' and kind in ('system.halted','system.resumed') order by seq desc limit 1");
  const c = await ctx.db.first<{ kind: string }>("select kind from event where stream = 'system' and kind in ('continuity.covered','continuity.uncovered') order by seq desc limit 1");
  return { halted: h?.kind === 'system.halted', covered: c?.kind === 'continuity.covered' };
}

/** Automated acts that are not Decisions (holding replies, follow-ups) still need an adopted, unexpired event rule. */
export async function assertEventRule(ctx: Ctx, ruleId: string, actor: Actor): Promise<void> {
  const r = ctx.rules.event_rules.find((x) => x.id === ruleId);
  if (!r || !r.actors.includes(actor.kind)) throw new KernelError('authority', `no standing event rule ${ruleId} permits ${actor.kind}`, 403);
  if (!(await rulesAdopted(ctx))) throw new KernelError('authority', 'standing rules are not adopted by the Founder (hold-safe)', 403);
  if (rulesExpired(ctx)) throw new KernelError('authority', 'standing rules have expired and must be re-adopted (hold-safe)', 403);
}

function findRule(ctx: Ctx, id: string): StandingRule | undefined {
  return ctx.rules.rules.find((r) => r.id === id);
}

async function checkAuthority(ctx: Ctx, d: DecisionInput, reversibility: Reversibility): Promise<{ cap_count_30d?: number; cap_paise_30d?: number }> {
  if (d.actor.kind === ('ai' as string) || d.actor.kind === ('party' as string) || d.actor.kind === ('partner' as string)) {
    throw new KernelError('authority', `${d.actor.kind} may not commit Archeana (§4: AI proposes, authority commits)`, 403);
  }
  if (/^(rules|authority)\./.test(d.kind) && (d.rationale ?? '').trim().length < 20) {
    throw new KernelError('authority', 'changing rules or authority requires a stated rationale (Constitution v1.0 §13: demonstrate why)', 400);
  }
  if (d.actor.kind === 'founder') return {};
  // Gate 1 / M3: trusted payment confirmation is the Founder's alone. It is enforced here (and by ledger.ts) rather than by adding a kind to
  // founder_only_kinds, because that list is mirrored by the DB trigger and changing the trigger would change the canonical schema hash.
  // No Standing Rule covers payment.confirm, so a delegated attempt is refused on that ground as well.
  if (d.kind === 'payment.confirm') throw new KernelError('authority', 'payment.confirm is founder-only', 403);

  // Delegated acts (operator/system): bounded by an explicit Standing Rule (§13).
  if (ctx.rules.founder_only_kinds.includes(d.kind)) throw new KernelError('authority', `${d.kind} is founder-only`, 403);
  if (reversibility === 'R2') throw new KernelError('authority', 'R2 decisions require the founder (Constitution v1.0 §13)', 403);
  if (!d.rule_id) throw new KernelError('authority', 'delegated decisions require a rule_id', 403);
  const rule = findRule(ctx, d.rule_id);
  if (!rule) throw new KernelError('authority', `unknown standing rule ${d.rule_id}`, 403);
  if (!rule.actors.includes(d.actor.kind)) throw new KernelError('authority', `${rule.id} does not permit ${d.actor.kind}`, 403);
  if (rule.kind !== d.kind || rule.verb !== d.verb) throw new KernelError('authority', `${rule.id} covers ${rule.verb} ${rule.kind}, not ${d.verb} ${d.kind}`, 403);
  if (!(await rulesAdopted(ctx))) throw new KernelError('authority', 'standing rules are not adopted by the Founder (hold-safe)', 403);
  if (rulesExpired(ctx)) throw new KernelError('authority', 'standing rules have expired and must be re-adopted (hold-safe)', 403);
  for (const c of rule.conditions ?? []) {
    if (d.conditions?.[c] !== true) throw new KernelError('authority', `${rule.id} condition not established: ${c}`, 403);
  }
  const per = rule.caps?.per_decision_paise;
  if (per != null && (d.amount_paise ?? 0) > per) throw new KernelError('authority', `${rule.id}: amount exceeds per-decision cap; this needs the founder`, 403);
  return { cap_count_30d: rule.caps?.count_30d, cap_paise_30d: rule.caps?.paise_30d };
}

/** The only way Archeana commits. Decision row + any state statements + events commit atomically. */
export async function decide(ctx: Ctx, d: DecisionInput, extra: { stmts?: Stmt[]; events?: EventInput[] } = {}): Promise<DecisionRow> {
  assertNoPersonalData(d.rationale ?? '', `decision ${d.kind} rationale`);
  assertNoPersonalData(d.payload ?? {}, `decision ${d.kind} payload`);
  // Change-to-cause linkage: a decision may cite the learning or the proposal it came from, and the citation must be real.
  const fl = (d.payload as { from_learning?: string } | undefined)?.from_learning;
  if (fl && !(await ctx.db.first("select 1 x from decision where id = ? and kind = 'learning.record'", [fl]))) throw new KernelError('linkage', `from_learning ${fl} is not a recorded learning`, 409);
  const fp = (d.payload as { from_proposal?: number } | undefined)?.from_proposal;
  if (fp != null && !(await ctx.db.first("select 1 x from event where id = ? and kind like 'proposal.%'", [fp]))) throw new KernelError('linkage', `from_proposal ${fp} is not a recorded proposal`, 409);
  const state = await systemState(ctx);
  if (state.halted && !HALT_ALLOWED.has(d.kind)) throw new KernelError('halted', `system is halted; ${d.kind} is not permitted until the Founder resumes`, 423);
  const reversibility: Reversibility = d.reversibility ?? (ctx.rules.r2_kinds.includes(d.kind) ? 'R2' : 'R1');
  const caps = await checkAuthority(ctx, d, reversibility);

  const base = {
    id: d.id ?? newId('dec'), ts: iso(ctx.now()), verb: d.verb, kind: d.kind, outcome: d.outcome,
    subject_type: d.subject_type, subject_ref: d.subject_ref, actor_kind: d.actor.kind, actor_id: d.actor.id,
    rule_id: d.rule_id ?? null, rules_hash: ctx.rulesHash, reversibility,
    minutes: d.minutes ?? null, rationale: d.rationale ?? '',
    payload_json: canonical({ ...(d.payload ?? {}), conditions: d.conditions }),
    case_id: d.case_id ?? null, offering_version: d.offering_version ?? null, amount_paise: d.amount_paise ?? null,
  };
  const row_hash = await sha256Hex(canonical(base));
  const row: DecisionRow = { ...base, row_hash };
  const insert: Stmt = {
    sql: 'insert into decision(id,ts,verb,kind,outcome,subject_type,subject_ref,actor_kind,actor_id,rule_id,rules_hash,reversibility,minutes,rationale,payload_json,case_id,offering_version,amount_paise,cap_count_30d,cap_paise_30d,row_hash) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    params: [row.id, row.ts, row.verb, row.kind, row.outcome, row.subject_type, row.subject_ref, row.actor_kind, row.actor_id, row.rule_id, row.rules_hash, row.reversibility, row.minutes, row.rationale, row.payload_json, row.case_id, row.offering_version, row.amount_paise, caps.cap_count_30d ?? null, caps.cap_paise_30d ?? null, row.row_hash],
  };
  const decisionEvent: EventInput = {
    stream: streamFor(d.subject_type, d.subject_ref, d.case_id),
    kind: 'decision.made',
    actor: d.actor,
    purpose: 'operations',
    case_id: d.case_id ?? null,
    offering_version: d.offering_version ?? null,
    minutes: d.minutes ?? null,
    payload: { decision_id: row.id, kind: row.kind, verb: row.verb, outcome: row.outcome, subject_ref: row.subject_ref, rule_id: row.rule_id, rules_hash: row.rules_hash, row_hash: row.row_hash, reversibility },
    ts: row.ts,
  };
  await commit(ctx.db, [decisionEvent, ...(extra.events ?? [])], [insert, ...(extra.stmts ?? [])], { now: ctx.now });
  return row;
}

/** Founder adopts an exact Standing Rules document hash. Until then no delegated act is permitted. */
export async function commitFounderRulesAdoption(ctx: Ctx, actor: Actor, rationale: string): Promise<DecisionRow> {
  await archiveGovernance(ctx); // the exact bytes behind the adopted hash are stored by hash, not left to the repository
  return decide(ctx, {
    verb: 'approve', kind: 'rules.adopt', outcome: 'approved', subject_type: 'rules', subject_ref: ctx.rulesHash,
    actor, reversibility: 'R2', rationale, payload: { version: ctx.rules.version, review_at: ctx.rules.review_at },
  });
}

/** AI and automation may only write proposals. A proposal carries no authority and changes no state. */
export async function propose(ctx: Ctx, p: {
  stream: string; kind: string; actor: Actor; purpose: Purpose; case_id?: string; party_id?: string;
  offering_version?: string; prompt_version: string; input_hash?: string; confidence?: number; body: Record<string, unknown>;
}): Promise<number> {
  if (p.actor.kind !== 'ai' && p.actor.kind !== 'system') throw new KernelError('authority', 'only ai or system may write proposals', 403);
  const [ev] = await commit(ctx.db, [{
    stream: p.stream, kind: `proposal.${p.kind}`, actor: p.actor, purpose: p.purpose,
    case_id: p.case_id ?? null, party_id: p.party_id ?? null, offering_version: p.offering_version ?? null,
    payload: { authority: false, prompt_version: p.prompt_version, input_hash: p.input_hash ?? null, confidence: p.confidence ?? null, ...p.body },
  }], [], { now: ctx.now });
  return ev.id;
}

export async function haltSystem(ctx: Ctx, actor: Actor, reason: string, reasonCode: string): Promise<DecisionRow> {
  const reason_code = assertReason(ctx, 'pause', reasonCode);
  return decide(ctx, {
    verb: 'pause', kind: 'system.halt', outcome: 'executed', subject_type: 'system', subject_ref: 'system', actor,
    rule_id: actor.kind === 'founder' ? undefined : 'R-HALT', reversibility: 'R1', rationale: reason, conditions: { reason_recorded: reason.trim().length > 0 }, payload: { reason_code },
  }, { events: [{ stream: 'system', kind: 'system.halted', actor, purpose: 'operations', payload: { reason, reason_code } }] });
}

export async function resumeSystem(ctx: Ctx, actor: Actor, rationale: string): Promise<DecisionRow> {
  return decide(ctx, {
    verb: 'resume', kind: 'system.resume', outcome: 'approved', subject_type: 'system', subject_ref: 'system', actor, reversibility: 'R1', rationale,
  }, { events: [{ stream: 'system', kind: 'system.resumed', actor, purpose: 'operations', payload: { rationale } }] });
}

export async function setCovered(ctx: Ctx, actor: Actor, covered: boolean, reason: string): Promise<DecisionRow> {
  return decide(ctx, {
    verb: 'execute_under_rule', kind: 'continuity.set', outcome: 'executed', subject_type: 'system', subject_ref: 'continuity', actor,
    rule_id: actor.kind === 'founder' ? undefined : 'R-COVERED', reversibility: 'R1', rationale: reason, conditions: { reason_recorded: reason.trim().length > 0 },
  }, { events: [{ stream: 'system', kind: covered ? 'continuity.covered' : 'continuity.uncovered', actor, purpose: 'operations', payload: { reason } }] });
}
