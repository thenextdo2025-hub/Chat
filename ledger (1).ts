// Payment ledger. Constitution v1.0 §11: real payment recording for the first transaction.
// Append-only. A charge moves commitment -> received/failed by appending a new row, never by editing.
// Refunds exist only as the side effect of a refund Decision (data-layer trigger enforces it).
//
// GATE 1 / M3 / V-02 (payment segregation of duties). Option A:
//   * Only the Founder can create a TRUSTED receipt (status 'received'), and only by a Founder decision of kind
//     payment.confirm that cites the real statement reference. The ledger row carries that decision's id.
//   * Anyone else (operator, system) who records 'received' records a CLAIMED RECEIPT: a 'commitment' row plus a
//     payment.claimed event. A claim is never counted toward acceptance.
//   * Acceptance counts only 'received' rows whose decision_id resolves to a Founder payment.confirm decision, so even a
//     'received' row that arrived by some other path would not satisfy R-ACCEPT-CATALOG.
import type { Actor, Ctx } from './types.ts';
import { commit } from './events.ts';
import { decide } from './authority.ts';
import { availability } from './availability.ts';
import { assertReason } from './context.ts';
import { DAY, iso, KernelError, newId } from '../util.ts';

export interface ChargeInput {
  rail: string;          // 'upi' | 'bank_transfer' | 'razorpay' | 'cash' | ...
  pay_ref: string;       // the rail's own reference (UTR, payment id)
  amount_paise: number;
  status: 'commitment' | 'received' | 'failed';
  case_id?: string;
  party_id?: string;
  activation_id?: string;
  offering_version?: string;
  terms_id?: string;
  recorded_by: Actor;
  note?: string;
  /** Founder only: the line on the actual bank/UPI/rail statement that evidences this receipt. Required for a trusted receipt. */
  statement_ref?: string;
}

export interface LedgerRow {
  id: string; ts: string; entry_type: 'charge' | 'refund'; status: string; rail: string; pay_ref: string; amount_paise: number;
  currency: string; party_id: string | null; case_id: string | null; activation_id: string | null; offering_version: string | null;
  terms_id: string | null; refs_pay_ref: string | null; recorded_by: string; decision_id: string | null; note: string;
}

function ledgerStream(caseId?: string | null): string {
  return caseId ? `case:${caseId}` : 'system';
}

const PLACEHOLDER_REF = /^(test|fake|dummy|xxx+|n\/?a|none|null|todo|tbd|placeholder|unknown|ref|utr|0+|1+|1234+5*6*)$/i;

/** Plausibility screen only. The real control is the Founder matching the reference to the actual statement. */
export function assertPaymentReference(ref: string | undefined, what = 'pay_ref'): string {
  const r = (ref ?? '').trim();
  if (!r) throw new KernelError('payment', `${what} is required: the rail's own reference (UTR / payment id)`, 400);
  if (r.length < 6 || r.length > 64 || /\s/.test(r) || !/^[A-Za-z0-9._\/:-]+$/.test(r)) throw new KernelError('payment', `${what} must be 6-64 characters without spaces: the rail's own reference`, 400);
  if (PLACEHOLDER_REF.test(r)) throw new KernelError('payment', `${what} looks like a placeholder, not a real reference`, 400);
  return r;
}

async function linkCharge(ctx: Ctx, c: ChargeInput): Promise<ChargeInput> {
  // Linkage: a payment taken against a case is bound to the party, offering version, activation and terms that case REQUESTED,
  // filled from the case's own record. A caller cannot attach a payment to a different version or terms than the case asked for.
  if (!c.case_id) return c;
  const cs = await ctx.db.first<{ party_id: string | null }>('select party_id from situation_case where id = ?', [c.case_id]);
  if (!cs) throw new KernelError('not_found', `no such case ${c.case_id}`, 404);
  if (c.party_id && cs.party_id && c.party_id !== cs.party_id) throw new KernelError('linkage', 'payment party does not match the case party', 409);
  c = { ...c, party_id: c.party_id ?? cs.party_id ?? undefined };
  const rq = await ctx.db.first<{ offering_version: string; payload_json: string }>("select offering_version, payload_json from event where case_id = ? and kind = 'case.requested' order by id desc limit 1", [c.case_id]);
  if (rq) {
    const av = await availability(ctx, (JSON.parse(rq.payload_json) as { fingerprint: string }).fingerprint);
    if (c.offering_version && c.offering_version !== rq.offering_version) throw new KernelError('linkage', 'payment names a different offering version than the case requested', 409);
    if (c.terms_id && av.terms && c.terms_id !== av.terms.id) throw new KernelError('linkage', 'payment names different terms than the case requested', 409);
    c = { ...c, offering_version: rq.offering_version, terms_id: av.terms?.id ?? c.terms_id, activation_id: av.activation?.id ?? c.activation_id };
  }
  return c;
}

function chargeRow(ctx: Ctx, c: ChargeInput, status: 'commitment' | 'received' | 'failed', decisionId: string | null, note: string): LedgerRow {
  return {
    id: newId('pay'), ts: iso(ctx.now()), entry_type: 'charge', status, rail: c.rail, pay_ref: c.pay_ref, amount_paise: c.amount_paise,
    currency: 'INR', party_id: c.party_id ?? null, case_id: c.case_id ?? null, activation_id: c.activation_id ?? null,
    offering_version: c.offering_version ?? null, terms_id: c.terms_id ?? null, refs_pay_ref: null, recorded_by: c.recorded_by.id, decision_id: decisionId, note,
  };
}

export const CLAIM_NOTE = 'claimed_receipt';

/**
 * Record a payment fact. Idempotent on (rail, pay_ref, status).
 *  - status 'received' by the Founder  -> trusted receipt, through payment.confirm (statement_ref required).
 *  - status 'received' by anyone else  -> CLAIMED receipt (a commitment row + payment.claimed event); NOT trusted.
 *  - 'commitment' / 'failed'           -> recorded as given.
 */
export async function recordCharge(ctx: Ctx, c: ChargeInput): Promise<LedgerRow> {
  if (!Number.isInteger(c.amount_paise) || c.amount_paise < 0) throw new KernelError('invalid', 'amount_paise must be a non-negative integer', 400);
  if (c.recorded_by.kind === 'ai' || c.recorded_by.kind === 'party' || c.recorded_by.kind === 'partner') throw new KernelError('authority', 'only the founder, operator or system may record payments', 403);
  if (c.status === 'received') c = { ...c, pay_ref: assertPaymentReference(c.pay_ref) };
  else if (!c.pay_ref?.trim()) throw new KernelError('payment', 'pay_ref is required', 400);
  if (c.status === 'received' && c.recorded_by.kind === 'founder') return confirmReceipt(ctx, c, null);
  const asClaim = c.status === 'received';
  const status = asClaim ? 'commitment' : c.status;
  const existing = await ctx.db.first<LedgerRow & Record<string, unknown>>("select * from payment_ledger where rail = ? and pay_ref = ? and entry_type = 'charge' and status = ?", [c.rail, c.pay_ref, status]);
  if (existing) return existing;
  c = await linkCharge(ctx, c);
  const row = chargeRow(ctx, c, status, null, asClaim ? `${CLAIM_NOTE}: ${c.note ?? ''}`.trim() : c.note ?? '');
  await commit(ctx.db, [{
    stream: ledgerStream(c.case_id), kind: asClaim ? 'payment.claimed' : `payment.${c.status}`, actor: c.recorded_by, purpose: 'service',
    party_id: c.party_id ?? null, case_id: c.case_id ?? null, offering_version: c.offering_version ?? null,
    payload: { ledger_id: row.id, rail: c.rail, pay_ref: c.pay_ref, amount_paise: c.amount_paise, activation_id: c.activation_id ?? null, terms_id: c.terms_id ?? null, ...(asClaim ? { trusted: false, requires: 'founder payment.confirm against the actual statement' } : {}) },
  }], [insertSql(row)], { now: ctx.now });
  return row;
}

export interface ConfirmInput {
  rail: string;
  pay_ref: string;
  /** The line on the ACTUAL statement the Founder is looking at. */
  statement_ref: string;
  /** The amount the Founder reads on the statement. Must equal the claim's amount when a claim exists. */
  statement_amount_paise: number;
  actor: Actor;
  /** Needed only when no operator claim exists (Founder records a receipt directly). */
  case_id?: string;
  party_id?: string;
  note?: string;
  minutes?: number;
}

/** Founder converts a claimed receipt (or records one directly) into a TRUSTED receipt, attributably, by a payment.confirm decision. */
export async function confirmPayment(ctx: Ctx, i: ConfirmInput): Promise<LedgerRow> {
  if (i.actor.kind !== 'founder') throw new KernelError('authority', 'only the Founder confirms a payment against the statement (payment.confirm is founder-only)', 403);
  const pay_ref = assertPaymentReference(i.pay_ref);
  const statement_ref = assertPaymentReference(i.statement_ref, 'statement_ref');
  if (!Number.isInteger(i.statement_amount_paise) || i.statement_amount_paise < 0) throw new KernelError('invalid', 'statement_amount_paise must be a non-negative integer', 400);
  const claim = await ctx.db.first<LedgerRow & Record<string, unknown>>("select * from payment_ledger where rail = ? and pay_ref = ? and entry_type = 'charge' and status = 'commitment' and note like ?", [i.rail, pay_ref, `${CLAIM_NOTE}%`]);
  if (claim) {
    if (claim.amount_paise !== i.statement_amount_paise) throw new KernelError('payment', `the claimed amount (${claim.amount_paise}) does not match the amount on the statement (${i.statement_amount_paise}); not confirmed`, 409, { claimed: claim.amount_paise, statement: i.statement_amount_paise });
    if (i.case_id && claim.case_id && i.case_id !== claim.case_id) throw new KernelError('linkage', 'the claim was recorded against a different case', 409);
  } else if (!i.case_id) throw new KernelError('payment', 'no operator claim exists for this reference; name the case to record a direct Founder receipt', 400);
  return confirmReceipt(ctx, {
    rail: i.rail, pay_ref, amount_paise: i.statement_amount_paise, status: 'received', case_id: claim?.case_id ?? i.case_id, party_id: claim?.party_id ?? i.party_id,
    recorded_by: i.actor, note: i.note, statement_ref,
  }, claim ? { claim_id: claim.id, claimed_by: claim.recorded_by } : null, i.minutes);
}

async function confirmReceipt(ctx: Ctx, c: ChargeInput, claim: { claim_id: string; claimed_by: string } | null, minutes?: number): Promise<LedgerRow> {
  const statement_ref = assertPaymentReference(c.statement_ref, 'statement_ref');
  const existing = await ctx.db.first<LedgerRow & Record<string, unknown>>("select * from payment_ledger where rail = ? and pay_ref = ? and entry_type = 'charge' and status = 'received'", [c.rail, c.pay_ref]);
  if (existing) return existing;
  c = await linkCharge(ctx, c);
  const decisionId = newId('dec');
  const row = chargeRow(ctx, c, 'received', decisionId, `confirmed_against_statement:${statement_ref}${c.note ? ' ' + c.note : ''}`);
  await decide(ctx, {
    id: decisionId, verb: 'approve', kind: 'payment.confirm', outcome: 'approved', subject_type: 'ledger', subject_ref: c.pay_ref, actor: c.recorded_by,
    rationale: `Founder matched ${c.rail} reference ${c.pay_ref} to statement line ${statement_ref}.`, minutes, amount_paise: c.amount_paise,
    case_id: c.case_id ?? undefined, offering_version: c.offering_version ?? undefined,
    payload: { rail: c.rail, pay_ref: c.pay_ref, statement_ref, claim_id: claim?.claim_id ?? null, claimed_by: claim?.claimed_by ?? null },
  }, {
    stmts: [insertSql(row)],
    events: [{
      stream: ledgerStream(c.case_id), kind: 'payment.received', actor: c.recorded_by, purpose: 'service', party_id: c.party_id ?? null, case_id: c.case_id ?? null, offering_version: c.offering_version ?? null,
      payload: { ledger_id: row.id, rail: c.rail, pay_ref: c.pay_ref, amount_paise: c.amount_paise, activation_id: c.activation_id ?? null, terms_id: c.terms_id ?? null, trusted: true, decision_id: decisionId, statement_ref, confirmed_by: c.recorded_by.id, claim_id: claim?.claim_id ?? null, claimed_by: claim?.claimed_by ?? null },
    }],
  });
  return row;
}

function insertSql(r: LedgerRow) {
  return {
    sql: 'insert into payment_ledger(id,ts,entry_type,status,rail,pay_ref,amount_paise,currency,party_id,case_id,activation_id,offering_version,terms_id,refs_pay_ref,recorded_by,decision_id,note) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    params: [r.id, r.ts, r.entry_type, r.status, r.rail, r.pay_ref, r.amount_paise, r.currency, r.party_id, r.case_id, r.activation_id, r.offering_version, r.terms_id, r.refs_pay_ref, r.recorded_by, r.decision_id, r.note],
  };
}

/** A received charge is TRUSTED only if a Founder payment.confirm decision stands behind it. Refund rows are already tied to their own decision. */
const TRUSTED = "(p.entry_type = 'refund' or exists (select 1 from decision d where d.id = p.decision_id and d.kind = 'payment.confirm' and d.actor_kind = 'founder' and d.outcome = 'approved'))";

/** Net received for a case counting ONLY rows linked to the given terms and version (Pre-customer #16). */
export async function receivedForTerms(ctx: Ctx, caseId: string, termsId: string, versionHash: string): Promise<number> {
  const q = async (type: string) => (await ctx.db.first<{ s: number | null }>(`select sum(p.amount_paise) s from payment_ledger p where p.case_id = ? and p.entry_type = ? and p.status = 'received' and p.terms_id = ? and p.offering_version = ? and ${TRUSTED}`, [caseId, type, termsId, versionHash]))?.s ?? 0;
  return (await q('charge')) - (await q('refund'));
}

export async function receivedForCase(ctx: Ctx, caseId: string): Promise<number> {
  const r = await ctx.db.first<{ s: number | null }>(`select sum(p.amount_paise) s from payment_ledger p where p.case_id = ? and p.entry_type = 'charge' and p.status = 'received' and ${TRUSTED}`, [caseId]);
  const f = await ctx.db.first<{ s: number | null }>("select sum(amount_paise) s from payment_ledger where case_id = ? and entry_type = 'refund' and status = 'received'", [caseId]);
  return (r?.s ?? 0) - (f?.s ?? 0);
}

/**
 * Refund. Within published policy (window + per-decision cap) an operator may act under R-REFUND-POLICY;
 * anything beyond is a Founder decision of kind refund.issue.beyond_policy. Never a silent path.
 */
export async function issueRefund(ctx: Ctx, r: { rail: string; original_pay_ref: string; amount_paise: number; actor: Actor; rationale: string; reason_code: string; refund_ref: string; minutes?: number }): Promise<LedgerRow> {
  const reason_code = assertReason(ctx, 'refund', r.reason_code);
  const orig = await ctx.db.first<LedgerRow & Record<string, unknown>>("select * from payment_ledger where rail = ? and pay_ref = ? and entry_type = 'charge' and status = 'received'", [r.rail, r.original_pay_ref]);
  if (!orig) throw new KernelError('refund', 'refund must reference an original received charge', 409);
  if (r.amount_paise <= 0 || r.amount_paise > orig.amount_paise) throw new KernelError('refund', 'refund amount must be positive and not exceed the original charge', 400);
  const prior = (await ctx.db.first<{ s: number | null }>("select sum(amount_paise) s from payment_ledger where entry_type = 'refund' and rail = ? and refs_pay_ref = ?", [r.rail, r.original_pay_ref]))?.s ?? 0;
  if (prior + r.amount_paise > orig.amount_paise) throw new KernelError('refund', `refund: cumulative refunds (${prior + r.amount_paise}) would exceed the original charge (${orig.amount_paise})`, 409);
  const windowMs = ctx.rules.refund_policy.window_days * DAY;
  const withinWindow = ctx.now().getTime() - new Date(orig.ts).getTime() <= windowMs;
  const withinCap = r.amount_paise <= ctx.rules.refund_policy.per_decision_paise;
  const inPolicy = withinWindow && withinCap;
  const kind = inPolicy ? 'refund.issue' : 'refund.issue.beyond_policy';
  const row: LedgerRow = {
    id: newId('pay'), ts: iso(ctx.now()), entry_type: 'refund', status: 'received', rail: r.rail, pay_ref: r.refund_ref, amount_paise: r.amount_paise,
    currency: orig.currency, party_id: orig.party_id, case_id: orig.case_id, activation_id: orig.activation_id, offering_version: orig.offering_version,
    terms_id: orig.terms_id, refs_pay_ref: r.original_pay_ref, recorded_by: r.actor.id, decision_id: null, note: r.rationale,
  };
  const decisionId = newId('dec');
  row.decision_id = decisionId;
  // Decision, ledger row and events commit in ONE batch; the ledger trigger verifies the decision (same batch, inserted first).
  await decide(ctx, {
    id: decisionId,
    verb: r.actor.kind === 'founder' ? 'approve' : 'execute_under_rule', kind, outcome: r.actor.kind === 'founder' ? 'approved' : 'executed',
    subject_type: 'ledger', subject_ref: r.original_pay_ref, actor: r.actor, rule_id: r.actor.kind === 'founder' ? undefined : 'R-REFUND-POLICY',
    rationale: r.rationale, minutes: r.minutes, amount_paise: r.amount_paise, case_id: orig.case_id ?? undefined, offering_version: orig.offering_version ?? undefined,
    conditions: { within_refund_window: withinWindow, original_charge_received: true }, payload: { reason_code },
  }, {
    stmts: [insertSql(row)],
    events: [{
      stream: ledgerStream(orig.case_id), kind: 'payment.refunded', actor: r.actor, purpose: 'service', party_id: orig.party_id, case_id: orig.case_id,
      offering_version: orig.offering_version, payload: { ledger_id: row.id, refs_pay_ref: r.original_pay_ref, amount_paise: r.amount_paise, decision_id: decisionId, reason_code },
    }],
  });
  return row;
}

export async function ledgerTotals(ctx: Ctx): Promise<{ charges_received: number; refunds: number; commitments: number; net: number }> {
  const q = async (type: string, status: string) =>
    (await ctx.db.first<{ s: number | null }>('select sum(amount_paise) s from payment_ledger where entry_type = ? and status = ?', [type, status]))?.s ?? 0;
  const charges_received = await q('charge', 'received');
  const refunds = await q('refund', 'received');
  const commitments = await q('charge', 'commitment');
  return { charges_received, refunds, commitments, net: charges_received - refunds };
}
