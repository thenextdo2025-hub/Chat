// Readiness: seven dimensions, Reach separate from Authority (Constitution v1.0 §5).
// Each finding is `hard` (nothing can accept it: legal/regulated, closed class, broken scoring, no terms) or `soft`
// (the Founder may explicitly accept it, by id, in the approval itself; nothing is accepted silently).
import type { Reach, Substance, Terms } from './manifest.ts';
import { checkScoringStructure, runGoldSet } from './scoring.ts';

export type Dimension = 'content' | 'interface' | 'operational' | 'commercial' | 'evidence' | 'legal' | 'reach';
export const DIMENSIONS: Dimension[] = ['content', 'interface', 'operational', 'commercial', 'evidence', 'legal', 'reach'];

export interface Finding { id: string; dimension: Dimension; severity: 'hard' | 'soft'; message: string }
export interface DimensionResult { status: 'ready' | 'gap' | 'blocked'; findings: Finding[] }
export type Readiness = Record<Dimension, DimensionResult> & { overall: 'ready' | 'gaps' | 'blocked'; tests: { gold_set: ReturnType<typeof runGoldSet> | null; scoring_problems: string[] } };

const f = (dimension: Dimension, key: string, severity: 'hard' | 'soft', message: string): Finding => ({ id: `${dimension}.${key}`, dimension, severity, message });

export function computeReadiness(s: Substance, t: Terms, reach: Reach | null): Readiness {
  const out: Record<Dimension, Finding[]> = { content: [], interface: [], operational: [], commercial: [], evidence: [], legal: [], reach: [] };
  const tests: Readiness['tests'] = { gold_set: null, scoring_problems: [] };

  // CONTENT
  if (s.summary.trim().length < 20) out.content.push(f('content', 'summary', 'hard', 'summary is missing or too thin to tell a person what this is'));
  if (!s.audience.trim()) out.content.push(f('content', 'audience', 'soft', 'no audience stated'));
  if (!s.claims.length) out.content.push(f('content', 'claims', 'soft', 'no claims declared (the offering promises nothing checkable)'));
  if (!s.provenance.author || !s.provenance.source) out.content.push(f('content', 'provenance', 'hard', 'substance provenance (author and source) is required'));
  if (!s.outcome.definition.trim() || !s.outcome.measure.trim() || !s.outcome.measured_by.trim()) out.content.push(f('content', 'outcome', 'hard', 'outcome definition, measure and independent measurer are required'));
  if (s.outcome.measured_by.trim() && s.outcome.measured_by === s.delivery.deliverer) out.content.push(f('content', 'outcome_independence', 'hard', 'outcome must be measured by someone other than the deliverer'));

  // INTERFACE
  if (!s.interface.fields.length) out.interface.push(f('interface', 'fields', 'hard', 'no fields or questions defined'));
  if (s.type === 'scored_diagnostic' && s.scoring) {
    const ids = new Set(s.interface.fields.map((x) => x.id));
    for (const q of s.scoring.questions) {
      const fld = s.interface.fields.find((x) => x.id === q.id);
      if (!fld) out.interface.push(f('interface', `field_${q.id}`, 'hard', `scored question ${q.id} has no matching field`));
      else if (fld.type !== 'choice' || Object.keys(q.answers).some((k) => !fld.options?.some((o) => o.value === k))) out.interface.push(f('interface', `options_${q.id}`, 'hard', `options of ${q.id} do not match its scoring answers`));
    }
    for (const id of ids) if (!s.scoring.questions.some((q) => q.id === id)) out.interface.push(f('interface', `unscored_${id}`, 'soft', `field ${id} is collected but not scored`));
    // TEST: structure + gold set
    tests.scoring_problems = checkScoringStructure(s.scoring);
    for (const p of tests.scoring_problems) out.content.push(f('content', 'scoring_structure', 'hard', `scoring: ${p}`));
    tests.gold_set = runGoldSet(s.scoring);
    if (!tests.gold_set.passed) out.content.push(f('content', 'gold_set', 'hard', 'gold set missing, failing or non-deterministic'));
  }

  // OPERATIONAL
  if (!s.delivery.deliverer.trim()) out.operational.push(f('operational', 'deliverer', 'hard', 'no named deliverer'));
  if (!(s.delivery.sla_hours > 0)) out.operational.push(f('operational', 'sla', 'hard', 'no delivery SLA'));
  if (!s.delivery.runbook_ref.trim()) out.operational.push(f('operational', 'runbook', 'soft', 'no runbook reference'));
  if (s.delivery.requires_founder) out.operational.push(f('operational', 'founder_dependency', 'soft', 'delivery requires the Founder: unavailable (waitlist) whenever the Founder is marked covered/absent'));
  for (const d of s.dependencies) out.operational.push(f('operational', `dep_${d}`, 'soft', `declared dependency: ${d}`));

  // COMMERCIAL
  if (!Number.isInteger(t.price_paise) || t.price_paise < 0) out.commercial.push(f('commercial', 'price', 'hard', 'invalid price'));
  if (!(t.refund_window_days >= 0)) out.commercial.push(f('commercial', 'refund_window', 'hard', 'refund window required'));
  if (t.price_paise > 0 && !t.payment_rails.length) out.commercial.push(f('commercial', 'rails', 'hard', 'priced offering has no payment rail'));
  if (t.capacity == null) out.commercial.push(f('commercial', 'capacity', 'soft', 'no capacity limit set'));

  // EVIDENCE (claims require evidence: §8)
  const evIds = new Set(s.evidence.map((e) => e.id));
  for (const c of s.claims) {
    const backed = c.evidence_ids.filter((id) => evIds.has(id) && s.evidence.find((e) => e.id === id)!.supports.includes(c.id));
    if (!backed.length) out.evidence.push(f('evidence', `claim_${c.id}`, 'hard', `claim ${c.id} has no supporting evidence; it cannot be shown to customers`));
  }
  if (s.type === 'scored_diagnostic' && s.scoring && s.scoring.construct_status !== 'validated') {
    out.evidence.push(f('evidence', 'construct', 'soft', `scoring construct is '${s.scoring.construct_status}': results must be presented as indicative, not validated`));
  }

  // LEGAL / REGULATORY (§5: technically ready is not permission)
  if (s.class !== 'open') out.legal.push(f('legal', 'class', 'hard', `class '${s.class}' cannot be activated through the catalogue path`));
  if (s.legal.regulated) out.legal.push(f('legal', 'regulated', 'hard', 'regulated work needs explicit specialist review and a regulated.accept decision; it cannot be activated merely because it is technically ready'));
  if (!s.legal.privacy_notice_version.trim()) out.legal.push(f('legal', 'privacy_notice', 'hard', 'no privacy notice version bound to this offering'));
  if (!s.legal.disclaimers.length) out.legal.push(f('legal', 'disclaimers', 'soft', 'no disclaimers stated'));

  // REACH: can this actually reach anyone? Distinct from whether it MAY be offered (authority).
  if (!reach || !reach.channels.length) out.reach.push(f('reach', 'channels', 'soft', 'no reach assessment: nobody has been identified who would be offered this'));
  else {
    if (!reach.channels.some((c) => c.name === t.channel)) out.reach.push(f('reach', 'channel_match', 'soft', `activation channel '${t.channel}' is not in the reach assessment`));
    if (!reach.first_people.length) out.reach.push(f('reach', 'first_people', 'soft', 'no named first people to offer it to'));
    if (reach.channels.every((c) => !(c.audience_estimate > 0))) out.reach.push(f('reach', 'audience', 'soft', 'audience estimate is zero for every channel'));
  }

  const dims = {} as Record<Dimension, DimensionResult>;
  for (const d of DIMENSIONS) dims[d] = { status: out[d].some((x) => x.severity === 'hard') ? 'blocked' : out[d].length ? 'gap' : 'ready', findings: out[d] };
  const statuses = DIMENSIONS.map((d) => dims[d].status);
  const overall = statuses.includes('blocked') ? 'blocked' : statuses.includes('gap') ? 'gaps' : 'ready';
  return { ...dims, overall, tests };
}

export function allFindings(r: Readiness): Finding[] {
  return DIMENSIONS.flatMap((d) => r[d].findings);
}
