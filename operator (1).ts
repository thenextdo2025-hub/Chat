// Operator Worker. Founder + operator surface and the single scheduled job.
// Identity comes from the bearer token; AUTHORITY comes from the kernel (decide + triggers), never from a route.
import { body, buildCtx, enabledPurposes, json, route } from './common.ts';
import type { Env, Route } from './common.ts';
import type { Actor, Ctx } from '../kernel/types.ts';
import { acceptCase, closeCase, declineCase, getCase, interpretCase, caseText, openCommitments, recordDelivery, reviewCase } from '../kernel/cases.ts';
import { recordCharge, issueRefund, confirmPayment } from '../kernel/ledger.ts';
import { partyDataMap, recordConsent, runPartyWithdrawal } from '../kernel/consent.ts';
import { useCaseContent } from '../kernel/use.ts';
import { genesisEnvironment } from '../kernel/environment.ts';
import { accessConfigured, PERSON_ID } from './access.ts';
import { whoami } from './identity.ts';
import type { Deps } from './identity.ts';
import { genesis } from '../kernel/genesis.ts';
import { recordBaseline, recordOutcome } from '../kernel/outcome.ts';
import { commitFounderRulesAdoption, haltSystem, resumeSystem, rulesAdopted, rulesExpired, setCovered, systemState } from '../kernel/authority.ts';
import { assessReach, injectManifest, prepareActivationPack, validateVersion } from '../offering/injection.ts';
import { closeActivation, decidePack, pauseActivation, resumeActivation } from '../offering/activation.ts';
import type { PackDecisionInput } from '../offering/activation.ts';
import { addEvidence, publishClaim, registerClaim, suspendClaim } from '../kernel/claims.ts';
import { measureLearning, prepareWeeklyReview, recordLearning, weeklyReport } from '../kernel/weekly.ts';
import { erasedSince, exportAll } from '../kernel/backup.ts';
import { verifyAllChains } from '../kernel/events.ts';
import { runScheduled } from '../kernel/scheduled.ts';
import { KernelError, safeEqual } from '../util.ts';

export { PERSON_ID };
export type { Deps };
type B = Record<string, unknown>;
type A = { req: Request; m: RegExpMatchArray; ctx: Ctx; actor: Actor; url: URL };
/** Identity is established BEFORE any database access, so an unauthenticated caller learns nothing about the system. */
const authed = (env: Env, deps: Deps, fn: (a: A) => Promise<unknown>, status = 200, opts: { allowUngenesised?: boolean } = {}) =>
  async (req: Request, m: RegExpMatchArray, url: URL) => {
    const actor = await whoami(req, env, deps);
    return json(await fn({ req, m, ctx: await buildCtx(env, deps.now, opts), actor, url }), status);
  };

export const routes = (env: Env, deps: Deps = {}): Route[] => [
  { method: 'POST', pattern: /^\/api\/genesis$/, handler: authed(env, deps, async ({ req, ctx, actor }) => {
    if (actor.kind !== 'founder') throw new KernelError('authority', 'only the Founder creates the genesis event', 403);
    // M2: the genesis route cannot mislabel a database. The Founder must name the environment they intend, and it must equal this Worker's.
    const b = await body<B>(req).catch(() => ({} as B));
    if (b.confirm_environment !== ctx.environment) throw new KernelError('environment', `genesis requires confirm_environment: "${ctx.environment}" (the environment this Worker is deployed as); the label becomes permanent`, 409);
    const g = await genesis(ctx, actor.id);
    return { ok: true, genesis_event: g.hash, environment: ctx.environment };
  }, 200, { allowUngenesised: true }) },
  { method: 'GET', pattern: /^\/api\/whoami$/, handler: authed(env, deps, async ({ actor }) => ({ actor: { kind: actor.kind, id: actor.id }, via: accessConfigured(env) ? 'cloudflare-access' : 'fixed-id', email: accessConfigured(env) ? (actor as { email?: string }).email : undefined }), 200, { allowUngenesised: true }) },
  { method: 'GET', pattern: /^\/api\/status$/, handler: authed(env, deps, async ({ ctx }) => ({ environment: ctx.environment, genesis_environment: await genesisEnvironment(ctx.db), rules_hash: ctx.rulesHash, rules_adopted: await rulesAdopted(ctx), rules_expired: rulesExpired(ctx), ...(await systemState(ctx)), chains: await verifyAllChains(ctx.db), open_commitments: (await openCommitments(ctx)).length }), 200, { allowUngenesised: true }) },
  { method: 'GET', pattern: /^\/api\/inbox$/, handler: authed(env, deps, async ({ ctx }) => ({ cases: await ctx.db.all("select id, stage, kind, tags_json, created_at, offering_version from situation_case where stage not in ('closed','declined','referred') order by created_at") })) },
  { method: 'GET', pattern: /^\/api\/cases\/([^/]+)$/, handler: authed(env, deps, async ({ ctx, m }) => ({ case: await getCase(ctx, m[1]), text: await caseText(ctx, m[1]), events: await ctx.db.all('select seq, ts, kind, actor_kind, minutes, payload_json from event where case_id = ? order by seq', [m[1]]) })) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/interpret$/, handler: authed(env, deps, async ({ ctx, m, actor }) => interpretCase(ctx, m[1], actor)) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/review$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await reviewCase(ctx, m[1], actor, String(b.note ?? ''), b.minutes as number | undefined); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/accept$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); return acceptCase(ctx, { case_id: m[1], fingerprint: String(b.fingerprint), actor, minutes: b.minutes as number | undefined, rationale: b.rationale as string | undefined, waive_payment_reason: b.waive_payment_reason as string | undefined }); }) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/decline$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await declineCase(ctx, { case_id: m[1], actor, reason: String(b.reason ?? ''), reason_code: String(b.reason_code ?? ''), refer_to: b.refer_to as string | undefined, minutes: b.minutes as number | undefined }); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/deliver$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await recordDelivery(ctx, { case_id: m[1], actor, summary: String(b.summary ?? ''), content: b.content as string | undefined, minutes: b.minutes as number | undefined, final: b.final === true }); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/outcome$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await recordOutcome(ctx, { case_id: m[1], actor, result: b.result as never, source: b.source as never, note: b.note as string | undefined, minutes: b.minutes as number | undefined, actual: b.actual as string | number | undefined, evidence_level: b.evidence_level as never, checkpoint: b.checkpoint as number | undefined, attribution: b.attribution as string | undefined }); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/baseline$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await recordBaseline(ctx, { case_id: m[1], actor, baseline: b.baseline as string | number | undefined, method: b.method as string | undefined, not_measured_reason: b.not_measured_reason as string | undefined, minutes: b.minutes as number | undefined }); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/close$/, handler: authed(env, deps, async ({ ctx, m, actor }) => { await closeCase(ctx, m[1], actor); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/payments$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); const row = await recordCharge(ctx, { rail: String(b.rail), pay_ref: String(b.pay_ref), amount_paise: Number(b.amount_paise), status: b.status as never, case_id: b.case_id as string | undefined, party_id: b.party_id as string | undefined, activation_id: b.activation_id as string | undefined, offering_version: b.offering_version as string | undefined, terms_id: b.terms_id as string | undefined, note: b.note as string | undefined, statement_ref: b.statement_ref as string | undefined, recorded_by: actor }); return { ...row, trusted: row.status === 'received' && !!row.decision_id, ...(b.status === 'received' && row.status !== 'received' ? { recorded_as: 'claimed_receipt', note_to_caller: 'Not trusted. The Founder must confirm it against the actual statement (POST /api/payments/confirm) before it counts toward acceptance.' } : {}) }; }, 201) },
  { method: 'POST', pattern: /^\/api\/payments\/confirm$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); const row = await confirmPayment(ctx, { rail: String(b.rail), pay_ref: String(b.pay_ref), statement_ref: String(b.statement_ref ?? ''), statement_amount_paise: Number(b.statement_amount_paise), actor, case_id: b.case_id as string | undefined, party_id: b.party_id as string | undefined, note: b.note as string | undefined, minutes: b.minutes as number | undefined }); return { ...row, trusted: true }; }, 201) },
  { method: 'POST', pattern: /^\/api\/refunds$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); return issueRefund(ctx, { rail: String(b.rail), original_pay_ref: String(b.original_pay_ref), refund_ref: String(b.refund_ref), amount_paise: Number(b.amount_paise), rationale: String(b.rationale ?? ''), reason_code: String(b.reason_code ?? ''), minutes: b.minutes as number | undefined, actor }); }, 201) },
  // Consent, withdrawal and erasure (M4). Founder-only. Grants/uses are limited to ENABLED_PURPOSES (Gate 1: service only in production).
  { method: 'GET', pattern: /^\/api\/parties\/([^/]+)\/data-map$/, handler: authed(env, deps, async ({ ctx, m, actor }) => { if (actor.kind !== 'founder') throw new KernelError('authority', 'the data map is Founder-only', 403); return partyDataMap(ctx, m[1]); }) },
  { method: 'POST', pattern: /^\/api\/parties\/([^/]+)\/consent$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => {
    if (actor.kind !== 'founder') throw new KernelError('authority', 'consent is recorded by the Founder from the person\'s own instruction', 403);
    const b = await body<B>(req); const purpose = String(b.purpose); const action = String(b.action);
    if (action !== 'grant' && action !== 'withdraw') throw new KernelError('invalid', 'action must be grant or withdraw', 400);
    if (action === 'grant' && !enabledPurposes(env).includes(purpose)) throw new KernelError('purpose', `purpose '${purpose}' is not enabled on this deployment (Gate 1 is service-only)`, 403);
    const exists = await ctx.db.first('select 1 x from party where id = ?', [m[1]]);
    if (!exists) throw new KernelError('not_found', 'no such party', 404);
    const id = await recordConsent(ctx, { party_id: m[1], purpose: purpose as never, action, scope: b.scope as string | undefined, source: String(b.source ?? 'founder_recorded'), notice_version: String(b.notice_version ?? 'notice-v1'), expires_at: b.expires_at as string | undefined, actor });
    return { consent_id: id };
  }, 201) },
  { method: 'POST', pattern: /^\/api\/cases\/([^/]+)\/use$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => {
    if (actor.kind !== 'founder') throw new KernelError('authority', 'non-service use of case content is Founder-only at Gate 1', 403);
    const b = await body<B>(req); const purpose = String(b.purpose);
    if (purpose === 'service' || !enabledPurposes(env).includes(purpose)) throw new KernelError('purpose', `purpose '${purpose}' is not enabled on this deployment`, 403);
    const content = await useCaseContent(ctx, { case_id: m[1], purpose: purpose as never, actor, reason: String(b.reason ?? '') });
    return { used: true, content_chars: content?.length ?? 0 };
  }) },
  { method: 'POST', pattern: /^\/api\/parties\/([^/]+)\/withdraw-erase$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); return runPartyWithdrawal(ctx, { party_id: m[1], actor, rationale: String(b.rationale ?? ''), purposes: b.purposes as never, erase: b.erase === true, refresh_exports: b.refresh_exports === true }); }) },
  { method: 'GET', pattern: /^\/api\/erased-since$/, handler: authed(env, deps, async ({ ctx, actor, url }) => { if (actor.kind !== 'founder') throw new KernelError('authority', 'Founder-only', 403); const at = url.searchParams.get('exported_at'); if (!at) throw new KernelError('invalid', 'exported_at (the export manifest created_at) is required', 400); return { exported_at: at, erased_keys: await erasedSince(ctx.db, at) }; }) },
  // Offering injection: preparation only. Nothing here activates anything.
  { method: 'POST', pattern: /^\/api\/offerings\/inject$/, handler: authed(env, deps, async ({ req, ctx, actor }) => injectManifest(ctx, await req.json(), actor), 201) },
  { method: 'POST', pattern: /^\/api\/offerings\/validate$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); const r = await validateVersion(ctx, String(b.version_hash), actor); return { validated: r.validated, blockers: r.blockers, overall: r.readiness.overall }; }) },
  { method: 'POST', pattern: /^\/api\/offerings\/reach$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); await assessReach(ctx, String(b.fingerprint), b.reach as never, actor); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/offerings\/pack$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); const p = await prepareActivationPack(ctx, String(b.version_hash), String(b.terms_id), actor); return { pack_hash: p.pack_hash, pack: p.pack }; }) },
  { method: 'POST', pattern: /^\/api\/offerings\/decide$/, handler: authed(env, deps, async ({ req, ctx, actor }) => decidePack(ctx, { ...(await body<Omit<PackDecisionInput, 'actor'>>(req)), actor })) },
  { method: 'POST', pattern: /^\/api\/activations\/([^/]+)\/pause$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); return { decision_id: await pauseActivation(ctx, { fingerprint: m[1], actor, trigger: String(b.trigger ?? ''), reason_code: String(b.reason_code ?? ''), minutes: b.minutes as number | undefined }) }; }) },
  { method: 'POST', pattern: /^\/api\/activations\/([^/]+)\/resume$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); return { decision_id: await resumeActivation(ctx, { fingerprint: m[1], actor, rationale: String(b.rationale ?? ''), trigger_cleared: b.trigger_cleared === true, minutes: b.minutes as number | undefined }) }; }) },
  { method: 'POST', pattern: /^\/api\/activations\/([^/]+)\/close$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); return { decision_id: await closeActivation(ctx, { fingerprint: m[1], actor, rationale: String(b.rationale ?? ''), minutes: b.minutes as number | undefined }) }; }) },
  // Authority and system state
  { method: 'POST', pattern: /^\/api\/rules\/adopt$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); if (b.rules_hash !== ctx.rulesHash) throw new KernelError('stale', 'the rules hash you reviewed is not the deployed document', 409, { deployed: ctx.rulesHash }); return commitFounderRulesAdoption(ctx, actor, String(b.rationale ?? '')); }) },
  { method: 'POST', pattern: /^\/api\/system\/halt$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); return haltSystem(ctx, actor, String(b.reason ?? ''), String(b.reason_code ?? '')); }) },
  { method: 'POST', pattern: /^\/api\/system\/resume$/, handler: authed(env, deps, async ({ req, ctx, actor }) => resumeSystem(ctx, actor, String((await body<B>(req)).rationale ?? ''))) },
  { method: 'POST', pattern: /^\/api\/system\/covered$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); return setCovered(ctx, actor, b.covered === true, String(b.reason ?? '')); }) },
  // Claims
  { method: 'POST', pattern: /^\/api\/claims$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); await registerClaim(ctx, { claim_id: String(b.claim_id), text: String(b.text), scope: String(b.scope ?? ''), version: b.version as number | undefined, restrictions: b.restrictions as string[] | undefined, actor }); return { ok: true }; }, 201) },
  { method: 'POST', pattern: /^\/api\/claims\/([^/]+)\/evidence$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await addEvidence(ctx, { claim_id: m[1], evidence_id: String(b.evidence_id), kind: String(b.kind), ref: String(b.ref), direction: b.direction as never, grade: b.grade as never, sha256: b.sha256 as string | undefined, source_cases: b.source_cases as string[] | undefined, actor }); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/claims\/([^/]+)\/publish$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await publishClaim(ctx, { claim_id: m[1], actor, rationale: String(b.rationale ?? ''), minutes: b.minutes as number | undefined }); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/claims\/([^/]+)\/suspend$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await suspendClaim(ctx, { claim_id: m[1], actor, reason: String(b.reason ?? '') }); return { ok: true }; }) },
  // Learning, export, assurance
  { method: 'GET', pattern: /^\/api\/weekly$/, handler: authed(env, deps, async ({ ctx }) => weeklyReport(ctx)) },
  { method: 'POST', pattern: /^\/api\/weekly\/prepare$/, handler: authed(env, deps, async ({ ctx }) => prepareWeeklyReview(ctx)) },
  { method: 'POST', pattern: /^\/api\/learning$/, handler: authed(env, deps, async ({ req, ctx, actor }) => { const b = await body<B>(req); return { decision_id: await recordLearning(ctx, { actor, finding: String(b.finding), change: b.change as string | undefined, rationale: String(b.rationale ?? ''), minutes: b.minutes as number | undefined, expected_effect: b.expected_effect as string | undefined, measurement_date: b.measurement_date as string | undefined, evidence_refs: b.evidence_refs as string[] | undefined, from_proposal: b.from_proposal as number | undefined }) }; }) },
  { method: 'POST', pattern: /^\/api\/learning\/([^/]+)\/measure$/, handler: authed(env, deps, async ({ req, ctx, m, actor }) => { const b = await body<B>(req); await measureLearning(ctx, { learning_id: m[1], actor, result: b.result as never, evidence_refs: b.evidence_refs as string[] | undefined, note: b.note as string | undefined }); return { ok: true }; }) },
  { method: 'POST', pattern: /^\/api\/export$/, handler: authed(env, deps, async ({ ctx, actor }) => { if (actor.kind !== 'founder') throw new KernelError('authority', 'export includes personal data and is founder-only', 403); return exportAll(ctx.db, ctx.artifacts, { now: ctx.now(), vault: ctx.vault, vaultTarget: ctx.vault }); }) },
  { method: 'GET', pattern: /^\/api\/verify$/, handler: authed(env, deps, async ({ ctx }) => verifyAllChains(ctx.db)) },
];

export default {
  async fetch(req: Request, env: Env): Promise<Response> { return route(req, routes(env)); },
  // The ONE scheduled job. Cron is configured in wrangler.operator.toml.
  async scheduled(_c: ScheduledController, env: Env): Promise<void> {
    const ctx = await buildCtx(env, undefined, { allowUngenesised: true });
    if (!(await genesisEnvironment(ctx.db))) { console.log('scheduled: database not genesised; nothing to do'); return; }
    const r = await runScheduled(ctx);
    console.log('scheduled', JSON.stringify(r));
  },
} satisfies ExportedHandler<Env>;
