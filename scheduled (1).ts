// The ONE scheduled job (Constitution v1.0 §§13, 15). Keeps promises, raises exceptions, runs the weekly review.
// It sends nothing itself: messages are queued to an outbox (events) under an adopted event rule; an operator or the
// transport integration marks them sent. Every automated act is attributable (§6).
import type { Ctx } from './types.ts';
import { commit } from './events.ts';
import { assertEventRule, rulesAdopted, rulesExpired, systemState } from './authority.ts';
import { openCommitments, getCase, isSafetyFlagged } from './cases.ts';
import { verifyAllChains } from './events.ts';
import { prepareWeeklyReview } from './weekly.ts';
import { iso } from '../util.ts';

const sys = { kind: 'system', id: 'scheduler' } as const;

export interface ScheduledSummary { holding_replies: number; followups_queued: number; exceptions: string[]; weekly: string | null; skipped?: string }

export async function runScheduled(ctx: Ctx): Promise<ScheduledSummary> {
  const out: ScheduledSummary = { holding_replies: 0, followups_queued: 0, exceptions: [], weekly: null };
  const now = iso(ctx.now());
  const raise = async (kind: string, detail: Record<string, unknown>) => {
    out.exceptions.push(kind);
    const day = now.slice(0, 10);
    const already = await ctx.db.first("select 1 x from event where stream = 'system' and kind = 'assurance.exception' and json_extract(payload_json,'$.exception') = ? and ts >= ?", [kind, day]);
    if (!already) await commit(ctx.db, [{ stream: 'system', kind: 'assurance.exception', actor: sys, purpose: 'operations', payload: { exception: kind, ...detail } }], [], { now: ctx.now });
  };

  if (!(await rulesAdopted(ctx))) await raise('rules_not_adopted', { note: 'no delegated act or automated message is permitted (hold-safe)' });
  else if (rulesExpired(ctx)) await raise('rules_expired', { review_at: ctx.rules.review_at });
  const state = await systemState(ctx);
  const canAct = (await rulesAdopted(ctx)) && !rulesExpired(ctx) && !state.halted;
  if (state.halted) out.skipped = 'system halted: no automated messages; assurance only';

  if (canAct) {
    for (const c of await openCommitments(ctx, { dueBefore: now })) {
      if (!c.case_id) continue;
      const cs = await getCase(ctx, c.case_id);
      if (await isSafetyFlagged(ctx, c.case_id)) {
        // A scripted holding message to someone in distress is the wrong response. A person must act; the scheduler only shouts.
        await raise('safety_case_unattended', { case_id: c.case_id, note: 'safety-flagged case has an open commitment; a person must read and respond' });
        continue;
      }
      const queued = await ctx.db.first("select 1 x from event where case_id = ? and kind = 'message.queued' and json_extract(payload_json,'$.commitment') = ?", [c.case_id, c.id]);
      if (queued) continue;
      if (c.kind === 'commitment.reply_due' && ['inbox', 'interpreted', 'pathway_proposed', 'requested'].includes(cs.stage)) {
        await assertEventRule(ctx, 'R-HOLDING-REPLY', sys);
        const [q] = await commit(ctx.db, [{ stream: `case:${c.case_id}`, kind: 'message.queued', actor: sys, purpose: 'service', case_id: c.case_id, party_id: cs.party_id, payload: { template: 'holding_reply_v1', commitment: c.id, rule: 'R-HOLDING-REPLY' } }], [], { now: ctx.now });
        await commit(ctx.db, [{ stream: `case:${c.case_id}`, kind: 'commitment.reply_held', actor: sys, purpose: 'service', case_id: c.case_id, resolves: c.id, payload: { message_event: q.id, note: 'an honest holding message was queued; a real reply is still owed' } }], [], { now: ctx.now });
        // The real reply remains owed: open a fresh reply commitment so the promise is never silently dropped.
        await commit(ctx.db, [{ stream: `case:${c.case_id}`, kind: 'commitment.reply_due', actor: sys, purpose: 'service', case_id: c.case_id, party_id: cs.party_id, due_at: iso(new Date(ctx.now().getTime() + 24 * 3_600_000)), payload: { after_holding_reply: true } }], [], { now: ctx.now });
        out.holding_replies++;
      } else if (c.kind === 'commitment.outcome_followup') {
        await assertEventRule(ctx, 'R-FOLLOWUP-SEND', sys);
        await commit(ctx.db, [{ stream: `case:${c.case_id}`, kind: 'message.queued', actor: sys, purpose: 'service', case_id: c.case_id, party_id: cs.party_id, payload: { template: 'outcome_followup_v1', commitment: c.id, rule: 'R-FOLLOWUP-SEND' } }], [], { now: ctx.now });
        out.followups_queued++;
      }
    }
  }

  const chains = await verifyAllChains(ctx.db);
  if (!chains.ok) await raise('chain_integrity_failure', { streams: chains.failures });
  const overdue = (await openCommitments(ctx, { dueBefore: iso(new Date(ctx.now().getTime() - 24 * 3_600_000)) })).length;
  if (overdue) await raise('commitments_overdue_24h', { count: overdue });

  if (ctx.now().getUTCDay() === 1) {
    const key = `weekly/${now.slice(0, 10)}.json`;
    if (!(await ctx.artifacts.get(key))) out.weekly = (await prepareWeeklyReview(ctx)).key;
  }
  return out;
}
