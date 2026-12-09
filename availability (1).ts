// Derived availability (Constitution: availability is computed, never hand-set; Founder absence is a state, not a promise).
// An activation is "available" only if EVERY gate holds right now. Any failing gate yields a reason, never a silent accept.
import type { Ctx } from './types.ts';
import { systemState } from './authority.ts';

export interface OfferingRow {
  id: string; record_type: string; offering_key: string; type: string | null; parent_id: string | null; version_hash: string | null;
  terms_id: string | null; channel: string | null; fingerprint: string | null; status: string; body_json: string; body_hash: string;
  decision_id: string | null; created_at: string; updated_at: string;
}

export interface Availability {
  available: boolean;
  /** machine-readable reason when unavailable */
  reason: null | 'no_such_activation' | 'activation_not_open' | 'version_not_valid' | 'system_halted' | 'founder_covered_waitlist' | 'capacity_full' | 'rules_not_adopted';
  activation?: OfferingRow;
  version?: OfferingRow;
  terms?: OfferingRow;
  price_paise?: number;
  requires_founder?: boolean;
}

export async function activationByFingerprint(ctx: Ctx, fingerprint: string): Promise<OfferingRow | null> {
  return ctx.db.first<OfferingRow>("select * from offering where record_type = 'activation' and fingerprint = ?", [fingerprint]);
}

export async function availability(ctx: Ctx, fingerprint: string): Promise<Availability> {
  const activation = await activationByFingerprint(ctx, fingerprint);
  if (!activation) return { available: false, reason: 'no_such_activation' };
  const version = await ctx.db.first<OfferingRow>("select * from offering where record_type = 'version' and version_hash = ?", [activation.version_hash]);
  const terms = await ctx.db.first<OfferingRow>("select * from offering where record_type = 'terms' and id = ?", [activation.terms_id]);
  const base = { activation, version: version ?? undefined, terms: terms ?? undefined };
  if (activation.status !== 'open') return { available: false, reason: 'activation_not_open', ...base };
  if (!version || version.status !== 'validated') return { available: false, reason: 'version_not_valid', ...base };
  const vbody = JSON.parse(version.body_json) as { delivery?: { requires_founder?: boolean } };
  const tbody = JSON.parse(terms?.body_json ?? '{}') as { price_paise?: number; capacity?: number | null };
  const requires_founder = !!vbody.delivery?.requires_founder;
  const info = { ...base, price_paise: tbody.price_paise ?? 0, requires_founder };
  const st = await systemState(ctx);
  if (st.halted) return { available: false, reason: 'system_halted', ...info };
  if (st.covered && requires_founder) return { available: false, reason: 'founder_covered_waitlist', ...info };
  if (tbody.capacity != null) {
    const n = await ctx.db.first<{ c: number }>("select count(*) c from situation_case where activation_id = ? and stage in ('accepted','in_delivery')", [activation.id]);
    if ((n?.c ?? 0) >= tbody.capacity) return { available: false, reason: 'capacity_full', ...info };
  }
  return { available: true, reason: null, ...info };
}
