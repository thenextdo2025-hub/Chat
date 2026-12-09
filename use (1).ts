// The ONLY door through which case content is read for a purpose other than serving the person (Day-0 #11).
// Each use writes a data.used event naming the consent row relied on; the database refuses data.used without a
// current, unexpired, un-withdrawn grant (trigger event_consent_use), so this check cannot be skipped by a caller.
import type { Actor, ConsentPurpose, Ctx } from './types.ts';
import { commit } from './events.ts';
import { caseText, getCase } from './cases.ts';
import { iso, KernelError } from '../util.ts';

export type NonServicePurpose = Exclude<ConsentPurpose, 'service'>;

export async function useCaseContent(ctx: Ctx, a: { case_id: string; purpose: NonServicePurpose; actor: Actor; reason: string }): Promise<string | null> {
  if (!a.reason.trim()) throw new KernelError('invalid', 'say what the content is being used for', 400);
  const c = await getCase(ctx, a.case_id);
  if (!c.party_id) throw new KernelError('consent', 'a case with no identified party has no consent to use its content', 403);
  const cur = await ctx.db.first<{ id: string; action: string; expires_at: string | null }>('select id, action, expires_at from consent_current where party_id = ? and purpose = ?', [c.party_id, a.purpose]);
  if (!cur || cur.action !== 'grant' || (cur.expires_at && cur.expires_at <= iso(ctx.now()))) throw new KernelError('consent', `no current consent for purpose '${a.purpose}'`, 403);
  await commit(ctx.db, [{ stream: `case:${a.case_id}`, kind: 'data.used', actor: a.actor, purpose: a.purpose, case_id: a.case_id, party_id: c.party_id, consent_id: cur.id, payload: { reason: a.reason } }], [], { now: ctx.now });
  return caseText(ctx, a.case_id);
}

/** What a withdrawal reaches: every recorded use of this party's data under that purpose. Used to review claims/learning that relied on it. */
export async function withdrawalImpact(ctx: Ctx, partyId: string, purpose: NonServicePurpose): Promise<{ uses: number; cases: string[] }> {
  const rows = await ctx.db.all<{ case_id: string }>("select distinct case_id from event where kind = 'data.used' and party_id = ? and purpose = ?", [partyId, purpose]);
  const n = await ctx.db.first<{ c: number }>("select count(*) c from event where kind = 'data.used' and party_id = ? and purpose = ?", [partyId, purpose]);
  return { uses: n?.c ?? 0, cases: rows.map((r) => r.case_id) };
}
