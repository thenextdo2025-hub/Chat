// Prepared Offering Injection: the manifest. Constitution v1.0 §§5, 10.
// Substance arrives as a declarative manifest (data, not code). Configuration work needs no developer;
// anything the manifest cannot express (new primitive, interaction topology, integration, regulatory regime)
// is a build, and `classifyBuildNeed` says so honestly rather than pretending.
import { KernelError } from '../util.ts';

export type OfferingType = 'scored_diagnostic' | 'human_engagement';
export type OfferingClass = 'open' | 'closed' | 'regulated';

export interface Claim { id: string; text: string; evidence_ids: string[] }
export interface EvidenceItem { id: string; kind: 'source' | 'pilot' | 'expert' | 'internal'; ref: string; supports: string[] }
export interface Field { id: string; label: string; type: 'choice' | 'text'; options?: { value: string; label: string }[] }
export interface Band { min: number; max: number; label: string; message: string }
export interface Scoring {
  method: 'weighted_sum';
  construct_status: 'unvalidated' | 'pilot' | 'validated';
  questions: { id: string; weight: number; answers: Record<string, number> }[];
  bands: Band[];
  gold_set: { name: string; answers: Record<string, string>; expect_band: string }[];
}

/** The immutable substance of an offering: hashed into the Version. Terms and reach are NOT part of it. */
export interface Substance {
  offering_key: string;
  name: string;
  type: OfferingType;
  class: OfferingClass;
  summary: string;
  audience: string;
  provenance: { author: string; source: string; received_at: string; note?: string };
  claims: Claim[];
  evidence: EvidenceItem[];
  interface: { kind: 'form' | 'conversation'; fields: Field[] };
  scoring?: Scoring;
  delivery: { requires_founder: boolean; deliverer: string; sla_hours: number; steps: string[]; runbook_ref: string };
  /** The outcome contract. Checkpoints are days after acceptance (a number, or a list for staged follow-up). A baseline is required
   *  unless the version explicitly says it cannot be taken (then the case must record an explicit not_measured reason). */
  outcome: { definition: string; measure: string; measured_by: string; follow_up_days: number | number[]; baseline?: { required: boolean; method: string }; target?: string; unit?: string };
  legal: { regulated: boolean; privacy_notice_version: string; disclaimers: string[]; notes?: string };
  dependencies: string[];
  risks: string[];
}

export interface Terms {
  price_paise: number;
  currency: 'INR';
  capacity: number | null;
  refund_window_days: number;
  channel: string;
  payment_rails: string[];
}

export interface Reach {
  channels: { name: string; route: string; audience_estimate: number }[];
  first_people: string[];
}

export interface Manifest {
  manifest_version: 1;
  substance: Substance;
  terms: Terms;
  reach: Reach;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** Structural parse only. Quality, completeness and blockers are the readiness engine's job. */
export function parseManifest(raw: unknown): Manifest {
  const m = raw as Partial<Manifest> | null;
  const err = (msg: string): never => { throw new KernelError('manifest', `manifest invalid: ${msg}`, 400); };
  if (!m || typeof m !== 'object') return err('not an object');
  if (m.manifest_version !== 1) err('manifest_version must be 1');
  const s = m.substance as Substance | undefined;
  if (!s) return err('substance missing');
  if (!isStr(s.offering_key) || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(s.offering_key)) err('offering_key must be a lowercase slug');
  if (!isStr(s.name)) err('name required');
  if (s.type !== 'scored_diagnostic' && s.type !== 'human_engagement') err(`unsupported type '${String(s.type)}' (a new type is a build, see classifyBuildNeed)`);
  if (!['open', 'closed', 'regulated'].includes(s.class)) err('class must be open|closed|regulated');
  for (const k of ['claims', 'evidence', 'dependencies', 'risks'] as const) if (!Array.isArray(s[k])) err(`${k} must be an array`);
  if (!s.interface || !Array.isArray(s.interface.fields)) err('interface.fields required');
  if (!s.delivery || !s.outcome || !s.legal || !s.provenance) err('delivery, outcome, legal and provenance are required sections');
  else {
    const fu = Array.isArray(s.outcome.follow_up_days) ? s.outcome.follow_up_days : [s.outcome.follow_up_days];
    if (!fu.length || fu.length > 6 || fu.some((n) => !Number.isInteger(n) || n < 1 || n > 730)) err('outcome.follow_up_days must be 1-6 whole day counts between 1 and 730');
    else if (fu.some((n, i) => i > 0 && n <= fu[i - 1])) err('outcome.follow_up_days must be strictly increasing');
  }
  if (s.type === 'scored_diagnostic' && !s.scoring) err('scored_diagnostic requires scoring');
  const t = m.terms as Terms | undefined;
  if (!t || !Number.isInteger(t.price_paise) || t.price_paise < 0) err('terms.price_paise must be a non-negative integer');
  if (!t || !isStr(t.channel)) err('terms.channel required');
  if (!m.reach || !Array.isArray(m.reach.channels)) err('reach.channels required');
  return m as Manifest;
}

/** Honest "does this need a developer?" classification (§10). */
export function classifyBuildNeed(raw: unknown): { level: 'configuration' | 'composition' | 'new_primitive' | 'new_topology' | 'new_integration' | 'new_regulatory_regime'; reasons: string[] } {
  const m = raw as { substance?: { type?: string; class?: string; interface?: { kind?: string }; scoring?: { method?: string }; legal?: { regulated?: boolean } }; terms?: { payment_rails?: string[] } };
  const reasons: string[] = [];
  const s = m?.substance;
  if (s?.legal?.regulated || s?.class === 'regulated') return { level: 'new_regulatory_regime', reasons: ['regulated work needs specialist/legal architecture, not configuration'] };
  if (s?.type && !['scored_diagnostic', 'human_engagement'].includes(s.type)) reasons.push(`type '${s.type}' has no Day-0 template`);
  if (s?.scoring && s.scoring.method !== 'weighted_sum') reasons.push(`scoring method '${s.scoring.method}' is not a Day-0 primitive`);
  if (reasons.length) return { level: 'new_primitive', reasons };
  if (s?.interface?.kind && !['form', 'conversation'].includes(s.interface.kind)) return { level: 'new_topology', reasons: [`interface '${s.interface.kind}' is a new interaction pattern`] };
  const rails = m?.terms?.payment_rails ?? [];
  if (rails.some((r) => !['upi', 'bank_transfer', 'cash', 'manual'].includes(r))) return { level: 'new_integration', reasons: ['payment rail needs an integration beyond manual recording'] };
  return { level: 'configuration', reasons: ['expressible with existing templates: no developer required'] };
}
