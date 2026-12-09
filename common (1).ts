// Shared Worker plumbing. Routes carry NO authority logic: every commitment goes through kernel `decide`,
// so a route cannot widen authority even if it is wrong (§4).
import { d1Db } from '../db/repository.ts';
import { kvStore } from '../db/kv.ts';
import type { Ctx, Environment, ReasonsDoc, RulesDoc, VocabularyDoc } from '../kernel/types.ts';
import { makeCtx } from '../kernel/context.ts';
import { assertEnvironmentBound } from '../kernel/environment.ts';
import { canonical, hmacHex, KernelError, safeEqual, sha256Hex } from '../util.ts';
import rulesJson from '../../rules/standing-rules.json' with { type: 'json' };
import vocabJson from '../../rules/vocabulary.json' with { type: 'json' };
import reasonsJson from '../../rules/reasons.json' with { type: 'json' };

export interface Env {
  DB: D1Database;
  /** Workers KV namespace: personal content ONLY. Mutable, deletable, never an authority. */
  VAULT: KVNamespace;
  /** Workers KV namespace: export/restore and archive artifacts ONLY. */
  ARTIFACTS: KVNamespace;
  PEPPER: string;
  LINK_SECRET: string;
  FOUNDER_TOKEN: string;
  OPERATOR_TOKEN: string;
  /** Person ids bound to the two tokens (person:<handle>). A role word is refused. */
  FOUNDER_ID: string;
  OPERATOR_ID: string;
  /** production | rehearsal | test: must equal the genesis environment of the database. */
  ENVIRONMENT: string;
  /** M5: Cloudflare Access identity. REQUIRED when ENVIRONMENT is production. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  PERSON_MAP?: string;
  /** Gate 1 is service-only. Comma list of consent purposes this deployment may grant/use. Production accepts only 'service'. */
  ENABLED_PURPOSES?: string;
}

export function enabledPurposes(env: Env): string[] {
  const all = ['service', 'commercial_aggregate', 'research', 'publication'];
  const list = (env.ENABLED_PURPOSES ?? 'service').split(',').map((x) => x.trim()).filter(Boolean);
  if (!list.length || list.some((x) => !all.includes(x))) throw new KernelError('config', `ENABLED_PURPOSES must be a comma list of: ${all.join(', ')}`, 500);
  if (env.ENVIRONMENT === 'production' && list.some((x) => x !== 'service')) throw new KernelError('config', 'Gate 1: production is service-only; research, aggregate and publication purposes cannot be enabled before Gate 2', 500);
  return list;
}

export async function buildCtx(env: Env, now: () => Date = () => new Date(), opts: { allowUngenesised?: boolean } = {}): Promise<Ctx> {
  if (!['production', 'rehearsal', 'test'].includes(env.ENVIRONMENT)) throw new KernelError('config', 'ENVIRONMENT must be production, rehearsal or test', 500);
  const ctx = await makeCtx({
    db: d1Db(env.DB), vault: kvStore(env.VAULT), artifacts: kvStore(env.ARTIFACTS), now,
    rules: rulesJson as unknown as RulesDoc, vocabulary: vocabJson as unknown as VocabularyDoc, reasons: reasonsJson as unknown as ReasonsDoc,
    environment: env.ENVIRONMENT as Environment, secrets: { pepper: env.PEPPER, linkSecret: env.LINK_SECRET },
  });
  // M2: refuse to run against a database whose genesis environment differs from this Worker's ENVIRONMENT.
  await assertEnvironmentBound(ctx.db, ctx.environment, opts);
  return ctx;
}

export const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  try { return (await req.json()) as T; } catch { throw new KernelError('invalid', 'a JSON body is required', 400); }
}

export type Handler = (req: Request, m: RegExpMatchArray, url: URL) => Promise<Response>;
export interface Route { method: string; pattern: RegExp; handler: Handler }

export async function route(req: Request, routes: Route[]): Promise<Response> {
  const url = new URL(req.url);
  try {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.pattern);
      if (m) return await r.handler(req, m, url);
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    if (e instanceof KernelError) return json({ error: e.code, message: e.message, detail: e.detail }, e.status);
    const msg = String((e as Error)?.message ?? e);
    // Trigger aborts from the data layer surface as typed refusals, never as 500s that look like bugs.
    if (/authority|lifecycle|immutable|append_only|readiness|attribution|terms|refund/.test(msg)) return json({ error: 'refused', message: msg }, 409);
    console.error('unhandled', msg);
    return json({ error: 'internal' }, 500);
  }
}

export const caseToken = (ctx: Ctx, caseId: string) => hmacHex(ctx.secrets.linkSecret, 'case:' + caseId);
export async function checkCaseToken(ctx: Ctx, caseId: string, token: string | null): Promise<void> {
  if (!token || !(await safeEqual(token, await caseToken(ctx, caseId)))) throw new KernelError('forbidden', 'invalid or missing case link', 403);
}
