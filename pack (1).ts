// The Activation Pack: the activation items required by Constitution v1.0 §5, machine-prepared, carrying NO authority.
// The pack is hashed WITHOUT timestamps so the Founder approves exactly what they reviewed (hash binding).
import type { Reach, Substance, Terms } from './manifest.ts';
import { allFindings, computeReadiness } from './readiness.ts';
import type { Readiness } from './readiness.ts';
import { canonical, sha256Hex } from '../util.ts';

export const PACK_CHOICES = ['approve_and_activate', 'return_for_correction', 'hold', 'reject_decline', 'research_first', 'build_capability_first', 'partner_refer'] as const;
export type PackChoice = (typeof PACK_CHOICES)[number];

export interface ActivationPack {
  pack_version: 1;
  fingerprint: string;
  items: {
    '1_offering_identity': { offering_key: string; name: string; type: string; class: string };
    '2_version_hash': { version_hash: string; version_status: string };
    '3_substance_provenance': Substance['provenance'];
    '4_content_completeness': Readiness['content'];
    '5_interface_readiness': Readiness['interface'];
    '6_operational_readiness': Readiness['operational'];
    '7_commercial_readiness': Readiness['commercial'];
    '8_evidence_readiness': Readiness['evidence'];
    '9_legal_regulatory_readiness': Readiness['legal'];
    '10_reach_readiness': Readiness['reach'];
    '11_terms': Terms;
    '12_channel': string;
    '13_dependencies': string[];
    '14_claims': { id: string; text: string; evidence_ids: string[]; backed: boolean }[];
    '15_outcome_definition': Substance['outcome'];
    '16_risks': string[];
    '17_missing_items': { id: string; severity: 'hard' | 'soft'; message: string }[];
    '18_proposed_authority_action': { proposal: PackChoice; reason: string; authority: false };
    '19_reversibility': { class: 'R2'; note: string };
    '20_authority_attention': { required: true; decider: 'founder'; estimated_minutes: number; cost_of_waiting: string };
  };
  tests: Readiness['tests'];
  overall_readiness: Readiness['overall'];
}

export async function buildPack(a: { fingerprint: string; version_hash: string; version_status: string; substance: Substance; terms: Terms; reach: Reach | null }): Promise<{ pack: ActivationPack; pack_hash: string; readiness: Readiness }> {
  const r = computeReadiness(a.substance, a.terms, a.reach);
  const findings = allFindings(r);
  const hard = findings.filter((x) => x.severity === 'hard');
  let proposal: PackChoice, reason: string;
  if (a.substance.class !== 'open' || a.substance.legal.regulated) { proposal = 'partner_refer'; reason = 'closed/regulated class cannot be activated through the catalogue path'; }
  else if (a.version_status !== 'validated') { proposal = 'return_for_correction'; reason = `version is '${a.version_status}', not validated`; }
  else if (hard.length) { proposal = 'return_for_correction'; reason = `${hard.length} hard blocker(s) must be fixed first`; }
  else if (r.overall === 'gaps') { proposal = 'approve_and_activate'; reason = 'no hard blockers; soft gaps must each be explicitly accepted or fixed'; }
  else { proposal = 'approve_and_activate'; reason = 'all seven readiness dimensions are ready'; }
  const evIds = new Set(a.substance.evidence.map((e) => e.id));
  const pack: ActivationPack = {
    pack_version: 1,
    fingerprint: a.fingerprint,
    items: {
      '1_offering_identity': { offering_key: a.substance.offering_key, name: a.substance.name, type: a.substance.type, class: a.substance.class },
      '2_version_hash': { version_hash: a.version_hash, version_status: a.version_status },
      '3_substance_provenance': a.substance.provenance,
      '4_content_completeness': r.content,
      '5_interface_readiness': r.interface,
      '6_operational_readiness': r.operational,
      '7_commercial_readiness': r.commercial,
      '8_evidence_readiness': r.evidence,
      '9_legal_regulatory_readiness': r.legal,
      '10_reach_readiness': r.reach,
      '11_terms': a.terms,
      '12_channel': a.terms.channel,
      '13_dependencies': a.substance.dependencies,
      '14_claims': a.substance.claims.map((c) => ({ ...c, backed: c.evidence_ids.some((id) => evIds.has(id)) })),
      '15_outcome_definition': a.substance.outcome,
      '16_risks': a.substance.risks,
      '17_missing_items': findings.map((x) => ({ id: x.id, severity: x.severity, message: x.message })),
      '18_proposed_authority_action': { proposal, reason, authority: false },
      '19_reversibility': { class: 'R2', note: 'Opening an offering to the public is hard to undo (customers, commitments). Pausing is cheap; reopening needs a decision.' },
      '20_authority_attention': { required: true, decider: 'founder', estimated_minutes: 10, cost_of_waiting: 'The offering stays unavailable; nobody is sold anything. Holding is always safe.' },
    },
    tests: r.tests,
    overall_readiness: r.overall,
  };
  return { pack, pack_hash: await sha256Hex(canonical(pack)), readiness: r };
}
