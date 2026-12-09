// Public Doors Worker. What a person can see and do. It can RECEIVE and REQUEST; it cannot commit Archeana.
import { body, buildCtx, caseToken, checkCaseToken, json, route } from './common.ts';
import type { Env, Route } from './common.ts';
import { getCase, interpretCase, receiveCase, recordDelivery, requestOffering } from '../kernel/cases.ts';
import { availability } from '../kernel/availability.ts';
import { customerVisibleClaims } from '../kernel/claims.ts';
import { recordConsent } from '../kernel/consent.ts';
import { score } from '../offering/scoring.ts';
import type { Scoring, Substance, Terms } from '../offering/manifest.ts';
import { KernelError } from '../util.ts';
import type { Ctx } from '../kernel/types.ts';

const party = { kind: 'party', id: 'public' } as const;
const NOTICE = 'notice-v1';

async function openOfferings(ctx: Ctx) {
  const rows = await ctx.db.all<{ fingerprint: string; version_hash: string; terms_id: string }>("select fingerprint, version_hash, terms_id from offering where record_type = 'activation' and status = 'open'");
  const visible = new Set(await customerVisibleClaims(ctx));
  const out = [];
  for (const r of rows) {
    const av = await availability(ctx, r.fingerprint);
    const s = JSON.parse(av.version!.body_json) as Substance;
    const t = JSON.parse(av.terms!.body_json) as Terms;
    out.push({
      fingerprint: r.fingerprint, name: s.name, summary: s.summary, price_paise: t.price_paise, available: av.available, unavailable_reason: av.reason,
      // Customer copy shows ONLY claims the Founder has published and that are not under review.
      claims: s.claims.filter((c) => visible.has(c.id)).map((c) => c.text),
      fields: s.interface.fields, disclaimers: s.legal.disclaimers, privacy_notice: s.legal.privacy_notice_version,
    });
  }
  return out;
}

export const routes = (env: Env): Route[] => [
  { method: 'GET', pattern: /^\/api\/offerings$/, handler: async () => json({ offerings: await openOfferings(await buildCtx(env)) }) },
  {
    method: 'POST', pattern: /^\/api\/situations$/, handler: async (req) => {
      const ctx = await buildCtx(env);
      const b = await body<{ text: string; email: string; name?: string; consent_service?: boolean; source?: { campaign?: string; entry_surface?: string; referrer_case?: string; partner?: string } }>(req);
      if (b.consent_service !== true) throw new KernelError('consent', 'consent to be contacted about this request (purpose: service) is required', 400);
      const c = await receiveCase(ctx, { text: b.text, email: b.email, name: b.name, door: 'public', actor: party, source: { channel: 'public', campaign: b.source?.campaign, entry_surface: b.source?.entry_surface, referrer_case: b.source?.referrer_case, partner: b.source?.partner } });
      await recordConsent(ctx, { party_id: c.party_id!, purpose: 'service', action: 'grant', source: 'public_door', notice_version: NOTICE, actor: party });
      const tri = await interpretCase(ctx, c.id);
      const labels = tri.tags.filter((t) => !ctx.vocabulary.regulated_tags.includes(t)).map((t) => ctx.vocabulary.tags[t]?.label ?? t);
      const offers = tri.regulated ? [] : (await openOfferings(ctx)).filter((o) => o.available).map((o) => o.name);
      // A template read-back, not a promise: it says what was heard, what exists, and invites correction.
      const read_back = {
        heard: tri.regulated ? 'This sounds like it may need regulated professional advice, which is outside what we can provide.' : labels.length ? `It sounds like this is about: ${labels.join(', ')}.` : 'We could not match this to a topic we know yet; a person will read it.',
        possible_next_steps: offers, correction: 'If we have misunderstood, just reply and tell us. Nothing is agreed until Archeana accepts it.',
      };
      return json({ case_id: c.id, token: await caseToken(ctx, c.id), regulated: tri.regulated, read_back, note: tri.regulated ? 'This looks like something we cannot take on. A person will reply honestly.' : 'Received. A person will reply within one working day.' }, 201);
    },
  },
  {
    method: 'POST', pattern: /^\/api\/situations\/([^/]+)\/request$/, handler: async (req, m) => {
      const ctx = await buildCtx(env);
      const b = await body<{ fingerprint: string; token: string }>(req);
      await checkCaseToken(ctx, m[1], b.token);
      await requestOffering(ctx, m[1], b.fingerprint, party);
      return json({ ok: true, next: 'Archeana has not accepted this yet. Payment (if any) and acceptance are separate steps.' });
    },
  },
  {
    method: 'GET', pattern: /^\/api\/cases\/([^/]+)$/, handler: async (req, m, url) => {
      const ctx = await buildCtx(env);
      await checkCaseToken(ctx, m[1], url.searchParams.get('token'));
      const c = await getCase(ctx, m[1]);
      const delivered = await ctx.db.all<{ kind: string; ts: string; payload_json: string }>("select kind, ts, payload_json from event where case_id = ? and kind in ('case.delivered','case.delivery_step','message.queued') order by seq", [m[1]]);
      return json({ case_id: c.id, stage: c.stage, accepted: !!c.accepted_decision_id, updates: delivered.map((d) => ({ at: d.ts, kind: d.kind })) });
    },
  },
  {
    // Scored diagnostic delivery goes through the Case: accepted + free + scored_diagnostic only.
    method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/diagnostic$/, handler: async (req, m) => {
      const ctx = await buildCtx(env);
      const b = await body<{ token: string; answers: Record<string, string> }>(req);
      await checkCaseToken(ctx, m[1], b.token);
      const c = await getCase(ctx, m[1]);
      if (!c.accepted_decision_id || !c.offering_version) throw new KernelError('lifecycle', 'this request has not been accepted yet', 409);
      const v = await ctx.db.first<{ body_json: string }>("select body_json from offering where record_type = 'version' and version_hash = ?", [c.offering_version]);
      const s = JSON.parse(v!.body_json) as Substance;
      if (s.type !== 'scored_diagnostic' || !s.scoring) throw new KernelError('invalid', 'this offering is not a scored diagnostic', 400);
      if (c.stage === 'delivered' || c.stage === 'closed') throw new KernelError('lifecycle', 'this diagnostic has already been scored', 409);
      if (JSON.stringify(b.answers ?? {}).length > 8000) throw new KernelError('invalid', 'answers are too large', 413);
      const r = score(s.scoring as Scoring, b.answers);
      await recordDelivery(ctx, { case_id: m[1], actor: { kind: 'system', id: 'scoring' }, summary: `scored: ${r.band}`, content: JSON.stringify({ answers: b.answers, result: r }), final: true });
      const framing = s.scoring.construct_status === 'validated' ? '' : 'Indicative only: this is not a validated measure.';
      return json({ band: r.band, message: r.message, total: r.total, max: r.max, caveat: framing });
    },
  },
];

export default {
  async fetch(req: Request, env: Env): Promise<Response> { return route(req, routes(env)); },
} satisfies ExportedHandler<Env>;
