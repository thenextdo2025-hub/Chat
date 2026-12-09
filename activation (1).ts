// Authority over activation. AI proposes. Policy permits. Authority commits (Constitution v1.0 §§4, 5, 13).
// Activation = Approved -> Open <-> Paused -> Closed. Opening is founder-only; pausing is cheap; resuming is bounded.
import type { Actor, Ctx } from '../kernel/types.ts';
import { decide } from '../kernel/authority.ts';
import { assertReason } from '../kernel/context.ts';
import { activationByFingerprint } from '../kernel/availability.ts';
import { allFindings } from './readiness.ts';
import { fingerprintOf, loadTerms, loadVersion, prepareActivationPack } from './injection.ts';
import { PACK_CHOICES } from './pack.ts';
import type { PackChoice } from './pack.ts';
import { canonical, iso, KernelError, newId, sha256Hex } from '../util.ts';

export interface PackDecisionInput {
  version_hash: string;
  terms_id: string;
  choice: PackChoice;
  actor: Actor;
  /** The pack hash the Founder actually reviewed. If the substance moved since, approval is refused. */
  reviewed_pack_hash: string;
  rationale: string;
  minutes?: number;
  why_now?: string;
  accepted_gaps?: string[];
  open_now?: boolean;
}

const MAP: Record<Exclude<PackChoice, 'approve_and_activate'>, { verb: string; outcome: 'returned' | 'held' | 'rejected' | 'recorded' }> = {
  return_for_correction: { verb: 'return', outcome: 'returned' },
  hold: { verb: 'hold', outcome: 'held' },
  research_first: { verb: 'hold', outcome: 'held' },
  build_capability_first: { verb: 'hold', outcome: 'held' },
  reject_decline: { verb: 'reject', outcome: 'rejected' },
  partner_refer: { verb: 'refer', outcome: 'recorded' },
};

export async function decidePack(ctx: Ctx, i: PackDecisionInput): Promise<{ decision_id: string; activated: boolean; fingerprint: string }> {
  if (!PACK_CHOICES.includes(i.choice)) throw new KernelError('invalid', `unknown choice ${i.choice}`, 400);
  if (i.actor.kind !== 'founder') throw new KernelError('authority', 'activation decisions are founder-only; no operator rule can approve or review an activation', 403);
  const { terms } = await loadTerms(ctx, i.terms_id);
  const { row: ver } = await loadVersion(ctx, i.version_hash);
  const fingerprint = await fingerprintOf(i.version_hash, i.terms_id, terms.channel);
  const current = await prepareActivationPack(ctx, i.version_hash, i.terms_id, { kind: 'system', id: 'kernel' });
  if (current.pack_hash !== i.reviewed_pack_hash) throw new KernelError('stale_pack', 'the pack changed after it was reviewed; review the current pack before deciding', 409, { current_pack_hash: current.pack_hash });
  const base = { subject_type: 'activation', subject_ref: fingerprint, actor: i.actor, offering_version: i.version_hash, minutes: i.minutes, rationale: i.rationale };

  if (i.choice !== 'approve_and_activate') {
    const m = MAP[i.choice];
    const d = await decide(ctx, { ...base, verb: m.verb, kind: 'activation.review', outcome: m.outcome, payload: { choice: i.choice, pack_hash: current.pack_hash } }, {
      events: [{ stream: `activation:${fingerprint}`, kind: `activation.${i.choice}`, actor: i.actor, purpose: 'operations', offering_version: i.version_hash, payload: { pack_hash: current.pack_hash } }],
    });
    return { decision_id: d.id, activated: false, fingerprint };
  }

  // APPROVE & ACTIVATE: every refusal below is explicit; nothing is approved by default or by silence.
  if (ver.status !== 'validated') throw new KernelError('readiness', `only a validated version may be activated (this one is '${ver.status}')`, 409);
  if (await activationByFingerprint(ctx, fingerprint)) throw new KernelError('lifecycle', 'an activation with this fingerprint already exists; changed terms or a new version require a new activation', 409);
  const findings = allFindings(current.readiness);
  const hard = findings.filter((f) => f.severity === 'hard');
  if (hard.length) throw new KernelError('readiness', `hard blockers cannot be accepted: ${hard.map((h) => h.id).join(', ')}`, 409, { hard });
  const accepted = new Set(i.accepted_gaps ?? []);
  const unaccepted = findings.filter((f) => f.severity === 'soft' && !accepted.has(f.id));
  if (unaccepted.length) throw new KernelError('readiness', `soft gaps must each be explicitly accepted or fixed: ${unaccepted.map((u) => u.id).join(', ')}`, 409, { unaccepted });
  if (!i.why_now || !ctx.rules.activation_why_now.includes(i.why_now)) throw new KernelError('why_now', `a valid 'why now' answer is required (${ctx.rules.activation_why_now.join(', ')})`, 400);
  if (i.rationale.trim().length < 10) throw new KernelError('invalid', 'a rationale is required for activation', 400);

  const decisionId = newId('dec');
  const now = iso(ctx.now());
  const body = { channel: terms.channel, why_now: i.why_now, accepted_gaps: [...accepted].sort(), pack_hash: current.pack_hash, reviewed_by: i.actor.id };
  const open = i.open_now !== false;
  const d = await decide(ctx, { ...base, id: decisionId, verb: 'approve', kind: 'activation.approve', outcome: 'approved', reversibility: 'R2', payload: { choice: i.choice, pack_hash: current.pack_hash, why_now: i.why_now, accepted_gaps: body.accepted_gaps } }, {
    stmts: [
      {
        sql: "insert into offering(id,record_type,offering_key,type,parent_id,version_hash,terms_id,channel,fingerprint,status,body_json,body_hash,decision_id,created_at,updated_at) values (?,'activation',?,?,?,?,?,?,?,'approved',?,?,?,?,?)",
        params: [`act_${fingerprint.slice(0, 16)}`, ver.offering_key, ver.type, ver.id, i.version_hash, i.terms_id, terms.channel, fingerprint, canonical(body), await sha256Hex(canonical(body)), decisionId, now, now],
      },
      ...(open ? [{ sql: "update offering set status = 'open', decision_id = ?, updated_at = ? where fingerprint = ? and record_type = 'activation' and status = 'approved'", params: [decisionId, now, fingerprint] }] : []),
    ],
    events: [
      { stream: `activation:${fingerprint}`, kind: 'activation.approved', actor: i.actor, purpose: 'operations', offering_version: i.version_hash, payload: { decision_id: decisionId, ...body } },
      ...(open ? [{ stream: `activation:${fingerprint}`, kind: 'activation.opened', actor: i.actor, purpose: 'operations' as const, offering_version: i.version_hash, payload: { decision_id: decisionId } }] : []),
    ],
  });
  return { decision_id: d.id, activated: open, fingerprint };
}

async function setStatus(ctx: Ctx, fingerprint: string, to: 'paused' | 'open' | 'closed', from: string[], decisionId: string, evKind: string, actor: Actor, payload: Record<string, unknown>) {
  const a = await activationByFingerprint(ctx, fingerprint);
  if (!a) throw new KernelError('not_found', 'no such activation', 404);
  if (!from.includes(a.status)) throw new KernelError('lifecycle', `activation is '${a.status}'; cannot move to ${to}`, 409);
  return {
    stmts: [{ sql: 'update offering set status = ?, decision_id = ?, updated_at = ? where fingerprint = ? and record_type = ? and status = ?', params: [to, decisionId, iso(ctx.now()), fingerprint, 'activation', a.status] }],
    events: [{ stream: `activation:${fingerprint}`, kind: evKind, actor, purpose: 'operations' as const, offering_version: a.version_hash, payload: { decision_id: decisionId, ...payload } }],
  };
}

/** Cheap to stop: any operator/system may pause under R-PAUSE on a recorded protective trigger. */
export async function pauseActivation(ctx: Ctx, a: { fingerprint: string; actor: Actor; trigger: string; reason_code: string; minutes?: number }): Promise<string> {
  const reason_code = assertReason(ctx, 'pause', a.reason_code);
  const id = newId('dec');
  const s = await setStatus(ctx, a.fingerprint, 'paused', ['open'], id, 'activation.paused', a.actor, { trigger: a.trigger, reason_code });
  await decide(ctx, {
    id, verb: 'pause', kind: 'activation.pause', outcome: a.actor.kind === 'founder' ? 'approved' : 'executed', subject_type: 'activation', subject_ref: a.fingerprint, actor: a.actor,
    rule_id: a.actor.kind === 'founder' ? undefined : 'R-PAUSE', rationale: a.trigger, minutes: a.minutes, conditions: { protective_trigger_recorded: a.trigger.trim().length > 0 }, payload: { reason_code },
  }, s);
  return id;
}

/** Harder to expand: Founder anytime; system only under R-RESUME-SAME-TRIGGER with its own pause, trigger cleared, nothing changed since. */
export async function resumeActivation(ctx: Ctx, a: { fingerprint: string; actor: Actor; rationale: string; trigger_cleared?: boolean; minutes?: number }): Promise<string> {
  const id = newId('dec');
  const s = await setStatus(ctx, a.fingerprint, 'open', ['paused'], id, 'activation.resumed', a.actor, { rationale: a.rationale });
  const last = await ctx.db.first<{ ts: string; actor_kind: string; kind: string }>("select ts, actor_kind, kind from decision where subject_ref = ? and kind like 'activation.%' order by ts desc, rowid desc limit 1", [a.fingerprint]);
  const conditions = {
    paused_by_system: last?.kind === 'activation.pause' && last.actor_kind === 'system',
    same_trigger_cleared: a.trigger_cleared === true,
    unchanged_since_pause: last?.kind === 'activation.pause',
  };
  await decide(ctx, {
    id, verb: 'resume', kind: 'activation.resume', outcome: a.actor.kind === 'founder' ? 'approved' : 'executed', subject_type: 'activation', subject_ref: a.fingerprint, actor: a.actor,
    rule_id: a.actor.kind === 'founder' ? undefined : 'R-RESUME-SAME-TRIGGER', rationale: a.rationale, minutes: a.minutes, conditions,
  }, s);
  return id;
}

export async function closeActivation(ctx: Ctx, a: { fingerprint: string; actor: Actor; rationale: string; minutes?: number }): Promise<string> {
  const id = newId('dec');
  const s = await setStatus(ctx, a.fingerprint, 'closed', ['open', 'paused', 'approved'], id, 'activation.closed', a.actor, { rationale: a.rationale });
  await decide(ctx, { id, verb: 'retire', kind: 'activation.close', outcome: 'approved', subject_type: 'activation', subject_ref: a.fingerprint, actor: a.actor, reversibility: 'R1', rationale: a.rationale, minutes: a.minutes }, s);
  return id;
}

/** Learning changes an Offering by superseding or withdrawing a version, a founder decision. The old version stays immutable and attributable. */
export async function retireVersion(ctx: Ctx, a: { version_hash: string; to: 'superseded' | 'withdrawn'; actor: Actor; rationale: string; minutes?: number }): Promise<string> {
  const { row } = await loadVersion(ctx, a.version_hash);
  if (!['validated', 'draft'].includes(row.status) || (a.to === 'superseded' && row.status !== 'validated')) throw new KernelError('lifecycle', `a '${row.status}' version cannot become ${a.to}`, 409);
  const id = newId('dec');
  await decide(ctx, {
    id, verb: 'retire', kind: 'version.withdraw', outcome: 'approved', subject_type: 'offering', subject_ref: a.version_hash, actor: a.actor, offering_version: a.version_hash,
    rationale: a.rationale, minutes: a.minutes, payload: { to: a.to },
  }, {
    stmts: [{ sql: 'update offering set status = ?, decision_id = ?, updated_at = ? where id = ? and status = ?', params: [a.to, id, iso(ctx.now()), row.id, row.status] }],
    events: [{ stream: `offering:${row.offering_key}`, kind: `version.${a.to}`, actor: a.actor, purpose: 'operations', offering_version: a.version_hash, payload: { decision_id: id, rationale: a.rationale } }],
  });
  return id;
}
